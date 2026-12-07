import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const artifactRoot = join(root, ".test-artifacts");
const profileRoot = join(artifactRoot, "profiles");
const extensionPath = join(root, "extension");
const smoke = process.argv.includes("--smoke");
const requested = process.argv.find((value) => value.startsWith("--browser="))?.split("=")[1];
const browsers = [
  { name: "chrome", executable: "C:/Program Files/Google/Chrome/Application/chrome.exe" },
  { name: "edge", executable: "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe" }
].filter((browser) => !requested || browser.name === requested);
await mkdir(profileRoot, { recursive: true });
const pause = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

class PipeCDP {
  constructor(child) {
    this.child = child;
    this.nextId = 0;
    this.pending = new Map();
    this.buffer = Buffer.alloc(0);
    this.events = [];
    child.stdio[4].on("data", (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      let end;
      while ((end = this.buffer.indexOf(0)) !== -1) {
        const packet = this.buffer.subarray(0, end).toString("utf8");
        this.buffer = this.buffer.subarray(end + 1);
        if (!packet) continue;
        const message = JSON.parse(packet);
        if (!message.id) {
          this.events.push(message);
          continue;
        }
        const command = this.pending.get(message.id);
        if (!command) continue;
        clearTimeout(command.timeout);
        this.pending.delete(message.id);
        if (message.error) command.reject(new Error(command.method + ": " + message.error.message));
        else command.resolve(message.result);
      }
    });
    child.once("exit", () => this.rejectPending(new Error("Browser process exited.")));
    child.once("error", (error) => this.rejectPending(error));
    child.stdio[3].on("error", (error) => this.rejectPending(error));
  }
  rejectPending(error) {
    for (const command of this.pending.values()) {
      clearTimeout(command.timeout);
      command.reject(error);
    }
    this.pending.clear();
  }
  send(method, params = {}, sessionId = undefined) {
    return new Promise((resolvePromise, reject) => {
      const id = ++this.nextId;
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("CDP timeout: " + method));
      }, 20000);
      this.pending.set(id, { method, timeout, resolve: resolvePromise, reject });
      this.child.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + "\0");
    });
  }
}

async function launch(browser, profile) {
  let stderr = "";
  const child = spawn(browser.executable, [
    "--headless=new",
    "--remote-debugging-pipe",
    "--enable-unsafe-extension-debugging",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--user-data-dir=" + profile,
    "about:blank"
  ], { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"], windowsHide: true });
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString()).slice(-6000); });
  const cdp = new PipeCDP(child);
  try {
    const version = await cdp.send("Browser.getVersion");
    const installed = await cdp.send("Extensions.loadUnpacked", { path: extensionPath });
    return { child, cdp, version: version.product, extensionId: installed.id, stderr: () => stderr };
  } catch (error) {
    child.kill();
    throw new Error(error.message + "\n" + stderr);
  }
}

async function closeBrowser(browser) {
  try { await browser.cdp.send("Browser.close"); } catch { /* Pipe can close before reply. */ }
  if (browser.child.exitCode === null) {
    await Promise.race([
      new Promise((resolvePromise) => browser.child.once("exit", resolvePromise)),
      pause(5000)
    ]);
  }
  if (browser.child.exitCode === null) browser.child.kill();
}

async function evaluate(browser, sessionId, expression) {
  const result = await browser.cdp.send("Runtime.evaluate", {
    expression, awaitPromise: true, returnByValue: true
  }, sessionId);
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ||
      result.exceptionDetails.text || "Evaluation failed.");
  }
  return result.result.value;
}

async function waitFor(callback, { timeout = 8000, interval = 40, description = "condition" } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    last = await callback();
    if (last) return last;
    await pause(interval);
  }
  throw new Error("Timed out waiting for " + description + ". Last value: " + JSON.stringify(last));
}

async function openPopupPage(browser) {
  const { targetId } = await browser.cdp.send("Target.createTarget", {
    url: "chrome-extension://" + browser.extensionId + "/popup.html"
  });
  const { sessionId } = await browser.cdp.send("Target.attachToTarget", { targetId, flatten: true });
  await browser.cdp.send("Runtime.enable", {}, sessionId);
  await browser.cdp.send("Page.enable", {}, sessionId);
  await browser.cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 440, height: 600, deviceScaleFactor: 1, mobile: false
  }, sessionId);
  await waitFor(() => evaluate(browser, sessionId,
    "document.readyState === 'complete' && Boolean(document.querySelector('#task-form'))"),
  { description: "extension popup UI" });
  // Let the popup's initial GET_STATE finish before changing the form.
  await evaluate(browser, sessionId,
    "chrome.runtime.sendMessage({target:'background',type:'GET_STATE'})");
  await pause(100);
  return { targetId, sessionId };
}

async function readState(browser, popup) {
  const response = await evaluate(browser, popup.sessionId,
    "chrome.runtime.sendMessage({target:'background',type:'GET_STATE'})");
  assert.equal(response.ok, true, response.error);
  return response.state;
}

async function startTask(browser, popup, input, config = {}) {
  const previous = await readState(browser, popup);
  const values = { mode: "new-tabs", intervalMs: 150, startTimerOnOpen: true, ...config };
  await evaluate(browser, popup.sessionId,
    "(async () => { const config = " + JSON.stringify(values) +
    "; document.querySelector('#url-input').value = " + JSON.stringify(input) +
    "; document.querySelector('#interval').value = config.intervalMs / 1000;" +
    "document.querySelectorAll('input[name=mode]').forEach(radio => radio.checked = radio.value === config.mode);" +
    "document.querySelector('#timer-on-open').checked = config.startTimerOnOpen;" +
    "document.querySelector('#url-input').dispatchEvent(new Event('input',{bubbles:true}));" +
    "await chrome.runtime.sendMessage({target:'background',type:'GET_STATE'});" +
    "document.querySelector('#task-form').requestSubmit(); return true; })()");
  return waitFor(async () => {
    const state = await readState(browser, popup);
    if (state.job?.id !== previous.job?.id && state.job) return state;
    const error = await evaluate(browser, popup.sessionId,
      "document.querySelector('#error-message').textContent");
    if (error) throw new Error(error);
    return false;
  }, { description: "new task" });
}

async function finished(browser, popup, timeout = 8000) {
  return waitFor(async () => {
    const state = await readState(browser, popup);
    return state.job?.status === "completed" && state;
  }, { timeout, description: "task completion" });
}

async function cleanTabs(browser, popup, state) {
  const ids = [...new Set(state.job.items.map((item) => item.tabId).filter(Number.isInteger))];
  await evaluate(browser, popup.sessionId,
    "Promise.all(" + JSON.stringify(ids) +
    ".map(id => chrome.tabs.remove(id).catch(() => {})))");
}

const hits = [];
const resourcesFinished = [];
const sockets = new Set();
const server = createServer((request, response) => {
  const url = new URL(request.url, "http://localhost");
  hits.push({ path: url.pathname, query: url.search, at: Date.now() });
  response.setHeader("Cache-Control", "no-store");
  if (url.pathname === "/redirect") {
    response.writeHead(302, { Location: "/fast" + url.search });
    response.end();
  } else if (url.pathname === "/resource") {
    const delay = Number(url.searchParams.get("delay"));
    setTimeout(() => {
      response.setHeader("Content-Type", "text/css; charset=utf-8");
      response.end("body { color: #253244; }");
      resourcesFinished.push({ query: url.search, at: Date.now() });
    }, delay).unref();
  } else if (url.pathname === "/hang-resource") {
    // The owning test closes the tab/socket after the 30-second load timeout.
  } else if (url.pathname === "/page" || url.pathname === "/hang") {
    const resource = url.pathname === "/hang" ? "/hang-resource" :
      "/resource?delay=" + (url.searchParams.get("delay") || "400") +
      "&case=" + (url.searchParams.get("case") || "");
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end('<!doctype html><html><head><title>Loading fixture</title><link rel="stylesheet" href="' + resource + '"></head><body>Loading fixture</body></html>');
  } else {
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end("<!doctype html><title>URL test fixture</title><p>Ready</p>");
  }
});
server.on("connection", (socket) => {
  sockets.add(socket);
  socket.on("close", () => sockets.delete(socket));
});
await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
const base = "http://127.0.0.1:" + server.address().port;
const reports = [];

async function runBrowser(definition) {
  hits.length = 0;
  resourcesFinished.length = 0;
  assert.ok(existsSync(definition.executable), definition.name + " is not installed.");
  const profile = await mkdtemp(join(profileRoot, definition.name + "-"));
  let browser;
  let popup;
  const checks = [];
  async function check(name, callback) {
    const startedAt = Date.now();
    await callback();
    checks.push({ name, passed: true, durationMs: Date.now() - startedAt });
    console.log("PASS " + definition.name + ": " + name);
  }
  try {
    browser = await launch(definition, profile);
    popup = await openPopupPage(browser);
    console.log("Loaded " + definition.name + " " + browser.version + " (" + browser.extensionId + ")");

    await check("seconds conversion, saved settings, clear input and timing labels", async () => {
      await evaluate(browser, popup.sessionId,
        "chrome.runtime.sendMessage({target:'background',type:'SAVE_DRAFT',input:'example.com'," +
        "config:{mode:'reuse-tab',intervalMs:15000,startTimerOnOpen:false}})");
      await browser.cdp.send("Target.closeTarget", { targetId: popup.targetId });
      popup = await openPopupPage(browser);
      assert.deepEqual(await evaluate(browser, popup.sessionId,
        "[document.querySelector('#interval').value,document.querySelector('#interval-unit').textContent," +
        "document.querySelector('#timing-help').textContent]"),
      ["15", "秒", "页面加载完成后倒计时，超时30秒"]);
      await evaluate(browser, popup.sessionId, "document.querySelector('#clear-input').click()");
      let state = await readState(browser, popup);
      assert.equal(state.draft.input, "");
      assert.equal(state.draft.config.intervalMs, 15000);
      assert.equal(state.draft.config.mode, "reuse-tab");
      assert.equal(await evaluate(browser, popup.sessionId,
        "document.querySelector('#clear-input').disabled"), true);
      await browser.cdp.send("Target.closeTarget", { targetId: popup.targetId });
      popup = await openPopupPage(browser);
      assert.equal(await evaluate(browser, popup.sessionId,
        "document.querySelector('#url-input').value"), "");
      await evaluate(browser, popup.sessionId,
        "document.querySelector('#interval').value='0.123';" +
        "document.querySelector('#interval').dispatchEvent(new Event('input',{bubbles:true}));" +
        "document.querySelector('#timer-on-open').click()");
      state = await readState(browser, popup);
      assert.equal(state.draft.config.intervalMs, 123);
      assert.equal(state.draft.config.startTimerOnOpen, true);
      assert.equal(await evaluate(browser, popup.sessionId,
        "document.querySelector('#timing-help').textContent"), "发起后就开始计时");
      for (const invalid of ["0", "0.0001", "2147483.648", ""]) {
        await evaluate(browser, popup.sessionId,
          "document.querySelector('#url-input').value='example.com';" +
          "document.querySelector('#interval').value=" + JSON.stringify(invalid) + ";" +
          "document.querySelector('#task-form').requestSubmit()");
        await waitFor(() => evaluate(browser, popup.sessionId,
          "document.querySelector('#error-message').textContent.includes('最多三位小数')"));
        assert.equal((await readState(browser, popup)).job, null);
      }
    });

    await check("new tabs, original window, no focus stealing, exact completion", async () => {
      const before = await evaluate(browser, popup.sessionId,
        "chrome.tabs.query({active:true,currentWindow:true}).then(tabs => tabs[0].id)");
      await startTask(browser, popup, [
        base + "/fast?case=new&seq=1", base + "/fast?case=new&seq=2", base + "/fast?case=new&seq=3"
      ].join("\n"));
      const state = await finished(browser, popup);
      assert.deepEqual(state.job.items.map((item) => item.completion), ["opened", "opened", "opened"]);
      assert.equal(new Set(state.job.items.map((item) => item.tabId)).size, 3);
      const tabs = await evaluate(browser, popup.sessionId, "chrome.tabs.query({currentWindow:true})");
      assert.equal(tabs.find((tab) => tab.active).id, before);
      for (const item of state.job.items) {
        assert.equal(tabs.find((tab) => tab.id === item.tabId).windowId, state.job.windowId);
      }
      await waitFor(() => hits.filter((hit) => hit.query.startsWith("?case=new")).length === 3);
      const visits = hits.filter((hit) => hit.query.startsWith("?case=new"));
      assert.deepEqual(visits.map((hit) => hit.query).sort(), [
        "?case=new&seq=1", "?case=new&seq=2", "?case=new&seq=3"
      ]);
      // Opening mode schedules browser API calls. Network requests can start
      // later or overlap because each background tab initializes independently.
      assert.ok(state.job.items[1].finishedAt - state.job.items[0].finishedAt >= 150);
      assert.ok(state.job.items[2].finishedAt - state.job.items[1].finishedAt >= 150);
      assert.equal((await evaluate(browser, popup.sessionId,
        "chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']})")).length, 0);
      await cleanTabs(browser, popup, state);
    });

    await check("reuse one dedicated tab, redirects, duplicate URLs and loaded progress", async () => {
      await startTask(browser, popup, [
        base + "/redirect?case=reuse", base + "/fast?case=reuse", base + "/fast?case=reuse"
      ].join("\n"), { mode: "reuse-tab", startTimerOnOpen: false });
      const state = await finished(browser, popup);
      assert.deepEqual(state.job.items.map((item) => item.completion), ["loaded", "loaded", "loaded"]);
      assert.equal(new Set(state.job.items.map((item) => item.tabId)).size, 1);
      await cleanTabs(browser, popup, state);
    });

    await check("next interval begins after the main document and resources load", async () => {
      await startTask(browser, popup, [
        base + "/page?delay=400&case=wait", base + "/fast?case=after-wait"
      ].join("\n"), { startTimerOnOpen: false, intervalMs: 200 });
      const state = await finished(browser, popup);
      const resource = resourcesFinished.find((item) => item.query.includes("case=wait"));
      const next = hits.find((hit) => hit.query === "?case=after-wait");
      assert.ok(resource && next, JSON.stringify({ items: state.job.items, recentHits: hits.slice(-10), resourcesFinished }));
      assert.ok(next.at - resource.at >= 190, "Post-load interval: " + JSON.stringify({
        delta: next.at - resource.at, config: state.job.config, items: state.job.items, resource, next
      }));
      assert.equal(state.job.items[0].completion, "loaded");
      await cleanTabs(browser, popup, state);
    });

    await check("invalid URL and network failure are red and valid rows continue", async () => {
      await startTask(browser, popup, [
        "javascript:alert(1)", "http://127.0.0.1:9/failure", base + "/fast?case=after-error"
      ].join("\n"), { startTimerOnOpen: false });
      const state = await finished(browser, popup);
      assert.deepEqual(state.job.items.map((item) => item.status), ["failed", "failed", "success"]);
      assert.match(state.job.items[1].error, /加载失败/);
      assert.equal(await evaluate(browser, popup.sessionId,
        "document.querySelector('#progress-percent').textContent"), "100%");
      await cleanTabs(browser, popup, state);
    });

    await check("closing a loading reuse tab marks failure and recreates the target", async () => {
      const state = await startTask(browser, popup, [
        base + "/hang?case=close", base + "/fast?case=recreated"
      ].join("\n"), { mode: "reuse-tab", startTimerOnOpen: false });
      const firstId = state.job.activeTabId;
      await evaluate(browser, popup.sessionId, "chrome.tabs.remove(" + firstId + ")");
      const result = await finished(browser, popup);
      assert.equal(result.job.items[0].status, "failed");
      assert.notEqual(result.job.items[1].tabId, firstId);
      assert.equal(result.job.items[1].status, "success");
      await cleanTabs(browser, popup, result);
    });

    await check("popup form locks during a task; Stop rejects late timer notifications", async () => {
      await startTask(browser, popup, [
        base + "/fast?case=stop1", base + "/fast?case=stop2"
      ].join("\n"), { intervalMs: 650 });
      assert.equal(await evaluate(browser, popup.sessionId,
        "document.querySelector('#url-input').disabled && document.querySelector('#clear-input').disabled && !document.querySelector('#stop').disabled"), true);
      await evaluate(browser, popup.sessionId, "document.querySelector('#stop').click()");
      const stopped = await waitFor(async () => {
        const state = await readState(browser, popup);
        return state.job.status === "stopped" && state;
      });
      await pause(850);
      assert.equal((await readState(browser, popup)).job.items[1].status, "pending");
      assert.equal(hits.some((hit) => hit.query === "?case=stop2"), false);
      await cleanTabs(browser, popup, stopped);
    });

    await check("four row colors and popup layout render without clipping", async () => {
      await startTask(browser, popup, [
        base + "/fast?case=visual1",
        base + "/page?delay=1400&case=visual2",
        base + "/fast?case=visual3", "javascript:invalid"
      ].join("\n"), { startTimerOnOpen: false, intervalMs: 150 });
      await waitFor(async () => {
        const state = await readState(browser, popup);
        return state.job.currentIndex === 1 && state.job.phase === "loading";
      }, { description: "all four status colors" });
      const layout = await evaluate(browser, popup.sessionId,
        "({width:document.body.scrollWidth,height:document.body.scrollHeight," +
        "mainOverflow:document.querySelector('main').scrollHeight-document.querySelector('main').clientHeight," +
        "states:[...document.querySelectorAll('.queue-row')].map(row=>row.className)})");
      assert.equal(layout.width, 440);
      assert.equal(layout.height, 600);
      assert.equal(layout.mainOverflow, 0, "Popup controls should fit without an outer scrollbar.");
      assert.deepEqual(layout.states, [
        "queue-row success", "queue-row running", "queue-row pending", "queue-row failed"
      ]);
      const screenshot = await browser.cdp.send("Page.captureScreenshot", {
        format: "png", captureBeyondViewport: false
      }, popup.sessionId);
      await writeFile(join(artifactRoot, definition.name + "-popup.png"), Buffer.from(screenshot.data, "base64"));
      await cleanTabs(browser, popup, await finished(browser, popup));
    });

    if (!smoke) {
      await check("closing the popup and a >30s worker idle period do not stop the queue", async () => {
        const state = await startTask(browser, popup, [
          base + "/fast?case=idle1", base + "/fast?case=idle2"
        ].join("\n"), { intervalMs: 34000 });
        await browser.cdp.send("Target.closeTarget", { targetId: popup.targetId });
        popup = null;
        await pause(31500);
        const targets = await browser.cdp.send("Target.getTargets");
        const liveWorker = targets.targetInfos.some((target) =>
          target.type === "service_worker" && target.url.includes(browser.extensionId));
        assert.equal(liveWorker, false, "Worker did not actually go idle during the test.");
        await waitFor(() => hits.some((hit) => hit.query === "?case=idle2"),
          { timeout: 8000, description: "timer waking an inactive service worker" });
        popup = await openPopupPage(browser);
        const result = await finished(browser, popup);
        assert.equal(result.job.id, state.job.id);
        assert.equal(result.job.items.length, 2);
        assert.equal(result.job.items.filter((item) => item.status === "success").length, 2);
        await cleanTabs(browser, popup, result);
      });

      await check("30-second loading timeout marks red, then continues and stops", async () => {
        const began = Date.now();
        await startTask(browser, popup, [
          base + "/hang?case=timeout", base + "/fast?case=after-timeout"
        ].join("\n"), { mode: "reuse-tab", startTimerOnOpen: false });
        const result = await finished(browser, popup, 35000);
        assert.equal(result.job.items[0].status, "failed");
        assert.match(result.job.items[0].error, /超时/);
        assert.equal(result.job.items[1].status, "success");
        assert.ok(Date.now() - began >= 30000);
        await cleanTabs(browser, popup, result);
      });

      await check("browser restart preserves settings and interrupts without resuming", async () => {
        const state = await startTask(browser, popup, [
          base + "/fast?case=restart1", base + "/fast?case=restart2"
        ].join("\n"), { intervalMs: 60000 });
        await closeBrowser(browser);
        browser = await launch(definition, profile);
        popup = await openPopupPage(browser);
        const restarted = await readState(browser, popup);
        assert.equal(restarted.job.id, state.job.id);
        assert.equal(restarted.job.status, "interrupted");
        assert.equal(restarted.draft.config.intervalMs, 60000);
        assert.equal(restarted.job.items[1].status, "pending");
        assert.equal(hits.some((hit) => hit.query === "?case=restart2"), false);
      });
    }

    const exceptions = browser.cdp.events.filter((event) =>
      event.method === "Runtime.exceptionThrown").map((event) => event.params.exceptionDetails);
    assert.deepEqual(exceptions, [], "Uncaught exceptions in extension UI.");
    reports.push({ browser: definition.name, version: browser.version, mode: smoke ? "smoke" : "full", checks });
  } catch (error) {
    reports.push({ browser: definition.name, mode: smoke ? "smoke" : "full", checks,
      error: error.stack, stderr: browser?.stderr() });
    throw error;
  } finally {
    if (browser) await closeBrowser(browser);
    // Delete only a verified, task-created profile within this workspace.
    const safeRoot = resolve(profileRoot) + sep;
    assert.ok(resolve(profile).startsWith(safeRoot));
    await rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 500 }).catch(() => {});
    await writeFile(join(artifactRoot, "browser-results.json"),
      JSON.stringify({ testedAt: new Date().toISOString(), reports }, null, 2));
    await writeFile(join(artifactRoot, "browser-results-" + definition.name + (smoke ? "-smoke" : "") + ".json"),
      JSON.stringify({ testedAt: new Date().toISOString(), report: reports.at(-1) }, null, 2));
  }
}

try {
  for (const browser of browsers) await runBrowser(browser);
  console.log("Browser integration checks passed: " + reports.reduce((sum, report) => sum + report.checks.length, 0));
} finally {
  for (const socket of sockets) socket.destroy();
  await new Promise((resolvePromise) => server.close(resolvePromise));
}
