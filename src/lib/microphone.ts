export const MIC_RATE = 16000;
const FRAME_SIZE = 256; // 16 ms
const STARTUP_FRAMES = 6 * MIC_RATE / FRAME_SIZE;
const LOOKBACK_FRAMES = 10; // 160 ms of consonants before a confirmed interruption
const ECHO_FRAMES = 13; // allow 208 ms for output latency and room reflections
const INTERRUPT_FRAMES = 6; // at least 96 ms of speech above the echo floor

type VoiceEvent = "user_started_speaking" | "user_stopped_speaking" | "user_interrupted_myraa";

/**
 * Check only a sustained interruption candidate. Compare the last 96 ms of
 * 16 kHz mic audio with the 24 kHz speaker history at different delays. A
 * normalized match also catches loud or polarity-inverted speaker leakage.
 */
function matchesSpeaker(frames: Float32Array[], speaker: Float32Array): boolean {
  const mic = new Float32Array(INTERRUPT_FRAMES * FRAME_SIZE / 4);
  let energy = 0, n = 0;
  // Sample both signals at 4 kHz for the comparison only.
  for (let i = frames.length - INTERRUPT_FRAMES; i < frames.length; i++) {
    for (let j = 0; j < FRAME_SIZE; j += 4) {
      const sample = frames[i][j];
      mic[n++] = sample;
      energy += sample * sample;
    }
  }
  for (let offset = speaker.length - mic.length * 6; offset >= 0; offset -= 3) {
    let dot = 0, power = 0;
    for (let i = 0; i < mic.length; i++) {
      const sample = speaker[offset + i * 6];
      dot += sample * mic[i];
      power += sample * sample;
    }
    if (power > 1e-6 && dot * dot > 0.62 ** 2 * energy * power) return true;
  }
  return false;
}

export class MicrophoneInput {
  private readonly pending: Float32Array[] = [];
  private readonly lookback: Float32Array[] = [];
  private noise = 0.0015;
  private readonly outputLevels: number[] = [];
  private overlap = 0;
  private speaking = false;
  private voiced = 0;
  private quiet = 0;

  constructor(
    private readonly send: (samples: Float32Array) => void,
    private readonly event: (name: VoiceEvent, rms: number) => void,
  ) {}

  reset(): void {
    this.pending.length = 0;
    this.lookback.length = 0;
    this.noise = 0.0015;
    this.outputLevels.length = 0;
    this.overlap = this.voiced = this.quiet = 0;
    this.speaking = false;
  }

  /** Retain only recent audio while the Live connection is opening. */
  buffer(frame: Float32Array): void {
    if (this.pending.length >= STARTUP_FRAMES) this.pending.shift();
    this.pending.push(frame);
  }

  flush(): void {
    for (const frame of this.pending) this.push(frame, null);
    this.pending.length = 0;
  }

  /** Use the newest 16 ms to track volume. Keep the rest for echo matching. */
  duringPlayback(frame: Float32Array, speaker: Float32Array, allowInterruption: boolean): void {
    if (!allowInterruption) {
      if (this.speaking) this.stop(0);
      this.lookback.length = this.outputLevels.length = 0;
      this.overlap = this.voiced = 0;
      return;
    }
    const count = FRAME_SIZE * 24000 / MIC_RATE;
    let energy = 0;
    for (let i = speaker.length - count; i < speaker.length; i++) energy += speaker[i] * speaker[i];
    this.push(frame, Math.sqrt(energy / count), speaker);
  }

  /** A null output means MYRAA isn't playing audio. In that case even
   * speech below the local activity threshold always reaches the service. */
  push(frame: Float32Array, output: number | null, speaker?: Float32Array): void {
    let energy = 0;
    for (const sample of frame) energy += sample * sample;
    const rms = Math.sqrt(energy / frame.length);
    const playing = output !== null;
    if (playing) {
      if (this.speaking) this.stop(rms);
      if (!this.lookback.length) this.voiced = 0;
      // The mic usually hears an earlier syllable, even during a pause in
      // playback. Compare with recent peaks instead of the current frame alone.
      this.outputLevels.push(output);
      if (this.outputLevels.length > ECHO_FRAMES) this.outputLevels.shift();
    } else {
      this.outputLevels.length = this.overlap = 0;
    }
    const threshold = Math.max(this.noise * 3, playing ? 0.01 + Math.max(...this.outputLevels) * 0.24 : 0.005);
    const previousVoiced = this.voiced;
    if (rms >= threshold) {
      this.quiet = 0;
      this.voiced++;
    } else {
      this.voiced = 0;
      this.quiet++;
      if (!playing && !this.speaking) {
        this.noise = Math.min(0.006, this.noise + (rms - this.noise) * (rms < this.noise ? 0.15 : 0.025));
      }
    }

    if (playing) {
      this.lookback.push(frame);
      if (this.lookback.length > LOOKBACK_FRAMES) this.lookback.shift();
      // A short click or cough must not cancel the whole answer. Allow an
      // occasional quieter consonant within an intentional interruption.
      this.overlap = this.voiced ? this.overlap + 1 : Math.max(0, this.overlap - 2);
      if (this.overlap < INTERRUPT_FRAMES) return;
      this.overlap = 0;
      if (speaker && matchesSpeaker(this.lookback, speaker)) {
        this.voiced = 0;
        this.lookback.length = 0;
        return;
      }
      this.outputLevels.length = 0;
      this.event("user_interrupted_myraa", rms);
    } else if (this.lookback.length) {
      // A word can straddle the last speaker frame. Retain its onset,
      // but discard old playback leakage if there was no speech.
      if (!previousVoiced || !this.voiced) this.lookback.length = 0;
    }

    if (!this.speaking && this.voiced >= 2) {
      this.speaking = true;
      this.event("user_started_speaking", rms);
    } else if (this.speaking && this.quiet * FRAME_SIZE >= MIC_RATE * 0.32) {
      this.stop(rms);
    }
    for (const buffered of this.lookback) this.send(buffered);
    this.lookback.length = 0;
    if (!playing) this.send(frame);
  }

  private stop(rms: number): void {
    this.speaking = false;
    this.voiced = 0;
    this.event("user_stopped_speaking", rms);
  }
}

/** Use the audio thread in Electron and a small, compatible fallback on
 * older web views. Neither path sends sound to the speakers. */
export async function createMicProcessor(
  context: AudioContext,
  onFrame: (samples: Float32Array) => void,
  onFailure: () => void,
): Promise<AudioWorkletNode | ScriptProcessorNode> {
  if (context.audioWorklet && typeof AudioWorkletNode !== "undefined") {
    try {
      await context.audioWorklet.addModule("/myraa-mic.js");
      const node = new AudioWorkletNode(context, "myraa-mic", {
        channelCount: 1, channelCountMode: "explicit", outputChannelCount: [1],
      });
      node.port.onmessage = ({ data }) => onFrame(data);
      node.onprocessorerror = onFailure;
      return node;
    } catch (error) {
      if (context.state === "closed") throw error;
      console.warn("Using the compatibility microphone processor.", error);
    }
  }
  const node = context.createScriptProcessor(FRAME_SIZE, 1, 1);
  node.onaudioprocess = e => onFrame(e.inputBuffer.getChannelData(0).slice());
  return node;
}
