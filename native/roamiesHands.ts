import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

export interface HandsTarget {
  id: number;
  role: string;
  label: string;
  bounds: number[];
  unique: boolean;
}
type Operation =
  | { op: "snapshot"; text?: string }
  | { op: "focus_window" }
  | { op: "control"; control: HandsTarget; action: string; text?: string; amount?: number; mouse?: boolean; confirmed: boolean; submit?: boolean }
  | { op: "youtube"; query?: string; video?: string; play: boolean; skip: boolean; probe?: boolean }
  | { op: "read"; text?: string }
  | { op: "find"; text: string; ocr?: boolean }
  | { op: "click_text"; text: string; near?: string; confirmed: boolean }
  | { op: "hover"; text: string; near?: string }
  | { op: "fill"; field?: string; text: string; near?: string }
  | { op: "choose"; field: string; text: string; confirmed: boolean }
  | { op: "scroll"; text?: string; direction: string; amount?: number; to_end?: boolean };

export type HandsRequest = { window: number; pid: number } & Operation;
export interface HandsReply {
  ok: boolean;
  items?: Array<HandsTarget & { value?: string; focused?: boolean }>;
  truncated?: boolean;
  error?: string;
  playback?: "outside" | "waiting" | "opened" | "playing" | "paused" | "ad" | "skipped" | "resumed";
  video?: string;
  pointer?: boolean;
  verified?: boolean;
  done?: string[];
  controls?: Array<{ role: string; label: string; value: string | null; offscreen: boolean; focused: boolean }>;
  texts?: string[];
  elsewhere?: string[];
  source?: "accessibility" | "ocr";
  matches?: Array<{ text: string; role: string; bounds: number[] }>;
}
export type HandsCall = (request: HandsRequest, signal: AbortSignal, status?: (message: string) => void) => Promise<HandsReply>;

const events: Record<string, string> = {
  borrow: "Waiting for the mouse and keyboard…",
  ocr: "Reading text with Windows OCR…",
  verify: "Checking the text in the field…",
  click_text: "Clicking the matching control…",
  fill: "Filling the field…",
  choose: "Selecting the option…",
  hover: "Checking what appears on hover…",
  scroll: "Scrolling through the window…",
};

/** Read operations run under observation permissions. Input goes through ActionExecutor. */
export function windowsHands(root: string): HandsCall | undefined {
  const exe = path.join(root, "native", "roamies-hands", "target", "release", "roamies-hands.exe");
  if (process.platform !== "win32" || !existsSync(exe)) return undefined;

  return (request, signal, status) => new Promise((resolve, reject) => {
    signal.throwIfAborted();
    // The helper accepts one operation, then exits. Abort terminates it even
    // during a slow UIA provider call or a long scroll through a lazy feed.
    const child = execFile(exe, ["--myraa"], {
      windowsHide: true, signal, timeout: request.op === "youtube" ? 4_500 : request.op === "scroll" ? 42_000
        : request.op === "snapshot" || request.op === "focus_window" ? 3_500 : 35_000,
      maxBuffer: 1024 * 1024, encoding: "utf8",
    }, (err, stdout) => {
      if (signal.aborted) return reject(signal.reason);
      if (err) return reject(new Error(err.killed ? "Roamies Hands timed out. Check the window before retrying." : "Roamies Hands could not finish the action."));
      try {
        const result = JSON.parse(stdout);
        if (typeof result?.ok !== "boolean") throw new Error();
        resolve(result as HandsReply);
      } catch {
        reject(new Error("Invalid response from Roamies Hands."));
      }
    });
    // Forward only known event types. Never echo the helper's field values,
    // app text or raw stderr to the HUD or logs.
    if (child.stderr) createInterface({ input: child.stderr }).on("line", (line) => {
      if (signal.aborted || !line.startsWith("@")) return;
      try {
        const event = JSON.parse(line.slice(1));
        const message = events[event.ev === "step" ? event.do : event.ev];
        if (typeof message === "string") status?.(message);
      } catch { /* ignore unrelated helper diagnostics */ }
    });
    // A stop can close stdin before the initial write finishes.
    child.stdin?.on("error", () => child.kill());
    child.stdin?.end(JSON.stringify(request));
  });
}
