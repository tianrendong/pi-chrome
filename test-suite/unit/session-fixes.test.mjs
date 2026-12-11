// Fixes found by reviewing real Pi sessions: empty targetId -> tab 0, 25s cap on waitFor/navigate,
// network/console output cut into invalid JSON, slim network lists, fast chrome_fill, awaitPromise,
// and bridge timeouts that counted time queued behind other commands.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import vm from "node:vm";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";

const workerSource = fs.readFileSync(new URL("../../extensions/chrome-profile-bridge/browser-extension/service_worker.js", import.meta.url), "utf8");
const indexSource = fs.readFileSync(new URL("../../extensions/chrome-profile-bridge/index.ts", import.meta.url), "utf8");
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

function section(start, end) {
  const from = indexSource.indexOf(start);
  const to = indexSource.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Missing source section: ${start}`);
  return indexSource.slice(from, to);
}

// ---- Pi-side output fitting ----
const fit = vm.runInNewContext(
  `${stripTypeScriptTypes(section("function truncateText", "\nfunction safeJson"))}; ({ fitJson, fitJsonString })`,
  { MAX_TEXT_CHARS: 30_000 },
);

test("oversized network lists stay valid JSON, keep the newest requests, and say what was cut", () => {
  const requests = Array.from({ length: 400 }, (_, i) => ({ id: `req-${i}`, method: "GET", url: `https://x.test/api/${i}?q=${"z".repeat(80)}`, status: 200 }));
  const text = fit.fitJson({ requests, count: requests.length, note: "n" });
  assert.ok(text.length <= 30_000);
  const parsed = JSON.parse(text);
  assert.ok(parsed._truncated.omittedOldestItems > 0);
  assert.equal(parsed.requests.at(-1).id, "req-399", "newest request kept");
  assert.equal(parsed.requests.length + parsed._truncated.omittedOldestItems, 400);
});

test("a large response body is shortened in place and flagged, leaving the entry parseable", () => {
  const entry = { id: "req-1", url: "https://x.test/graphql", responseBody: JSON.stringify({ data: "y".repeat(120_000) }), responseBodyTruncated: false };
  const parsed = JSON.parse(fit.fitJson(entry));
  assert.equal(parsed.responseBodyTruncated, true);
  assert.match(parsed.responseBody, /truncated \d+ chars\]$/);
  assert.equal(parsed._truncated.shortenedStrings, 1);
  assert.equal(parsed.url, entry.url);
});

test("small results are unchanged (pretty), and JSON strings from chrome_evaluate stay parseable", () => {
  assert.equal(fit.fitJson({ a: 1 }), JSON.stringify({ a: 1 }, null, 2));
  assert.equal(fit.fitJsonString("plain"), "plain");
  const big = JSON.stringify(Array.from({ length: 3000 }, (_, i) => ({ i, text: "tweet text ".repeat(3) })));
  const out = fit.fitJsonString(big);
  assert.ok(out.length <= 30_000);
  assert.ok(Array.isArray(JSON.parse(out)));
  assert.match(fit.fitJsonString("x".repeat(40_000)), /\[truncated 10000 characters\]$/);
});

// ---- worker ----
function loadWorker({ tabs = [{ id: 5, windowId: 1, url: "https://fixture.test/" }] } = {}) {
  const listener = { addListener() {}, removeListener() {} };
  const calls = [];
  const chrome = {
    runtime: { id: "test", getManifest: () => ({ version: "0.0.0" }), onInstalled: listener, onStartup: listener },
    alarms: { create() {}, onAlarm: listener }, action: { onClicked: listener }, webNavigation: { onCommitted: listener },
    debugger: { onDetach: listener, onEvent: listener, getTargets: (cb) => cb([]) },
    storage: { session: { get: async () => ({}), set: async () => {} } },
    scripting: { executeScript: async () => [{ result: false }] },
    tabs: {
      get: async (id) => clone(tabs.find((t) => t.id === id)) ?? Promise.reject(new Error(`No tab with id: ${id}`)),
      query: async () => clone(tabs),
    },
    windows: { get: async () => ({ id: 1, state: "normal" }) },
  };
  const w = { chrome, console, setTimeout, clearTimeout, setInterval: () => 0, navigator: { userAgent: "unit-test" }, fetch: async () => { throw new Error("offline"); } };
  w.self = w;
  vm.runInNewContext(workerSource, w);
  w.sleep = async () => {};
  return { w, chrome, calls };
}

test("an empty targetId means 'omitted' and uses the session automation tab, not tab 0", async () => {
  const { w } = loadWorker();
  let created = 0;
  w.getOrCreateAutomationTarget = async () => { created++; return { id: 5, windowId: 1, url: "https://fixture.test/" }; };
  for (const targetId of ["", "  ", null]) {
    const tab = await w.getTabByParams({ targetId });
    assert.equal(tab.id, 5);
  }
  assert.equal(created, 3);
  await assert.rejects(w.getTabByParams({ targetId: "0" }), /No Chrome tab with id 0/, "an explicit id is still honored");
});

test("network list returns summaries only and supports filter/method/limit", () => {
  const { w } = loadWorker();
  const network = [
    { id: "req-1", method: "GET", url: "https://x.test/a", pageUrl: "https://x.test/", responseHeaders: [["a", "b"]], responseBody: "{}" },
    { id: "req-2", method: "POST", url: "https://x.test/graphql/User", pageUrl: "https://x.test/", responseHeadersText: "h: v", responseBody: "{}" },
    { id: "req-3", method: "GET", url: "https://x.test/graphql/Tweets", pageUrl: "https://x.test/", responseHeadersText: "h: v" },
  ];
  const pageCtx = { location: { href: "https://x.test/" } };
  const run = (...args) => vm.runInNewContext(
    `installPiChromeInstrumentation = () => {}; getPiChromeState = () => state; (${w.listNetworkRequests.toString()})(...args)`,
    { ...pageCtx, state: { network: clone(network) }, args },
  );
  const all = run(false, false, {});
  assert.equal(all.count, 3);
  for (const r of all.requests) {
    assert.equal(r.responseHeaders, undefined);
    assert.equal(r.responseHeadersText, undefined);
    assert.equal(r.responseBody, undefined);
  }
  assert.equal(all.requests[0].hasResponseBody, true);
  assert.equal(all.requests[2].hasResponseBody, false);
  assert.deepEqual(run(false, false, { filter: "GRAPHQL" }).requests.map((r) => r.id), ["req-2", "req-3"]);
  assert.deepEqual(run(false, false, { method: "post" }).requests.map((r) => r.id), ["req-2"]);
  const limited = run(false, false, { limit: 1 });
  assert.deepEqual(limited.requests.map((r) => r.id), ["req-3"]);
  assert.equal(limited.matched, 3);
  assert.equal(run(false, false).count, 3, "older Pi without options still works");
});

test("chrome_fill types inputs with one native insertText; chrome_type keeps key events", async () => {
  const { w } = loadWorker();
  const sent = [];
  w.getTabByParams = async () => ({ id: 5, windowId: 1 });
  w.bringToFront = async () => {};
  w.attachDebugger = async () => {};
  w.assertTabVisibleForInput = async () => {};
  w.cdpMoveTo = async () => {};
  w.resolveTargetInTab = async () => ({ found: true, x: 1, y: 1, rect: { left: 0, top: 0, width: 10, height: 10 }, tag: "INPUT" });
  w.contentEditableInTab = async () => false;
  w.readInputStateInTab = async () => null;
  w.cdp = async (_tab, method, params) => { sent.push({ method, params: clone(params) }); return {}; };
  const text = "EXAMPLE_DEPLOY_TARGET=services/example-queue-worker-v2-ingest-01";
  const result = await w.chromeInputFill({ uid: "el-1", text, domFallback: false });
  assert.equal(result.typing, "insertText");
  assert.deepEqual(sent.filter((c) => c.method === "Input.insertText").map((c) => c.params.text), [text]);
  assert.equal(sent.filter((c) => c.method === "Input.dispatchKeyEvent" && c.params.text).length, 0);

  sent.length = 0;
  const perChar = await w.chromeInputFill({ uid: "el-1", text: "ab", perCharacter: true, domFallback: false });
  assert.equal(perChar.typing, "keys");
  assert.equal(sent.filter((c) => c.method === "Input.insertText").length, 0);
});

test("awaitPromise:false starts the script without awaiting it", async () => {
  const { w } = loadWorker();
  const evaluated = [];
  w.getTabByParams = async () => ({ id: 5, windowId: 1 });
  w.bringToFront = async () => {};
  w.cdpEval = async (_tab, expression) => { evaluated.push(expression); return { result: { type: "string", value: "[Promise started; not awaited]" } }; };
  const value = await w.evaluateInTab({ expression: "fetch('/slow')", awaitPromise: false });
  assert.equal(value, "[Promise started; not awaited]");
  assert.ok(evaluated[0].includes("const __v = (fetch('/slow'));"), "expression result is not awaited");
  assert.ok(evaluated[0].startsWith("(() => {"));
  evaluated.length = 0;
  await w.evaluateInTab({ expression: "1+1" });
  assert.ok(evaluated[0].startsWith("(async"), "default still awaits");
});

test("trusted chrome_scroll tops up what Chrome's wheel handling did not apply, with a bounded event count", async () => {
  const { w } = loadWorker();
  let y = 0;
  const wheels = [];
  const wheelPoints = [];
  w.getTabByParams = async () => ({ id: 5, windowId: 1 });
  w.bringToFront = async () => {};
  w.attachDebugger = async () => {};
  w.assertTabVisibleForInput = async () => {};
  w.cdp = async (_tab, method, params) => { if (method === "Input.dispatchMouseEvent") { wheels.push(params.deltaY); wheelPoints.push({ x: params.x, y: params.y }); y += params.deltaY * 0.25; } return {}; };
  w.scrollInTab = async (_tab, _params, dy, _dx, opts = {}) => { const before = { x: 0, y }; if (opts.apply !== false) y += dy; return { container: "document", before, after: { x: 0, y }, point: { x: 840, y: 500 } }; };
  const result = await w.chromeInputScroll({ deltaY: 2000, domFallback: false });
  assert.equal(wheelPoints[0].x, 840, "wheel dispatched at the page-suggested plain-content point");
  assert.ok(wheels.length <= 34, `bounded wheel events (${wheels.length})`);
  assert.ok(Math.abs(wheels.reduce((a, b) => a + b, 0) - 2000) < 0.01, "wheel deltas still sum to the request");
  assert.equal(Math.round(result.wheelMoved.y), 500);
  assert.equal(Math.round(result.corrected.y), 1500);
  assert.equal(Math.round(result.position.y), 2000);
});

// ---- bridge queue: deadlines start when the extension picks a command up ----
const bridgeSource = stripTypeScriptTypes(section("function readRequestBody", "\nconst tabActionValues")
  .replace(/constructor\(\s*private readonly host: string,\s*private readonly port: number,\s*\) \{\}/, "host; port; constructor(host, port) { this.host = host; this.port = port; }"));
function loadBridge() {
  const sandbox = {
    console, URL, setTimeout, clearTimeout, Buffer, AbortController, fetch,
    createServer: http.createServer, DEFAULT_TIMEOUT_MS: 30_000, QUEUE_WAIT_MAX_MS: 2_000,
    readPiChromeVersion: () => "0.0.0", PI_CHROME_VERSION: "0.0.0",
  };
  return vm.runInNewContext(`${bridgeSource}; ChromeProfileBridge`, sandbox);
}

async function next(port) {
  const res = await fetch(`http://127.0.0.1:${port}/next?name=test`);
  return res.json();
}
async function post(port, body) {
  await fetch(`http://127.0.0.1:${port}/result`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

test("a command queued behind a slow one is not timed out while it waits", async () => {
  const Bridge = loadBridge();
  const port = 18_000 + Math.floor(Math.random() * 1000);
  const bridge = new Bridge("127.0.0.1", port);
  await bridge.start();
  try {
    const first = bridge.send("page.fill", { n: 1 }, 300);
    const second = bridge.send("page.fill", { n: 2 }, 300);
    const c1 = (await next(port)).command;
    assert.equal(c1.params.n, 1);
    // The extension spends 250ms on the first command; the second has been queued > its 300ms
    // budget by the time it is delivered only if queue time counted.
    await new Promise((r) => setTimeout(r, 250));
    await post(port, { id: c1.id, ok: true, result: "one" });
    assert.equal(await first, "one");
    await new Promise((r) => setTimeout(r, 100));
    const c2 = (await next(port)).command;
    assert.equal(c2.params.n, 2, "second command still delivered after waiting 350ms in the queue");
    await new Promise((r) => setTimeout(r, 200));
    await post(port, { id: c2.id, ok: true, result: "two" });
    assert.equal(await second, "two");
  } finally {
    await bridge.stop?.();
  }
});

test("a queued command still fails fast when nothing is in flight (extension not polling)", async () => {
  const Bridge = loadBridge();
  const port = 19_000 + Math.floor(Math.random() * 1000);
  const bridge = new Bridge("127.0.0.1", port);
  await bridge.start();
  try {
    const started = Date.now();
    await assert.rejects(bridge.send("page.fill", {}, 150), /not polling/);
    assert.ok(Date.now() - started < 1_000);
  } finally {
    await bridge.stop?.();
  }
});

test("after stop() (/reload), a keep-alive poller reaches the new bridge instance instead of the stopped one", async () => {
  const Bridge = loadBridge();
  const port = 20_000 + Math.floor(Math.random() * 1000);
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const poll = () => new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: "/next?name=ext", agent }, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("end", () => resolve(JSON.parse(body)));
    }).on("error", reject);
  });
  const old = new Bridge("127.0.0.1", port);
  await old.start();
  // Warm the keep-alive socket with one delivered command, then leave a long-poll in flight (the
  // extension always has one) while the bridge stops, as on /reload.
  const first = old.send("tab.version", {}, 2_000);
  const c1 = (await poll()).command;
  await post(port, { id: c1.id, ok: true, result: 1 });
  await first;
  const inFlight = poll();
  await new Promise((r) => setTimeout(r, 50));
  old.stop();
  const fresh = new Bridge("127.0.0.1", port);
  await fresh.start();
  await inFlight.catch(() => undefined);
  try {
    const pending = fresh.send("tab.version", {}, 2_000);
    const c2 = (await poll()).command;
    assert.ok(c2, "the poller got the new instance's command over a fresh connection");
    await post(port, { id: c2.id, ok: true, result: 2 });
    assert.equal(await pending, 2);
  } finally {
    fresh.stop();
    agent.destroy();
  }
});
