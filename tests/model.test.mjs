import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_CONFIG, MAX_DELAY_MS, normalizeUrl, parseInput, summarize, validateConfig
} from "../extension/model.js";

test("input trims blank lines, preserves duplicates and input order, and normalizes HTTPS", () => {
  const items = parseInput(" \r\nexample.com\r\nhttp://example.org/a\r\nexample.com\r\n\n");
  assert.deepEqual(items.map((item) => item.url), [
    "https://example.com/", "http://example.org/a", "https://example.com/"
  ]);
  assert.deepEqual(items.map((item) => item.lineNumber), [2, 3, 4]);
  assert.equal(new Set(items.map((item) => item.id)).size, 3);
});

test("invalid schemes and malformed hosts are marked failed without losing valid rows", () => {
  const items = parseInput("javascript:alert(1)\nftp://example.com\nnot a host\nhttps://ok.example");
  assert.deepEqual(items.map((item) => item.status), ["failed", "failed", "failed", "pending"]);
  assert.equal(summarize(items).failed, 3);
});

test("normalizes ports, localhost, IDNs, paths and fragments", () => {
  assert.equal(normalizeUrl("localhost:3000/a#b"), "https://localhost:3000/a#b");
  assert.equal(normalizeUrl("HTTP://EXAMPLE.COM:80/"), "http://example.com/");
  assert.equal(normalizeUrl("例子.测试"), "https://xn--fsqu00a.xn--0zwm56d/");
  assert.equal(normalizeUrl("example.com/a b"), "https://example.com/a%20b");
  assert.throws(() => normalizeUrl("https://example.com/\u0000"), /控制字符/);
  assert.throws(() => normalizeUrl("data:text/html,hi"), /HTTP/);
  assert.throws(() => normalizeUrl("file:///C:/a"), /HTTP/);
});

test("interval validation rejects zero, negative, non-integer and overflow delays", () => {
  assert.deepEqual(validateConfig(), DEFAULT_CONFIG);
  for (const intervalMs of [0, -1, 1.5, NaN, Infinity, "1000", MAX_DELAY_MS + 1]) {
    assert.throws(() => validateConfig({ intervalMs }), /秒，最多三位小数/);
  }
  assert.equal(validateConfig({ intervalMs: 1 }).intervalMs, 1);
  assert.equal(validateConfig({ intervalMs: MAX_DELAY_MS }).intervalMs, MAX_DELAY_MS);
  assert.throws(() => validateConfig({ mode: "wrong" }), /访问方式/);
  assert.throws(() => validateConfig({ startTimerOnOpen: "true" }), /计时开关/);
});

test("progress includes skipped invalid items and reaches 100 only when all are terminal", () => {
  assert.equal(summarize([]).percent, 0);
  const items = [
    { status: "success" }, { status: "failed" }, { status: "running" }, { status: "pending" }
  ];
  assert.deepEqual(summarize(items), {
    total: 4, success: 1, failed: 1, pending: 1, running: 1, processed: 2, percent: 50
  });
  assert.equal(summarize(items.slice(0, 2)).percent, 100);
});
