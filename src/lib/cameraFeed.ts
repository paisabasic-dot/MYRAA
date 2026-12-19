import { useCallback, useEffect, useRef, useState } from "react";
import { defaultCameraWidth, isCameraWidth } from "../../shared/camera";
import { CameraClarity } from "./cameraClarity";
import { ExposureCheck, exposureProblem, type FrameReading } from "./cameraCapture";

const autoKey = "myraa.camera.autoOpen";
const resolutionKey = "myraa.camera.resolution.v4";
const assistKey = "myraa.camera.assist";
export function autoCameraEnabled() {
  return localStorage.getItem(autoKey) !== "off";
}
export function setAutoCameraEnabled(enabled: boolean) {
  localStorage.setItem(autoKey, enabled ? "on" : "off");
}

/** Once per USB attachment. Leaving the preview intentionally suppresses reopening. */
export function useAutoCamera(visible: boolean, idle: boolean, open: () => void) {
  const consumed = useRef(false);
  useEffect(() => {
    if (visible) consumed.current = true;
    if (visible || !idle || !("myraa" in window) || !autoCameraEnabled()) return;
    const abort = new AbortController();
    let timer: number;
    async function poll() {
      if (!document.hidden) {
        try {
          const res = await fetch("/api/camera/presence", { signal: abort.signal });
          if (res.ok) {
            const { port } = await res.json();
            if (abort.signal.aborted) return;
            if (!port) consumed.current = false;
            else if (!document.hidden && !consumed.current) {
              consumed.current = true;
              open();
            }
          }
        } catch { /* A server restart is not a USB disconnect. */ }
      }
      if (!abort.signal.aborted) timer = window.setTimeout(poll, 1000);
    }
    void poll();
    return () => {
      abort.abort();
      window.clearTimeout(timer);
    };
  }, [visible, idle, open]);
}

export function measureScene(rgba: Uint8ClampedArray, previous?: Uint8Array) {
  const pixels = new Uint8Array(rgba.length / 4);
  let sum = 0, changes = 0;
  for (let i = 0; i < pixels.length; i++) {
    const j = 4 * i;
    const luma = Math.round(0.21 * rgba[j] + 0.72 * rgba[j + 1] + 0.07 * rgba[j + 2]);
    pixels[i] = luma;
    sum += luma;
    if (previous && Math.abs(luma - previous[i]) > 22) changes++;
  }
  const light = sum / pixels.length;
  // If an image is nearly black, multiplying it only amplifies noise.
  const sorted = pixels.slice().sort();
  const peak = sorted[Math.floor(sorted.length * .98)] ?? 0;
  const floor = sorted[Math.floor(sorted.length * .02)] ?? 0;
  const gain = peak < 8 ? 1 : Math.max(1, Math.min(2.3, 104 / Math.max(light, 1)));
  return {
    pixels,
    mean: light, peak, floor,
    gain,
    lighting: light < 36 ? "Low light" : light > 226 ? "Very bright" : "Normal light",
    motion: changes / pixels.length > 0.06,
  };
}

function startingWidth(chat: boolean) {
  const saved = Number(localStorage.getItem(resolutionKey));
  // On this sensor SVGA is brighter and exposes several frames in the
  // time it takes to transfer the first XGA/UXGA image over serial.
  return String(!chat && isCameraWidth(saved) ? saved : defaultCameraWidth);
}

export function useCameraFeed(paused: boolean, chat = false) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const socket = useRef<WebSocket | null>(null);
  const lastFrame = useRef(0);
  const lastShared = useRef(0);
  const reading = useRef<FrameReading | null>(null);
  const pending = useRef<{ frame: (f: FrameReading) => void; cancel: () => void } | null>(null);
  const [assist, setAssist] = useState(() => localStorage.getItem(assistKey) !== "off" && sessionStorage.getItem(assistKey) !== "off");
  const allowAssist = useRef(assist);
  const [helping, setHelping] = useState(false);
  const borrowed = useRef<WebSocket | null>(null);
  const renew = useRef<number | undefined>(undefined);
  const releaseAssist = useCallback(() => {
    window.clearInterval(renew.current);
    renew.current = undefined;
    const ws = borrowed.current;
    borrowed.current = null;
    if (ws?.readyState === WebSocket.OPEN) ws.send("light-release");
    setHelping(false);
  }, []);
  const changeAssist = useCallback((enabled: boolean) => {
    if (!enabled) {
      pending.current?.cancel();
      releaseAssist();
    }
    allowAssist.current = enabled;
    setAssist(enabled);
    localStorage.setItem(assistKey, enabled ? "on" : "off");
    sessionStorage.removeItem(assistKey);
  }, [releaseAssist]);
  const [message, setMessage] = useState("Connecting to the camera…");
  const [port, setPort] = useState("");
  const [size, setSize] = useState(0);
  const [fps, setFps] = useState(0);
  const [lighting, setLighting] = useState("");
  const [motion, setMotion] = useState(false);
  const [bright, setBright] = useState(true);
  const correct = useRef(true);
  correct.current = bright;
  const preferred = useRef(startingWidth(chat));
  const [maxWidth, setMaxWidth] = useState(1600);
  const [gain, setGain] = useState(1);
  const boost = useRef(1);
  const [light, setLight] = useState<boolean | null>(null);
  const reportedLight = useRef<boolean | null>(null);
  const [angle, setAngle] = useState(() => Number(localStorage.getItem("myraa.camera.angle")) || 0);
  const orientation = useRef(angle);
  const rotate = useCallback((degrees = 90) => {
    const next = (orientation.current + degrees) % 360;
    orientation.current = next;
    localStorage.setItem("myraa.camera.angle", String(next));
    setAngle(next);
  }, []);
  const [retry, reconnect] = useState(0);
  const restart = useCallback(() => reconnect(n => n + 1), []);

  useEffect(() => {
    if (paused) return;
    let stopped = false, decoding = false, frames = 0, base = 0, motionUntil = 0, generation = 0;
    let previous: Uint8Array | undefined;
    const clarity = new CameraClarity();
    let lastAngle = -1;
    let activity = performance.now();
    boost.current = 1;
    const probe = document.createElement("canvas");
    probe.width = 32;
    probe.height = 24;
    const small = probe.getContext("2d", { willReadFrequently: true })!;
    const output = canvas.current!;
    const ctx = output.getContext("2d", { alpha: false, willReadFrequently: true })!;
    const invalidate = (reason: string) => {
      generation++;
      pending.current?.cancel();
      releaseAssist();
      reading.current = null;
      lastShared.current = 0;
      clarity.reset();
      previous = undefined;
      lastFrame.current = base = frames = 0;
      setMessage(reason);
      reportedLight.current = null;
      setLight(null);
      setFps(0);
      setSize(0);
    };
    invalidate("Connecting to the camera…");
    const ws = socket.current = new WebSocket(`ws://${location.host}/camera`);
    ws.onopen = () => { if (!stopped) ws.send(preferred.current); };
    let retryTimer: number | undefined;
    ws.onclose = () => {
      if (stopped) return;
      invalidate("Camera connection lost. Retrying…");
      retryTimer = window.setTimeout(restart, 600);
    };
    ws.onmessage = async ({ data }) => {
      if (stopped) return;
      if (typeof data === "string") {
        const status = JSON.parse(data);
        setPort(status.port);
        if (isCameraWidth(status.maxWidth)) setMaxWidth(status.maxWidth);
        if (status.message) invalidate(status.message);
        else {
          reportedLight.current = typeof status.light === "boolean" ? status.light : null;
          setLight(reportedLight.current);
        }
        return;
      }
      if (decoding) return;
      const current = generation, received = performance.now();
      decoding = true;
      try {
        const image = await createImageBitmap(data);
        try {
          if (stopped || current !== generation || ws.readyState !== WebSocket.OPEN) return;
          const degrees = orientation.current;
          const sideways = degrees % 180 !== 0;
          const width = sideways ? image.height : image.width;
          const height = sideways ? image.width : image.height;
          if (lastAngle !== degrees || output.width !== width || output.height !== height) {
            lastAngle = degrees;
            clarity.reset();
            output.width = width;
            output.height = height;
            previous = undefined;
          }
          if (degrees) {
            ctx.save();
            ctx.translate(width / 2, height / 2);
            ctx.rotate(degrees * Math.PI / 180);
            ctx.drawImage(image, -image.width / 2, -image.height / 2);
            ctx.restore();
          } else ctx.drawImage(image, 0, 0);
          const now = performance.now();
          activity = now;
          setSize(image.width);
          if (!base) base = now;
          else frames++;
          if (now - base >= 1000) {
            setFps(Math.round(frames * 10_000 / (now - base)) / 10);
            frames = 0;
            base = now;
          }
          small.drawImage(image, 0, 0, 32, 24);
          const scene = measureScene(small.getImageData(0, 0, 32, 24).data, previous);
          // Measure the raw JPEG so display gain can't mask an underexposed shot.
          const next = !previous || scene.gain < boost.current ? scene.gain
            : .6 * boost.current + .4 * scene.gain;
          boost.current = Math.round(next * 20) / 20;
          setGain(boost.current);
          previous = scene.pixels;
          if (scene.motion) motionUntil = now + 1100;
          setLighting(scene.lighting);
          setMotion(now < motionUntil);
          if (correct.current) {
            const frame = ctx.getImageData(0, 0, width, height);
            clarity.apply(frame.data, width, boost.current, now < motionUntil);
            ctx.putImageData(frame, 0, 0);
          } else clarity.reset();
          if (!lastFrame.current) setMessage("");
          lastFrame.current = received;
          reading.current = { time: received, mean: scene.mean, peak: scene.peak, floor: scene.floor, light: reportedLight.current };
          pending.current?.frame(reading.current);
        } finally { image.close(); }
      } catch { /* Skip a damaged JPEG. The watchdog handles a stalled stream. */ }
      finally { decoding = false; }
    };
    const watchdog = window.setInterval(() => {
      if (performance.now() - activity > (lastFrame.current ? 2600 : 5500)) {
        invalidate("Waiting for fresh video…");
        restart();
      }
    }, 350);
    return () => {
      stopped = true;
      window.clearTimeout(retryTimer);
      window.clearInterval(watchdog);
      pending.current?.cancel();
      releaseAssist();
      reading.current = null;
      socket.current = null;
      reportedLight.current = null;
      lastFrame.current = 0;
      ws.close();
      ctx.clearRect(0, 0, output.width, output.height);
    };
  }, [paused, retry, restart, releaseAssist]);

  const snapshot = useCallback(() => {
    const source = canvas.current;
    if (!source || !reading.current || exposureProblem(reading.current) || lastShared.current === lastFrame.current ||
        !lastFrame.current || performance.now() - lastFrame.current > 1800) return null;
    // Fit the AI request limit without reducing the native live preview.
    let frame = source;
    for (const edge of [1024, 640, 320]) {
      const scale = edge / Math.max(source.width, source.height);
      if (scale < 1) {
        frame = document.createElement("canvas");
        frame.width = Math.round(source.width * scale);
        frame.height = Math.round(source.height * scale);
        const ctx = frame.getContext("2d")!;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(source, 0, 0, frame.width, frame.height);
      }
      for (const quality of [.86, .68]) {
        const encoded = frame.toDataURL("image/jpeg", quality).split(",")[1];
        if (encoded && encoded.length <= 174_760) {
          lastShared.current = lastFrame.current;
          return encoded;
        }
      }
    }
    return null;
  }, []);

  // Wait for new decoded images, even if the preview was already streaming.
  // Only the selected image leaves the device when a user asks a question.
  const capture = useCallback((signal: AbortSignal, liveVoice = false) => new Promise<string>((resolve, reject) => {
    const ws = socket.current;
    if (signal.aborted || document.hidden || ws?.readyState !== WebSocket.OPEN) {
      reject(new Error("Camera capture was cancelled."));
      return;
    }
    pending.current?.cancel();
    const check = new ExposureCheck();
    const started = performance.now();
    let illuminated = false;
    const finish = (image: string | null, reason: string) => {
      if (pending.current?.cancel !== cancel) return;
      pending.current = null;
      signal.removeEventListener("abort", cancel);
      window.clearTimeout(timer);
      if (illuminated) {
        if (image && liveVoice && reportedLight.current === true) {
          renew.current = window.setInterval(() => {
            if (document.hidden || ws.readyState !== WebSocket.OPEN) releaseAssist();
            else ws.send("light-extend");
          }, 2400);
        } else releaseAssist();
      }
      if (image) resolve(image);
      else reject(new Error(reason));
    };
    const cancel = () => finish(null, "Camera capture was cancelled.");
    const timer = window.setTimeout(() => finish(null, "No fresh image arrived. Reconnect the camera and try again."), 8500);
    signal.addEventListener("abort", cancel, { once: true });
    pending.current = {
      cancel,
      frame(f) {
        if (document.hidden || signal.aborted || ws.readyState !== WebSocket.OPEN) return cancel();
        if (f.time < started) return;
        const action = check.next(f, allowAssist.current && !borrowed.current);
        if (action === "illuminate") {
          illuminated = true;
          borrowed.current = ws;
          setHelping(true);
          ws.send("light-assist");
        } else if (action === "capture") {
          const problem = exposureProblem(f);
          if (problem) return finish(null, problem);
          try { finish(snapshot(), "Couldn’t prepare the camera image. Try again."); }
          catch { finish(null, "Couldn’t encode the camera image. Try again."); }
        }
      },
    };
  }), [releaseAssist, snapshot]);

  const changeSize = useCallback((value: string) => {
    if (!isCameraWidth(Number(value)) || Number(value) > maxWidth) return;
    preferred.current = value;
    localStorage.setItem(resolutionKey, value);
    if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(value);
  }, [maxWidth]);

  const requestLight = useCallback((on: boolean) => {
    if (reportedLight.current === null || socket.current?.readyState !== WebSocket.OPEN) return "unavailable";
    const automatic = !!borrowed.current;
    if (!on) {
      // Respect an explicit off until the user re-enables assistance or restarts.
      sessionStorage.setItem(assistKey, "off");
      allowAssist.current = false;
      setAssist(false);
    }
    if (automatic) {
      if (on) socket.current.send("light-on");
      pending.current?.cancel();
      releaseAssist();
      if (on) return "requested";
    }
    if (!automatic && reportedLight.current === on) return "unchanged";
    socket.current.send(on ? "light-on" : "light-off");
    return "requested";
  }, [releaseAssist]);

  return {
    canvas, port, size, maxWidth, fps, lighting, motion, bright, setBright, gain: bright ? gain : 1, rotate, angle,
    snapshot, capture, assist, changeAssist, helping, releaseAssist, changeSize, preferred: preferred.current, restart, light, requestLight,
    live: !paused && !message && !!size,
    message: paused ? "Preview paused" : message,
  };
}
