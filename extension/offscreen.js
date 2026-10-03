const worker = new Worker(new URL("./timer-worker.js", import.meta.url), { type: "module" });
let jobId = null;
let retryHandle = null;

async function deliver(timer) {
  try {
    const result = await chrome.runtime.sendMessage({
      target: "background",
      type: "TIMER_DUE",
      timer
    });
    if (!result?.ok) throw new Error(result?.error || "后台暂时无法接收计时通知。");
  } catch {
    // A worker restart can briefly interrupt delivery. Tokens make retries idempotent.
    retryHandle = setTimeout(() => deliver(timer), 1000);
  }
}

worker.onmessage = ({ data }) => {
  if (data.type === "DUE") deliver(data.timer);
};

worker.onerror = (event) => {
  chrome.runtime.sendMessage({
    target: "background",
    type: "SCHEDULER_ERROR",
    jobId,
    error: event.message || "后台计时器无法运行。"
  }).catch(() => {});
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || message.target !== "scheduler") return;
  if (message.type === "SCHEDULE") {
    clearTimeout(retryHandle);
    jobId = message.timer.jobId;
    worker.postMessage({ type: "SCHEDULE", timer: message.timer });
    sendResponse({ ok: true });
  } else if (message.type === "CANCEL") {
    clearTimeout(retryHandle);
    worker.postMessage({ type: "CANCEL" });
    sendResponse({ ok: true });
  }
});
