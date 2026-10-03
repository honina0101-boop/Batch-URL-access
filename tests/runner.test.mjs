import test from "node:test";
import assert from "node:assert/strict";
import { LOAD_TIMEOUT_MS, summarize } from "../extension/model.js";
import { harness } from "./helpers.mjs";

const waitConfig = { mode: "reuse-tab", intervalMs: 1000, startTimerOnOpen: false };

test("new-tab mode opens immediately, keeps the original window, and stops at the final item", async () => {
  const h = harness();
  await h.start();
  assert.equal(h.visits.length, 1);
  assert.equal(h.visits[0].at, 100000);
  assert.equal(h.data.job.items[0].completion, "opened");
  await h.tick();
  await h.tick();
  assert.equal(h.data.job.status, "completed");
  assert.equal(h.data.job.timer, null);
  assert.equal(h.closeCount, 1);
  assert.deepEqual(h.visits.map((visit) => visit.at), [100000, 101000, 102000]);
  assert.equal(new Set(h.visits.map((visit) => visit.id)).size, 3);
  for (const tab of h.tabs.values()) {
    assert.equal(tab.windowId, 7);
    assert.equal(tab.active, false);
  }
  assert.equal(summarize(h.data.job.items).percent, 100);
});

test("reuse mode creates only one tab and preserves duplicate visits", async () => {
  const h = harness();
  await h.start({
    input: "example.com\nexample.com\nexample.org",
    config: { mode: "reuse-tab", intervalMs: 1, startTimerOnOpen: true }
  });
  await h.tick();
  await h.tick();
  assert.equal(h.tabs.size, 1);
  assert.deepEqual(h.visits.map((visit) => visit.id), [100, 100, 100]);
  assert.deepEqual(h.visits.map((visit) => visit.url), [
    "https://example.com/", "https://example.com/", "https://example.org/"
  ]);
  assert.equal(h.data.job.status, "completed");
});

test("wait mode starts its next interval only after the matching main document completes", async () => {
  const h = harness();
  await h.start({ config: waitConfig });
  assert.equal(h.data.job.phase, "loading");
  assert.equal(h.data.job.timer.dueAt, h.clock + LOAD_TIMEOUT_MS);
  h.setClock(105000);
  await h.before();
  await h.commit();
  await h.runner.dispatch("NAV_COMPLETED", {
    frameId: 1, tabId: 100, documentId: "doc-0", timeStamp: 30
  });
  await h.runner.dispatch("NAV_COMPLETED", {
    frameId: 0, tabId: 999, documentId: "doc-0", timeStamp: 30
  });
  await h.complete("stale-doc");
  assert.equal(h.data.job.items[0].status, "running");
  await h.complete("doc-0");
  assert.equal(h.data.job.items[0].completion, "loaded");
  assert.equal(h.data.job.timer.dueAt, 106000);
  await h.tick();
  assert.equal(h.visits[1].at, 106000);
  assert.equal(h.visits[1].id, 100);
});

test("redirects and provisional aborts do not produce premature success or failure", async () => {
  const h = harness();
  await h.start({ config: waitConfig });
  await h.before(null, 10);
  await h.runner.dispatch("NAV_ERROR", {
    frameId: 0, tabId: 100, url: h.visits[0].url, timeStamp: 11, error: "net::ERR_ABORTED"
  });
  await h.before("https://redirect.example/final", 15);
  await h.commit("redirect-doc", "https://redirect.example/final", 20);
  await h.complete("redirect-doc", 30);
  assert.equal(h.data.job.items[0].status, "success");
  assert.equal(h.data.job.items[0].completion, "loaded");
});

test("a new tab's late about:blank commit and completion cannot finish the requested URL", async () => {
  const h = harness();
  h.dependencies.browser.getMainFrame = async () => undefined;
  await h.start({ config: waitConfig });
  await h.before(null, 10);
  await h.runner.dispatch("NAV_COMMITTED", {
    frameId: 0, tabId: 100, documentId: "late-blank", url: "about:blank", timeStamp: 15
  });
  await h.complete("late-blank", 16);
  assert.equal(h.data.job.items[0].status, "running");
  await h.commit("requested-doc", null, 20);
  await h.complete("requested-doc", 30);
  assert.equal(h.data.job.items[0].status, "success");
});

test("timeout and network error are marked failed, followed by the configured interval", async () => {
  const h = harness();
  await h.start({ config: waitConfig });
  await h.tick();
  assert.match(h.data.job.items[0].error, /超时/);
  assert.equal(h.data.job.timer.dueAt, h.clock + 1000);
  await h.tick();
  await h.before(null, 100);
  await h.runner.dispatch("NAV_ERROR", {
    frameId: 0, tabId: 100, url: h.visits[1].url, timeStamp: 110,
    error: "net::ERR_CONNECTION_REFUSED"
  });
  assert.match(h.data.job.items[1].error, /ERR_CONNECTION_REFUSED/);
  await h.tick();
  await h.load("last-doc", 200);
  assert.equal(h.data.job.status, "completed");
  assert.equal(summarize(h.data.job.items).failed, 2);
});

test("blank and wholly invalid lists do not start a scheduler or replace an existing result", async () => {
  const h = harness();
  await assert.rejects(h.start({ input: " \n" }), /至少/);
  await assert.rejects(h.start({ input: "javascript:x\nnot a host" }), /没有有效/);
  assert.equal(h.ensureCount, 0);
  assert.equal(h.visits.length, 0);
});

test("mixed invalid rows are skipped while valid URLs retain their ordering", async () => {
  const h = harness();
  await h.start({ input: "ftp://invalid.example\nexample.com\nnot a host\nexample.org" });
  assert.equal(h.visits[0].url, "https://example.com/");
  await h.tick();
  assert.equal(h.visits[1].url, "https://example.org/");
  assert.equal(h.data.job.status, "completed");
  assert.equal(summarize(h.data.job.items).failed, 2);
  assert.equal(summarize(h.data.job.items).percent, 100);
});

test("opening API failure is recorded without blocking the rest of the queue", async () => {
  const h = harness();
  h.failNavigate();
  await h.start();
  assert.equal(h.data.job.items[0].status, "failed");
  await h.tick();
  assert.equal(h.visits[0].url, "https://two.example/");
});

test("manual Stop discards in-flight work and rejects every late timer and navigation event", async () => {
  const h = harness();
  await h.start({ config: waitConfig });
  const oldTimer = structuredClone(h.data.job.timer);
  await h.before();
  await h.commit();
  await h.runner.dispatch("STOP_TASK");
  await h.complete();
  await h.tick(0, oldTimer);
  assert.equal(h.visits.length, 1);
  assert.equal(h.data.job.status, "stopped");
  assert.equal(h.data.job.items[0].status, "pending");
  assert.equal(h.data.job.timer, null);
});

test("duplicate Start and changes to a running draft are rejected", async () => {
  const h = harness();
  await h.start();
  await assert.rejects(h.start(), /已有任务/);
  await assert.rejects(h.runner.dispatch("SAVE_DRAFT", {
    input: "example.org", config: waitConfig
  }), /不能修改/);
  assert.equal(h.visits.length, 1);
});

test("a reused tab closed while loading fails that item and is recreated for the next one", async () => {
  const h = harness();
  await h.start({ config: waitConfig });
  h.tabs.delete(100);
  await h.runner.dispatch("TAB_REMOVED", { tabId: 100, windowId: 7 });
  assert.equal(h.data.job.items[0].status, "failed");
  assert.equal(h.data.job.reuseTabId, null);
  await h.tick();
  assert.equal(h.visits[1].id, 101);
});

test("closing an already opened reused tab preserves its result and recreates it later", async () => {
  const h = harness();
  await h.start({ config: { ...waitConfig, startTimerOnOpen: true } });
  h.tabs.delete(100);
  await h.runner.dispatch("TAB_REMOVED", { tabId: 100, windowId: 7 });
  assert.equal(h.data.job.items[0].status, "success");
  await h.tick();
  assert.equal(h.visits[1].id, 101);
});

test("closing the original window stops without redirecting remaining URLs to another window", async () => {
  const h = harness();
  await h.start();
  const oldTimer = structuredClone(h.data.job.timer);
  h.windows.delete(7);
  await h.runner.dispatch("WINDOW_REMOVED", { windowId: 7 });
  await h.tick(0, oldTimer);
  assert.equal(h.data.job.status, "interrupted");
  assert.equal(h.visits.length, 1);
});

test("service-worker cold start restores a pending deadline and never reopens processed URLs", async () => {
  const h = harness();
  await h.start({ config: { ...waitConfig, startTimerOnOpen: true, intervalMs: 45000 } });
  h.restartWorker();
  await h.runner.dispatch("GET_STATE");
  assert.equal(h.data.job.status, "running");
  assert.equal(h.visits.length, 1);
  await h.tick();
  assert.equal(h.visits.length, 2);
  assert.equal(h.visits[1].url, "https://two.example/");
});

test("browser restart or extension reload marks a saved task interrupted without auto-resuming", async () => {
  const h = harness();
  await h.start();
  h.data.sessionRunId = null;
  h.restartWorker();
  const state = await h.runner.dispatch("GET_STATE");
  assert.equal(state.job.status, "interrupted");
  assert.equal(state.draft.input, h.data.draft.input);
  assert.equal(h.visits.length, 1);
  assert.equal(h.data.job.timer, null);
});

test("sleep does not trigger catch-up bursts and an early notification does not open a URL", async () => {
  const h = harness();
  await h.start();
  const timer = structuredClone(h.data.job.timer);
  await h.runner.dispatch("TIMER_DUE", { timer });
  assert.equal(h.visits.length, 1);
  await h.tick(100000, timer);
  assert.equal(h.visits.length, 2);
  assert.equal(h.data.job.timer.dueAt, h.clock + 1000);
  await h.runner.dispatch("TIMER_DUE", { timer });
  assert.equal(h.visits.length, 2);
});

test("an old run token cannot affect a newly started task", async () => {
  const h = harness();
  await h.start();
  const oldTimer = structuredClone(h.data.job.timer);
  await h.runner.dispatch("STOP_TASK");
  await h.start();
  await h.tick(0, oldTimer);
  assert.equal(h.visits.length, 2);
  assert.equal(h.data.job.items[0].status, "success");
  assert.equal(h.data.job.items[1].status, "pending");
});

test("same-document fragment navigation completes only for the requested URL and document", async () => {
  const h = harness();
  await h.start({
    input: "https://example.com/a#one\nhttps://example.com/a#two",
    config: waitConfig
  });
  await h.load("same-doc");
  await h.tick();
  await h.runner.dispatch("NAV_FRAGMENT", {
    frameId: 0, tabId: 100, documentId: "wrong", timeStamp: 50,
    url: "https://example.com/a#two"
  });
  assert.equal(h.data.job.items[1].status, "running");
  await h.runner.dispatch("NAV_FRAGMENT", {
    frameId: 0, tabId: 100, documentId: "same-doc", timeStamp: 50,
    url: "https://example.com/a#two"
  });
  assert.equal(h.data.job.status, "completed");
});

test("late events from a previous document cannot complete the next duplicate URL", async () => {
  const h = harness();
  await h.start({
    input: "https://example.com/\nhttps://example.com/",
    config: waitConfig
  });
  await h.load("first-doc");
  await h.tick();
  assert.equal(h.visits[1].reload, true);
  await h.before(null, 100);
  await h.runner.dispatch("NAV_COMMITTED", {
    frameId: 0, tabId: 100, documentId: "first-doc", timeStamp: 110,
    url: "https://example.com/"
  });
  await h.complete("first-doc", 120);
  assert.equal(h.data.job.items[1].status, "running");
  await h.commit("second-doc", null, 130);
  await h.complete("second-doc", 140);
  assert.equal(h.data.job.status, "completed");
});

test("an unavailable scheduler interrupts the task instead of running without a timer", async () => {
  const h = harness();
  h.failSchedule();
  await h.start();
  assert.equal(h.data.job.status, "interrupted");
  assert.equal(h.visits.length, 1);
  assert.equal(h.data.job.timer, null);
});

test("state returned to a popup is an immutable snapshot of the task", async () => {
  const h = harness();
  const state = await h.start();
  state.job.items[0].status = "failed";
  const fresh = await h.runner.dispatch("GET_STATE");
  assert.equal(fresh.job.items[0].status, "success");
});
