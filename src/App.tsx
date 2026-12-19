import { useCallback, useState, useEffect, useRef } from "react";
import { MyraaAudioSession, LiveState } from "./lib/audio";
import { MyraaCoreVisualizer } from "./components/MyraaCoreVisualizer";
import { reactionForReply, REACTION_MS, type MyraaEmotion } from "./character/animation/reactions";
import { CharacterStudio } from "./components/character/CharacterStudio";
import { Camera, MonitorUp, Pause, Play, RefreshCw, Settings as SettingsIcon, Square, X } from "lucide-react";
import { AnimatePresence } from "motion/react";
import { ConversationDock } from "./components/ConversationDock";
import { CameraView } from "./components/CameraView";
import { ChatCamera, speakCameraStatus, type ChatCameraRequest } from "./components/ChatCamera";
import { useAutoCamera } from "./lib/cameraFeed";
import { mainCameraIntent, noDrive, openCameraCommand } from "../shared/camera";
import { SceneBackground } from "./components/SceneBackground";
import "./companion-ui.css";
import { Memory, MemoryCategory } from "./lib/memoryTypes";
import { MemoryDashboard } from "./components/MemoryDashboard";
import { SettingsPanel } from "./components/SettingsPanel";
import { TaskHud } from "./components/TaskHud";
import { Onboarding } from "./components/Onboarding";
import { api, type AppSettings, type AppSettingsPatch } from "./lib/appApi";
import { useAppEvents } from "./lib/useAppEvents";
import { setCharacterRealism } from "./character/materials/AnimeMaterial";
import { MyraaSettings, loadSettings, saveSettings } from "./lib/settingsStore";
import { MyraaWakeWordDetector } from "./lib/wakeWord";
import { desktopGoal } from "../shared/desktopRequests";

export default function App() {
  const [state, setState] = useState<LiveState>("disconnected");
  const [showCamera, setShowCamera] = useState(() => new URLSearchParams(location.search).get("camera") === "1");
  const [chatCamera, setChatCamera] = useState<ChatCameraRequest | null>(null);
  const [cameraAudio, setCameraAudio] = useState<MyraaAudioSession | null>(null);
  const [cameraState, setCameraState] = useState<LiveState>("disconnected");
  const onCameraAudio = useCallback((session: MyraaAudioSession | null, next: LiveState) => {
    setCameraAudio(session);
    setCameraState(next);
  }, []);

  // Real-time Screen Sharing states
  const [pickingScreen, setPickingScreen] = useState(false);
  const [isScreenSharing, setIsScreenSharing] = useState<boolean>(false);
  const [isScreenSharingPaused, setIsScreenSharingPaused] = useState<boolean>(false);
  const [screenVisionMode, setScreenVisionMode] = useState<boolean>(true);
  // On-demand screen-vision lifecycle (e.g. "what is on my screen?"). Distinct
  // from the manual SHARE SCREEN flow — this is MYRAA briefly peeking.
  const [screenVisionLiveState, setScreenVisionLiveState] = useState<"idle" | "capturing" | "ready" | "error">("idle");

  // References to preserve state across intervals
  const screenStreamRef = useRef<MediaStream | null>(null);
  const screenVideoRef = useRef<HTMLVideoElement | null>(null);
  const screenCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const screenDiffCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const lastScreenLumaRef = useRef<Uint8Array | null>(null);
  const lastScreenFrameSentAtRef = useRef<number>(0);
  const lastScreenChangeScoreRef = useRef<number>(0);
  const lastScreenHeartbeatRef = useRef<boolean>(false);
  const screenIntervalRef = useRef<any>(null);

  const isPausedRef = useRef<boolean>(false);
  const screenVisionRef = useRef<boolean>(true);
  const stateRef = useRef<LiveState>("disconnected");

  // Sync state changes with refs to totally prevent stale closures in callbacks
  useEffect(() => {
    isPausedRef.current = isScreenSharingPaused;
  }, [isScreenSharingPaused]);

  useEffect(() => {
    screenVisionRef.current = screenVisionMode;
  }, [screenVisionMode]);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  // Release the capture source as well as its timer when the view closes.
  useEffect(() => {
    return () => {
      if (screenIntervalRef.current) clearInterval(screenIntervalRef.current);
      screenStreamRef.current?.getTracks().forEach(track => track.stop());
    };
  }, []);

  const shouldSendChangedScreenFrame = (video: HTMLVideoElement): boolean => {
    if (!screenDiffCanvasRef.current) screenDiffCanvasRef.current = document.createElement("canvas");
    const diffCanvas = screenDiffCanvasRef.current;
    diffCanvas.width = 32;
    diffCanvas.height = 18;
    const diffContext = diffCanvas.getContext("2d", { willReadFrequently: true });
    if (!diffContext) return true;
    diffContext.drawImage(video, 0, 0, diffCanvas.width, diffCanvas.height);
    const pixels = diffContext.getImageData(0, 0, diffCanvas.width, diffCanvas.height).data;
    const luminance = new Uint8Array(diffCanvas.width * diffCanvas.height);
    for (let source = 0, target = 0; source < pixels.length; source += 4, target += 1) {
      luminance[target] = Math.round(
        pixels[source] * 0.2126 + pixels[source + 1] * 0.7152 + pixels[source + 2] * 0.0722,
      );
    }

    const previous = lastScreenLumaRef.current;
    const heartbeatDue = Date.now() - lastScreenFrameSentAtRef.current >= 30_000;
    let changed = !previous;
    let changeScore = previous ? 0 : 100;
    if (previous) {
      let totalDelta = 0;
      for (let i = 0; i < luminance.length; i++) totalDelta += Math.abs(luminance[i] - previous[i]);
      changeScore = totalDelta / luminance.length;
      changed = changeScore >= 7;
    }
    if (!changed && !heartbeatDue) return false;
    lastScreenLumaRef.current = luminance;
    lastScreenFrameSentAtRef.current = Date.now();
    lastScreenChangeScoreRef.current = changeScore;
    lastScreenHeartbeatRef.current = !changed && heartbeatDue;
    return true;
  };

  const captureFrameAndSend = () => {
    const video = screenVideoRef.current;
    if (!video || isPausedRef.current || !screenVisionRef.current) {
      return;
    }

    if (stateRef.current === "disconnected") {
      return;
    }

    try {
      if (video.videoWidth === 0 || video.videoHeight === 0) return;

      if (!screenCanvasRef.current) {
        screenCanvasRef.current = document.createElement("canvas");
      }
      const canvas = screenCanvasRef.current;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      // Restrict maximum resolution size to keep payload light for Gemini Live
      const maxDim = 720;
      let width = video.videoWidth;
      let height = video.videoHeight;

      if (width > maxDim || height > maxDim) {
        if (width > height) {
          height = Math.round((height * maxDim) / width);
          width = maxDim;
        } else {
          width = Math.round((width * maxDim) / height);
          height = maxDim;
        }
      }

      canvas.width = width;
      canvas.height = height;

      ctx.drawImage(video, 0, 0, width, height);

      // Local frame-difference gating prevents unchanged screens from being
      // uploaded every two seconds. A sparse heartbeat keeps long static views
      // available when screen sharing is explicitly enabled.
      if (!shouldSendChangedScreenFrame(video)) return;

      // Continuous awareness uses a compact frame. Exact click/OCR tools always
      // take a fresh native screenshot, so this saves bandwidth without reducing
      // mouse-targeting accuracy.
      const dataUrl = canvas.toDataURL("image/jpeg", 0.45);
      const base64 = dataUrl.split(",")[1];

      if (sessionRef.current && stateRef.current !== "disconnected") {
        sessionRef.current.sendVideoFrame(base64, {
          changeScore: lastScreenChangeScoreRef.current,
          heartbeat: lastScreenHeartbeatRef.current,
        });
      }
    } catch (err) {
      console.error("[Screen Capture] Failed drawing frame to canvas:", err);
    }
  };

  const startScreenSharing = async () => {
    if (pickingScreen) return;
    setPickingScreen(true);
    setErrorText(null);
    try {
      // Keep the MediaStream in the renderer where it was created. Live DOM
      // objects cannot cross Electron's contextBridge; returning one from the
      // preload produces an object that video.srcObject correctly rejects.
      // The Electron main process supplies the selected desktop source through
      // setDisplayMediaRequestHandler, while a normal browser shows its picker.
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: 2 }
        },
        audio: false
      });

      const videoTrack = stream.getVideoTracks()[0];
      if (!videoTrack) {
        stream.getTracks().forEach((track) => track.stop());
        throw new Error("The selected screen did not provide a video track.");
      }

      // Keep the old source if the user cancels the switch picker.
      if (screenStreamRef.current) stopScreenSharing();
      screenStreamRef.current = stream;

      const video = document.createElement("video");
      video.srcObject = stream;
      video.muted = true;
      video.playsInline = true;
      video.play().catch(e => console.error("Video play warning:", e));
      screenVideoRef.current = video;

      setIsScreenSharing(true);
      setIsScreenSharingPaused(false);

      // Stop handling when native stop sharing bar button ends
      videoTrack.onended = () => {
        if (screenStreamRef.current === stream) stopScreenSharing();
      };

      // Sample locally every 2.5 seconds; frame-difference gating sends only
      // meaningful changes plus a sparse heartbeat.
      if (screenIntervalRef.current) {
        clearInterval(screenIntervalRef.current);
      }
      screenIntervalRef.current = setInterval(() => {
        captureFrameAndSend();
      }, 2500);

      // Promptly capture first frame immediately
      setTimeout(() => {
        captureFrameAndSend();
      }, 500);

    } catch (e: any) {
      const message = e?.message || String(e);
      // Suppress the user-cancel error (they dismissed the picker). Show a
      // helpful hint for the "not supported" case so the user knows to use
      // voice/text on-demand vision instead.
      if (e?.name === "NotAllowedError" || /denied|cancel/i.test(message)) {
        return; // user cancelled
      }
      console.error("Screen sharing failed:", e);
      if (/not supported/i.test(message)) {
        setErrorText("Screen sharing is unavailable here. You can still ask MYRAA what’s on your screen.");
      } else {
        setErrorText(`Could not capture screen: ${message}`);
      }
    } finally {
      setPickingScreen(false);
    }
  };

  const stopScreenSharing = useCallback(() => {
    if (screenIntervalRef.current) {
      clearInterval(screenIntervalRef.current);
      screenIntervalRef.current = null;
    }

    if (screenStreamRef.current) {
      screenStreamRef.current.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch (e) {}
      });
      screenStreamRef.current = null;
    }

    if (screenVideoRef.current) {
      screenVideoRef.current.pause();
      screenVideoRef.current = null;
    }

    setIsScreenSharing(false);
    setIsScreenSharingPaused(false);
    lastScreenLumaRef.current = null;
    lastScreenFrameSentAtRef.current = 0;
    lastScreenChangeScoreRef.current = 0;
    lastScreenHeartbeatRef.current = false;
  }, []);

  const pauseScreenSharing = () => {
    setIsScreenSharingPaused(true);
  };

  const resumeScreenSharing = () => {
    setIsScreenSharingPaused(false);
    // Refresh first frame immediately
    setTimeout(() => {
      captureFrameAndSend();
    }, 100);
  };

  const [activeEmotion, setActiveEmotion] = useState<MyraaEmotion>("idle");
  const [themeColor, setThemeColor] = useState<string>("charcoal");
  const [userCaption, setUserCaption] = useState<string>("");
  const [characterState, setCharacterState] = useState<"idle" | "thinking" | "talking">("idle");
  // Which character MYRAA appears as (built-in or locally imported), and the studio.
  const [activeCharacterId, setActiveCharacterId] = useState<string | undefined>(undefined);
  const [showStudio, setShowStudio] = useState(false);

  // Server-side settings (agent, presence, companion, onboarding…) and live runtime events.
  const [settingsResolved, setSettingsResolved] = useState(false);
  const [appSettings, setAppSettings] = useState<AppSettings | null>(null);
  const handsAvailable = useRef(false);
  const [showOnboarding, setShowOnboarding] = useState(false);
  const events = useAppEvents();
  const reloadAppSettings = () =>
    api.appSettings()
      .then((s) => {
        setAppSettings(s);
        setActiveCharacterId(s.character?.activeCharacterId || undefined);
        return s;
      })
      .catch(() => null);
  useEffect(() => {
    let disposed = false;
    // Resolve the saved selection before mounting a WebGL renderer. Otherwise
    // a slow settings response can start a second load for a different model.
    queueMicrotask(async () => {
      if (disposed) return;
      void api.permissions().then(view => { if (!disposed) handsAvailable.current = !!view.handsAvailable; }).catch(() => {});
      const settings = await reloadAppSettings();
      if (disposed) return;
      setSettingsResolved(true);
      if (settings && !settings.onboardingComplete) setShowOnboarding(true);
    });
    const bridge = (window as unknown as { myraa?: { onOpenStudio?: (cb: () => void) => () => void } }).myraa;
    const unsubscribe = bridge?.onOpenStudio?.(() => setShowStudio(true));
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, []);
  // Realism and cloth settings apply live to the character in this window.
  const realism = appSettings?.graphics?.realism;
  useEffect(() => {
    if (typeof realism === "number") setCharacterRealism(realism);
  }, [realism]);
  const clothEnabled = appSettings?.physics?.clothEnabled;
  const clothLooseness = appSettings?.physics?.clothLooseness;
  useEffect(() => {
    if (!appSettings) return;
    window.dispatchEvent(new CustomEvent("myraa:app-settings", { detail: appSettings }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clothEnabled, clothLooseness]);
  const handleAppSettingsChange = (patch: AppSettingsPatch) => {
    // Optimistic shallow-per-section merge so toggles respond instantly; the
    // server's validated copy replaces it a moment later.
    setAppSettings((current) => {
      if (!current) return current;
      const next = { ...current } as Record<string, unknown>;
      for (const [key, value] of Object.entries(patch)) {
        const base = (current as unknown as Record<string, unknown>)[key];
        next[key] = value && typeof value === "object" && base && typeof base === "object" ? { ...(base as object), ...(value as object) } : value;
      }
      return next as unknown as AppSettings;
    });
    void api.updateAppSettings(patch).then(setAppSettings).catch((error) => {
      setErrorText(error instanceof Error ? error.message : "Could not save the setting.");
      void reloadAppSettings();
    });
  };

  const [modelCaption, setModelCaption] = useState("");
  const reactedToReply = useRef(false);
  const reactionTimer = useRef<number | undefined>(undefined);
  const playReaction = useCallback((emotion: MyraaEmotion) => {
    window.clearTimeout(reactionTimer.current);
    setActiveEmotion(emotion);
    if (emotion !== "idle") {
      reactionTimer.current = window.setTimeout(() => setActiveEmotion("idle"), REACTION_MS);
    }
  }, []);
  const resetReply = useCallback(() => {
    reactedToReply.current = false;
    setModelCaption("");
    playReaction("idle");
  }, [playReaction]);

  // Wait for a complete cue in the accumulated transcript. A later chunk
  // must not keep extending the gesture, even if it repeats the same words.
  useEffect(() => {
    if (!modelCaption || reactedToReply.current) return;
    const cue = reactionForReply(modelCaption);
    if (cue !== "idle") {
      reactedToReply.current = true;
      playReaction(cue);
    }
  }, [modelCaption, playReaction]);

  const [voiceMode, setVoiceMode] = useState(false);
  const [hearingVoice, setHearingVoice] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  // Myraa recollections database core state
  const [memories, setMemories] = useState<Memory[]>([]);
  const [showMemoryDashboard, setShowMemoryDashboard] = useState<boolean>(false);

  // V2: Settings + wake word state
  const [settings, setSettings] = useState<MyraaSettings>(() => loadSettings());
  const [showSettings, setShowSettings] = useState<boolean>(false);
  // V2: Wake word detector instance (Web Speech API, lives for the app lifetime)
  const wakeDetectorRef = useRef<MyraaWakeWordDetector | null>(null);
  // Ref indirection so the wake-word callback always calls the latest connect
  // handler, regardless of where it's declared in the component body.
  const connectHandlerRef = useRef<() => void>(() => {});

  // Initialize wake detector once on mount.
  useEffect(() => {
    const det = new MyraaWakeWordDetector();
    wakeDetectorRef.current = det;
    return () => {
      det.stop();
    };
  }, []);

  // Start / stop wake word detection when the setting changes.
  useEffect(() => {
    const det = wakeDetectorRef.current;
    if (!det) return;
    if (!showCamera && !chatCamera && settings.wakeWordEnabled && state === "disconnected") {
      det.start({
        phrase: settings.wakePhrase,
        sensitivity: settings.sensitivity,
        onTriggered: () => {
          // When wake word fires, stop detector and connect MYRAA.
          det.stop();
          connectHandlerRef.current();
        },
      });
    } else {
      det.stop();
    }
  }, [settings.wakeWordEnabled, settings.wakePhrase, settings.sensitivity, state, showCamera, chatCamera]);

  // Handle settings changes: persist to localStorage + update state.
  const handleSettingsChange = (patch: Partial<MyraaSettings>) => {
    const next = saveSettings(patch);
    setSettings(next);
  };

  const sessionRef = useRef<MyraaAudioSession | null>(null);
  // State mirrors the ref so the 3D renderer receives new audio analysers immediately.
  const [audioSession, setAudioSession] = useState<MyraaAudioSession | null>(null);

  // Fetch initial recollections from backend database
  useEffect(() => {
    fetch("/api/memories")
      .then(res => res.json())
      .then(data => {
        if (Array.isArray(data)) {
          setMemories(data);
        }
      })
      .catch(err => console.error("Initial persistent recollections load failure:", err));
  }, []);

  const handleAddManualMemory = async (category: MemoryCategory, text: string) => {
    try {
      const resp = await fetch("/api/memories", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ category, text })
      });
      const saved = await resp.json();
      if (saved && saved.id) {
        setMemories((prev) => [...prev, saved]);
      }
    } catch (err) {
      console.error("Manual database recollect upload error:", err);
    }
  };

  const handleDeleteMemory = async (id: string) => {
    try {
      const resp = await fetch(`/api/memories/${id}`, {
        method: "DELETE"
      });
      const resObj = await resp.json();
      if (resObj && resObj.success) {
        setMemories((prev) => prev.filter(m => m.id !== id));
      }
    } catch (err) {
      console.error("Manual memory delete execution failed:", err);
    }
  };

  // Initialize the audio session handlers once on mount
  useEffect(() => {
    const session = new MyraaAudioSession({
      onVoiceActivity: setHearingVoice,
      onStateChange: (newState) => {
        setState(newState);
        if (newState === "disconnected") {
          // Reset captions on disconnect
          setUserCaption("");
          resetReply();
          setCharacterState("idle");
        } else if (newState === "listening") {
          // Short replies can finish speaking before their gesture finishes.
          setCharacterState("idle");
        } else if (newState === "speaking") {
          setCharacterState("talking");
        }
      },
      onTranscription: (role, text) => {
        if (role === "user") {
          setUserCaption(text);
          resetReply();
          setCharacterState("thinking");
        } else if (role === "model") {
          setCharacterState(current => current === "thinking" ? "idle" : current);
          setModelCaption((prev) => prev + text);
          // Clear user caption when model replies
          setUserCaption("");
        }
      },
      onToolCall: (name, args, callback) => {
        console.log(`[App] Tool call triggered: ${name}`, args);
        
        if (name === "changeBackground") {
          const colorName = args.color?.toLowerCase();
          const validColors = ["violet", "crimson", "emerald", "celestial", "gold", "rose", "charcoal"];
          
          if (colorName && validColors.includes(colorName)) {
            setThemeColor(colorName);
            callback({ result: `Successfully shifted aesthetic atmosphere to ${colorName}.` });
          } else {
            callback({ error: `Unsupported color '${colorName}'. Supported themes are: ${validColors.join(", ")}` });
          }
        } else {
          callback({ error: `Tool ${name} is not implemented.` });
        }
      },
      onError: (err) => {
        setErrorText(err);
      },
      onMemorySync: (updatedMemories) => {
        console.log("[App] WebSocket memories sync triggered:", updatedMemories);
        if (Array.isArray(updatedMemories)) {
          setMemories(updatedMemories);
        }
      },
      onScreenVisionState: (visionState, info) => {
        setScreenVisionLiveState(visionState);
        if (info?.error) {
          setErrorText(`MYRAA couldn't see your screen: ${info.error}`);
        } else if (visionState === "ready" && info?.activeWindow) {
          console.log(`[ScreenVision] Looking at: ${info.activeWindow}`);
        }
      }
    });
    sessionRef.current = session;
    setAudioSession(session);

    return () => {
      session.disconnect();
      window.clearTimeout(reactionTimer.current);
      if (sessionRef.current === session) sessionRef.current = null;
    };
  }, [resetReply]);

  const handleToggleConnection = async () => {
    setChatCamera(null);
    setErrorText(null);
    if (!sessionRef.current) return;

    if (state === "disconnected") {
      setVoiceMode(true);
      await sessionRef.current.connect();
    } else {
      sessionRef.current.disconnect();
    }
  };

  const openCamera = useCallback(() => {
    setChatCamera(null);
    if (screenStreamRef.current) stopScreenSharing();
    sessionRef.current?.disconnect();
    setErrorText(null);
    setShowCamera(true);
  }, [stopScreenSharing]);
  useEffect(() => {
    window.addEventListener("myraa:open-camera", openCamera);
    return () => window.removeEventListener("myraa:open-camera", openCamera);
  }, [openCamera]);
  useAutoCamera(showCamera || !!chatCamera, settingsResolved && state === "disconnected" && !isScreenSharing && !pickingScreen
    && !events.stopped && !events.confirmations.length && !showSettings && !showStudio && !showMemoryDashboard
    && !showOnboarding, openCamera);
  useEffect(() => {
    if (events.stopped) { setShowCamera(false); setChatCamera(null); }
  }, [events.stopped]);

  const routeCamera = useCallback((text: string, spoken = false) => {
    const action = mainCameraIntent(text);
    if (!action || showCamera) return false;
    setErrorText(null);
    resetReply();
    setUserCaption("");
    if (action === "motion") {
      setModelCaption(noDrive);
      if (spoken) speakCameraStatus(noDrive);
      setCharacterState("idle");
    } else if (action === "close") {
      setChatCamera(null);
      setModelCaption("OK, camera closed.");
      setCharacterState("idle");
    } else if (document.hidden) {
      setModelCaption("Bring MYRAA into view to use the camera.");
    } else {
      setChatCamera({ action, text, spoken });
      setCharacterState("thinking");
    }
    return true;
  }, [resetReply, showCamera]);
  useEffect(() => {
    const receive = (event: Event) => routeCamera((event as CustomEvent<string>).detail, true);
    window.addEventListener("myraa:chat-camera", receive);
    return () => window.removeEventListener("myraa:chat-camera", receive);
  }, [routeCamera]);
  useEffect(() => {
    const session = sessionRef.current;
    session?.setCameraAnswerActive(!!chatCamera && cameraState !== "disconnected");
    return () => session?.setCameraAnswerActive(false);
  }, [chatCamera, cameraState]);

  const handleSendText = (text: string) => {
    if (openCameraCommand(text)) return openCamera();
    if (routeCamera(text)) return;
    if (chatCamera?.action === "look" && (cameraAudio || characterState === "thinking")) setChatCamera(null);
    setErrorText(null);
    resetReply();
    setUserCaption(text);
    const goal = desktopGoal(text, handsAvailable.current);
    if (goal) {
      void api.startTask(goal).catch((error) => setErrorText(error instanceof Error ? error.message : "Could not start the desktop task."));
      return;
    }
    const session = sessionRef.current;
    if (!session) return;
    session.sendText(text);
    if (state === "disconnected") {
      setVoiceMode(false);
      void session.connect(false);
    }
  };

  // V2: keep the ref in sync so the wake-word callback calls this exact handler.
  connectHandlerRef.current = handleToggleConnection;

  const status = showCamera
    ? (cameraState === "disconnected" ? "Camera" : cameraState === "speaking" ? "Speaking" : cameraState === "connecting" ? "Connecting" : "Connected")
    : state === "disconnected" ? "Standby"
    : state === "connecting" ? "Connecting"
    : state === "speaking" ? "Speaking"
    : hearingVoice ? "Hearing you"
    : characterState === "thinking" ? "Thinking"
    : voiceMode ? "Listening" : "Connected";
  const shareLabel = isScreenSharing ? "Stop sharing" : "Share screen";
  const visionLabel = screenVisionLiveState === "capturing" ? "Looking at your screen"
    : screenVisionLiveState === "ready" ? "Screen captured"
    : screenVisionLiveState === "error" ? "Couldn’t see your screen" : "";

  return (
    <div
      id="myraa-holographic-desktop"
      className="companion-ui"
      data-theme={themeColor}
      data-session={showCamera ? cameraState : state}
      data-camera={showCamera ? "on" : "off"}
      data-motion={settings.animations ? "on" : "off"}
    >
      {showStudio && (
        <CharacterStudio
          initialCharacterId={activeCharacterId}
          onClose={() => {
            setShowStudio(false);
            void reloadAppSettings();
          }}
          onActiveCharacterChange={(id) => setActiveCharacterId(id)}
        />
      )}

      <SceneBackground settings={settings} paused={showStudio} />
      <main className="character-stage" aria-label="3D character">
        {settingsResolved && (
          <MyraaCoreVisualizer
            session={showCamera || cameraAudio ? cameraAudio : audioSession}
            state={showCamera || cameraAudio ? cameraState : state}
            appSettings={appSettings}
            paused={showStudio}
            controlsEnabled={!showStudio && !showSettings && !showMemoryDashboard && !showOnboarding && !events.confirmations.length}
            activeEmotion={activeEmotion}
            onTap={playReaction}
            characterState={showCamera || cameraAudio ? (cameraState === "speaking" ? "talking" : "idle") : hearingVoice ? "idle" : characterState}
            reflectionStrength={settings.characterShine / 50}
            characterId={activeCharacterId}
            onOpenStudio={() => setShowStudio(true)}
          />
        )}
      </main>

      <header className="companion-brand">
        <svg aria-hidden viewBox="0 0 40 36" fill="none" width="40" height="36">
          <defs>
            <linearGradient id="myraa-wing" x1="0" y1="0" x2="0.85" y2="1">
              <stop stopColor="#f1ecff" />
              <stop offset="1" stopColor="#9580ff" />
            </linearGradient>
          </defs>
          <path d="M2 29 7.8 7.5c.5-1.8 2.8-2.3 4-1L20 17l8.2-10.5c1.2-1.3 3.5-.8 4 1L38 29h-7.2l-3.1-12.2L20 26l-7.7-9.2L9.2 29Z" fill="url(#myraa-wing)" />
          <path d="m20 0 1.5 4.1L25.6 6l-4.1 1.5L20 12l-1.6-4.5L14.5 6l3.9-1.9Z" fill="#e5d5ff" />
        </svg>
        <h1>MYRAA</h1>
        <span className="session-status" role="status"><i aria-hidden />{status}</span>
      </header>

      <nav className="companion-tools" aria-label="Companion tools">
        <button
          type="button"
          aria-label="Settings"
          data-hint="Settings"
          aria-haspopup="dialog"
          aria-expanded={showSettings}
          onClick={() => setShowSettings(true)}
        >
          <SettingsIcon aria-hidden size={22} strokeWidth={1.7} />
        </button>
        <button
          type="button"
          aria-label={shareLabel}
          data-hint={shareLabel}
          aria-pressed={isScreenSharing}
          onClick={isScreenSharing ? stopScreenSharing : startScreenSharing}
          disabled={pickingScreen && !isScreenSharing}
        >
          <MonitorUp aria-hidden size={22} strokeWidth={1.7} />
          {visionLabel && <span className="vision-dot" data-vision={screenVisionLiveState} title={visionLabel} role="status" aria-label={visionLabel} />}
        </button>
        <button
          type="button"
          aria-label="Open ESP32 camera"
          data-hint={state !== "disconnected" || isScreenSharing ? "Switch to ESP32-CAM and end sharing" : "Open ESP32-CAM or ask “What do you see?” for one frame"}
          disabled={pickingScreen}
          onClick={openCamera}
        >
          <Camera aria-hidden size={22} strokeWidth={1.7} />
        </button>
      </nav>

      {showCamera && (
        <CameraView onAudio={onCameraAudio} onClose={() => setShowCamera(false)} />
      )}
      {!showCamera && chatCamera && (
        <ChatCamera request={chatCamera} onAudio={onCameraAudio}
          onReply={text => { setModelCaption(text); setUserCaption(""); setCharacterState("idle"); }}
          onClose={() => { setChatCamera(null); setCharacterState("idle"); }}
          onLightOff={() => routeCamera("camera light off")} />
      )}

      {isScreenSharing && (
        <aside className="share-panel" aria-label="Screen sharing">
          <div className="share-heading">
            <span role="status">{isScreenSharingPaused ? "Sharing paused" : !screenVisionMode || state === "disconnected" ? "Preview only" : "Sharing screen"}</span>
            <button type="button" onClick={stopScreenSharing} aria-label="Stop screen sharing"><X size={16} /></button>
          </div>
          <video
            ref={el => {
              if (el && el.srcObject !== screenStreamRef.current) el.srcObject = screenStreamRef.current;
            }}
            className={isScreenSharingPaused ? "is-paused" : ""}
            muted autoPlay playsInline
          />
          <div className="share-actions">
            <button type="button" onClick={isScreenSharingPaused ? resumeScreenSharing : pauseScreenSharing}>
              {isScreenSharingPaused ? <Play size={14} /> : <Pause size={14} />}
              {isScreenSharingPaused ? "Resume" : "Pause"}
            </button>
            <button type="button" disabled={pickingScreen} onClick={startScreenSharing}>
              <RefreshCw size={14} /> Switch
            </button>
            <button type="button" onClick={stopScreenSharing}><Square size={12} /> Stop</button>
          </div>
          <label>
            Let MYRAA see this screen
            <input type="checkbox" checked={screenVisionMode} onChange={e => setScreenVisionMode(e.target.checked)} />
          </label>
        </aside>
      )}

      <ConversationDock
        state={state}
        modelCaption={modelCaption}
        userCaption={userCaption}
        error={errorText}
        onDismiss={() => setErrorText(null)}
        onSend={handleSendText}
        onToggle={handleToggleConnection}
      />

      {/* Recollections sliding core panel */}
      <MemoryDashboard
        isOpen={showMemoryDashboard}
        onClose={() => setShowMemoryDashboard(false)}
        memories={memories}
        onAddMemory={handleAddManualMemory}
        onDeleteMemory={handleDeleteMemory}
        themeColor={themeColor}
      />

      {/* What MYRAA is doing on the PC, plus approval requests (always shown). */}
      <TaskHud
        events={events}
        showHud={appSettings?.autonomy.showTaskHud ?? true}
        emergencyShortcut={appSettings?.autonomy.emergencyShortcut}
      />

      {/* V2: Settings sliding core panel */}
      <SettingsPanel
        isOpen={showSettings}
        onClose={() => setShowSettings(false)}
        settings={settings}
        onChange={handleSettingsChange}
        appSettings={appSettings}
        onAppSettingsChange={handleAppSettingsChange}
        onPreviewReaction={(emotion) => {
          setShowSettings(false);
          playReaction(emotion);
        }}
        onOpenMemories={() => {
          setShowSettings(false);
          setShowMemoryDashboard(true);
        }}
        onOpenStudio={() => {
          setShowSettings(false);
          setShowStudio(true);
        }}
        onRestartOnboarding={() => {
          setShowSettings(false);
          setShowOnboarding(true);
        }}
        themeColor={themeColor}
      />

      <AnimatePresence>
        {!showCamera && showOnboarding && appSettings && (
          <Onboarding
            appSettings={appSettings}
            onAppSettingsChange={handleAppSettingsChange}
            settings={settings}
            onChange={handleSettingsChange}
            onActiveCharacterChange={(id) => setActiveCharacterId(id)}
            onFinish={() => setShowOnboarding(false)}
          />
        )}
      </AnimatePresence>
    </div>
  );
}
