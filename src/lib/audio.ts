/**
 * Audio handling utility for Myraa Live API Voice stream.
 * Handles:
 * - 16kHz layout sampling for microphone stream.
 * - Raw Little Endian Int16 PCM translation.
 * - 24kHz layout output sampling for model voice playback.
 * - Gapless double-buffer queue scheduler.
 * - Interrupt signal immediate stop.
 * - Input & Output AnalyserNodes for real-time waveform visuals.
 */
import { SpeechTrack } from "./speechTrack";
import { createMicProcessor, MIC_RATE, MicrophoneInput } from "./microphone";
import { loadSettings } from "./settingsStore";

export type LiveState = "disconnected" | "connecting" | "listening" | "speaking";
const PLAYBACK_LEAD = 0.16; // seconds reserved for uneven delivery of streamed PCM
const MAX_PLAYBACK_LEAD = 0.36;
const GAP_GRACE = 0.5;

// PCM Conversion Helper: converts Float32Array [-1.0, 1.0] to signed Int16 Raw PCM Little Endian
function floatTo16BitPCM(input: Float32Array): ArrayBuffer {
  const buffer = new ArrayBuffer(input.length * 2);
  const view = new DataView(buffer);
  let offset = 0;
  for (let i = 0; i < input.length; i++, offset += 2) {
    let s = Math.max(-1, Math.min(1, input[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
  }
  return buffer;
}

/**
 * Streaming pitch shifter that raises pitch by `ratio` without changing speed
 * (lip-sync and timing are kept). A single read head plays the delay line a
 * little faster than real time; when it catches up with the newest audio it
 * jumps back by the lag whose waveform matches best (pitch-period aligned)
 * and crossfades for 5 ms. Only one copy of the voice is audible at a time,
 * so there is no doubling or echo (the comb effect of two free-running heads).
 * State carries across chunks, so chunk boundaries stay seamless.
 */
export class PitchShifter {
  private readonly N = 8192;
  private readonly buf = new Float32Array(8192);
  private written = 0;
  private rp: number;
  private fadeFrom = 0;
  private fadeLeft = 0;
  private readonly W: number; // match window
  private readonly X: number; // crossfade length
  private readonly minLag: number;
  private readonly maxLag: number;
  private readonly minDelay: number;

  constructor(private readonly ratio: number, sampleRate = 24000) {
    const s = sampleRate / 24000;
    this.W = Math.round(240 * s); // 10 ms
    this.X = Math.round(120 * s); // 5 ms
    this.minLag = Math.round(240 * s);
    this.maxLag = Math.round(720 * s); // 30 ms
    this.minDelay = Math.round(400 * s);
    this.rp = -(this.minDelay + this.maxLag);
  }

  reset() {
    this.written = this.fadeLeft = 0;
    this.rp = -(this.minDelay + this.maxLag);
  }

  /** Release the last delayed syllable before resetting for the next reply. */
  drain(): Float32Array | null {
    if (!this.written) return null;
    const tail = this.process(new Float32Array(this.minDelay + this.maxLag));
    this.reset();
    return tail;
  }

  private at(pos: number): number {
    const i = Math.floor(pos);
    const f = pos - i;
    const a = i >= 0 && i < this.written ? this.buf[i % this.N] : 0;
    const b = i + 1 >= 0 && i + 1 < this.written ? this.buf[(i + 1) % this.N] : 0;
    return a + (b - a) * f;
  }

  /** Jump the head back by the best-matching lag and start a crossfade. */
  private splice(): void {
    const base = Math.floor(this.rp);
    let best = this.minLag;
    let bestScore = -Infinity;
    for (let lag = this.minLag; lag <= this.maxLag; lag += 2) {
      let dot = 0;
      let energy = 1e-9;
      for (let k = 0; k < this.W; k += 2) {
        const a = this.at(base + k);
        const b = this.at(base - lag + k);
        dot += a * b;
        energy += b * b;
      }
      const score = dot / Math.sqrt(energy);
      if (score > bestScore) {
        bestScore = score;
        best = lag;
      }
    }
    this.fadeFrom = this.rp;
    this.rp -= best;
    this.fadeLeft = this.X;
  }

  process(input: Float32Array): Float32Array {
    const out = new Float32Array(input.length);
    for (let n = 0; n < input.length; n++) {
      this.buf[this.written % this.N] = input[n];
      this.written++;
      let y: number;
      if (this.fadeLeft > 0) {
        const t = 1 - this.fadeLeft / this.X;
        y = this.at(this.fadeFrom) * (1 - t) + this.at(this.rp) * t;
        this.fadeFrom += this.ratio;
        this.fadeLeft--;
      } else {
        y = this.at(this.rp);
      }
      out[n] = y;
      this.rp += this.ratio;
      if (this.fadeLeft === 0 && this.written - this.rp < this.minDelay) this.splice();
    }
    return out;
  }
}

// Float conversion helper: converts signed Int16 array buffer to Float32Array [-1.0, 1.0]
function pcm16ToFloats(uint8Array: Uint8Array): Float32Array {
  const int16 = new Int16Array(
    uint8Array.buffer,
    uint8Array.byteOffset,
    uint8Array.byteLength / 2
  );
  const floats = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) {
    floats[i] = int16[i] / 32768.0;
  }
  return floats;
}

// Convert ArrayBuffer to Base64 String
function base64ArrayBuffer(arrayBuffer: ArrayBuffer): string {
  let binary = '';
  const bytes = new Uint8Array(arrayBuffer);
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return window.btoa(binary);
}

// Convert Base64 string to Uint8Array
function base64ToUint8Array(base64: string): Uint8Array {
  const binaryString = window.atob(base64);
  const len = binaryString.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes;
}

export class MyraaAudioSession {
  private ws: WebSocket | null = null;
  
  // Audios contexts (separate to match exact required sample rates)
  private inputAudioCtx: AudioContext | null = null;
  private outputAudioCtx: AudioContext | null = null;
  
  // Audio sources & processors
  private micStream: MediaStream | null = null;
  private micSourceNode: MediaStreamAudioSourceNode | null = null;
  private micProcessorNode: AudioWorkletNode | ScriptProcessorNode | null = null;
  private micFilter: BiquadFilterNode | null = null;
  private readonly mic = new MicrophoneInput(
    samples => {
      if (this.ws?.readyState === WebSocket.OPEN && this.liveReady) {
        this.ws.send(JSON.stringify({ audio: base64ArrayBuffer(floatTo16BitPCM(samples)) }));
      }
    },
    (event, rms) => {
      this.emitConversationEvent(event, rms);
      if (event === "user_started_speaking") this.onVoiceActivity?.(true);
      if (event === "user_stopped_speaking") this.onVoiceActivity?.(false);
      if (event === "user_interrupted_myraa") this.handleInterruption();
    },
  );
  // The server can finish generating long before the last sample plays.
  // A local mic pause is never a boundary between two server replies.
  private reply: "idle" | "streaming" | "discarding" = "idle";
  private allowInterruption = true;
  private readonly outputWaveform = new Float32Array(8192); // 341 ms at 24 kHz
  
  // Visualisers
  public inputAnalyser: AnalyserNode | null = null;
  public outputAnalyser: AnalyserNode | null = null;
  /** Use the output device's playback position when available. */
  public readonly speech = new SpeechTrack(() => {
    const ctx = this.outputAudioCtx;
    if (!ctx) return 0;
    const stamp = ctx.getOutputTimestamp?.();
    if (ctx.state !== "running" || !stamp?.performanceTime) return ctx.currentTime;
    const audible = stamp.contextTime + (performance.now() - stamp.performanceTime) / 1000;
    return Math.min(ctx.currentTime, audible);
  });
  private outputGainNode: GainNode | null = null;
  private pitchShifter: PitchShifter | null = null;
  
  // Buffering / Playback details
  private nextStartTime = 0;
  private playbackLead = PLAYBACK_LEAD;
  private hadUnderrun = false;
  private activeSources: AudioBufferSourceNode[] = [];
  private playbackEndTimer?: ReturnType<typeof setTimeout>;
  
  // State Callbacks
  private onStateChange: (state: LiveState) => void;
  private onVoiceActivity?: (speaking: boolean) => void;
  private onTranscription: (role: "user" | "model", text: string) => void;
  private onToolCall: (name: string, args: any, callback: (result: any) => void) => void;
  private onError: (error: string) => void;
  private onMemorySync?: (memories: any[]) => void;
  private onScreenVisionState?: (state: "idle" | "capturing" | "ready" | "error", info: { activeWindow?: string | null; error?: string | null }) => void;
  
  private currentState: LiveState = "disconnected";
  private isActivated = false;
  private useMicrophone = true;
  private liveReady = false;
  private outputReady = false;
  private cameraAnswerActive = false;
  private pendingTextMessages: { text: string; image?: string }[] = [];
  private camera?: { onCommand: (text: string) => void; onTurnComplete: () => void };

  constructor(handlers: {
    onStateChange: (state: LiveState) => void;
    onVoiceActivity?: (speaking: boolean) => void;
    onTranscription: (role: "user" | "model", text: string) => void;
    onToolCall: (name: string, args: any, callback: (result: any) => void) => void;
    onError: (error: string) => void;
    camera?: { onCommand: (text: string) => void; onTurnComplete: () => void };
    onMemorySync?: (memories: any[]) => void;
    onScreenVisionState?: (state: "idle" | "capturing" | "ready" | "error", info: { activeWindow?: string | null; error?: string | null }) => void;
  }) {
    this.onStateChange = handlers.onStateChange;
    this.onVoiceActivity = handlers.onVoiceActivity;
    this.onTranscription = handlers.onTranscription;
    this.onToolCall = handlers.onToolCall;
    this.onError = handlers.onError;
    this.camera = handlers.camera;
    this.onMemorySync = handlers.onMemorySync;
    this.onScreenVisionState = handlers.onScreenVisionState;
  }

  private setState(state: LiveState) {
    this.currentState = state;
    this.onStateChange(state);
  }

  public getState(): LiveState {
    return this.currentState;
  }

  public setCameraAnswerActive(active: boolean) {
    if (active !== this.cameraAnswerActive) {
      this.mic.reset();
      this.onVoiceActivity?.(false);
      this.reply = "idle";
    }
    this.cameraAnswerActive = active;
    if (active && this.currentState === "speaking") this.handleInterruption();
  }

  /**
   * Pushes a compressed JPEG base64 screenshot frame directly to the live WebSocket server.
   */
  public sendVideoFrame(
    base64Data: string,
    metadata: { changeScore?: number; heartbeat?: boolean } = {},
  ) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.liveReady && this.currentState !== "disconnected") {
      this.ws.send(JSON.stringify({ type: "video", video: base64Data, ...metadata }));
    }
  }

  /** Queue typed input; it is flushed once Gemini Live is ready. */
  public sendText(text: string, cameraJpeg?: string) {
    const trimmed = text.trim();
    if (!trimmed) return;
    const message = { text: trimmed, image: this.camera ? cameraJpeg : undefined };

    if (this.currentState === "speaking") {
      this.emitConversationEvent("user_interrupted_myraa");
      this.handleInterruption();
    }

    if (
      this.ws &&
      this.ws.readyState === WebSocket.OPEN &&
      this.liveReady &&
      this.outputReady &&
      this.currentState !== "disconnected"
    ) {
      this.ws.send(JSON.stringify({ type: "text", ...message }));
      return;
    }
    this.pendingTextMessages.push(message);
  }

  private flushPendingTextMessages() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.liveReady || !this.outputReady) return;
    for (const message of this.pendingTextMessages.splice(0)) {
      this.ws.send(JSON.stringify({ type: "text", ...message }));
    }
  }

  // Voice mode requests a microphone; typed mode keeps audio responses without one.
  public async connect(useMicrophone = true) {
    if (this.isActivated) return;
    this.isActivated = true;
    this.useMicrophone = useMicrophone;
    this.setState("connecting");

    try {
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(`${protocol}//${window.location.host}${this.camera ? "/camera/live" : "/live"}`);
      this.ws = socket;
      socket.binaryType = "blob";

      socket.onmessage = async (event) => {
        if (this.ws !== socket) return;
        try {
          const data = JSON.parse(event.data);
          
          // Root Error Handler message
          if (data.type === "error") {
            this.onError(data.error);
            this.disconnect();
            if (data.code === "INVALID_API_KEY") {
              // Keep the current screen stable so the user can read the error.
              // The key gate will be shown naturally on the next app launch.
              console.warn("[Myraa] Gemini rejected the configured API key.");
            }
            return;
          }

          // Handle server-side states
          if (data.type === "status") {
            console.log("[Myraa WS Status]:", data.status);
            if (data.status === "connecting_gemini") {
              this.liveReady = false;
              this.reply = "idle";
            } else if (data.status === "connected") {
              this.liveReady = true;
              this.readyToStream();
            } else if (data.status === "session_closed") {
              this.disconnect();
            }
            return;
          }

          // Handle audio payload (24kHzPCM model response)
          if (data.type === "audio" && data.audio) {
            if (this.cameraAnswerActive || this.reply === "discarding") return;
            this.playAudioPCMChunk(data.audio);
          }

          // Handle interruption signal (e.g. user talked over Myraa)
          if (data.type === "interrupted") {
            this.reply = "idle";
            this.handleInterruption();
          }

          // Turn complete
          if (data.type === "turnComplete") {
            if (this.reply === "streaming") {
              const tail = this.pitchShifter?.drain();
              if (tail) this.scheduleAudio(tail);
              if (!this.hadUnderrun) this.playbackLead = Math.max(PLAYBACK_LEAD, this.playbackLead - 0.02);
            }
            this.reply = "idle";
            this.camera?.onTurnComplete();
            this.schedulePlaybackEnd();
          }

          // Handle live captions transcription
          if (data.type === "transcription") {
            if ((this.cameraAnswerActive || this.reply === "discarding") && data.role === "model") return;
            this.onTranscription(data.role, data.text);
          }

          if (data.type === "cameraCommand" && typeof data.text === "string") {
            this.camera?.onCommand(data.text);
          }
          if (data.type === "openCamera" && !this.camera && this.isActivated) {
            window.dispatchEvent(new Event("myraa:open-camera"));
          }
          if (data.type === "chatCamera" && !this.camera && this.isActivated && typeof data.text === "string") {
            window.dispatchEvent(new CustomEvent("myraa:chat-camera", { detail: data.text }));
          }

          // Handle memory synchronization
          if (data.type === "memory_sync" && data.memories) {
            if (this.onMemorySync) {
              this.onMemorySync(data.memories);
            }
          }

          // Handle Tool Calling
          if (data.type === "toolCall") {
            const { callId, name, args } = data;
            this.onToolCall(name, args, (result) => {
              // Send back execution result to server bridge
              if (this.ws === socket && socket.readyState === WebSocket.OPEN) {
                socket.send(JSON.stringify({
                  type: "toolResponse",
                  id: callId,
                  name: name,
                  output: result
                }));
              }
            });
          }

          // Screen-vision lifecycle events from the server.
          if (data.type === "screenVisionState") {
            if (this.onScreenVisionState) {
              this.onScreenVisionState(data.state, {
                activeWindow: data.activeWindow ?? null,
                error: data.error ?? null,
              });
            }
          }

        } catch (parseError) {
          console.error("Error reading server packet:", parseError);
        }
      };

      socket.onerror = (wsError) => {
        if (this.ws !== socket) return;
        console.error("WebSocket transport error:", wsError);
        this.onError("Holographic network link lost. Please check connection.");
        this.disconnect();
      };

      socket.onclose = () => {
        if (this.ws !== socket) return;
        console.log("WebSocket connection closed");
        this.disconnect();
      };

      // Capture starts on the user's action, in parallel with the network
      // handshake. Audio is only transmitted once both ends are ready.
      try {
        await this.startAudio(socket);
      } catch (error) {
        if (this.ws !== socket) return;
        throw error;
      }

    } catch (e: any) {
      console.error("Connection establish sequence failed:", e);
      this.onError(e.message || "Failed to initialize active channel.");
      this.disconnect();
    }
  }

  private cancelPlaybackEnd() {
    if (this.playbackEndTimer !== undefined) {
      clearTimeout(this.playbackEndTimer);
      this.playbackEndTimer = undefined;
    }
  }

  private schedulePlaybackEnd() {
    if (this.activeSources.length || this.currentState !== "speaking") return;
    this.cancelPlaybackEnd();
    // Keep the microphone protected through short network stalls and the
    // speaker's output latency, even when the source list is already empty.
    // Include the trip back through the input device and mic worklet.
    const tail = Math.max(0.18, (this.outputAudioCtx?.outputLatency || 0) + 0.12);
    const grace = this.reply === "streaming" ? Math.max(GAP_GRACE, tail) : tail;
    const elapsed = Math.max(0, (this.outputAudioCtx?.currentTime ?? 0) - this.nextStartTime);
    this.playbackEndTimer = setTimeout(() => {
      this.playbackEndTimer = undefined;
      this.setState("listening");
    }, Math.max(0, grace - elapsed) * 1000);
  }

  // Interruption triggers: stops all active audio players immediately
  private handleInterruption() {
    this.cancelPlaybackEnd();
    if (this.reply === "streaming") this.reply = "discarding";
    this.pitchShifter?.reset();
    
    // Stop all playing nodes
    this.activeSources.forEach((source) => {
      try {
        source.stop();
      } catch (err) {
        // Already finished or stopped
      }
    });
    this.activeSources = [];
    this.speech.clear();
    this.nextStartTime = 0;
    
    // Set state back to user listening
    if (this.currentState === "speaking") this.setState("listening");
  }

  private readyToStream(): void {
    if (!this.liveReady || !this.outputReady || this.ws?.readyState !== WebSocket.OPEN) return;
    if (this.currentState === "connecting") this.setState("listening");
    // A camera question must arrive with its first image before mic audio.
    this.flushPendingTextMessages();
    this.mic.flush();
  }

  private capture(frame: Float32Array): void {
    if (!this.isActivated || this.cameraAnswerActive || !this.useMicrophone) return;
    if (!this.liveReady || !this.outputReady) {
      this.mic.buffer(frame);
      return;
    }
    if (this.currentState !== "speaking") {
      this.mic.push(frame, null);
      return;
    }
    if (this.allowInterruption && this.outputAnalyser) {
      this.outputAnalyser.getFloatTimeDomainData(this.outputWaveform);
    }
    this.mic.duringPlayback(frame, this.outputWaveform, this.allowInterruption);
  }

  private async startAudio(socket: WebSocket): Promise<void> {
    const Context = window.AudioContext || (window as any).webkitAudioContext;
    if (!Context) throw new Error("Audio is unavailable in this browser.");
    const output: AudioContext = this.outputAudioCtx = new Context({ sampleRate: 24000, latencyHint: "interactive" });
    if (output.state === "suspended") await output.resume();
    if (this.ws !== socket) return;
    this.outputGainNode = output.createGain();
    this.outputAnalyser = output.createAnalyser();
    this.outputAnalyser.fftSize = this.outputWaveform.length;
    this.outputGainNode.connect(this.outputAnalyser);
    this.outputAnalyser.connect(output.destination);

    this.pitchShifter = null;
    void fetch("/api/app-settings")
      .then(r => r.ok ? r.json() : null)
      .then(settings => {
        if (this.ws !== socket) return;
        this.allowInterruption = settings?.voice?.bargeIn !== false;
        const pitch = Number(settings?.voice?.pitch) || 0;
        if (pitch > 0) this.pitchShifter = new PitchShifter(Math.pow(2, Math.min(5, pitch) / 12));
      })
      .catch(() => undefined);

    if (this.useMicrophone) {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error("Microphone access is unavailable in this browser.");
      const input: AudioContext = this.inputAudioCtx = new Context({ sampleRate: MIC_RATE, latencyHint: "interactive" });
      if (input.state === "suspended") await input.resume();
      if (this.ws !== socket) return;
      const preferred = loadSettings().micDeviceId;
      const micError = () => {
        if (this.ws !== socket) return;
        this.onError("The microphone stopped. Check the input device and turn voice on again.");
        this.disconnect();
      };
      // Let the worklet load while the OS opens the microphone. Always stop
      // a late stream if permission resolves after Cancel or a reconnect.
      const [processor, stream] = await Promise.all([
        createMicProcessor(input, frame => {
          if (this.ws === socket) this.capture(frame);
        }, micError),
        navigator.mediaDevices.getUserMedia({
          audio: {
            ...(preferred ? { deviceId: { ideal: preferred } } : {}),
            channelCount: { ideal: 1 },
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        }).then(result => {
          if (this.ws === socket) this.micStream = result;
          else result.getTracks().forEach(track => track.stop());
          return result;
        }),
      ]);
      if (this.ws !== socket) {
        if ("port" in processor) processor.port.close();
        return;
      }
      this.micProcessorNode = processor;
      const track = stream.getAudioTracks()[0];
      if (!track || track.readyState === "ended") throw new Error("The selected microphone is unavailable.");
      track.onended = micError;
      this.micSourceNode = input.createMediaStreamSource(stream);
      this.micFilter = input.createBiquadFilter();
      this.micFilter.type = "highpass";
      this.micFilter.frequency.value = 75;
      this.micFilter.Q.value = Math.SQRT1_2;
      this.micSourceNode.connect(this.micFilter);
      this.inputAnalyser = input.createAnalyser();
      this.inputAnalyser.fftSize = 256;
      this.micFilter.connect(this.inputAnalyser);
      this.micFilter.connect(processor);
      processor.connect(input.destination);
    }
    this.outputReady = true;
    this.readyToStream();
  }

  private emitConversationEvent(event: string, rms?: number) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ type: "conversationEvent", event, rms }));
  }

  // Direct raw PCM chunk scheduled playback at 24kHz
  private playAudioPCMChunk(base64Audio: string) {
    if (!this.outputAudioCtx || !this.outputGainNode) return;

    try {
      const uint8Array = base64ToUint8Array(base64Audio);
      const raw = pcm16ToFloats(uint8Array);
      const floats = this.pitchShifter ? this.pitchShifter.process(raw) : raw;
      if (floats.length) this.scheduleAudio(floats);
    } catch (playbackError) {
      console.error("PCM Chunk buffering/playback failed:", playbackError);
    }
  }

  private scheduleAudio(floats: Float32Array) {
    if (!this.outputAudioCtx || !this.outputGainNode) return;

    const buffer = this.outputAudioCtx.createBuffer(1, floats.length, 24000);
    buffer.getChannelData(0).set(floats);

    const source = this.outputAudioCtx.createBufferSource();
    source.buffer = buffer;

    source.connect(this.outputGainNode);

    const currentTime = this.outputAudioCtx.currentTime;

    const continuing = this.reply === "streaming";
    if (!continuing) this.hadUnderrun = false;
    // Keep adjacent chunks sample-contiguous. Only refill after the
    // previous audio has genuinely run out, never between on-time packets.
    if (!this.nextStartTime || this.nextStartTime <= currentTime) {
      if (continuing && this.nextStartTime) {
        this.hadUnderrun = true;
        this.playbackLead = Math.min(MAX_PLAYBACK_LEAD, this.playbackLead + 0.08);
      }
      this.nextStartTime = currentTime + this.playbackLead;
    }

    const start = this.nextStartTime;
    source.start(start);
    this.nextStartTime += buffer.duration;
    this.reply = "streaming";

    // Keep reference to handle real-time interruptions
    source.onended = () => {
      const index = this.activeSources.indexOf(source);
      if (index < 0) return; // stopped by an interruption or a prior session
      this.activeSources.splice(index, 1);

      this.schedulePlaybackEnd();
    };

    this.cancelPlaybackEnd();
    this.activeSources.push(source);
    if (this.currentState !== "speaking") {
      this.setState("speaking");
    }
    this.speech.schedule(floats, buffer.sampleRate, start);
  }

  // Fully cleanup and release microphones & connection sockets
  public disconnect() {
    this.cancelPlaybackEnd();
    this.onVoiceActivity?.(false);
    this.isActivated = false;
    this.liveReady = false;
    this.outputReady = false;
    this.setState("disconnected");

    // Close WS socket
    if (this.ws) {
      this.ws.onclose = this.ws.onerror = this.ws.onmessage = null;
      try {
        this.ws.close();
      } catch (e) {}
      this.ws = null;
    }

    // Stop and release user microphone streams
    if (this.micStream) {
      this.micStream.getTracks().forEach((track) => {
        try {
          track.onended = null;
          track.stop();
        } catch (e) {}
      });
      this.micStream = null;
    }

    // Disconnect routing nodes
    if (this.micProcessorNode) {
      try {
        if ("port" in this.micProcessorNode) {
          this.micProcessorNode.port.onmessage = null;
          this.micProcessorNode.onprocessorerror = null;
          this.micProcessorNode.port.close();
        } else {
          this.micProcessorNode.onaudioprocess = null;
        }
        this.micProcessorNode.disconnect();
      } catch (e) {}
      this.micProcessorNode = null;
    }

    this.micFilter?.disconnect();
    this.micFilter = null;
    if (this.micSourceNode) {
      try {
        this.micSourceNode.disconnect();
      } catch (e) {}
      this.micSourceNode = null;
    }

    // Close Audio contexts
    if (this.inputAudioCtx) {
      try {
        this.inputAudioCtx.close();
      } catch (e) {}
      this.inputAudioCtx = null;
    }

    if (this.outputAudioCtx) {
      try {
        this.outputAudioCtx.close();
      } catch (e) {}
      this.outputAudioCtx = null;
    }

    this.activeSources = [];
    this.speech.clear();
    this.nextStartTime = 0;
    this.mic.reset();
    this.reply = "idle";
    this.pitchShifter = null;
    this.playbackLead = PLAYBACK_LEAD;
    this.hadUnderrun = false;
    this.allowInterruption = true;
    this.pendingTextMessages = [];
    this.inputAnalyser = null;
    this.outputAnalyser = null;
    this.outputGainNode = null;
  }
}
