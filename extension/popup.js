import { DEFAULT_CONFIG, STORAGE_KEYS, parseInput, summarize } from "./model.js";

const byId = (id) => document.getElementById(id);
const elements = Object.fromEntries([
  "url-input", "interval", "timer-on-open", "timing-help", "start", "stop", "task-form",
  "error-message", "input-count", "task-status", "progress", "progress-count",
  "progress-percent", "success-count", "failure-count", "pending-count", "progress-note",
  "queue-empty", "queue", "clear-input"
].map((id) => [id, byId(id)]));

let currentState = { draft: { input: "", config: { ...DEFAULT_CONFIG } }, job: null };
let preview = false;
let busy = false;
let lastScrollIndex = null;
const rows = new Map();

async function request(type, values = {}) {
  const response = await chrome.runtime.sendMessage({ target: "background", type, ...values });
  if (!response?.ok) throw new Error(response?.error || "插件后台暂时无法响应，请重新打开弹窗。");
  return response.state;
}

function showError(message = "") {
  elements["error-message"].textContent = message;
  elements["error-message"].hidden = !message;
}

function readDraft() {
  const input = elements["interval"].value;
  return {
    input: elements["url-input"].value,
    config: {
      mode: document.querySelector('input[name="mode"]:checked').value,
      intervalMs: input === "" ? null : Math.round(Number(input) * 1000),
      startTimerOnOpen: elements["timer-on-open"].checked
    }
  };
}

function applyDraft(draft) {
  elements["url-input"].value = draft.input || "";
  elements["interval"].value = draft.config?.intervalMs == null ? "" : draft.config.intervalMs / 1000;
  const mode = ["new-tabs", "reuse-tab"].includes(draft.config?.mode) ?
    draft.config.mode : DEFAULT_CONFIG.mode;
  document.querySelector('input[name="mode"][value="' + mode + '"]').checked = true;
  elements["timer-on-open"].checked = draft.config?.startTimerOnOpen !== false;
}

function createRow(item) {
  const row = document.createElement("li");
  const index = document.createElement("span");
  const copy = document.createElement("div");
  const url = document.createElement("div");
  const error = document.createElement("div");
  const status = document.createElement("span");
  index.className = "row-index";
  copy.className = "row-copy";
  url.className = "row-url";
  error.className = "row-error";
  status.className = "row-state";
  copy.append(url, error);
  row.append(index, copy, status);
  const entry = { row, index, url, error, status };
  rows.set(item.id, entry);
  return entry;
}

function renderRows(items) {
  const scrollTop = elements.queue.scrollTop;
  const wanted = new Set(items.map((item) => item.id));
  for (const [id, entry] of rows) {
    if (!wanted.has(id)) {
      entry.row.remove();
      rows.delete(id);
    }
  }
  const fragment = document.createDocumentFragment();
  for (const [index, item] of items.entries()) {
    const entry = rows.get(item.id) || createRow(item);
    entry.row.className = "queue-row " + item.status;
    entry.index.textContent = index + 1;
    entry.url.textContent = item.url || item.raw;
    entry.url.title = item.url || item.raw;
    entry.error.textContent = item.error || "";
    entry.error.title = item.error || "";
    entry.error.hidden = !item.error;
    entry.status.textContent = item.status === "success" ?
      (item.completion === "loaded" ? "已加载" : "已打开") :
      ({ pending: "待处理", running: "处理中", failed: "失败" }[item.status] || "待处理");
    fragment.append(entry.row);
  }
  elements.queue.append(fragment);
  elements.queue.scrollTop = scrollTop;
  elements.queue.hidden = !items.length;
  elements["queue-empty"].hidden = Boolean(items.length);
}

function renderCountdown() {
  const job = preview ? null : currentState.job;
  const note = elements["progress-note"];
  if (!job) {
    note.textContent = elements["url-input"].value.trim() ?
      "将按输入顺序，在当前窗口的后台标签页中访问。" : "输入链接后，点击开始访问。";
  } else if (job.status !== "running") {
    note.textContent = job.message || "任务已结束。";
  } else if (job.phase === "waiting") {
    const remaining = Math.max(0, Math.ceil((job.timer.dueAt - Date.now()) / 100) / 10);
    note.textContent = remaining ? "下一条将在 " + remaining.toLocaleString() + " 秒后打开。" :
      "正在准备下一条链接…";
  } else if (job.phase === "loading") {
    note.textContent = "正在等待第 " + (job.currentIndex + 1) + " 条链接加载完成…";
  } else {
    note.textContent = "正在打开第 " + Math.max(1, job.currentIndex + 1) + " 条链接…";
  }
}

function render() {
  const running = currentState.job?.status === "running";
  const inputItems = parseInput(elements["url-input"].value);
  const job = preview ? null : currentState.job;
  const items = job?.items || inputItems;
  const summary = summarize(items);
  const status = job?.status || "ready";
  elements["task-status"].textContent = {
    ready: "就绪", running: "运行中", completed: "已完成",
    stopped: "已停止", interrupted: "已中断"
  }[status];
  elements["task-status"].className = "task-status " + status;
  elements["input-count"].textContent = inputItems.length ?
    inputItems.length + " 条链接 · 每行一条" : "每行一个链接";
  for (const control of document.querySelectorAll("textarea, input")) {
    control.disabled = running || busy;
  }
  elements.start.disabled = running || busy;
  elements.stop.disabled = !running || busy;
  elements["clear-input"].disabled = running || busy || !elements["url-input"].value;
  elements.start.querySelector("span").textContent = running ? "正在访问…" : "开始访问";
  elements["timing-help"].textContent = elements["timer-on-open"].checked ?
    "发起后就开始计时" : "页面加载完成后倒计时，超时30秒";
  elements["progress-count"].textContent = summary.processed + " / " + summary.total;
  elements["progress-percent"].textContent = summary.percent + "%";
  elements.progress.value = summary.percent;
  elements["success-count"].textContent = summary.success;
  elements["failure-count"].textContent = summary.failed;
  elements["pending-count"].textContent = summary.pending + summary.running;
  renderRows(items);
  renderCountdown();
  if (running && lastScrollIndex !== job.currentIndex) {
    lastScrollIndex = job.currentIndex;
    const current = items[job.currentIndex];
    if (current) rows.get(current.id)?.row.scrollIntoView({ block: "nearest" });
  }
}

async function saveDraft() {
  if (currentState.job?.status === "running") return;
  preview = true;
  showError();
  render();
  const draft = readDraft();
  try {
    await request("SAVE_DRAFT", draft);
  } catch (error) {
    showError(error.message);
  }
}

elements["url-input"].addEventListener("input", saveDraft);
elements["clear-input"].addEventListener("click", async () => {
  if (busy || currentState.job?.status === "running") return;
  elements["url-input"].value = "";
  await saveDraft();
  elements["url-input"].focus();
});
elements.interval.addEventListener("input", saveDraft);
elements["timer-on-open"].addEventListener("change", saveDraft);
for (const input of document.querySelectorAll('input[name="mode"]')) {
  input.addEventListener("change", saveDraft);
}

elements["task-form"].addEventListener("submit", async (event) => {
  event.preventDefault();
  if (busy || currentState.job?.status === "running") return;
  showError();
  if (!elements.interval.validity.valid || elements.interval.value === "") {
    showError("间隔请输入 0.001 至 2,147,483.647 秒，最多三位小数。");
    return;
  }
  busy = true;
  render();
  try {
    const window = await chrome.windows.getCurrent();
    currentState = await request("START_TASK", { ...readDraft(), windowId: window.id });
    preview = false;
    lastScrollIndex = null;
  } catch (error) {
    showError(error.message);
  } finally {
    busy = false;
    render();
  }
});

elements.stop.addEventListener("click", async () => {
  if (busy) return;
  busy = true;
  showError();
  render();
  try {
    currentState = await request("STOP_TASK");
    preview = false;
  } catch (error) {
    showError(error.message);
  } finally {
    busy = false;
    render();
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes[STORAGE_KEYS.job]) return;
  currentState.job = changes[STORAGE_KEYS.job].newValue || null;
  preview = false;
  render();
});

try {
  currentState = await request("GET_STATE");
  applyDraft(currentState.draft);
  render();
} catch (error) {
  render();
  showError(error.message);
}

setInterval(renderCountdown, 250);
