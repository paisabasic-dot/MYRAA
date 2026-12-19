import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeft, ArrowUp, Camera, Expand, Lightbulb, LoaderCircle, Mic, Pause, Play, RefreshCw, RotateCw,
  ScanEye, Square, Sun, SunDim, Unplug, Waves,
} from "lucide-react";
import { MyraaAudioSession, type LiveState } from "../lib/audio";
import { autoCameraEnabled, setAutoCameraEnabled, useCameraFeed } from "../lib/cameraFeed";
import { analyzeScene, cameraCommand, mainCameraIntent, noDrive } from "../../shared/camera";
import "./CameraView.css";

interface Props {
  onClose: () => void;
  onAudio?: (session: MyraaAudioSession | null, state: LiveState) => void;
  previewOnly?: boolean;
}

export function CameraView({ onClose, onAudio, previewOnly }: Props) {
  const [paused, setPaused] = useState(false);
  const [hidden, setHidden] = useState(document.hidden);
  const [autoOpen, setAutoOpen] = useState(autoCameraEnabled);
  const [lightRequest, setLightRequest] = useState<boolean | null>(null);
  const feed = useCameraFeed(paused || hidden);
  const viewer = useRef<HTMLDivElement>(null);
  const session = useRef<MyraaAudioSession | null>(null);
  const captureJob = useRef<AbortController | null>(null);
  const [selected, setSelected] = useState("");
  const [voice, setVoice] = useState(false);
  const [state, setState] = useState<LiveState>("disconnected");
  const [draft, setDraft] = useState("");
  const [answer, setAnswer] = useState("");
  const [error, setError] = useState("");
  const [waiting, setWaiting] = useState(false);
  const [notice, setNotice] = useState("");
  const reply = useRef<HTMLParagraphElement>(null);
  const noticeTimer = useRef<number>(0);
  const responseTimer = useRef<number>(0);
  const connected = state !== "disconnected";
  const canAsk = feed.live && !waiting && state !== "connecting";

  const disconnect = useCallback(() => {
    captureJob.current?.abort();
    captureJob.current = null;
    feed.releaseAssist();
    window.clearTimeout(responseTimer.current);
    const active = session.current;
    session.current = null;
    active?.disconnect();
    setVoice(false);
    setWaiting(false);
    setState("disconnected");
    onAudio?.(null, "disconnected");
  }, [onAudio, feed.releaseAssist]);

  useEffect(() => {
    const hide = () => setHidden(document.hidden);
    const resume = () => setPaused(false);
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("myraa:open-camera", resume);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("myraa:open-camera", resume);
      window.clearTimeout(noticeTimer.current);
      disconnect();
    };
  }, [disconnect]);
  useEffect(() => {
    if (!feed.live) {
      setSelected("");
      if (session.current || captureJob.current) disconnect();
    }
  }, [feed.live, disconnect]);
  useEffect(() => {
    if (reply.current) reply.current.scrollTop = reply.current.scrollHeight;
  }, [answer]);
  useEffect(() => {
    if (!voice || !feed.live) return;
    const timer = window.setInterval(() => {
      const active = session.current;
      if (!active || captureJob.current || active.getState() === "connecting") return;
      const image = feed.snapshot();
      if (image) active.sendVideoFrame(image);
    }, 1050);
    return () => window.clearInterval(timer);
  }, [voice, feed.live, feed.snapshot]);

  const notify = useCallback((text: string) => {
    window.clearTimeout(noticeTimer.current);
    setNotice(text);
    noticeTimer.current = window.setTimeout(() => setNotice(""), 2800);
  }, []);
  useEffect(() => {
    if (lightRequest === null) return;
    if (!feed.live || feed.light === lightRequest) {
      setLightRequest(null);
      if (feed.live) notify(lightRequest ? "OK, light on." : "OK, light off.");
      return;
    }
    const timeout = window.setTimeout(() => {
      setLightRequest(null);
      notify("No confirmation from the light. Try again.");
    }, 2500);
    return () => window.clearTimeout(timeout);
  }, [feed.live, feed.light, lightRequest, notify]);

  const changeLight = (on: boolean) => {
    const result = feed.requestLight(on);
    if (result === "requested") setLightRequest(on);
    else if (result === "unchanged") notify(on ? "Light is already on." : "Light is already off.");
    else notify("Waiting for the board to report light controls.");
  };
  const handleCommand = (text: string) => {
    if (mainCameraIntent(text) === "motion") {
      notify(noDrive);
      setAnswer(noDrive);
      return true;
    }
    const command = cameraCommand(text);
    if (!command) return false;
    switch (command) {
      case "close": onClose(); break;
      case "rotate": feed.rotate(/180/.test(text) ? 180 : 90); notify("OK, view rotated."); break;
      case "brighten": feed.setBright(true); notify("OK, brightness increased."); break;
      case "normal": feed.setBright(false); notify("OK, brightness restored."); break;
      case "light-on": changeLight(true); break;
      case "light-off": changeLight(false); break;
      default:
        if (Number(command) > feed.maxWidth) notify("This camera supports up to " + feed.maxWidth + " px.");
        else { feed.changeSize(command); notify("OK, requested " + command + " px video."); }
    }
    return true;
  };

  async function ask(question: string, startVoice = false) {
    if (!question || !canAsk || captureJob.current) return;
    setError("");
    if (handleCommand(question)) return;
    if (previewOnly) return;
    // A new scene description should have no prior caption to anchor it.
    // Keep the session for conversational follow-ups and ongoing live voice.
    if (startVoice || (!voice && (question === analyzeScene || mainCameraIntent(question) === "look"))) disconnect();
    const job = captureJob.current = new AbortController();
    setSelected("");
    setAnswer("");
    setWaiting(true);
    let image: string;
    try {
      image = await feed.capture(job.signal, startVoice || voice);
    } catch (error) {
      if (!job.signal.aborted) {
        setWaiting(false);
        setError(error instanceof Error ? error.message : "No usable camera image arrived.");
      }
      return;
    } finally {
      if (captureJob.current === job) captureJob.current = null;
    }
    if (job.signal.aborted || document.hidden) return disconnect();
    if (!startVoice && !voice) setSelected(image);
    responseTimer.current = window.setTimeout(() => {
      disconnect();
      setError("No answer received. Check your connection and try again.");
    }, 30_000);
    if (!session.current) {
      const active = new MyraaAudioSession({
        onStateChange(next) {
          if (session.current !== active) return;
          if (next === "disconnected") {
            session.current = null;
            feed.releaseAssist();
            setWaiting(false);
            setVoice(false);
            window.clearTimeout(responseTimer.current);
          }
          setState(next);
          onAudio?.(session.current, next);
        },
        onTranscription(role, text) {
          if (session.current !== active) return;
          if (role === "user") setAnswer("");
          else {
            setAnswer(before => before + text);
            window.clearTimeout(responseTimer.current);
            if (!captureJob.current) setWaiting(false);
          }
        },
        onToolCall: (_name, _args, respond) => respond({ error: "Unavailable in camera mode." }),
        onError(message) { if (session.current === active) setError(message); },
        camera: {
          onCommand(text) { if (session.current === active) handleCommand(text); },
          onTurnComplete() {
            if (session.current !== active) return;
            window.clearTimeout(responseTimer.current);
            if (!captureJob.current) setWaiting(false);
          },
        },
      });
      session.current = active;
      setVoice(startVoice);
      active.sendText(question, image);
      void active.connect(startVoice);
    } else {
      session.current.sendText(question, image);
    }
  }

  return (
    <section className="camera-view" aria-label="ESP32-CAM">
      <button type="button" className="camera-back" onClick={onClose}>
        <ArrowLeft size={17} /> {previewOnly ? "Back to setup" : "Back to chat"}
      </button>
      <div className="camera-console">
        <div className="camera-title">
          <h2><Camera size={19} /> ESP32-CAM</h2>
          <span>USB{feed.port && " · " + feed.port}{feed.live && feed.fps > 0 ? ` · ${feed.fps.toFixed(1)} fps` : ""}</span>
        </div>
        <div className="camera-viewport" ref={viewer}>
          <canvas ref={feed.canvas} aria-label="Live ESP32-CAM video" />
          {feed.live ? (
            <>
              <span className="camera-live"><i /> Live</span>
              <div className="camera-stats">
                <span className={feed.lighting !== "Normal light" ? "camera-dim" : ""}>
                  <SunDim size={16} />{feed.gain > 1 ? "Auto brightness ×" + feed.gain.toFixed(1) : feed.lighting}
                </span>
                <span><Waves size={15} />{feed.motion ? "Motion" : "Still"}</span>
              </div>
              {(notice || feed.helping) && <div className="camera-notice" role="status">
                {notice || (voice ? "Auto light · Live voice" : "Auto light · Checking exposure")}
              </div>}
            </>
          ) : (
            <div className="camera-cover" role="status">
              {paused ? <Pause /> : feed.message.includes("USB") ? <Unplug /> : <LoaderCircle className="animate-spin" />}
              <p>{feed.message}</p>
            </div>
          )}
        </div>
        <div className="camera-tools">
          <button type="button" className="camera-pause" aria-label={paused ? "Resume" : "Pause"} onClick={() => setPaused(!paused)}>
            {paused ? <Play size={16} /> : <Pause size={16} />} <span>{paused ? "Resume" : "Pause"}</span>
          </button>
          <select aria-label="Camera resolution" value={feed.size || feed.preferred} disabled={!feed.live} onChange={e => feed.changeSize(e.target.value)}>
            <option value="320">Fast · 320 × 240</option>
            {feed.maxWidth >= 640 && <option value="640">Live · 640 × 480</option>}
            {feed.maxWidth >= 800 && <option value="800">Clear · 800 × 600</option>}
            {feed.maxWidth >= 1024 && <option value="1024">Detail · 1024 × 768</option>}
            {feed.maxWidth >= 1600 && <option value="1600">Max · 1600 × 1200</option>}
          </select>
          <button type="button" className="camera-light" title={feed.light === null ? "Waiting for LED status" : "White LED · Off when you stop the camera"}
            disabled={!feed.live || feed.light === null || lightRequest !== null} aria-pressed={feed.live && !!feed.light}
            onClick={() => changeLight(!feed.light)}>
            {lightRequest !== null ? <LoaderCircle size={16} className="animate-spin" /> : <Lightbulb size={17} />}
            Light {feed.live && feed.light !== null && (feed.light ? "on" : "off")}
          </button>
          <button type="button" title="Auto brightness and noise reduction" aria-label="Auto brightness" aria-pressed={feed.bright}
            onClick={() => feed.setBright(!feed.bright)}><Sun size={18} /></button>
          <button type="button" title={"Rotate 90° · Current " + feed.angle + "°"} aria-label="Rotate video"
            onClick={() => feed.rotate()}><RotateCw size={17} /></button>
          <button type="button" title="Full screen" aria-label="Full screen" disabled={!feed.live}
            onClick={() => viewer.current?.requestFullscreen().catch(() => notify("Full screen unavailable"))}><Expand size={17} /></button>
        </div>
        <div className="camera-connection">
          {"myraa" in window && <label className="camera-auto">
            <input type="checkbox" checked={autoOpen} onChange={e => {
              setAutoOpen(e.target.checked);
              setAutoCameraEnabled(e.target.checked);
            }} />
            Open preview when USB connects
          </label>}
          <button type="button" className="camera-reconnect" title="Restart the USB preview" onClick={() => {
            disconnect();
            setPaused(false);
            setError("");
            setNotice("");
            feed.restart();
          }}><RefreshCw size={13} /> Reconnect</button>
        </div>
      </div>

      <div className="camera-conversation">
        {(error || answer || waiting) && (
          <div className="camera-answer" role={error ? "alert" : "status"}>
            {selected && !error && <img className="camera-selected" alt="Frame used for this answer"
              title="Frame used for this answer" src={"data:image/jpeg;base64," + selected} />}
            <strong>{error ? "Camera chat" : "MYRAA"}</strong>
            <p ref={reply}>{error || answer || (captureJob.current ? "Checking the next camera frames…" :
              state === "connecting" ? "Connecting…" : "Looking at the camera…")}</p>
          </div>
        )}
        {previewOnly ? (
          <div className="camera-ask"><p>Local preview · Return to setup to add a Gemini key for camera questions.</p></div>
        ) : (
          <div className="camera-ask">
            <div className="camera-actions">
              <button type="button" className="camera-analyze" disabled={!canAsk} onClick={() => ask(analyzeScene)}>
                {waiting ? <LoaderCircle className="animate-spin" size={18} /> : <ScanEye size={19} />} Analyze frame
              </button>
              {voice || waiting || (connected && (state === "connecting" || state === "speaking")) ? (
                <button type="button" className="camera-end" onClick={disconnect}>
                  <Square size={14} /> {voice ? "End voice" : "Stop"}
                </button>
              ) : (
                <button type="button" disabled={!canAsk} onClick={() => ask(analyzeScene, true)}>
                  <Mic size={17} /> Live voice
                </button>
              )}
            </div>
            <form onSubmit={e => {
              e.preventDefault();
              if (!canAsk || !draft.trim()) return;
              ask(draft.trim());
              setDraft("");
            }}>
              <input aria-label="Ask MYRAA about the camera" placeholder="Ask about the camera…" maxLength={2000}
                value={draft} onChange={e => setDraft(e.target.value)} />
              <button type="submit" aria-label="Send camera question" disabled={!canAsk || !draft.trim()}>
                <ArrowUp size={19} />
              </button>
            </form>
            <label className="camera-auto camera-assist" title="Use the white LED only when a camera question needs more light. In live voice it can stay on until the session ends.">
              <input type="checkbox" checked={feed.assist} onChange={e => feed.changeAssist(e.target.checked)} />
              Auto light for dim camera questions
            </label>
            <p>{voice
              ? "Sharing microphone and camera with Gemini · 1 fps"
              : "Gemini gets one frame per question or 1 fps with live voice."}</p>
          </div>
        )}
      </div>
    </section>
  );
}
