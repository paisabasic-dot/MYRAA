import { useEffect, useRef, useState } from "react";
import { Lightbulb, X } from "lucide-react";
import { useCameraFeed } from "../lib/cameraFeed";
import { MyraaAudioSession, type LiveState } from "../lib/audio";
import { analyzeScene } from "../../shared/camera";

export type ChatCameraRequest = { action: "look" | "light-on" | "light-off"; text: string; spoken?: boolean };

// Hardware acknowledgements never need a photo or a cloud speech request.
export function speakCameraStatus(text: string) {
  const speech = window.speechSynthesis;
  if (!speech || speech.speaking) return;
  const voice = speech.getVoices().find(v => v.localService && /^en\b/i.test(v.lang));
  if (!voice) return;
  const reply = new SpeechSynthesisUtterance(text);
  reply.voice = voice;
  speech.speak(reply);
}

type Props = {
  request: ChatCameraRequest;
  onClose: () => void;
  onLightOff: () => void;
  onReply: (text: string) => void;
  onAudio: (session: MyraaAudioSession | null, state: LiveState) => void;
};

/** A question in chat shares one enhanced image with the tool-free camera
 * session. Capture ends immediately afterwards unless the user wants light. */
export function ChatCamera(props: Props) {
  const { request } = props;
  const [sent, setSent] = useState<ChatCameraRequest | null>(null);
  const [selected, setSelected] = useState("");
  const [keepLight, setKeepLight] = useState(false);
  const feed = useCameraFeed(sent === request && !keepLight, true);
  const latest = useRef({ feed, props });
  latest.current = { feed, props };

  useEffect(() => {
    let done = false;
    let active: MyraaAudioSession | undefined;
    let answer = "";
    let turnComplete = false;
    const capture = new AbortController();
    setSelected("");
    let askedLight = false;
    const started = performance.now();
    const finish = (text?: string, stay = false) => {
      if (done) return;
      done = true;
      capture.abort();
      window.clearInterval(poll);
      window.clearTimeout(timeout);
      active?.disconnect();
      latest.current.props.onAudio(null, "disconnected");
      if (text) latest.current.props.onReply(text);
      if (stay) setSent(null);
      if (!stay) latest.current.props.onClose();
    };
    const timeout = window.setTimeout(() => finish("Camera analysis timed out. Please try again."), 35_000);
    const poll = window.setInterval(async () => {
      const { feed, props } = latest.current;
      if (done || props.request !== request) return;
      if (document.hidden) return finish("Camera request cancelled while the window was hidden.");
      if (performance.now() - started > 8000) {
        return finish("No fresh ESP32-CAM video. Check the USB connection and close other serial monitors.");
      }
      if (!feed.live) return;
      if (request.action !== "look") {
        const on = request.action === "light-on";
        if (feed.light === on) {
          if (!on && !askedLight) feed.requestLight(false);
          setKeepLight(on);
          if (request.spoken) speakCameraStatus(on ? "OK, the light is on." : "OK, the light is off.");
          return finish(on ? "OK, camera light on." : "OK, camera light off.", on);
        }
        if (feed.light === null) {
          if (performance.now() - started > 3000) finish("The camera has not reported LED support.");
          return;
        }
        if (!askedLight) askedLight = feed.requestLight(on) === "requested";
        return;
      }
      window.clearInterval(poll);
      let image: string;
      try {
        image = await feed.capture(capture.signal);
      } catch (error) {
        if (done || capture.signal.aborted) return;
        const message = error instanceof Error ? error.message : "No usable image arrived.";
        if (request.spoken && !document.hidden) speakCameraStatus(message);
        return finish(message, keepLight);
      }
      if (done || capture.signal.aborted || latest.current.props.request !== request || document.hidden) return;
      setSelected(image);
      setSent(request);
      const complete = () => {
        if (turnComplete && active?.getState() !== "speaking") finish(answer ? undefined : "No description was received.", keepLight);
      };
      active = new MyraaAudioSession({
        onStateChange(state) {
          if (done) return;
          if (state === "disconnected") return finish(answer ? undefined : "Camera chat closed.", keepLight);
          latest.current.props.onAudio(active ?? null, state);
          complete();
        },
        onTranscription(role, text) {
          if (done || role !== "model") return;
          answer += text;
          latest.current.props.onReply(answer);
        },
        onToolCall: (_name, _args, respond) => respond({ error: "No tools in camera chat." }),
        onError: error => finish(error, keepLight),
        camera: { onCommand() {}, onTurnComplete() { turnComplete = true; complete(); } },
      });
      active.sendText(request.text === "/see" ? analyzeScene : request.text, image);
      void active.connect(false);
    }, 60);
    return () => {
      done = true;
      capture.abort();
      window.clearInterval(poll);
      window.clearTimeout(timeout);
      active?.disconnect();
      latest.current.props.onAudio(null, "disconnected");
    };
  }, [request]);

  useEffect(() => {
    const hide = () => { if (document.hidden) latest.current.props.onClose(); };
    document.addEventListener("visibilitychange", hide);
    return () => document.removeEventListener("visibilitychange", hide);
  }, []);

  return (
    <aside className="share-panel chat-camera" aria-label="ESP32-CAM in chat">
      <div className="share-heading">
        <span>ESP32-CAM {feed.port && " · " + feed.port}</span>
        <button type="button" aria-label="Stop camera" onClick={props.onClose}><X size={16} /></button>
      </div>
      <canvas hidden={!feed.live || sent === request} ref={feed.canvas} style={{ objectFit: "contain" }} />
      {sent === request && selected && <img src={"data:image/jpeg;base64," + selected} alt="Frame used for this answer" />}
      <p role="status">{sent === request ? "Analyzing one frame with Gemini…" :
        !feed.live ? feed.message : feed.helping ? "Using camera light for this shot…" :
        request.action === "look" ? "Checking exposure…" :
        feed.light ? "Light on · Local preview" : "Checking light…"}</p>
      {keepLight && <button className="chat-camera-off" type="button" onClick={props.onLightOff}>
        <Lightbulb size={15} /> Turn light off
      </button>}
    </aside>
  );
}
