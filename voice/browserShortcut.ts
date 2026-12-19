import type { PermissionEngine } from "../permissions/engine";
import type { ToolHandler } from "../cognition/toolExecutor";
import { youtubeRequest, YOUTUBE_HOME as youtubeHome } from "../shared/desktopRequests";

/** Input transcription and Live function calls can arrive in either order.
 * Only a completed utterance or an explicit tool call can dispatch playback.
 * Keep the receipt until the next user turn, including after a fast finish. */
export class VoiceYouTubeTurn {
  private receipt?: { started: true; taskId: string; note: string };
  constructor(private readonly start: (goal: string) => string) {}

  reset() { this.receipt = undefined; }

  finished(spoken: string) {
    if (!this.receipt && youtubeRequest(spoken)?.first) this.dispatch(spoken);
  }

  route(tool: string, args: Record<string, unknown>, spoken: string) {
    const goal = tool === "startTask" ? String(args.goal || "") : "";
    // A later tool call may include a full results or watch URL. Acknowledge
    // the ongoing playback without sending a second navigation to Windows.
    const site = tool === "openWebsite" && (isYouTubeHome(args)
      || /^https:\/\/(?:(?:www|m)\.)?youtube\.com\/(?:results|watch)\?/i.test(String(args.url || "")));
    const search = tool === "searchYouTube" || (tool === "searchWeb" && args.engine === "youtube");
    if (!site && !search && tool !== "startTask") return;
    const command = youtubeRequest(goal);
    const voice = youtubeRequest(spoken);
    if (!site && !search && !command && !(voice?.first && /you ?tube/i.test(goal))) return;
    if (this.receipt) return this.receipt;
    if (voice?.first) return this.dispatch(spoken);
    if (command?.first) return this.dispatch(goal);
  }

  private dispatch(goal: string) {
    this.receipt = { started: true, taskId: this.start(goal),
      note: "MYRAA is handling YouTube locally. Do not open another tab or call more desktop tools. Wait for the playback report." };
    return this.receipt;
  }
}

// Browser-only sessions have no desktop agent. Accept the homepage shortcut
// only. Never pass a model-provided URL, path or command to Windows.
export function isYouTubeHome(args: Record<string, unknown>): boolean {
  const target = args.url || args.name;
  if (typeof target !== "string") return false;
  return /^(?:you\s*tube|yotube|yt|(?:https?:\/\/)?(?:www\.|m\.)?youtube\.com\/?)$/i.test(target.trim());
}

export function browserShortcutHandler(
  permissions: Pick<PermissionEngine, "check">,
  open: (url: string) => boolean,
): ToolHandler {
  let lastOpen = -Infinity;
  return async (tool, args, signal) => {
    if (tool !== "openWebsite" || !isYouTubeHome(args)) {
      return { ok: false, error: "This destination is unavailable in browser-only mode." };
    }
    const permission = permissions.check("BROWSE_WEB", { domain: new URL(youtubeHome).hostname });
    if (permission.decision !== "allow") return { ok: false, error: permission.reason };
    if (signal.aborted) return { ok: false, error: "Navigation cancelled." };

    // The live model can repeat a call while waiting for its first result.
    if (performance.now() - lastOpen >= 4000) {
      if (!open(youtubeHome)) return { ok: false, error: "Windows could not open YouTube in the default browser." };
      lastOpen = performance.now();
    }
    return { ok: true, result: "Sent the YouTube homepage to the default browser." };
  };
}
