/**
 * React host for the 3D character.
 *
 * Owns the canvas and the CharacterSystem lifecycle, and forwards application
 * state into the render loop. Deliberately re-renders as little as possible:
 * per-frame data is pushed through a ref into the running loop rather than
 * through React state, so the animation never depends on React's scheduler.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { LoaderCircle, TriangleAlert } from 'lucide-react';
import type { AppSettings } from '../lib/appApi';
import type { SpeechTrack } from '../lib/speechTrack';
import { restoreChatPose } from '../lib/chatPose';
import { bindPortraitControls, type PortraitTap } from './core/portraitControls';
import { CharacterSystem } from './core/CharacterSystem';
import { setCharacterRealism } from './materials/AnimeMaterial';
import { resolveCharacter } from './config/registry';
import { qualityProfile, reportGraphicsTrouble, withQuality } from './core/quality';
import type { CharacterActivity } from './behaviour/behaviours';

export interface MyraaCharacterProps {
  /** Which character to display. Defaults to the registry default. */
  characterId?: string;
  poseView?: 'chat' | 'studio';
  /** The main window already has settings when it mounts the stage. */
  appSettings?: AppSettings | null;
  onOpenStudio?: () => void;
  /** What she is currently doing, which drives gaze and behaviour selection. */
  activity: CharacterActivity;
  /** Emotional expression to hold. */
  emotion: string;
  /** Scheduled voice cues, or an analyser for a standalone preview. */
  speech?: SpeechTrack;
  outputAnalyser: AnalyserNode | null;
  /** The user's microphone, used for listening reactions. */
  inputAnalyser: AnalyserNode | null;
  className?: string;
  /**
   * Enable drag, wheel, double-click and keyboard camera and gaze controls.
   * Defaults on; turn it off if the host app needs those keys.
   */
  controlsEnabled?: boolean;
  /** Suspend the render loop while a full-screen editor covers this canvas. */
  paused?: boolean;
  onLoadError?: (message: string) => void;
  onTap?: PortraitTap;
  /** Show the on-screen control hint overlay. */
  showControlHint?: boolean;
  /** Reflected-highlight scale from 0 (matte) to 2 (strong). Defaults to 1. */
  reflectionStrength?: number;
  /** Receives the live system once loaded (and null on unload), for editors. */
  onSystem?: (system: CharacterSystem | null) => void;
  /** Shift-drag on her clothes to grab the fabric. Off where the host owns the mouse. */
  clothInteraction?: boolean;
  /** Free the character while the page is hidden (default on; off for the desktop companion). */
  unloadWhenHidden?: boolean;
  /** Main screen only: in Potato mode with the desktop companion on, skip this copy. */
  desktopOnlyWhenPotato?: boolean;
}

/** Apply the renderer-relevant part of the server settings to a system. */
function applyAppSettings(system: CharacterSystem, settings: { graphics?: { realism?: number }; physics?: { clothEnabled?: boolean; clothLooseness?: number } } | null | undefined): void {
  const realism = Number(settings?.graphics?.realism);
  if (Number.isFinite(realism)) setCharacterRealism(realism);
  const physics = settings?.physics;
  if (physics) {
    system.setClothSettings({
      ...(typeof physics.clothEnabled === 'boolean' ? { enabled: physics.clothEnabled } : {}),
      ...(Number.isFinite(Number(physics.clothLooseness)) ? { looseness: Number(physics.clothLooseness) } : {}),
    });
  }
}

/** Potato mode with the desktop companion on: the app window skips its own copy. */
const DESKTOP_ONLY = 'DESKTOP_ONLY';

type LoadState = 'loading' | 'ready' | { error: string };

export const MyraaCharacter: React.FC<MyraaCharacterProps> = ({
  characterId,
  poseView,
  appSettings,
  onOpenStudio,
  activity,
  emotion,
  speech,
  outputAnalyser,
  inputAnalyser,
  className,
  controlsEnabled = true,
  paused = false,
  onLoadError,
  onTap,
  showControlHint = true,
  reflectionStrength = 1,
  onSystem,
  clothInteraction = true,
  unloadWhenHidden = true,
  desktopOnlyWhenPotato = false,
}) => {
  const errorRef = useRef(onLoadError);
  errorRef.current = onLoadError;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const onSystemRef = useRef(onSystem);
  onSystemRef.current = onSystem;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const systemRef = useRef<CharacterSystem | null>(null);
  const canvasElRef = useRef<HTMLCanvasElement | null>(null);

  const [load, setLoad] = useState<LoadState>('loading');
  const ready = load === 'ready';
  const loadError = typeof load === 'object' ? load.error : null;
  const settingsRef = useRef(appSettings);
  settingsRef.current = appSettings;
  const reflectionStrengthRef = useRef(reflectionStrength);
  reflectionStrengthRef.current = reflectionStrength;
  const [viewLocked, setViewLocked] = useState(false);
  const [eyeTracking, setEyeTracking] = useState(false);
  const [contextGeneration, setContextGeneration] = useState(0);
  const lastRecovery = useRef(0);
  const retry = () => {
    lastRecovery.current = 0;
    setContextGeneration(n => n + 1);
  };
  // Editor and preview windows can release their extra GPU resources. The main
  // window only pauses rendering, preserving its model and camera between visits.
  const [suspended, setSuspended] = useState(false);
  useEffect(() => {
    if (!unloadWhenHidden) return;
    let timer = 0;
    const onVisibility = () => {
      window.clearTimeout(timer);
      if (document.hidden) timer = window.setTimeout(() => setSuspended(true), 20_000);
      else setSuspended(false);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [unloadWhenHidden]);

  // ---- system lifecycle ---------------------------------------------------
  useEffect(() => {
    const container = containerRef.current;
    if (!container || suspended) return;

    // The canvas is created per system instance rather than rendered by React.
    // A WebGLRenderer takes ownership of its canvas' GL context, so reusing one
    // canvas across mounts means a second renderer inherits a context whose
    // programs the first renderer already disposed - which silently corrupts
    // shader compilation. React StrictMode mounts twice in development, so this
    // is the normal path, not an edge case.
    const canvas = document.createElement('canvas');
    canvas.className = 'absolute inset-0 w-full h-full';
    canvas.style.opacity = '0';
    canvas.style.transition = 'opacity 450ms ease';
    canvas.style.pointerEvents = 'none';
    container.appendChild(canvas);
    canvasElRef.current = canvas;

    const controller = new AbortController();
    const { signal } = controller;
    let system: CharacterSystem | null = null;
    let recoveryTimer = 0;
    setLoad('loading');

    const fail = (error: unknown) => {
      if (signal.aborted) return;
      controller.abort();
      system?.stop();
      const message = error instanceof TypeError && /fetch|network/i.test(error.message)
        ? 'Check that the MYRAA server is running, then try again.'
        : error instanceof Error ? error.message : String(error);
      console.error('[MyraaCharacter]', error);
      setLoad({ error: message });
      onSystemRef.current?.(null);
      errorRef.current?.(message);
    };

    // Recover a dropped GPU context once. A driver that keeps dropping it must
    // not restart the download and rebuild the scene in an endless loop.
    const onContextLost = (event: Event) => {
      event.preventDefault();
      if (signal.aborted) return;
      const now = Date.now();
      if (now - lastRecovery.current < 60_000) {
        fail(new Error('The graphics device stopped responding. Try a lower graphics quality in Settings.'));
        return;
      }
      lastRecovery.current = now;
      controller.abort();
      system?.stop();
      reportGraphicsTrouble();
      setLoad('loading');
      recoveryTimer = window.setTimeout(() => setContextGeneration(n => n + 1), 1_000);
    };
    canvas.addEventListener('webglcontextlost', onContextLost);

    const start = async () => {
      // StrictMode can clean up the first mount before any request is needed.
      if (signal.aborted) return;
      // Read quality again after a GPU failure to pick up the automatic step down.
      const settings = (contextGeneration === 0 ? settingsRef.current : null) ?? await fetch('/api/app-settings', { signal })
        .then(r => r.ok ? r.json() : null)
        .catch(() => null);
      if (signal.aborted) return;
      const quality = qualityProfile(settings?.graphics?.quality, settings?.graphics?.autoStep);
      if (quality.level === 'potato' && desktopOnlyWhenPotato && settings?.companion?.enabled) {
        setLoad({ error: DESKTOP_ONLY });
        return;
      }
      const { config, profile } = await resolveCharacter(characterId ?? settings?.character?.activeCharacterId, signal);
      if (signal.aborted) return;
      system = new CharacterSystem({
        canvas, config: withQuality(config, quality), profile, quality, onError: fail,
      });
      systemRef.current = system;
      if (import.meta.env.DEV) {
        (window as unknown as { __myraa?: CharacterSystem }).__myraa = system;
      }
      system.resize(container.clientWidth, container.clientHeight);
      applyAppSettings(system, settings);
      await system.load(signal);
      if (signal.aborted) return;
      if (poseView) await restoreChatPose(system, poseView, signal);
      if (signal.aborted) return;
      system.setReflectionStrength(reflectionStrengthRef.current);
      if (!document.hidden && !pausedRef.current) system.start();
      setLoad('ready');
      onSystemRef.current?.(system);
    };
    queueMicrotask(() => void start().catch(fail));

    return () => {
      controller.abort();
      window.clearTimeout(recoveryTimer);
      systemRef.current = null;
      onSystemRef.current?.(null);
      canvas.removeEventListener('webglcontextlost', onContextLost);
      system?.dispose();
      canvas.remove();
      if (canvasElRef.current === canvas) canvasElRef.current = null;
    };
  }, [characterId, contextGeneration, suspended, desktopOnlyWhenPotato, poseView]);

  useEffect(() => {
    const canvas = canvasElRef.current;
    if (!canvas) return;
    canvas.style.opacity = ready ? '1' : '0';
    canvas.style.pointerEvents = ready ? '' : 'none';
  }, [ready]);

  // ---- responsive sizing --------------------------------------------------
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const { width, height } = entry.contentRect;
      systemRef.current?.resize(width, height);
    });
    // A move between monitors can change display scaling without a CSS resize.
    observer.observe(container, {
      box: 'devicePixelContentBoxSize' in ResizeObserverEntry.prototype ? 'device-pixel-content-box' : 'content-box',
    });
    return () => observer.disconnect();
  }, []);

  // Live settings changes from the main window (Settings panel).
  useEffect(() => {
    const onSettings = (event: Event) => {
      const system = systemRef.current;
      if (system) applyAppSettings(system, (event as CustomEvent).detail);
    };
    window.addEventListener('myraa:app-settings', onSettings);
    return () => window.removeEventListener('myraa:app-settings', onSettings);
  }, []);

  useEffect(() => {
    const system = systemRef.current;
    if (ready && controlsEnabled && system) return bindPortraitControls(system, clothInteraction, onTap);
  }, [ready, controlsEnabled, clothInteraction, onTap]);

  // ---- pointer parallax + eye tracking ------------------------------------
  const handlePointerMove = useCallback((event: PointerEvent) => {
    const x = (event.clientX / window.innerWidth) * 2 - 1;
    const y = -((event.clientY / window.innerHeight) * 2 - 1);
    systemRef.current?.setPointer(x, y);
  }, []);

  useEffect(() => {
    window.addEventListener('pointermove', handlePointerMove, { passive: true });
    return () => window.removeEventListener('pointermove', handlePointerMove);
  }, [handlePointerMove]);

  // ---- camera + gaze keyboard controls ------------------------------------
  //
  // WASD orbits freely (so any angle, including her back and either side),
  // Q/E dolly, L locks the view in place, F toggles eye tracking, R resets,
  // and 1-4 snap to fixed viewpoints. Run a frame loop only while keys are held.
  useEffect(() => {
    if (!controlsEnabled || !ready) return;
    const held = new Set<string>();
    let raf = 0;
    let last = performance.now();

    const ORBIT_SPEED = 1.9; // radians per second
    const ZOOM_SPEED = 14; // model units per second

    const step = () => {
      if (!held.size) {
        raf = 0;
        return;
      }
      raf = requestAnimationFrame(step);
      const now = performance.now();
      const dt = Math.min((now - last) / 1000, 0.1);
      last = now;

      const system = systemRef.current;
      if (!system) return;

      let yaw = 0;
      let pitch = 0;
      if (held.has('a')) yaw -= ORBIT_SPEED * dt;
      if (held.has('d')) yaw += ORBIT_SPEED * dt;
      if (held.has('w')) pitch += ORBIT_SPEED * 0.6 * dt;
      if (held.has('s')) pitch -= ORBIT_SPEED * 0.6 * dt;
      if (yaw || pitch) system.orbitBy(yaw, pitch);

      let zoom = 0;
      if (held.has('q')) zoom += ZOOM_SPEED * dt;
      if (held.has('e')) zoom -= ZOOM_SPEED * dt;
      if (zoom) system.zoomPortraitBy(zoom);
    };
    const isTyping = (target: EventTarget | null) => {
      const el = target as HTMLElement | null;
      if (!el) return false;
      const tag = el.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (isTyping(event.target) || event.metaKey || event.ctrlKey || event.altKey) return;
      const key = event.key.toLowerCase();
      const system = systemRef.current;
      if (!system) return;

      if ('wasdqe'.includes(key)) {
        held.add(key);
        if (!raf) {
          last = performance.now();
          raf = requestAnimationFrame(step);
        }
        event.preventDefault();
        return;
      }
      if (event.repeat) return;

      switch (key) {
        case 'l':
          system.setViewLocked(!system.isViewLocked);
          setViewLocked(system.isViewLocked);
          break;
        case 'f':
          system.setEyeTracking(!system.isEyeTracking);
          setEyeTracking(system.isEyeTracking);
          break;
        case 'r':
          system.resetView();
          break;
        case '1':
          system.setView('front');
          break;
        case '2':
          system.setView('threeQuarter');
          break;
        case '3':
          system.setView('right');
          break;
        case '4':
          system.setView('back');
          break;
        default:
          return;
      }
      event.preventDefault();
    };

    const onKeyUp = (event: KeyboardEvent) => held.delete(event.key.toLowerCase());
    // Held keys must not stick if the window loses focus mid-press.
    const onBlur = () => held.clear();

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [controlsEnabled, ready]);

  // ---- pause while hidden -------------------------------------------------
  // A desktop companion should not burn GPU while its window is in the
  // background.
  useEffect(() => {
    const onVisibility = () => {
      const system = systemRef.current;
      if (!ready || !system?.isLoaded) return;
      if (document.hidden || paused) system.stop();
      else system.start();
    };
    onVisibility();
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [ready, paused]);

  // ---- per-frame inputs ---------------------------------------------------
  useEffect(() => {
    systemRef.current?.setFrameInput({ activity, emotion, speech, outputAnalyser, inputAnalyser });
  }, [ready, activity, emotion, speech, outputAnalyser, inputAnalyser]);

  useEffect(() => {
    systemRef.current?.setReflectionStrength(reflectionStrength);
  }, [characterId, reflectionStrength]);

  const toggleViewLock = () => {
    const system = systemRef.current;
    if (!system) return;
    system.setViewLocked(!system.isViewLocked);
    setViewLocked(system.isViewLocked);
  };

  const toggleEyeTracking = () => {
    const system = systemRef.current;
    if (!system) return;
    system.setEyeTracking(!system.isEyeTracking);
    setEyeTracking(system.isEyeTracking);
  };

  const selectView = (view: 'front' | 'threeQuarter' | 'right' | 'back') => {
    systemRef.current?.setView(view);
  };

  return (
    <div
      ref={containerRef}
      className={`relative w-full h-full overflow-hidden ${className ?? ''}`}
    >
      {/* The WebGL canvas is appended imperatively by the effect above. */}

      {load === 'loading' && (
        <div className="character-loading pointer-events-none absolute inset-0 grid place-items-center" role="status">
          <LoaderCircle aria-hidden className="animate-spin text-violet-200" size={26} />
          <span className="sr-only">Loading character…</span>
        </div>
      )}

      {ready && controlsEnabled && showControlHint && (
        <div className="absolute bottom-3 right-3 z-40 hidden md:flex flex-col items-end gap-1.5 select-none">
          <div className="flex gap-1.5">
            <button
              type="button"
              onClick={toggleViewLock}
              aria-pressed={viewLocked}
              title="Lock or unlock the current camera view (L)"
              className={`px-2 py-0.5 rounded-md border text-[9px] font-mono tracking-widest uppercase transition ${
                viewLocked
                  ? 'border-amber-400/60 bg-amber-500/15 text-amber-200'
                  : 'border-white/10 bg-white/5 text-slate-400 hover:border-amber-400/40 hover:text-amber-200'
              }`}
            >
              {viewLocked ? 'View locked' : 'View free'}
            </button>
            <button
              type="button"
              onClick={toggleEyeTracking}
              aria-pressed={eyeTracking}
              title="Toggle eyes following the mouse (F)"
              className={`px-2 py-0.5 rounded-md border text-[9px] font-mono tracking-widest uppercase transition ${
                eyeTracking
                  ? 'border-cyan-400/60 bg-cyan-500/15 text-cyan-200'
                  : 'border-white/10 bg-white/5 text-slate-400 hover:border-cyan-400/40 hover:text-cyan-200'
              }`}
            >
              {eyeTracking ? 'Eyes tracking' : 'Eyes auto'}
            </button>
          </div>
          <div className="flex gap-1 pointer-events-auto">
            {(
              [
                ['Front', 'front'],
                ['¾', 'threeQuarter'],
                ['Side', 'right'],
                ['Back', 'back'],
              ] as const
            ).map(([label, view]) => (
              <button
                key={view}
                type="button"
                onClick={() => selectView(view)}
                disabled={viewLocked}
                title={`${label} camera preset`}
                className="min-w-9 px-1.5 py-0.5 rounded border border-white/10 bg-slate-950/60 text-[9px] font-mono uppercase tracking-wider text-slate-400 transition hover:border-fuchsia-400/40 hover:text-fuchsia-200 disabled:cursor-not-allowed disabled:opacity-35"
              >
                {label}
              </button>
            ))}
          </div>
          <div className="hidden lg:block pointer-events-none px-2.5 py-1 rounded-md border border-white/5 bg-slate-950/50 backdrop-blur-sm text-[9px] font-mono tracking-wider text-slate-500">
            WASD rotate · Q/E zoom · L lock · F eyes · R reset · 1-4 views
          </div>
        </div>
      )}

      {loadError === DESKTOP_ONLY && (
        <div className="pointer-events-none absolute inset-x-0 top-[22%] flex justify-center p-4">
          <p className="rounded-xl border border-white/10 bg-black/40 px-4 py-2 text-center text-[11px] text-slate-400">
            Potato PC mode: she is on your desktop. (Settings → Character → Graphics quality)
          </p>
        </div>
      )}

      {loadError && loadError !== DESKTOP_ONLY && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-6 text-center" role="alert">
          <TriangleAlert className="text-amber-200" size={24} />
          <h2 className="text-base font-medium">Couldn’t load your character</h2>
          <p className="max-w-sm text-sm text-slate-300 leading-relaxed">{loadError}</p>
          <div className="flex gap-2">
            <button type="button" className="rounded-full bg-violet-200 px-4 py-2 text-sm font-medium text-slate-950 cursor-pointer hover:bg-white" onClick={retry}>
              Retry
            </button>
            {onOpenStudio && (
              <button type="button" className="rounded-full bg-white/10 px-4 py-2 text-sm cursor-pointer hover:bg-white/20" onClick={onOpenStudio}>
                Character Studio
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
