import { glow, seededRandom, SHORE, VILLAGES } from "./auroraLandscape";

const { sin, cos, PI } = Math;

// A curtain is made of vertical shafts of light. Each shaft shares the same
// gradient, but its height, angle and intensity follow the moving folds.
export function createLights(ctx: CanvasRenderingContext2D) {
  const { width: w, height: h } = ctx.canvas;
  const shore = SHORE * h;
  const unit = Math.min(w / 960, h / 620);
  const random = seededRandom(218);
  const stars = Array.from({ length: 38 }, () => ({
    x: random() * w, y: random() * .43 * h, speed: .6 + random() * 1.7, phase: random() * 2 * PI,
  }));
  const ripples = Array.from({ length: 280 }, () => ({
    x: random(), depth: random() ** 1.5, phase: random() * PI * 2, speed: .7 + random(),
  }));

  // Cache each colour ramp at all 256 intensities. Sampling these pixels
  // avoids thousands of gradient draws per frame on software renderers.
  function spectrum(top: string, middle: string, edge: string) {
    const palette = document.createElement("canvas");
    palette.width = palette.height = 256;
    const brush = palette.getContext("2d")!;
    const g = brush.createLinearGradient(0, 0, 256, 0);
    g.addColorStop(0, "transparent");
    g.addColorStop(.31, top);
    g.addColorStop(.62, middle);
    g.addColorStop(.79, edge);
    g.addColorStop(.84, edge);
    g.addColorStop(.9, middle);
    g.addColorStop(1, "transparent");
    brush.fillStyle = g;
    brush.fillRect(0, 0, 256, 256);
    const fade = brush.createLinearGradient(0, 0, 0, 256);
    fade.addColorStop(0, "transparent");
    fade.addColorStop(1, "white");
    brush.globalCompositeOperation = "destination-in";
    brush.fillStyle = fade;
    brush.fillRect(0, 0, 256, 256);
    return new Uint32Array(brush.getImageData(0, 0, 256, 256).data.buffer);
  }
  const mint = spectrum("#9466fc29", "#1be3df88", "#73ffcdff");
  const lilac = spectrum("#e46eff30", "#a071ff96", "#77d8fffa");

  const band = document.createElement("canvas");
  band.width = Math.ceil(w * .59);
  band.height = Math.ceil(h * .54);
  const brush = band.getContext("2d")!;
  const image = brush.createImageData(band.width, band.height);
  const pixels = new Uint32Array(image.data.buffer);

  function curtain(t: number, right: boolean) {
    pixels.fill(0);
    const colors = right ? lilac : mint;
    const lean = Math.min(.32, w / h * .19);
    const drift = .32 * sin(t * .39) + .21 * cos(t * .24);
    for (let x = 0; x < band.width; x++) {
      const u = x / w;
      const fold = 14 * u + drift + .78 * sin(15 * u - t * .28);
      const edge = right
        ? .29 + .11 * u + .072 * sin(fold - .62) + .021 * sin(32 * u + t * .41)
        : .17 + .46 * u + .068 * sin(fold - .51) + .027 * sin(26 * u - t * .37);
      const rays = .7 + .14 * sin(u * 184 + t) + .09 * sin(u * 462 - t * 1.2) + .07 * cos(u * 873 + t);
      const strength = .55 + .25 * sin(fold * 1.6 + t * .3) + .19 * cos(fold * 3 - t * .4);
      const span = h * (.28 + .12 * strength + .12 * rays);
      const base = h * edge;
      const row = Math.floor(255 * rays * strength * Math.min(1, (.59 - u) * 4)) * 256;
      for (let y = Math.max(0, Math.ceil(base - span)); y < base; y++) {
        const column = Math.floor(256 * (1 + (y - base) / span));
        pixels[y * band.width + x] = colors[row + column];
      }
    }
    brush.putImageData(image, 0, 0);
    const sign = right ? -1 : 1;
    const start = (right ? w : 0) - sign * lean * .28 * h;
    ctx.setTransform(sign, 0, sign * lean, 1, start, 0);
    ctx.drawImage(band, 0, 0);
    // Mirror only the light, compressed below the horizon.
    ctx.globalAlpha = .46;
    ctx.setTransform(sign, 0, sign * lean, -.41, start, shore * 1.41);
    ctx.drawImage(band, 0, 0);
    ctx.resetTransform();
    ctx.globalAlpha = 1;
  }

  function meteor(t: number) {
    const cycle = Math.floor(t / 17);
    const progress = (t % 17) / 1.55;
    if (progress > 1) return;
    const x = (cycle % 2 ? .36 : .97) * w - progress * .24 * w;
    const y = (.04 + progress * .18) * h;
    ctx.globalAlpha = .84 * sin(PI * progress);
    const tail = ctx.createLinearGradient(x, y, x + .1 * w, y - .075 * h);
    tail.addColorStop(0, "#e4f7ff");
    tail.addColorStop(1, "transparent");
    ctx.strokeStyle = tail;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + .1 * w, y - .075 * h);
    ctx.stroke();
    glow(ctx, x, y, 4 * unit, "#ffffff");
  }

  return (t: number) => {
    ctx.clearRect(0, 0, w, h);
    curtain(t, false);
    curtain(t + 5, true);

    for (const { x, depth, phase, speed } of ripples) {
      if ((depth < .27 && x < .16) || (depth < .35 && x > .88)) continue;
      const wave = sin(t * speed + phase);
      ctx.globalAlpha = (.12 + .12 * wave) * (1 - depth);
      ctx.fillStyle = x < .5 ? "#76f5ff" : "#d6c1ff";
      ctx.fillRect(x * w, shore + depth * .34 * h + wave * unit, (3 + depth * 45) * unit, unit);
    }
    for (const x of VILLAGES) {
      ctx.fillStyle = "#ffbd76";
      for (let i = 0; i < 38; i++) {
        const depth = i / 38;
        const wave = sin(t * 1.35 + i * 62);
        ctx.globalAlpha = (.55 + wave * .33) * (1 - depth);
        ctx.fillRect(x * w + (wave * 6 - 3) * unit, shore + (depth * depth * 68 + 1) * unit,
          (3 + depth * 10) * unit, unit);
      }
    }
    for (const { x, y, phase, speed } of stars) {
      ctx.globalAlpha = (.5 + .5 * sin(phase + t * speed)) ** 3;
      glow(ctx, x, y, 4 * unit, "#afcaff8a");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(x, y, 1.35 * unit, 1.35 * unit);
    }
    meteor(t + 12);
    ctx.globalAlpha = 1;
  };
}
