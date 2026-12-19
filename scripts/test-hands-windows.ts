/** Opt-in smoke test. The only target is a disposable app with our child's PID and HWND. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { windowsHands, type HandsRequest } from "../native/roamiesHands";
import { RoamiesDesktop } from "../native/roamiesDesktop";
import { foregroundWindow } from "../native/win32";

const hands = windowsHands(path.resolve(process.argv.slice(2).find(arg => !arg.startsWith("--")) || "."));
const readOnly = process.argv.includes("--read-only");
assert.ok(hands, "Build the Windows helper first");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "myraa-hands-window-"));
const fixture = path.join(dir, "HandsWindow.exe");
const compiler = path.join(process.env.WINDIR!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
execFileSync(compiler, ["/nologo", "/target:winexe", "/out:" + fixture, path.resolve("tests/fixtures/HandsWindow.cs")], { windowsHide: true, stdio: "inherit" });
// This is an interactive test window. Hiding it disables UIA enumeration.
const child = spawn(fixture, readOnly ? ["--read-only"] : [], { windowsHide: false });
const closed = once(child, "close");
try {
  const [line] = await once(createInterface({ input: child.stdout }), "line", { signal: AbortSignal.timeout(6_000) });
  const target = { window: Number(line), pid: child.pid! };
  assert.ok(target.window && target.pid);
  await delay(500);
  const call = async (req: HandsRequest) => {
    assert.equal(req.window, target.window);
    assert.equal(req.pid, child.pid);
    const start = Date.now();
    const result = await hands(req, AbortSignal.timeout(10_000));
    const front = foregroundWindow();
    const focus = front?.hwnd === target.window ? "focused" : front ? "other window" : "no desktop";
    console.log(req.op, result.ok ? "ok" : result.error, Date.now() - start + "ms", focus);
    return result;
  };
  const read = await call({ ...target, op: "read" });
  assert.ok(read.controls?.some(c => c.label === "Note"), JSON.stringify(read));
  const snapshot = await call({ ...target, op: "snapshot" });
  const note = snapshot.items?.find(i => i.label === "Note");
  const button = snapshot.items?.find(i => i.label === "Check note");
  assert.ok(note && button && note.unique && button.unique, JSON.stringify(snapshot));
  assert.ok(note.bounds[2] > note.bounds[0]);
  assert.deepEqual(snapshot.items?.filter(i => i.label === "More").map(i => i.unique), [false, false]);
  const desktop = new RoamiesDesktop(hands);
  const owned = { hwnd: target.window, pid: target.pid };
  const observed = await desktop.snapshot(owned, 50);
  const editor = observed?.elements.find(item => item.name === "Note" && item.role === "edit");
  const checkNote = observed?.elements.find(item => item.name === "Check note" && item.role === "button");
  assert.ok(editor && checkNote && editor.source === "roamies" && checkNote.source === "roamies");
  assert.equal(editor.rect.left, note.bounds[0]);
  console.log("Verified Roamies element mapping for the child process.");
  if (!readOnly) {
    const ocr = await call({ ...target, op: "find", text: "4711", ocr: true });
    if (!ocr.error?.includes("no OCR language")) assert.ok(ocr.matches?.length, JSON.stringify(ocr));
    const focused = await call({ ...target, op: "focus_window" });
    assert.ok(focused.ok, focused.error);
    assert.equal(foregroundWindow()?.hwnd, target.window);
    const fill = await call({ ...target, op: "fill", text: "motu patlu" });
    assert.equal(fill.verified, true, fill.error + " " + JSON.stringify(read.controls));
    const blocked = await call({ ...target, op: "fill", text: "must not replace" });
    assert.match(blocked.error || "", /already contains/);
    const ambiguous = await call({ ...target, op: "click_text", text: "More", confirmed: false });
    assert.match(ambiguous.error || "", /AMBIGUOUS/);
    const choose = await call({ ...target, op: "choose", field: "Color", text: "Teal", confirmed: false });
    assert.ok(choose.ok, choose.error);
    const click = await call({ ...target, op: "click_text", text: "Check note", confirmed: false });
    assert.ok(click.ok, click.error);
    await delay(220);
    const after = await call({ ...target, op: "find", text: "motu patlu Teal" });
    assert.ok(after.matches?.length, JSON.stringify(after));
    const changed = await desktop.act(owned, editor, "set_value", AbortSignal.timeout(10_000), "Roamies 823");
    assert.ok(changed.verified_value);
    const stale = await call({ ...target, op: "control", action: "click", confirmed: false,
      control: { ...button, label: "A button that disappeared" } });
    assert.match(stale.error || "", /PAGE_CHANGED/);
    const clicked = await desktop.act(owned, checkNote, "click", AbortSignal.timeout(10_000));
    assert.equal(clicked.method, "roamies.click");
    await delay(160);
    const checked = await call({ ...target, op: "snapshot", text: "Roamies 823 Teal" });
    assert.match(checked.texts?.join(" ") || "", /Roamies 823 Teal/);
    const hover = await call({ ...target, op: "hover", text: "Check note" });
    assert.ok(hover.ok, hover.error);
    const scroll = await call({ ...target, op: "scroll", text: "Check note", direction: "down", amount: 1 });
    assert.ok(scroll.ok, scroll.error);
    const stop = new AbortController();
    const stopped = hands({ ...target, op: "scroll", direction: "down", to_end: true }, stop.signal, message => {
      if (message.includes("mouse and keyboard")) stop.abort();
    });
    await assert.rejects(stopped, /abort/i);
    assert.equal(stop.signal.aborted, true);
    console.log("Stopped a running scroll.");
    console.log("Verified the fixture's selected option and typed value.");
  }
} finally {
  child.kill();
  await closed;
  fs.rmSync(fixture, { force: true, maxRetries: 2 });
  fs.rmdirSync(dir);
}
