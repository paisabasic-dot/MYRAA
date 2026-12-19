import { randomUUID } from "node:crypto";
import type { UiElement, WindowInfo } from "../agent/perception/engine";
import { foregroundWindow, listWindows, windowByHandle, type NativeWindow } from "./win32";
import type { HandsCall, HandsTarget } from "./roamiesHands";

type Target = Pick<WindowInfo, "hwnd" | "pid" | "foreground">;
type Ref = { hwnd: number; pid: number; control: HandsTarget };
type WindowApi = { get: typeof windowByHandle; foreground: typeof foregroundWindow; list: typeof listWindows };
const win32 = { get: windowByHandle, foreground: foregroundWindow, list: listWindows };
const valid = (n?: number): n is number => Number.isSafeInteger(n) && Number(n) > 0;

const roles: Record<string, string> = { "text field": "edit", "text area": "document", "combo box": "combobox" };
const actions = new Set(["click", "double_click", "right_click", "select", "toggle", "expand", "collapse", "scroll", "type", "set_value", "focus"]);

/** A planner may refer only to an element from the observed window. The
 * native helper re-matches it on the live tree before delivering any input. */
export class RoamiesDesktop {
  private readonly refs = new WeakMap<UiElement, Ref>();

  constructor(private readonly hands: HandsCall, private readonly api: WindowApi = win32) {}

  windows() {
    return this.api.list().filter(w => w.visible && w.pid !== process.pid && !/^myraa(?:-runtime)?\.exe$/i.test(w.process || ""));
  }

  resolve(title: string, observed?: Target & { title: string } | null): NativeWindow | undefined {
    const wanted = title.toLowerCase().trim();
    if (!wanted) throw new Error("WINDOW_NOT_OPEN: provide a window title.");
    const windows = this.windows();
    const exact = windows.filter(w => w.title.toLowerCase() === wanted);
    const matches = exact.length ? exact : windows.filter(w => w.title.toLowerCase().includes(wanted));
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) throw new Error("AMBIGUOUS_TARGET: specify a unique window title.");
    // A navigation may change the title after observation. Never switch
    // applications based on a stale title or a recycled Windows handle.
    if (observed?.title.toLowerCase() === wanted) {
      return windows.find(w => w.hwnd === observed.hwnd && w.pid === observed.pid);
    }
  }

  private live(target: Target, front = false): NativeWindow | undefined {
    if (!valid(target.hwnd) || !valid(target.pid)) return;
    const current = front ? this.api.foreground() : this.api.get(target.hwnd);
    if (current?.hwnd === target.hwnd && current.pid === target.pid && current.visible
        && current.pid !== process.pid && !/^myraa(?:-runtime)?\.exe$/i.test(current.process || "")) return current;
  }

  async focus(target: Target, signal: AbortSignal) {
    signal.throwIfAborted();
    const win = this.live(target);
    if (!win) throw new Error("WINDOW_NOT_OPEN: the target window changed.");
    if (!this.live(win, true)) {
      const reply = await this.hands({ op: "focus_window", window: win.hwnd, pid: win.pid }, signal);
      signal.throwIfAborted();
      if (!reply.ok) throw new Error(reply.error || "WINDOW_NOT_OPEN: cannot focus the target window.");
    }
    const current = this.live(win, true);
    if (!current || current.minimized) throw new Error("WINDOW_NOT_OPEN: Windows kept the requested window in the background.");
    return { title: current.title, foreground: true, minimized: false };
  }

  async snapshot(target: Target, limit: number, query?: string, signal = new AbortController().signal) {
    signal.throwIfAborted();
    const win = this.live(target);
    if (!win || win.minimized) return;
    const reply = await this.hands({ op: "snapshot", window: win.hwnd, pid: win.pid, text: query }, signal);
    signal.throwIfAborted();
    if (!reply.ok && reply.error?.startsWith("PERMISSION_DENIED")) throw new Error(reply.error);
    if (!reply.ok || !this.live(win)) return;
    const elements: UiElement[] = [];
    const seen = new Set<number>();
    for (const { id, label, role, bounds, value, focused, unique } of reply.items || []) {
      if (!valid(id) || seen.has(id) || !role || /password/i.test(role) || typeof label !== "string"
          || bounds?.length !== 4 || !bounds.every(Number.isFinite)) continue;
      const [left, top, right, bottom] = bounds;
      if (right <= left || bottom <= top) continue;
      seen.add(id);
      const item: UiElement = {
        id: "e" + id, source: "roamies", role: roles[role] || role,
        name: label, value: value || undefined, focused: !!focused, enabled: true,
        rect: { left, top, right, bottom },
      };
      this.refs.set(item, { hwnd: win.hwnd, pid: win.pid, control: { id, label, role, bounds: [...bounds], unique: !!unique } });
      elements.push(item);
    }
    const text = reply.texts?.slice(0, 60) || [];
    if (!elements.length && !text.length) return;
    elements.sort((a, b) => Number(b.focused) - Number(a.focused));
    return { id: randomUUID(), elements: elements.slice(0, limit), text, total: elements.length,
      truncated: reply.truncated === true || elements.length > limit };
  }

  async act(target: Target, element: UiElement, action: string, signal: AbortSignal, value?: unknown,
      method?: string, approved = false, submit = false) {
    signal.throwIfAborted();
    const ref = this.refs.get(element);
    const win = ref && this.live(ref, true);
    if (!ref || ref.hwnd !== target.hwnd || ref.pid !== target.pid || !element.enabled || element.password || !win || win.minimized) {
      throw new Error("PAGE_CHANGED: inspect the foreground window before acting.");
    }
    if (!actions.has(action)) throw new Error("Unsupported desktop action.");
    const typing = action === "type" || action === "set_value";
    if (typing && (typeof value !== "string" || !value || /[\x00-\x1f\x7f]/.test(value))) {
      throw new Error("Use a single line of text without control keys.");
    }
    if (action === "scroll" && (!Number.isInteger(value) || !value || Math.abs(Number(value)) > 15)) {
      throw new Error("Invalid scroll amount.");
    }
    const reply = await this.hands({
      op: "control", window: ref.hwnd, pid: ref.pid, control: ref.control, action, confirmed: approved,
      ...(method === "mouse" ? { mouse: true } : {}),
      ...(typing ? { text: String(value), submit } : {}),
      ...(action === "scroll" ? { amount: Number(value) } : {}),
    }, signal);
    signal.throwIfAborted();
    if (!reply.ok) throw new Error(reply.error || "VERIFICATION_FAILED: check the window before trying again.");
    return { method: "roamies." + action, used_pointer: !!reply.pointer, verified_value: !!reply.verified };
  }
}
