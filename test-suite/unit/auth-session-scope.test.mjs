// /chrome authorize grants belong to one session: they survive /reload (same session id) and are
// shared with subagents while the authorized session runs, but never carry into /new, /resume, or
// /fork, which start only after the previous session shut down.
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";

const source = fs.readFileSync(new URL("../../extensions/chrome-profile-bridge/index.ts", import.meta.url), "utf8");
function section(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Missing source section: ${start}`);
  return source.slice(from, to);
}
const keys = section('const PI_CHROME_AUTH_KEY =', "const DEFAULT_HOST =");
const auth = section("let chromeAuthorizedUntil:", "let chromeToolsRegistered =");
const shutdown = section('pi.on("session_shutdown",', 'pi.on("before_agent_start",');
const line = (re) => { const m = source.match(re); assert.ok(m, `Missing source line: ${re}`); return m[0]; };
const restoreBackground = line(/backgroundEnabled = \(authSessionId && globalState\[PI_CHROME_BACKGROUND_KEY\][^\n]*/);
const persistBackground = line(/if \(authSessionId\) \(globalState\[PI_CHROME_BACKGROUND_KEY\][^\n]*/);
const now = 1_000_000;

// One extension instance (one module evaluation) running against the shared globalState.
function instance(globalState) {
  let onShutdown;
  const context = {
    globalState, Date: { now: () => now },
    clearAuthExpiryTimer() {}, clearCountdownInterval() {},
    cleanupAutomationTargetBestEffort: async () => {},
    bridge: { stop() {} }, PI_CHROME_GLOBAL_KEY: "loaded", instanceToken: Symbol(),
    pi: { on(name, handler) { assert.equal(name, "session_shutdown"); onShutdown = handler; } },
  };
  vm.runInNewContext(
    stripTypeScriptTypes(`${keys}\nlet backgroundEnabled = true;\n${auth}\n${shutdown}\nthis.api = {
      start: (id) => { restoreAuth(id); ${restoreBackground} },
      setBackground: (on) => { backgroundEnabled = on; ${persistBackground} },
      background: () => backgroundEnabled,
      authorize: (until) => { chromeAuthorizedUntil = until; persistAuth(); },
      revoke: () => { chromeAuthorizedUntil = undefined; persistAuth(); },
      until: () => chromeAuthorizedUntil,
    };`),
    context,
  );
  return { ...context.api, shutdown: (reason) => onShutdown({ reason }) };
}

test("a grant survives /reload of the same session", async () => {
  const g = {};
  const a = instance(g);
  a.start("s1");
  a.authorize("indefinite");
  await a.shutdown("reload");
  const b = instance(g);
  b.start("s1");
  assert.equal(b.until(), "indefinite");
});

for (const reason of ["new", "resume", "fork", "quit"]) {
  test(`a grant does not carry over on ${reason}`, async () => {
    const g = {};
    const a = instance(g);
    a.start("s1");
    a.authorize(now + 60_000);
    await a.shutdown(reason);
    const b = instance(g);
    b.start("s2");
    assert.equal(b.until(), undefined);
    // Coming back to the original session later also starts locked.
    const c = instance(g);
    c.start("s1");
    assert.equal(c.until(), undefined);
  });
}

test("a subagent inherits a running parent's grant without keeping it past the parent", async () => {
  const g = {};
  const parent = instance(g);
  parent.start("parent");
  parent.authorize(now + 60_000);
  const sub = instance(g);
  sub.start("child");
  assert.equal(sub.until(), now + 60_000);
  assert.equal(g.__piChromeProfileBridgeAuthBySession__.child, undefined);
  // The subagent ending must not drop the parent's grant.
  await sub.shutdown("quit");
  const reloaded = instance(g);
  reloaded.start("parent");
  assert.equal(reloaded.until(), now + 60_000);
  // Once the parent leaves, nothing is left to inherit.
  await reloaded.shutdown("new");
  const next = instance(g);
  next.start("later");
  assert.equal(next.until(), undefined);
});

test("a subagent prefers an indefinite grant and ignores expired ones", () => {
  const g = { __piChromeProfileBridgeAuthBySession__: { old: now - 1, timed: now + 5, forever: "indefinite" } };
  const sub = instance(g);
  sub.start("child");
  assert.equal(sub.until(), "indefinite");
  assert.equal(g.__piChromeProfileBridgeAuthBySession__.old, undefined);
});

test("expired grants are dropped and revoke clears only this session", () => {
  const g = {};
  const a = instance(g);
  a.start("s1");
  a.authorize(now - 1);
  const b = instance(g);
  b.start("s1");
  assert.equal(b.until(), undefined);
  assert.equal(g.__piChromeProfileBridgeAuthBySession__.s1, undefined);

  const other = instance(g);
  other.start("s2");
  other.authorize("indefinite");
  b.authorize("indefinite");
  b.revoke();
  assert.deepEqual({ ...g.__piChromeProfileBridgeAuthBySession__ }, { s2: "indefinite" });
});

test("/chrome background off survives /reload of the same session", async () => {
  const g = {};
  const a = instance(g);
  a.start("s1");
  assert.equal(a.background(), true, "default is on");
  a.setBackground(false);
  await a.shutdown("reload");
  const b = instance(g);
  b.start("s1");
  assert.equal(b.background(), false);
  b.setBackground(true);
  await b.shutdown("reload");
  const c = instance(g);
  c.start("s1");
  assert.equal(c.background(), true, "turning it back on also survives");
});

for (const reason of ["new", "resume", "fork", "quit"]) {
  test(`background mode resets to on after ${reason}, and other sessions keep the default`, async () => {
    const g = {};
    const a = instance(g);
    a.start("s1");
    a.setBackground(false);
    const sub = instance(g);
    sub.start("child");
    assert.equal(sub.background(), true, "a concurrent subagent does not inherit background off");
    await a.shutdown(reason);
    const b = instance(g);
    b.start("s1");
    assert.equal(b.background(), true);
    assert.equal(g.__piChromeBackgroundBySession__.s1, undefined);
  });
}

test("the legacy single-slot grant from older releases is discarded", () => {
  const g = { __piChromeProfileBridgeAuth__: { until: "indefinite" } };
  const a = instance(g);
  a.start("s1");
  assert.equal(a.until(), undefined);
  assert.equal(g.__piChromeProfileBridgeAuth__, undefined);
});
