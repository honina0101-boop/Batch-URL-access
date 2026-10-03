import { QueueRunner } from "../extension/runner.js";

export function harness(saved = {}) {
  const data = structuredClone(saved);
  const timers = [];
  const tabs = new Map();
  const visits = [];
  const windows = new Set([7, 8]);
  let clock = 100000;
  let nextTab = 100;
  let nextJob = 0;
  let closeCount = 0;
  let ensureCount = 0;
  let scheduleError = null;
  let navigateError = null;
  const dependencies = {
    now: () => clock,
    makeId: () => "job-" + ++nextJob,
    store: {
      async load() { return structuredClone(data); },
      async saveDraft(draft) { data.draft = structuredClone(draft); },
      async saveJob(job) {
        data.job = structuredClone(job);
        data.sessionRunId = job.status === "running" ? job.id : null;
      }
    },
    browser: {
      async getWindow(id) {
        if (!windows.has(id)) throw new Error("No window");
        return { id, incognito: false };
      },
      async getTab(id) {
        if (!tabs.has(id)) throw new Error("No tab");
        return structuredClone(tabs.get(id));
      },
      async createTab(windowId) {
        const tab = { id: nextTab++, windowId, status: "complete", active: false };
        tab.frame = { documentId: "blank-" + tab.id, url: "about:blank" };
        tabs.set(tab.id, tab);
        return structuredClone(tab);
      },
      async getMainFrame(id) { return structuredClone(tabs.get(id)?.frame); },
      async navigateTab(id, url, reload) {
        if (navigateError) {
          const error = navigateError;
          navigateError = null;
          throw error;
        }
        visits.push({ id, url, reload, at: clock });
        tabs.get(id).status = "loading";
      }
    },
    scheduler: {
      async ensure() { ensureCount++; },
      async schedule(timer) {
        if (scheduleError) throw scheduleError;
        timers.push(structuredClone(timer));
      },
      async close() { closeCount++; }
    }
  };
  let runner = new QueueRunner(dependencies);
  return {
    data, timers, tabs, visits, windows, dependencies,
    get runner() { return runner; },
    get clock() { return clock; },
    get closeCount() { return closeCount; },
    get ensureCount() { return ensureCount; },
    setClock(value) { clock = value; },
    failSchedule(error = new Error("Broken timer")) { scheduleError = error; },
    failNavigate(error = new Error("Cannot navigate")) { navigateError = error; },
    restartWorker() { runner = new QueueRunner(dependencies); return runner; },
    async start(values = {}) {
      return runner.dispatch("START_TASK", {
        input: "https://one.example/\nhttps://two.example/\nhttps://three.example/",
        config: { mode: "new-tabs", intervalMs: 1000, startTimerOnOpen: true },
        windowId: 7,
        ...values
      });
    },
    async tick(lateBy = 0, providedTimer = null) {
      const timer = providedTimer || structuredClone(data.job.timer);
      clock = timer.dueAt + lateBy;
      return runner.dispatch("TIMER_DUE", { timer });
    },
    async before(url = null, timeStamp = 10) {
      const job = data.job;
      return runner.dispatch("NAV_BEFORE", {
        frameId: 0, tabId: job.activeTabId, timeStamp,
        url: url || job.items[job.currentIndex].url
      });
    },
    async commit(documentId = "doc-" + data.job.currentIndex, url = null, timeStamp = 20) {
      const job = data.job;
      const finalUrl = url || job.items[job.currentIndex].url;
      const tab = tabs.get(job.activeTabId);
      tab.frame = { documentId, url: finalUrl };
      return runner.dispatch("NAV_COMMITTED", {
        frameId: 0, tabId: job.activeTabId, documentId, url: finalUrl, timeStamp
      });
    },
    async complete(documentId = "doc-" + data.job.currentIndex, timeStamp = 30) {
      const job = data.job;
      tabs.get(job.activeTabId).status = "complete";
      return runner.dispatch("NAV_COMPLETED", {
        frameId: 0, tabId: job.activeTabId, documentId, timeStamp
      });
    },
    async load(documentId = "doc-" + data.job.currentIndex, timestampBase = 0) {
      await this.before(null, timestampBase + 10);
      await this.commit(documentId, null, timestampBase + 20);
      return this.complete(documentId, timestampBase + 30);
    }
  };
}
