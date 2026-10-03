import { QueueRunner } from "./runner.js";
import { STORAGE_KEYS, summarize } from "./model.js";

const offscreenUrl = chrome.runtime.getURL("offscreen.html");
let creatingOffscreen = null;

async function hasOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [offscreenUrl]
  });
  return contexts.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["WORKERS"],
      justification: "Run a dedicated worker to schedule the user's active URL queue independently of the popup."
    }).finally(() => { creatingOffscreen = null; });
  }
  await creatingOffscreen;
}

const runner = new QueueRunner({
  store: {
    async load() {
      const [local, session] = await Promise.all([
        chrome.storage.local.get([STORAGE_KEYS.draft, STORAGE_KEYS.job]),
        chrome.storage.session.get(STORAGE_KEYS.session)
      ]);
      return {
        draft: local[STORAGE_KEYS.draft],
        job: local[STORAGE_KEYS.job],
        sessionRunId: session[STORAGE_KEYS.session]
      };
    },
    saveDraft(draft) {
      return chrome.storage.local.set({ [STORAGE_KEYS.draft]: draft });
    },
    async saveJob(job) {
      await chrome.storage.local.set({ [STORAGE_KEYS.job]: job });
      await chrome.storage.session.set({
        [STORAGE_KEYS.session]: job.status === "running" ? job.id : null
      });
      const summary = summarize(job.items);
      const text = job.status === "running" ? String(summary.processed) :
        job.status === "completed" ? (summary.failed ? "!" : "✓") : "";
      await Promise.all([
        chrome.action.setBadgeText({ text }),
        chrome.action.setBadgeBackgroundColor({
          color: summary.failed ? "#bd484e" : "#167d71"
        })
      ]).catch(() => {});
    }
  },
  browser: {
    getWindow: (windowId) => chrome.windows.get(windowId),
    getTab: (tabId) => chrome.tabs.get(tabId),
    createTab: (windowId) => chrome.tabs.create({ windowId, url: "about:blank", active: false }),
    getMainFrame: (tabId) => chrome.webNavigation.getFrame({ tabId, frameId: 0 }),
    navigateTab: (tabId, url, reload) => reload ?
      chrome.tabs.reload(tabId) : chrome.tabs.update(tabId, { url })
  },
  scheduler: {
    ensure: ensureOffscreen,
    async schedule(timer) {
      await ensureOffscreen();
      const reply = await chrome.runtime.sendMessage({
        target: "scheduler",
        type: "SCHEDULE",
        timer
      });
      if (!reply?.ok) throw new Error("后台计时器未就绪。");
    },
    async close() {
      if (await hasOffscreen()) await chrome.offscreen.closeDocument();
    }
  }
});

const publicMessages = new Set(["GET_STATE", "SAVE_DRAFT", "START_TASK", "STOP_TASK"]);
const schedulerMessages = new Set(["TIMER_DUE", "SCHEDULER_ERROR"]);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || message?.target !== "background") return;
  if (!publicMessages.has(message.type) &&
      !(schedulerMessages.has(message.type) && sender.url === offscreenUrl)) return;
  runner.dispatch(message.type, message).then(
    (state) => sendResponse({ ok: true, state }),
    (error) => sendResponse({ ok: false, error: error.message })
  );
  return true;
});

function event(type, payload) {
  runner.dispatch(type, payload).catch((error) => console.error(type, error));
}

// All listeners are registered synchronously, including after a worker cold start.
chrome.webNavigation.onBeforeNavigate.addListener((details) => {
  if (details.frameId === 0) event("NAV_BEFORE", details);
});
chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId === 0) event("NAV_COMMITTED", details);
});
chrome.webNavigation.onCompleted.addListener((details) => {
  if (details.frameId === 0) event("NAV_COMPLETED", details);
});
chrome.webNavigation.onErrorOccurred.addListener((details) => {
  if (details.frameId === 0) event("NAV_ERROR", details);
});
chrome.webNavigation.onReferenceFragmentUpdated.addListener((details) => {
  if (details.frameId === 0) event("NAV_FRAGMENT", details);
});
chrome.tabs.onRemoved.addListener((tabId, info) => event("TAB_REMOVED", { tabId, ...info }));
chrome.tabs.onDetached.addListener((tabId) => event("TAB_DETACHED", { tabId }));
chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) =>
  event("TAB_REPLACED", { addedTabId, removedTabId }));
chrome.windows.onRemoved.addListener((windowId) => event("WINDOW_REMOVED", { windowId }));
chrome.runtime.onStartup.addListener(() => event("INTERRUPT", {
  reason: "浏览器已重启，任务已中断。"
}));
chrome.runtime.onInstalled.addListener(() => event("INTERRUPT", {
  reason: "插件已安装或重新加载，原任务已中断。"
}));
