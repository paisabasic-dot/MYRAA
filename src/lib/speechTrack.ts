/** Acoustic cues for the character. No audio samples are kept or mirrored. */
export interface SpeechFrame {
  rms: number;
  open: number;
  front: number;
  rounded: number;
  /** Reduced for closed-lip hums and unvoiced, high-frequency consonants. */
  articulation: number;
}

export interface SpeechPacket {
  start: number;
  duration: number;
  frames: SpeechFrame[];
}

const sharedTime = () => (performance.timeOrigin + performance.now()) / 1000;
const unit = (x: number) => Math.max(0, Math.min(1, x));

/** RMS in a broad resonant band. Short windows are enough for vowel colour. */
function band(samples: Float32Array, rate: number, centre: number, width: number): number {
  const angle = 2 * Math.PI * centre / rate;
  const alpha = Math.sin(angle) * width / (2 * centre);
  const gain = alpha / (1 + alpha);
  const a1 = 2 * Math.cos(angle) / (1 + alpha);
  const a2 = (1 - alpha) / (1 + alpha);
  let prev = 0, older = 0, sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const y = gain * (samples[i] - (i < 2 ? 0 : samples[i - 2])) + a1 * prev - a2 * older;
    sum += y * y;
    older = prev;
    prev = y;
  }
  return Math.sqrt(sum / samples.length);
}

/** Estimate vowel shape separately from loudness. Fricatives have plenty of
 * energy but need a much smaller opening than voiced vowels. */
export function measureSpeech(samples: Float32Array, rate: number): SpeechFrame {
  let sum = 0;
  for (const x of samples) sum += x * x;
  const rms = Math.sqrt(sum / Math.max(1, samples.length));
  if (rms < 0.001) return { rms: 0, open: 0, front: 0, rounded: 0, articulation: 0 };
  // Pre-emphasis keeps the pitch fundamental from masking the much quieter
  // upper resonances that distinguish e.g. "ee" from "oo".
  const bright = new Float32Array(samples.length);
  for (let i = 1; i < samples.length; i++) bright[i] = samples[i] - 0.97 * samples[i - 1];
  const low = band(bright, rate, 320, 320);
  const vowel = band(bright, rate, 790, 500);
  const mid = band(bright, rate, 1400, 620);
  const high = band(bright, rate, 2550, 1100);
  const air = band(samples, rate, Math.min(5600, rate * 0.36), 3400);
  const body = low + vowel + 1e-6;
  const open = unit((vowel / body - 0.28) / 0.36);
  const front = unit((high / (mid + high + 1e-6) - 0.43) / 0.28);
  const rounded = unit((0.65 - mid / body) / 0.34) * (1 - front);
  const hiss = unit((air / rms - 0.22) * 3);
  const resonance = unit(((mid + high) / body - 0.21) / 0.45);
  const articulation = (0.04 + 0.96 * resonance) * (1 - 0.88 * hiss);
  return { rms, open, front, rounded, articulation };
}

/** The player may queue several seconds of audio before the first word plays.
 * Keep the same start times as the Web Audio sources, including silent gaps. */
export class SpeechTrack {
  private readonly queue: SpeechPacket[] = [];
  private readonly listeners = new Set<(packet: SpeechPacket | null) => void>();

  constructor(private readonly now = sharedTime) {}

  schedule(pcm: Float32Array, sampleRate: number, start: number): void {
    if (!pcm.length) return;
    const duration = pcm.length / sampleRate;
    const count = Math.max(1, Math.round(duration / 0.02));
    const frames: SpeechFrame[] = [];
    for (let i = 0; i < count; i++) {
      const from = Math.floor(i * pcm.length / count);
      const to = Math.floor((i + 1) * pcm.length / count);
      frames.push(measureSpeech(pcm.subarray(from, to), sampleRate));
    }
    const packet = { start, duration, frames };
    this.receive(packet);
    // AudioContext time is local to one window. Translate to a shared clock
    // only for the separate desktop companion, even when the app is hidden.
    if (this.listeners.size) {
      const remote = { ...packet, start: sharedTime() + (start - this.now()) };
      for (const send of this.listeners) send(remote);
    }
  }

  /** A companion opened mid-reply needs buffered syllables as well as new ones. */
  snapshot(): SpeechPacket[] {
    const time = this.now();
    this.trim(time);
    const offset = sharedTime() - time;
    return this.queue.map(packet => ({ ...packet, start: offset + packet.start }));
  }

  mirror(send: (packet: SpeechPacket | null) => void): () => void {
    this.listeners.add(send);
    for (const packet of this.snapshot()) send(packet);
    return () => this.listeners.delete(send);
  }

  receive(packet: SpeechPacket | null): void {
    if (!packet) return this.clear();
    this.trim(this.now());
    this.queue.push(packet);
  }

  private trim(time: number): void {
    while (this.queue.length && this.queue[0].start + this.queue[0].duration <= time) {
      this.queue.shift();
    }
  }

  read(): SpeechFrame | null {
    // Slight anticipation compensates for jaw easing and display latency.
    const time = this.now() + 0.025;
    this.trim(time);
    const packet = this.queue[0];
    if (!packet || time < packet.start) return null;
    const index = Math.floor((time - packet.start) * packet.frames.length / packet.duration);
    return packet.frames[index] ?? null;
  }

  clear(): void {
    this.queue.length = 0;
    for (const send of this.listeners) send(null);
  }
}
