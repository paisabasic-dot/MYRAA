/** Map the sound currently playing to the model's five vowel poses. */
import { measureSpeech, type SpeechFrame, type SpeechTrack } from '../../lib/speechTrack';
import type { LipSyncConfig } from '../config/types';

export interface VisemeWeights {
  a: number;
  i: number;
  u: number;
  e: number;
  o: number;
  openness: number;
}

const unit = (x: number) => Math.max(0, Math.min(1, x));

export class LipSync {
  private waveform = new Float32Array(0);
  private peak = 0.09;
  private open = 0.5;
  private front = 0.3;
  private rounded = 0;
  private readonly current: VisemeWeights = {
    a: 0, i: 0, u: 0, e: 0, o: 0, openness: 0,
  };

  constructor(private config: LipSyncConfig) {}

  setConfig(config: LipSyncConfig): void {
    this.config = config;
  }

  silence(delta: number): VisemeWeights {
    return this.update(null, delta);
  }

  /** The standalone preview uses Web Audio without the streaming player. */
  private liveFrame(analyser: AnalyserNode | null): SpeechFrame | null {
    if (!analyser || analyser.context.state !== 'running') return null;
    if (this.waveform.length !== analyser.fftSize) this.waveform = new Float32Array(analyser.fftSize);
    try {
      analyser.getFloatTimeDomainData(this.waveform);
      return measureSpeech(this.waveform, analyser.context.sampleRate);
    } catch {
      return null;
    }
  }

  update(
    analyser: AnalyserNode | null,
    delta: number,
    speaking = analyser !== null,
    track?: SpeechTrack,
  ): VisemeWeights {
    // A missing frame on the playback timeline is a pause. Never fill it
    // with a repeating mouth cycle or the tail of a smoothed spectrum.
    const frame = speaking ? (track ? track.read() : this.liveFrame(analyser)) : null;
    const { attack, release, gain, noiseFloor, maxWeight, visemeBlendRate } = this.config;
    const rms = frame?.rms ?? 0;
    // Follow changes in voice level over several syllables. Expressing each
    // syllable relative to the recent peak preserves the dips between them.
    this.peak = Math.max(0.055, rms, this.peak * Math.exp(-delta / 0.85));
    const floor = Math.max(noiseFloor, this.peak * 0.04);
    const level = unit((rms - floor) / Math.max(0.001, this.peak - floor));
    const target = frame ? unit(gain * Math.pow(level, 0.72)) * frame.articulation : 0;

    // Blend vowel colour independently of jaw travel. A quiet consonant can
    // close the lips quickly without dragging the previous vowel into it.
    const v = this.current;
    if (frame && target > 0) {
      const blend = v.openness < 0.035 ? 1 : 1 - Math.exp(-visemeBlendRate * 60 * delta);
      this.open += (frame.open - this.open) * blend;
      this.front += (frame.front - this.front) * blend;
      this.rounded += (frame.rounded - this.rounded) * blend;
    }
    const rate = target > v.openness ? attack : release;
    v.openness += (target - v.openness) * (1 - Math.exp(-rate * 60 * delta));
    if (v.openness < 0.008) v.openness = 0;

    // The stronger E and O shapes already move the chin farther than A on
    // the bundled model. Blend with narrower I/U on less open sounds.
    const weight = v.openness * maxWeight;
    const back = 1 - this.front;
    const round = Math.min(back, this.rounded);
    v.a = weight * this.open * (back - round);
    v.e = weight * this.open * this.front;
    v.o = weight * this.open * round;
    v.i = weight * (1 - this.open) * this.front;
    v.u = weight * (1 - this.open) * back;
    return v;
  }

  get weights(): Readonly<VisemeWeights> {
    return this.current;
  }
}
