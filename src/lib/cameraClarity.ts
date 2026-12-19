// A smooth shoulder protects highlights while lifting shadows.
export function shadowCurve(gain: number) {
  const table = new Uint8ClampedArray(256);
  const knee = 90 / gain;
  const slope = gain * (255 - knee) / 165;
  for (let i = 0; i < 256; i++) {
    const t = (i - knee) / (255 - knee);
    table[i] = i <= knee ? i * gain : 90 + 165 * slope * t / (1 + (slope - 1) * t);
  }
  return table;
}

/** Work in sensor pixels before display scaling. No frames are queued. */
export class CameraClarity {
  private luma = new Uint8Array(0);
  private history = new Uint8ClampedArray(0);
  private curve = shadowCurve(1);
  private gain = 1;
  private width = 0;

  reset() { this.width = 0; }

  apply(p: Uint8ClampedArray, width: number, gain: number, moving: boolean) {
    const count = p.length / 4;
    if (this.luma.length !== count) {
      this.luma = new Uint8Array(count);
      this.history = new Uint8ClampedArray(p.length);
      this.reset();
    }
    if (gain !== this.gain) this.curve = shadowCurve(this.gain = gain);
    const y = this.luma, prior = this.history, curve = this.curve;
    const lowLight = Math.min(1, (gain - 1) * .85);
    const blend = !moving && this.width === width && gain > 1;
    this.width = width;
    // Average only similar, stationary samples. A moving edge or a lighting
    // change immediately replaces the corresponding samples in the history.
    for (let j = 0, i = 0; j < count; j++, i += 4) {
      let r = p[i], g = p[i+1], b = p[i+2];
      if (blend) {
        const dr = prior[i] - r, dg = prior[i+1] - g, db = prior[i+2] - b;
        if (Math.abs(dr + 2 * dg + db) < 60 && Math.abs(dr) + Math.abs(dg) + Math.abs(db) < 84) {
          const keep = .32 + lowLight * .34;
          r += dr * keep;
          g += dg * keep;
          b += db * keep;
        }
      }
      prior[i] = r;
      prior[i+1] = g;
      prior[i+2] = b;
      y[j] = (54 * r + 183 * g + 19 * b + 128) >> 8;
    }
    for (let j = 0, i = 0, x = 0; j < count; j++, i += 4) {
      const level = y[j];
      const noise = lowLight * Math.max(0, 1 - level / 115);
      let clean = level;
      if (x && x + 1 < width && j >= width && j + width < count) {
        const left = y[j-1], right = y[j+1], up = y[j-width], down = y[j+width];
        const diff = level - (left + right + up + down) * .25;
        const edge = Math.abs(left - right) + Math.abs(up - down);
        // Suppress isolated grain in low-contrast shadows. Limit sharpening
        // to real edges and cap it to avoid ringing around text.
        if (edge < 24 && Math.abs(diff) < 15) clean -= diff * (.12 + .62 * noise);
        else if (edge > 34) clean += Math.min(5, Math.max(-5, diff * .2));
      }
      const tone = curve[Math.max(0, Math.min(255, Math.round(clean)))];
      // The OV2640 produces red/green speckles in deep shadows. Boost
      // luminance separately so their color doesn't get multiplied.
      const color = 1 - .78 * noise;
      p[i]   = tone + (prior[i] - level) * color;
      p[i+1] = tone + (prior[i+1] - level) * color;
      p[i+2] = tone + (prior[i+2] - level) * color;
      if (++x === width) x = 0;
    }
  }
}
