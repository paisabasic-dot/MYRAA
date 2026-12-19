import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { RoamiesDesktop } from "../native/roamiesDesktop";
import { windowsHands, type HandsRequest } from "../native/roamiesHands";
import { CancellationScope } from "../agent/cancellation";
import { PerceptionEngine, type AgentCall } from "../agent/perception/engine";
import { MyraaRuntime } from "../runtime/myraaRuntime";
import { YouTubePlayback } from "../agent/actions/youtube";
import { categorize } from "../agent/actions/executor";

const win = { hwnd: 107, pid: 30142, title: "Demo", process: "demo.exe", visible: true, className: "Test",
  rect: { left: 0, top: 0, right: 600, bottom: 400 }, minimized: false };
const bounds = [20, 50, 120, 80];
const snapshot = { ok: true, items: [
  { id: 1, role: "text field", label: "Note", focused: true, bounds, unique: true },
  { id: 2, role: "button", label: "Check note", bounds, unique: true },
  { id: 3, role: "checkbox", label: "Flag", bounds, unique: true },
  { id: 4, role: "password field", label: "secret", value: "secret value", bounds, unique: true },
  { id: 2, role: "button", label: "untrusted ref", bounds, unique: true },
  { id: 5, role: "button", label: "hidden", bounds: [1,2,1,2], unique: true },
], texts: ["Sample read-only text"] };

function fixture() {
  const commands: HandsRequest[] = [];
  const fallback: string[] = [];
  const env = { live: win, front: win, windows: [win], fail: "", empty: false };
  const desktop = new RoamiesDesktop(async (req, signal) => {
    commands.push(req);
    signal.throwIfAborted();
    if (req.op === "snapshot") return env.empty ? { ok: false, error: env.fail } : snapshot;
    if (env.fail) return { ok: false, error: env.fail };
    if (req.op === "focus_window") env.front = env.live;
    return { ok: true, verified: req.op === "control" && req.action === "set_value" };
  }, { get: () => env.live, foreground: () => env.front, list: () => env.windows });
  const callAgent: AgentCall = async (tool) => {
    fallback.push(tool);
    if (tool === "observeDesktopState") return { ok: true, result: { observation: {
      active_window: win, visible_windows: [{ ...win, bounds: win.rect }] } } };
    if (tool === "inspectUi") return { ok: true, result: { snapshot_id: "python", window: win, elements: [
      { id: "e1", role: "button", name: "Original control", rect: win.rect, enabled: true },
    ] } };
    return { ok: false, error: "unavailable" };
  };
  const runtime = new MyraaRuntime({ roamiesDesktop: desktop, callAgent,
    dataDir: mkdtempSync(path.join(os.tmpdir(), "myraa-roamies-test-")),
    getSecret: () => undefined, setSecret: () => {}, remember: async () => {}, recall: async () => [] });
  return { commands, fallback, env, desktop, runtime };
}

test("Roamies accepts only observed controls on the selected HWND and verifies replacement text", async () => {
  const { runtime, commands, fallback } = fixture();
  const state = await runtime.perception.observe();
  assert.deepEqual(state.elements.map(e => e.id), ["e1", "e2", "e3"]);
  assert.equal(state.elements[0].role, "edit");
  assert.deepEqual(state.elements[1].rect, { left: 20, top: 50, right: 120, bottom: 80 });
  assert.match(PerceptionEngine.format(state), /Sample read-only/);
  assert.doesNotMatch(PerceptionEngine.format(state), /secret|untrusted ref|hidden/);
  assert.equal(commands[0].window, 107);
  assert.ok(!fallback.includes("inspectUi"));
  const ctx = { taskId: "native", goal: "check note", state, scope: new CancellationScope("desktop") };
  const run = (tool: string, args: Record<string, unknown>) => runtime.executor.execute({ tool, args }, ctx);
  assert.equal((await run("ui.click", { element: "e4" })).category, "ELEMENT_NOT_FOUND");
  assert.equal((await run("ui.click", { element: "e2" })).ok, true);
  assert.deepEqual(commands.at(-1), { window: win.hwnd, pid: win.pid, op: "control", action: "click", confirmed: false,
    control: { id: 2, label: "Check note", role: "button", bounds, unique: true } });
  const text = "special & private 字";
  assert.equal((await run("ui.type", { element: "e1", text, replace: true })).verification?.passed, true);
  const last = commands.at(-1);
  assert.ok(last?.op === "control" && last.text === text && !last.submit);
  assert.equal((await run("ui.toggle", { element: "e3" })).ok, true);
  assert.deepEqual(commands.map(c => c.op === "control" ? c.action : c.op), ["snapshot", "click", "set_value", "toggle"]);
  assert.equal(fallback.includes("uiAction"), false);
  runtime.shutdown();
});

test("native controls support selection, expansion, typed input and one scoped Enter", async () => {
  const { runtime, commands, fallback, desktop } = fixture();
  const state = await runtime.perception.observe();
  const scope = new CancellationScope("input");
  const control = state.elements[0];
  for (const op of ["select", "expand", "collapse", "right_click", "double_click", "focus"]) {
    await desktop.act(win, control, op, scope.signal);
  }
  await desktop.act(win, control, "scroll", scope.signal, -3);
  await assert.rejects(desktop.act(win, control, "scroll", scope.signal, 16), /Invalid scroll/);
  await assert.rejects(desktop.act(win, control, "type", scope.signal, "first\nsecond"), /single line/);
  await assert.rejects(desktop.act(win, control, "raw", scope.signal), /Unsupported/);
  await desktop.act(win, control, "type", scope.signal, "motu patlu", undefined, false, true);
  const last = commands.at(-1);
  assert.ok(last?.op === "control" && last.submit === true && last.text === "motu patlu");
  assert.equal(commands.length, 9);
  assert.equal(fallback.includes("pressKey"), false);
  runtime.shutdown();
});

test("blocked input, cancelled input and revoked screen access do not reach Roamies", async () => {
  const { runtime, commands, desktop } = fixture();
  const scope = new CancellationScope("blocked");
  const state = await runtime.perception.observe();
  const ctx = { taskId: "block", goal: "check note", state, scope };
  const click = () => runtime.executor.execute({ tool: "ui.click", args: { element: "e2" } }, ctx);
  await runtime.permissions.setDecision("CONTROL_INPUT", "deny");
  assert.equal((await click()).category, "PERMISSION_DENIED");
  await runtime.permissions.setDecision("CONTROL_INPUT", "allow");
  await runtime.permissions.setDecision("SCREEN_CAPTURE", "deny");
  assert.equal((await click()).category, "PERMISSION_DENIED");
  await assert.rejects(runtime.perception.observe(), /permission/);
  scope.cancel("stop");
  await assert.rejects(desktop.act(win, state.elements[1], "click", scope.signal));
  assert.deepEqual(commands.map(c => c.op), ["snapshot"]);
  runtime.shutdown();
});

test("read failures fall back safely, stale or uncertain actions never double dispatch", async () => {
  const { runtime, commands, env, fallback, desktop } = fixture();
  const state = await runtime.perception.observe();
  const scope = new CancellationScope("stale");
  const click = () => runtime.executor.execute({ tool: "ui.click", args: { element: "e2" } },
    { taskId: "stale", goal: "check note", state, scope });
  env.fail = "PAGE_CHANGED: window changed";
  assert.equal((await click()).category, "PAGE_CHANGED");
  env.fail = "VERIFICATION_FAILED: delivery uncertain";
  assert.equal((await click()).category, "VERIFICATION_FAILED");
  env.front = { ...win, pid: 22 };
  assert.equal((await click()).category, "PAGE_CHANGED");
  await assert.rejects(desktop.act(win, { ...state.elements[1] }, "click", scope.signal), /PAGE_CHANGED/);
  assert.equal(commands.filter(c => c.op === "control" && c.action === "click").length, 2);
  assert.equal(fallback.includes("uiAction"), false);
  env.empty = true;
  const refreshed = await runtime.perception.observe({ force: true });
  assert.equal(refreshed.snapshotId, "python");
  assert.equal(refreshed.elements[0].source, "uia");
  env.fail = "PERMISSION_DENIED: protected window.";
  await assert.rejects(runtime.perception.observe({ force: true }), /PERMISSION_DENIED/);
  assert.equal(fallback.filter(name => name === "inspectUi").length, 1);
  runtime.shutdown();
});

test("window focus uses a unique process and handle, verifies the foreground and rejects ambiguity", async () => {
  const { runtime, commands, env, desktop } = fixture();
  const state = await runtime.perception.observe();
  const ctx = { taskId: "focus", goal: "switch to Demo", state, scope: new CancellationScope("focus") };
  const focus = () => runtime.executor.execute({ tool: "window.focus", args: { title: "Demo" } }, ctx);
  assert.equal((await focus()).verification?.passed, true);
  assert.equal(commands.length, 1);
  env.live = { ...win, title: "A different page" };
  env.windows = [env.live];
  env.front = { ...win, hwnd: 88 };
  assert.equal((await focus()).verification?.passed, true);
  assert.deepEqual(commands[1], { op: "focus_window", window: 107, pid: win.pid });
  env.windows = [win, { ...win, hwnd: 676 }];
  assert.throws(() => desktop.resolve("Demo"), /AMBIGUOUS_TARGET/);
  assert.equal(categorize("WINDOW_NOT_OPEN: window not found."), "WINDOW_NOT_OPEN");
  assert.equal(commands.length, 2);
  runtime.shutdown();
});

test("YouTube behind MYRAA focuses one matching window once, then tracks the video by ID", async () => {
  const { env, desktop, commands, runtime } = fixture();
  env.live = { ...win, title: "Motu Patlu - YouTube", process: "msedge.exe" };
  env.windows = [env.live, { ...env.live, hwnd: 12, title: "Other - YouTube" }];
  env.front = { ...win, hwnd: 6, process: "MYRAA-runtime.exe" };
  const playback = new YouTubePlayback(false, () => env.front, "motu patlu");
  const summary = await playback.run(async req => {
    assert.ok(req.op === "youtube" && req.window === 107);
    env.front = { ...env.live, title: "Episode 2 - YouTube" };
    return req.video ? { ok: true, playback: "playing" } : { ok: true, playback: "opened", video: "AbC_1234-xy" };
  }, new CancellationScope("video"), () => {}, async () => false, desktop);
  assert.match(summary, /playing/);
  assert.deepEqual(commands.map(c => c.op), ["focus_window"]);
  runtime.shutdown();
});

test("a direct watch link is checked behind MYRAA without input or a second click", async () => {
  const { env, desktop, commands, runtime } = fixture();
  env.live = { ...win, title: "Episode 3 - YouTube", process: "msedge.exe" };
  env.windows = [env.live];
  const playback = new YouTubePlayback(false, () => null, "motu patlu", "AbC_1234-xy");
  const summary = await playback.run(async req => {
    assert.deepEqual(req, { op: "youtube", window: win.hwnd, pid: win.pid, video: "AbC_1234-xy",
      probe: true, play: false, skip: false });
    return { ok: true, playback: "playing" };
  }, new CancellationScope("background"), () => {}, async () => false, desktop);
  assert.match(summary, /playing/);
  assert.deepEqual(commands, []);
  runtime.shutdown();
});

test("when autoplay is blocked, focus the verified video once and press Play once", async () => {
  const { env, desktop, commands, runtime } = fixture();
  env.live = { ...win, title: "Motu Patlu - YouTube", process: "msedge.exe" };
  env.windows = [{ ...env.live, hwnd: 333 }, env.live];
  env.front = { ...win, hwnd: 61, process: "MYRAA-runtime.exe" };
  const playback = new YouTubePlayback(false, () => env.front, "motu patlu", "AbC_1234-xy");
  let presses = 0;
  const summary = await playback.run(async req => {
    assert.ok(req.op === "youtube" && req.video === "AbC_1234-xy");
    if (req.probe) {
      assert.ok(!req.play && !req.skip);
      if (req.window === 333) return { ok: true, playback: "outside" };
      return { ok: true, playback: "paused" };
    }
    assert.equal(req.window, win.hwnd);
    assert.equal(env.front.hwnd, win.hwnd);
    if (req.play) { presses++; return { ok: true, playback: "resumed" }; }
    return { ok: true, playback: "playing" };
  }, new CancellationScope("autoplay"), () => {}, async () => false, desktop);
  assert.match(summary, /playing/);
  assert.equal(presses, 1);
  assert.deepEqual(commands.map(c => c.op), ["focus_window"]);
  runtime.shutdown();
});

test("Hands requires its local Windows binary", { skip: process.platform !== "win32" || process.arch !== "x64" }, () => {
  assert.equal(windowsHands(path.resolve("tests/fixtures")), undefined);
});
