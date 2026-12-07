export const DEFAULT_CONFIG = Object.freeze({
  mode: "new-tabs",
  intervalMs: 1000,
  startTimerOnOpen: true
});

export const MAX_DELAY_MS = 2147483647;
export const LOAD_TIMEOUT_MS = 30000;
export const STORAGE_KEYS = Object.freeze({
  draft: "urlSequenceDraft",
  job: "urlSequenceJob",
  session: "urlSequenceActiveRun"
});

export function validateConfig(value = {}) {
  const config = { ...DEFAULT_CONFIG, ...value };
  if (!["new-tabs", "reuse-tab"].includes(config.mode)) {
    throw new Error("请选择有效的访问方式。");
  }
  if (!Number.isInteger(config.intervalMs) || config.intervalMs < 1 ||
      config.intervalMs > MAX_DELAY_MS) {
    throw new Error("间隔请输入 0.001 至 2,147,483.647 秒，最多三位小数。");
  }
  if (typeof config.startTimerOnOpen !== "boolean") {
    throw new Error("计时开关的设置无效。");
  }
  return config;
}

export function normalizeUrl(raw) {
  const value = raw.trim();
  if (!value || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error("链接为空或包含控制字符。");
  }
  const hasScheme = /^[a-z][a-z\d+.-]*:/i.test(value);
  const hostWithPort = /^[^\s/?#]+:\d+(?:[/?#]|$)/.test(value);
  if (hasScheme && !hostWithPort && !/^https?:\/\//i.test(value)) {
    throw new Error("仅支持 HTTP / HTTPS 链接。");
  }
  let parsed;
  try {
    parsed = new URL(/^https?:\/\//i.test(value) ? value : "https://" + value);
  } catch {
    throw new Error("链接格式无效，请检查地址。");
  }
  if (!["http:", "https:"].includes(parsed.protocol) || !parsed.hostname) {
    throw new Error("仅支持有效的 HTTP / HTTPS 链接。");
  }
  return parsed.href;
}

export function parseInput(input) {
  if (typeof input !== "string") throw new Error("请输入链接列表。");
  return input.split(/\r?\n/).flatMap((line, index) => {
    const raw = line.trim();
    if (!raw) return [];
    const item = {
      id: "line-" + index,
      lineNumber: index + 1,
      raw,
      url: null,
      status: "pending",
      completion: null,
      error: null,
      tabId: null
    };
    try {
      item.url = normalizeUrl(raw);
    } catch (error) {
      item.status = "failed";
      item.error = error.message;
    }
    return [item];
  });
}

export function summarize(items = []) {
  const summary = { total: items.length, success: 0, failed: 0, pending: 0, running: 0 };
  for (const item of items) {
    if (item.status === "success") summary.success++;
    else if (item.status === "failed") summary.failed++;
    else if (item.status === "running") summary.running++;
    else summary.pending++;
  }
  summary.processed = summary.success + summary.failed;
  summary.percent = summary.total ? Math.round(summary.processed / summary.total * 100) : 0;
  return summary;
}

export function withoutHash(url) {
  const parsed = new URL(url);
  parsed.hash = "";
  return parsed.href;
}

export function sameUrl(a, b) {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
}
