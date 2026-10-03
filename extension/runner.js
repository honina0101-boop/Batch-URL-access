import {
  DEFAULT_CONFIG, LOAD_TIMEOUT_MS, parseInput, sameUrl, validateConfig, withoutHash
} from "./model.js";

export class QueueRunner {
  constructor({ store, browser, scheduler, now = Date.now, makeId = () => crypto.randomUUID() }) {
    this.store = store;
    this.browser = browser;
    this.scheduler = scheduler;
    this.now = now;
    this.makeId = makeId;
    this.draft = { input: "", config: { ...DEFAULT_CONFIG } };
    this.job = null;
    this.initialized = false;
    this.queue = Promise.resolve();
  }

  dispatch(type, payload = {}) {
    const operation = this.queue.then(async () => {
      await this.initialize();
      switch (type) {
        case "GET_STATE": return this.state();
        case "SAVE_DRAFT": return this.saveDraft(payload);
        case "START_TASK": return this.start(payload);
        case "STOP_TASK": return this.terminate("stopped", "任务已手动停止。");
        case "INTERRUPT": return this.terminate("interrupted", payload.reason);
        case "TIMER_DUE": return this.timerDue(payload.timer);
        case "NAV_BEFORE": return this.navigationBefore(payload);
        case "NAV_COMMITTED": return this.navigationCommitted(payload);
        case "NAV_COMPLETED": return this.navigationCompleted(payload);
        case "NAV_ERROR": return this.navigationError(payload);
        case "NAV_FRAGMENT": return this.navigationFragment(payload);
        case "TAB_REMOVED": return this.tabRemoved(payload);
        case "TAB_DETACHED": return this.tabRemoved(payload);
        case "TAB_REPLACED": return this.tabReplaced(payload);
        case "WINDOW_REMOVED": return this.windowRemoved(payload.windowId);
        case "SCHEDULER_ERROR":
          if (payload.jobId === this.job?.id) {
            return this.terminate("interrupted", "后台计时器异常：" + payload.error);
          }
          return this.state();
        default: throw new Error("未知的任务指令。");
      }
    });
    // An individual failure must not poison the serialized event queue.
    this.queue = operation.catch(() => {});
    return operation;
  }

  async initialize() {
    if (this.initialized) return;
    const saved = await this.store.load();
    if (saved.draft) this.draft = saved.draft;
    if (saved.job?.schemaVersion === 1) this.job = saved.job;
    this.initialized = true;
    if (!this.running()) return;
    if (saved.sessionRunId === this.job.id && this.job.timer &&
        ["waiting", "loading"].includes(this.job.phase)) {
      try {
        await this.scheduler.schedule(this.job.timer);
      } catch (error) {
        await this.terminate("interrupted", "后台计时器无法恢复：" + error.message);
      }
    } else {
      await this.terminate(
        "interrupted",
        "浏览器已重启或插件已重新加载，任务已中断。"
      );
    }
  }

  running() {
    return this.job?.status === "running";
  }

  state() {
    return structuredClone({ draft: this.draft, job: this.job });
  }

  async persist() {
    await this.store.saveJob(structuredClone(this.job));
  }

  async saveDraft({ input, config }) {
    if (this.running()) throw new Error("任务运行期间不能修改链接或设置。");
    if (typeof input !== "string" || !config) throw new Error("输入或设置无效。");
    // Incomplete interval edits are retained; validation happens on Start.
    this.draft = { input, config: { ...config } };
    await this.store.saveDraft(structuredClone(this.draft));
    return this.state();
  }

  async start({ input, config, windowId }) {
    if (this.running()) throw new Error("已有任务正在运行，请先停止。");
    config = validateConfig(config);
    const items = parseInput(input);
    if (!items.some((item) => item.status === "pending")) {
      throw new Error(items.length ? "没有有效链接，请检查标红的地址。" : "请至少输入一条链接。");
    }
    if (!Number.isInteger(windowId)) throw new Error("无法确定当前浏览器窗口。");
    const window = await this.browser.getWindow(windowId);
    if (window.incognito) throw new Error("请在普通浏览器窗口中启动任务。");
    await this.scheduler.ensure();
    this.draft = { input, config };
    await this.store.saveDraft(structuredClone(this.draft));
    this.job = {
      schemaVersion: 1,
      id: this.makeId(),
      status: "running",
      input,
      config,
      items,
      windowId,
      currentIndex: -1,
      activeTabId: null,
      reuseTabId: null,
      phase: "ready",
      navigation: null,
      timer: null,
      sequence: 0,
      startedAt: this.now(),
      endedAt: null,
      message: ""
    };
    await this.persist();
    await this.advance();
    return this.state();
  }

  async advance() {
    if (!this.running()) return;
    const index = this.job.items.findIndex(
      (item, i) => i > this.job.currentIndex && item.status === "pending"
    );
    if (index < 0) {
      await this.terminate("completed", "全部链接已处理完成。");
      return;
    }
    try {
      await this.browser.getWindow(this.job.windowId);
    } catch {
      await this.terminate("interrupted", "目标浏览器窗口已关闭，任务已停止。");
      return;
    }
    const job = this.job;
    job.currentIndex = index;
    job.activeTabId = null;
    job.navigation = null;
    job.timer = null;
    job.phase = "opening";
    const item = job.items[index];
    item.status = "running";
    await this.persist();
    try {
      let tab = null;
      if (job.config.mode === "reuse-tab" && job.reuseTabId !== null) {
        try {
          const candidate = await this.browser.getTab(job.reuseTabId);
          if (candidate.windowId === job.windowId) tab = candidate;
        } catch { /* A closed target tab is recreated for this next item. */ }
      }
      if (!tab) tab = await this.browser.createTab(job.windowId);
      job.activeTabId = tab.id;
      item.tabId = tab.id;
      if (job.config.mode === "reuse-tab") job.reuseTabId = tab.id;

      let frame = null;
      try { frame = await this.browser.getMainFrame(tab.id); } catch { /* New blank tab. */ }
      job.navigation = {
        previousDocumentId: frame?.documentId || null,
        documentId: null,
        startedAt: null,
        urls: [item.url],
        sameDocument: Boolean(frame?.url && !sameUrl(frame.url, item.url) &&
          withoutHash(frame.url) === withoutHash(item.url)),
        previousComplete: tab.status === "complete"
      };
      // Bind the blank tab before navigating, so even fast pages cannot outrun tracking.
      if (!job.config.startTimerOnOpen) {
        job.phase = "loading";
        await this.armTimer("load-timeout", this.now() + LOAD_TIMEOUT_MS);
      } else {
        await this.persist();
      }
      await this.browser.navigateTab(tab.id, item.url, sameUrl(frame?.url, item.url));
      if (job.config.startTimerOnOpen) await this.finishItem("success", "opened");
    } catch (error) {
      if (this.running()) {
        try {
          await this.browser.getWindow(job.windowId);
        } catch {
          await this.terminate("interrupted", "目标浏览器窗口已关闭，任务已停止。");
          return;
        }
        await this.finishItem("failed", null, "无法打开：" + error.message);
      }
    }
  }

  async armTimer(kind, dueAt) {
    this.job.timer = {
      jobId: this.job.id,
      token: ++this.job.sequence,
      index: this.job.currentIndex,
      kind,
      dueAt
    };
    await this.persist();
    try {
      await this.scheduler.schedule(this.job.timer);
    } catch (error) {
      await this.terminate("interrupted", "后台计时器无法运行：" + error.message);
      throw error;
    }
  }

  async finishItem(status, completion = null, error = null) {
    if (!this.running()) return;
    const item = this.job.items[this.job.currentIndex];
    if (item?.status !== "running") return;
    item.status = status;
    item.completion = completion;
    item.error = error;
    item.finishedAt = this.now();
    this.job.navigation = null;
    this.job.timer = null;
    const hasNext = this.job.items.some(
      (candidate, index) => index > this.job.currentIndex && candidate.status === "pending"
    );
    if (!hasNext) {
      await this.terminate("completed", "全部链接已处理完成。");
      return;
    }
    this.job.phase = "waiting";
    await this.armTimer("next", this.now() + this.job.config.intervalMs);
  }

  async terminate(status, reason = "") {
    if (!this.running()) return this.state();
    const item = this.job.items[this.job.currentIndex];
    if (item?.status === "running") {
      item.status = "pending";
      item.error = "访问尚未完成，任务已停止。";
    }
    this.job.status = status;
    this.job.phase = "idle";
    this.job.timer = null;
    this.job.navigation = null;
    this.job.endedAt = this.now();
    this.job.message = reason;
    await this.persist();
    try { await this.scheduler.close(); } catch { /* State already rejects late ticks. */ }
    return this.state();
  }

  async timerDue(timer) {
    const current = this.job?.timer;
    if (!this.running() || !current || !timer ||
        current.jobId !== timer.jobId || current.token !== timer.token ||
        current.kind !== timer.kind || current.index !== timer.index) return this.state();
    if (this.now() < current.dueAt) {
      await this.scheduler.schedule(current);
      return this.state();
    }
    this.job.timer = null;
    if (current.kind === "next") {
      await this.advance();
    } else if (current.kind === "load-timeout") {
      await this.finishItem("failed", null, "页面加载超时（30 秒）。");
    }
    return this.state();
  }

  tracking(details) {
    return this.running() && this.job.phase === "loading" &&
      details.frameId === 0 && details.tabId === this.job.activeTabId &&
      this.job.items[this.job.currentIndex]?.status === "running";
  }

  async navigationBefore(details) {
    if (!this.tracking(details) || !/^https?:\/\//i.test(details.url)) return;
    const nav = this.job.navigation;
    if (nav.startedAt === null && !nav.urls.some((url) => sameUrl(url, details.url))) return;
    if (nav.startedAt !== null && details.timeStamp < nav.startedAt) return;
    // Compare browser event timestamps only with each other, never with Date.now().
    nav.startedAt = details.timeStamp;
    nav.documentId = null;
    if (!nav.urls.includes(details.url)) nav.urls.push(details.url);
    await this.persist();
  }

  async navigationCommitted(details) {
    // A newly created about:blank can commit AFTER the requested URL's
    // onBeforeNavigate. It must never be mistaken for the requested document.
    if (!this.tracking(details) || !/^https?:\/\//i.test(details.url)) return;
    const nav = this.job.navigation;
    if (nav.startedAt === null || details.timeStamp < nav.startedAt ||
        details.documentId === nav.previousDocumentId ||
        details.documentLifecycle === "prerender") return;
    nav.documentId = details.documentId;
    if (!nav.urls.includes(details.url)) nav.urls.push(details.url);
    await this.persist();
  }

  async navigationCompleted(details) {
    if (!this.tracking(details)) return;
    const nav = this.job.navigation;
    if (!nav.documentId || details.documentId !== nav.documentId ||
        details.timeStamp < nav.startedAt) return;
    await this.finishItem("success", "loaded");
  }

  async navigationError(details) {
    if (!this.tracking(details)) return;
    const nav = this.job.navigation;
    if (nav.startedAt === null || details.timeStamp < nav.startedAt) return;
    if (details.documentId && details.documentId === nav.previousDocumentId) return;
    if (nav.documentId && details.documentId !== nav.documentId) return;
    if (!nav.documentId && !nav.urls.some((url) => sameUrl(url, details.url))) return;
    // Chromium can emit provisional aborts during redirects or process changes.
    if (details.error === "net::ERR_ABORTED") return;
    await this.finishItem("failed", null, "加载失败：" + details.error);
  }

  async navigationFragment(details) {
    if (!this.tracking(details)) return;
    const nav = this.job.navigation;
    const item = this.job.items[this.job.currentIndex];
    if (!nav.sameDocument || !sameUrl(details.url, item.url) ||
        details.documentId !== nav.previousDocumentId) return;
    if (nav.previousComplete) {
      await this.finishItem("success", "loaded");
    } else {
      nav.documentId = details.documentId;
      nav.startedAt = details.timeStamp;
      await this.persist();
    }
  }

  async tabRemoved({ tabId, isWindowClosing = false, windowId }) {
    if (!this.running()) return;
    if (isWindowClosing && windowId === this.job.windowId) {
      await this.terminate("interrupted", "目标浏览器窗口已关闭，任务已停止。");
      return;
    }
    if (this.job.reuseTabId !== tabId && this.job.activeTabId !== tabId) return;
    if (this.job.reuseTabId === tabId) this.job.reuseTabId = null;
    if (this.job.activeTabId === tabId &&
        this.job.items[this.job.currentIndex]?.status === "running") {
      await this.finishItem("failed", null, "目标标签页已关闭或已移出原窗口。");
    } else {
      await this.persist();
    }
  }

  async tabReplaced({ addedTabId, removedTabId }) {
    if (!this.running()) return;
    if (this.job.reuseTabId !== removedTabId && this.job.activeTabId !== removedTabId) return;
    if (this.job.reuseTabId === removedTabId) this.job.reuseTabId = addedTabId;
    if (this.job.activeTabId === removedTabId) {
      this.job.activeTabId = addedTabId;
      this.job.items[this.job.currentIndex].tabId = addedTabId;
    }
    await this.persist();
  }

  async windowRemoved(windowId) {
    if (this.running() && this.job.windowId === windowId) {
      await this.terminate("interrupted", "目标浏览器窗口已关闭，任务已停止。");
    }
  }
}
