// All distances shared with the moving lights are fractions of the viewport.
export const SHORE = 0.655;
export const VILLAGES = [0.21, 0.845];

export function seededRandom(seed: number) {
  return () => (seed = seed * 16807 % 2147483647) / 2147483647;
}

type Context = CanvasRenderingContext2D;

export function glow(ctx: Context, x: number, y: number, radius: number, color: string) {
  const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius);
  gradient.addColorStop(0, color);
  gradient.addColorStop(1, "transparent");
  ctx.fillStyle = gradient;
  ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2);
}

// Paint once per resize. Keep the landscape sharp even when the moving light
// layer is rendered at a lower resolution.
export function paintLandscape(ctx: Context) {
  const { width: w, height: h } = ctx.canvas;
  const shore = Math.round(SHORE * h);
  const unit = Math.min(w / 960, h / 760);
  const random = seededRandom(451);
  const gradient = (y: number, end: number, stops: [number, string][]) => {
    const fill = ctx.createLinearGradient(0, y, 0, end);
    for (const [offset, color] of stops) fill.addColorStop(offset, color);
    return fill;
  };

  ctx.fillStyle = gradient(0, shore, [
    [0, "#050b24"], [.25, "#0e2155"], [.48, "#284691"], [.67, "#9069c5"],
    [.83, "#ff9fba"], [1, "#ffd7ac"],
  ]);
  ctx.fillRect(0, 0, w, h);
  glow(ctx, .18 * w, .31 * h, .39 * h, "#0b7aadb0");
  glow(ctx, .79 * w, .33 * h, .43 * h, "#5942c785");
  glow(ctx, .49 * w, .29 * h, .44 * h, "#0e113d8a");

  for (let i = 0; i < Math.min(1200, w * h / 1550); i++) {
    const x = random() * w, y = random() * h * .51;
    const power = random() ** 5;
    ctx.globalAlpha = (.25 + power * .73) * (1 - y / (.56 * h));
    if (power > .86) {
      glow(ctx, x, y, unit * 8, "#a2c6ffcb");
      ctx.fillStyle = "#eef6ff";
      ctx.fillRect(x - .4 * unit, y - 3 * unit, .8 * unit, 6 * unit);
      ctx.fillRect(x - 3 * unit, y - .4 * unit, 6 * unit, .8 * unit);
    }
    ctx.fillStyle = "#fffbff";
    ctx.beginPath();
    ctx.arc(x, y, Math.max(.55, unit * (.52 + power * .92)), 0, 2 * Math.PI);
    ctx.fill();
  }
  ctx.globalAlpha = 1;

  // Long, wispy clouds just above the peaks.
  ctx.save();
  ctx.transform(1, -.032, 0, .06, 0, 0);
  for (let i = 0; i < 28; i++) {
    const x = random() * w;
    const y = (.37 + random() * .17) * h;
    glow(ctx, x, (y + x * .032) / .06, (.05 + random() * .14) * w, "#ffc8e232");
  }
  ctx.restore();

  // A sliver of moon with blue earthshine along the unlit limb.
  const moonX = (w > h ? .8 : .87) * w, moonY = .19 * h, r = 26 * unit;
  glow(ctx, moonX, moonY, 6 * r, "#9faaff76");
  glow(ctx, moonX, moonY, 2 * r, "#d5deff7a");
  ctx.save();
  ctx.translate(moonX, moonY);
  ctx.rotate(-.57);
  ctx.beginPath();
  ctx.arc(0, 0, r, 0, Math.PI * 2);
  ctx.fillStyle = "#c5dfff18";
  ctx.fill();
  ctx.beginPath();
  const arc = Math.acos(.22);
  ctx.arc(0, 0, r, arc, Math.PI * 2 - arc);
  ctx.arc(.44 * r, 0, r, Math.PI + arc, Math.PI - arc, true);
  ctx.fillStyle = "#fff9f0";
  ctx.shadowColor = "#cdeaff";
  ctx.shadowBlur = r * .5;
  ctx.fill();
  ctx.restore();

  // Break up each ridge into successively smaller crags. The points also
  // give us the snow line and the ground height for the distant forest.
  function ridge(heights: number[], roughness: number, color: string, haze: string, snow = false) {
    const points: [number, number][] = [[0, heights[0] * h]];
    function slope(x: number, y: number, dx: number, end: number, amount: number) {
      if (dx < 2 * unit) {
        points.push([x + dx, end]);
        return;
      }
      const mid = (y + end) / 2 + (random() - .5) * amount;
      slope(x, y, dx / 2, mid, amount * .6);
      slope(x + dx / 2, mid, dx / 2, end, amount * .6);
    }
    const step = w / (heights.length - 1);
    for (let i = 1; i < heights.length; i++) {
      slope((i - 1) * step, heights[i - 1] * h, step, heights[i] * h, roughness * h);
    }
    ctx.fillStyle = gradient(Math.min(...heights) * h, shore, [[0, color], [1, haze]]);
    ctx.beginPath();
    ctx.moveTo(0, shore);
    for (const [x, y] of points) ctx.lineTo(x, y);
    ctx.lineTo(w, shore);
    ctx.fill();

    if (snow) {
      ctx.save();
      ctx.clip();
      for (let i = 0; i < points.length - 1;) {
        const end = Math.min(points.length - 1, i + 3 + Math.floor(random() * 14));
        const [x, y] = points[i];
        const lit = (points[end][1] - y) * (w / 2 - x) > 0;
        const slope = (x < w / 2 ? -1 : 1) * (random() * 1.7 - .4);
        const depth = Math.max(0, .555 * h - y) * (.1 + random() * .7);
        ctx.fillStyle = lit ? "#ffdeef92" : "#a7b6ff4d";
        ctx.beginPath();
        for (let j = i; j <= end; j++) ctx.lineTo(...points[j]);
        for (let j = end; j >= i; j--) {
          const d = depth * (.25 + .75 * random()) * Math.sin(Math.PI * (j - i) / (end - i));
          ctx.lineTo(points[j][0] + d * slope, points[j][1] + d);
        }
        ctx.fill();
        i = end;
      }
      ctx.restore();
    }
    return points;
  }
  ridge([.48,.49,.54,.51,.55,.53,.56,.58,.54,.49,.52,.46,.5], .05, "#7066a9", "#ffc1d1");
  ridge([.53,.54,.44,.51,.49,.54,.57,.56,.6,.57,.52,.54,.5,.43,.5,.47,.45], .058, "#46498b", "#c398d9", true);
  ridge([.46,.5,.54,.57,.55,.59,.6,.62,.58,.54,.57,.53,.48], .033, "#242c66", "#8577ba");

  function pine(x: number, base: number, height: number) {
    const span = height * (.12 + random() * .1);
    const branches = height > 46 * unit ? 28 : 8;
    ctx.beginPath();
    ctx.moveTo(x, base - height);
    for (const side of [-1, 1]) {
      for (let i = 1; i <= branches; i++) {
        const t = side === -1 ? i / branches : 1 - i / branches;
        const dx = side * span * (.08 + t) * (.64 + random() * .48);
        const dy = base - (1 - t) * height;
        ctx.lineTo(x + dx * .42, dy - height * (side < 0 ? .08 : .025));
        ctx.lineTo(x + dx, dy);
      }
    }
    ctx.fill();
  }
  const forest = ridge([.532,.56,.613,.635,.645,.634,.645,.64,.634,.596,.54], .023, "#101e48", "#1d2350");
  for (const [x, y] of forest) pine(x, y + unit * 3, (3 + random() * 12) * unit);

  // Tiny clusters of warm windows mark the far shore.
  for (const center of VILLAGES) {
    glow(ctx, center * w, shore, unit * 57, "#ff9d8761");
    for (let i = -8; i <= 8; i++) {
      if (i && random() < .22) continue;
      const s = (i ? .22 + random() * .48 : 1.1) * unit;
      const x = center * w + (i ? i * 14 + (random() - .5) * 9 : 0) * unit;
      const y = shore - (i ? 2 + random() * 7 : 2) * unit;
      ctx.fillStyle = "#151835";
      ctx.beginPath();
      ctx.moveTo(x - 9 * s, y);
      ctx.lineTo(x - 9 * s, y - 8 * s);
      ctx.lineTo(x, y - 16 * s);
      ctx.lineTo(x + 9 * s, y - 8 * s);
      ctx.lineTo(x + 9 * s, y);
      ctx.fill();
      glow(ctx, x, y, 17 * s, "#ff904370");
      ctx.fillStyle = "#ffdb90";
      for (let j = -1; j <= 1; j++) {
        if (!i || random() > .38) ctx.fillRect(x + (5 * j - 1.5) * s, y - 6 * s, s * 3, s * 4);
      }
      ctx.fillRect(x - s, y - 11 * s, s * 2, s * 2);
    }
  }

  // Reflect the actual skyline. Horizontal slices become wider and more
  // displaced towards the viewer, like the ripples on a lake at a low angle.
  // Copy the sky once. Reading strips back from the same canvas we paint
  // onto would require a new image snapshot for every strip.
  const mirror = document.createElement("canvas");
  mirror.width = w;
  mirror.height = shore;
  mirror.getContext("2d")!.drawImage(ctx.canvas, 0, 0);
  for (let y = shore; y < h;) {
    const depth = (y - shore) / (h - shore);
    const size = Math.ceil(unit * (.55 + random() * depth * 4));
    const offset = (random() - .5) * (1 + depth * 60) * unit;
    const margin = Math.abs(offset);
    ctx.drawImage(mirror, 0, shore - (y - shore) * 1.48 - size, w, size, offset - margin, y, w + 2 * margin, size);
    y += size;
  }
  ctx.fillStyle = gradient(shore, h, [[0, "#292d625e"], [.34, "#26317b83"], [1, "#050a24e6"]]);
  ctx.fillRect(0, shore, w, h - shore);
  for (let i = 0; i < 1350; i++) {
    const depth = random() ** 1.6;
    ctx.fillStyle = i % 3 ? "#060d3b30" : "#c8dbff35";
    ctx.fillRect(random() * w, shore + depth * (h - shore), (2 + 82 * depth) * random() * unit, (depth + .35) * unit);
  }

  // Dark wooded headlands frame the water, leaving the portrait unobstructed.
  ctx.fillStyle = "#09132f";
  for (const side of [-1, 1]) {
    ctx.save();
    if (side === 1) {
      ctx.translate(w, 0);
      ctx.scale(-1, 1);
    }
    const extent = w * (side === 1 ? .116 : .158);
    const base = h * (side === 1 ? .772 : .744);
    for (let x = 0; x < extent; x += 2 * unit) {
      const t = 1 - x / extent;
      const y = base - (t * .042 + random() * .004) * h;
      pine(x, y + 3 * unit, (4 + t * (random() ** 2 * 103 + 20)) * unit);
      ctx.fillRect(x, y, 3 * unit, base - y);
      ctx.fillRect(x, base, 3 * unit, t * random() * 3 * unit);
    }
    ctx.restore();
  }

  const vignette = ctx.createRadialGradient(w * .5, h * .49, 0, w * .5, h * .49, Math.hypot(w, h) * .53);
  vignette.addColorStop(.38, "transparent");
  vignette.addColorStop(1, "#01052096");
  ctx.fillStyle = vignette;
  ctx.fillRect(0, 0, w, h);
}
