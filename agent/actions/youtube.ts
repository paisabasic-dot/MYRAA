import type { HandsCall } from "../../native/roamiesHands";
import type { RoamiesDesktop } from "../../native/roamiesDesktop";
import { foregroundWindow } from "../../native/win32";
import type { CancellationScope } from "../cancellation";
import type { ActionDefinition } from "./catalog";

// Deliberately outside the planner's catalog. The request parser constructs
// this operation and supplies the task-local playback state, never the model.
export const playFirst: ActionDefinition = {
  name: "youtube.first", group: "browser", description: "Play the first YouTube video",
  args: { type: "object", properties: {}, additionalProperties: false },
  capability: "CONTROL_INPUT", resources: () => ["browser", "focus"],
  progress: () => "Finding the first video…", batchable: false, changesUi: true,
};

type Target = { hwnd: number; pid: number; process: string | null; title: string; minimized: boolean };
const browser = /^(?:chrome|msedge|firefox|brave|vivaldi|opera|chromium|arc|zen|librewolf|waterfox|floorp|thorium)(?:\.exe)?$/i;
const myraa = /^myraa(?:-runtime)?(?:\.exe)?$/i;
const sameWindow = (a: Target | null, b: Target | null) => a?.hwnd === b?.hwnd && a?.pid === b?.pid;

export class YouTubePlayback {
  private target?: { window: number; pid: number };
  private pressedPlay = false;
  private skipped = 0;
  private nextSkip = 0;
  private triedFocus = false;

  constructor(
    readonly skipAds: boolean,
    private readonly foreground: () => Target | null = foregroundWindow,
    private readonly query?: string,
    private video?: string,
  ) {}

  progress() {
    return this.video ? "Checking playback…" : this.query ? "Finding a matching video…" : "Finding the first video…";
  }

  /** The same object survives Pause. Never reopen the page or click a second
   * thumbnail while waiting for playback or after returning from takeover. */
  async run(call: HandsCall, scope: CancellationScope, status: (message: string) => void, busy: () => Promise<boolean>, desktop?: RoamiesDesktop): Promise<string> {
    let nextCheck = Date.now() + 450;
    const initial = this.foreground();
    let deadline = Date.now() + 10_000;
    let adSeen = false;
    let playingSince = 0;
    let last = "";
    const report = (message: string) => {
      if (message !== last) status(message);
      last = message;
    };
    while (Date.now() < deadline) {
      scope.throwIfCancelled();
      const front = this.foreground();
      if (this.target && (front?.hwnd !== this.target.window || front?.pid !== this.target.pid || front?.minimized)) {
        throw new Error("You switched windows. I stopped controlling YouTube.");
      }
      // Windows can open a tab behind the calling app. Read only the exact
      // video there. A playing video needs no focus change or extra click.
      if (!this.target && desktop && !this.triedFocus && Date.now() >= nextCheck) {
        nextCheck = Date.now() + 650;
        const candidates = desktop.windows().filter(w => browser.test(w.process || "") && !w.minimized
          && w.hwnd !== front?.hwnd && /\byoutube\b/i.test(w.title));
        const matching = candidates.filter(w => this.query
          ? w.title.toLowerCase().includes(this.query) : /^(?:\(\d+\) )?youtube\b/i.test(w.title));
        let candidate = matching.length === 1 ? matching[0] : null;
        let focus = !this.video && myraa.test(front?.process || "");
        if (this.video && candidates.length) {
          // Several windows can show the same title. Use the exact watch ID
          // to disambiguate them without activating or clicking any window.
          const ordered = [...matching, ...candidates.filter(w => !matching.includes(w))].slice(0, 4);
          const results = await Promise.all(ordered.map(async win => {
            try {
              const check = await call({ op: "youtube", window: win.hwnd, pid: win.pid,
                video: this.video, probe: true, play: false, skip: false }, scope.signal);
              return { win, check };
            } catch {
              scope.throwIfCancelled();
              return undefined;
            }
          }));
          scope.throwIfCancelled();
          const verified = results.filter(r => r?.check.ok && ["playing", "paused", "ad"].includes(r.check.playback || ""));
          const match = verified.find(r => r?.check.playback === "playing") || (verified.length === 1 ? verified[0] : undefined);
          candidate = match?.win || null;
          const check = match?.check;
          if (check?.playback === "playing") {
            playingSince ||= Date.now();
            if (!this.skipAds || Date.now() - playingSince >= 350) return this.success();
          } else {
            playingSince = 0;
            if (check?.playback === "ad" && !this.skipAds) return "The video opened. YouTube is showing an ad.";
            focus = (check?.playback === "paused" || check?.playback === "ad")
              && (sameWindow(initial, front) || myraa.test(front?.process || ""));
          }
        }
        if (candidate && focus && !(await busy()) && sameWindow(this.foreground(), front)) {
          this.triedFocus = true;
          report("Bringing YouTube to the front…");
          await desktop.focus(candidate, scope.signal);
          continue;
        }
      }
      if (!front || !browser.test(front.process || "") || front.minimized || !front.hwnd || !front.pid
          || (!this.target && !this.video && !/\byoutube\b/i.test(front.title))) {
        report(this.video ? "Checking the YouTube player…" : "Waiting for YouTube to come to the front…");
        await scope.sleep(100);
        continue;
      }
      if (await busy()) {
        report("Waiting for you to finish using the browser…");
        await scope.sleep(150);
        continue;
      }
      scope.throwIfCancelled();
      const target = { window: front.hwnd, pid: front.pid };
      const result = await call({ ...target, op: "youtube", query: this.query, video: this.video,
        play: !!this.video && !this.pressedPlay, skip: this.skipAds && Date.now() >= this.nextSkip && this.skipped < 3,
      }, scope.signal);
      scope.throwIfCancelled();
      if (!result.ok) throw new Error(result.error || "YouTube controls were unavailable.");
      if (result.playback !== "outside") this.target = target;
      if (result.playback !== "playing") playingSince = 0;
      switch (result.playback) {
        case "outside":
          if (this.target) throw new Error("You left the YouTube page. I stopped.");
          report(this.video ? "Waiting for the video to load…" : this.query ? "Waiting for the YouTube search results…" : "Waiting for the YouTube homepage…");
          break;
        case "waiting":
          report(this.progress());
          break;
        case "opened":
          if (this.video || !result.video || !/^[\w-]{11}$/.test(result.video)) throw new Error("Could not identify the first video.");
          this.video = result.video;
          deadline = Date.now() + 10_000;
          report("Opened the first video. Checking playback…");
          break;
        case "resumed":
          if (!this.video || this.pressedPlay) throw new Error("Could not start the player.");
          this.pressedPlay = true;
          report("Pressed Play. Checking playback…");
          break;
        case "skipped":
        case "ad":
          if (!this.video) throw new Error("The player changed before I could verify the video.");
          if (!this.skipAds) return "The first video opened. YouTube is showing an ad.";
          if (!adSeen) deadline = Date.now() + 25_000;
          adSeen = true;
          if (result.playback === "skipped") {
            this.skipped++;
            this.nextSkip = Date.now() + 1_500;
            report("Pressed Skip. Checking playback…");
          } else {
            report("An ad is playing. Waiting for YouTube’s Skip button…");
          }
          break;
        case "playing":
          if (!this.video) throw new Error("Could not confirm the selected video.");
          // A pre-roll can appear just after the player is initialized.
          playingSince ||= Date.now();
          if (!this.skipAds || Date.now() - playingSince >= 350) {
            return this.success();
          }
          report("Video started. Checking for an opening ad…");
          break;
        default: throw new Error("Could not read the YouTube player.");
      }
      await scope.sleep(result.playback === "ad" || result.playback === "playing" ? 350 : 130);
    }
    if (adSeen) throw new Error("The first video opened, but I couldn't verify playback after the opening ad.");
    if (this.query && !this.video) throw new Error("No matching video was visible. Check the YouTube results and keep the browser in front.");
    throw new Error(this.video ? "Opened the first video, but couldn't verify playback." : "No video link appeared on the YouTube homepage. Check that YouTube is open and showing recommendations.");
  }

  private success(): string {
    const playing = this.query ? "A YouTube video matching “" + this.query + "” is playing." : "The first YouTube video is playing.";
    return playing + (this.skipped ? " I pressed Skip." : "");
  }
}
