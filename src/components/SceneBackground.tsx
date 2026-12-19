import { useEffect, useRef } from "react";
import type { MyraaSettings } from "../lib/settingsStore";
import { Twilight } from "./Twilight";
import { paintLandscape } from "./auroraLandscape";
import { createLights } from "./auroraLights";

function AuroraLake({ animated }: { animated: boolean }) {
  const landscape = useRef<HTMLCanvasElement>(null);
  const lights = useRef<HTMLCanvasElement>(null);
  const elapsed = useRef(0);

  useEffect(() => {
    const canvas = landscape.current!;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const observer = new ResizeObserver(() => {
      const { clientWidth: w, clientHeight: h } = canvas;
      if (!w || !h) return;
      const scale = Math.min(window.devicePixelRatio || 1, 1.5, 2560 / w, 1600 / h);
      canvas.width = Math.max(1, Math.round(w * scale));
      canvas.height = Math.max(1, Math.round(h * scale));
      paintLandscape(ctx);
    });
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const canvas = lights.current!;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    let frame = 0, last = 0;
    let paint: ReturnType<typeof createLights> | undefined;

    // Reserve the full frame rate for the character. Pauses preserve the
    // current sky so resuming doesn't jump ahead or replay a meteor.
    function tick(now: number) {
      if (now - last >= 1000 / 24) {
        elapsed.current += (now - last) / 1000;
        last = now;
        paint?.(elapsed.current);
      }
      frame = requestAnimationFrame(tick);
    }
    function updateMotion() {
      cancelAnimationFrame(frame);
      if (animated && !reduced.matches && !document.hidden && paint) {
        last = performance.now();
        frame = requestAnimationFrame(tick);
      }
    }
    const observer = new ResizeObserver(() => {
      const { clientWidth: w, clientHeight: h } = canvas;
      if (w && h) {
        const scale = Math.min(1, 960 / w, 640 / h);
        canvas.width = Math.max(1, Math.round(w * scale));
        canvas.height = Math.max(1, Math.round(h * scale));
        paint = createLights(ctx);
        paint(elapsed.current);
      } else {
        paint = undefined;
      }
      updateMotion();
    });
    observer.observe(canvas);
    document.addEventListener("visibilitychange", updateMotion);
    reduced.addEventListener("change", updateMotion);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      document.removeEventListener("visibilitychange", updateMotion);
      reduced.removeEventListener("change", updateMotion);
    };
  }, [animated]);

  return <><canvas ref={landscape} /><canvas ref={lights} /></>;
}

function DarkCinematic({ animated }: { animated: boolean }) {
  const ref = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const video = ref.current!;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    const syncPlayback = () => {
      if (!animated || reduced.matches || document.hidden || video.error) {
        video.pause();
        return;
      }
      // Keep the poster visible if motion is blocked by the browser.
      void video.play().catch(() => {});
    };
    syncPlayback();
    document.addEventListener("visibilitychange", syncPlayback);
    reduced.addEventListener("change", syncPlayback);
    return () => {
      document.removeEventListener("visibilitychange", syncPlayback);
      reduced.removeEventListener("change", syncPlayback);
      video.pause();
    };
  }, [animated]);

  return (
    <video ref={ref} src="/backgrounds/dark-cinematic.mp4" poster="/backgrounds/dark-cinematic.webp"
      loop muted playsInline preload="none" disablePictureInPicture disableRemotePlayback
      onError={event => { event.currentTarget.hidden = true; }} />
  );
}

export function SceneBackground({ settings, paused = false }: {
  settings: Pick<MyraaSettings, "background" | "animations">;
  paused?: boolean;
}) {
  const animated = settings.animations && !paused;
  return (
    <div className="scene-background" data-background={settings.background} aria-hidden="true">
      {settings.background === "cinematic" ? <DarkCinematic animated={animated} /> :
        settings.background === "twilight" ? <Twilight /> : <AuroraLake animated={animated} />}
    </div>
  );
}
