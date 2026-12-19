import { useEffect, useRef } from "react";

// A still backdrop. Paint it at viewport size, then leave the frame budget to WebGL.
function drawLandscape(canvas: HTMLCanvasElement) {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const ctx = canvas.getContext("2d");
  if (!width || !height || !ctx) return;
  const scale = Math.min(window.devicePixelRatio || 1, 1.5);
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  ctx.scale(scale, scale);

  // Keep stars and ridges in the same place when resizing.
  let seed = 451;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const size = Math.min(width, height);
  const sky = ctx.createLinearGradient(0, 0, 0, height);
  for (const [offset, color] of [
    [0, "#070a1b"], [0.33, "#151939"], [0.57, "#373968"], [0.7, "#756898"],
    [0.8, "#e3a6be"], [1, "#18162d"],
  ] as const) sky.addColorStop(offset, color);
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, width, height);

  const glow = (x: number, y: number, radius: number, color: string) => {
    const haze = ctx.createRadialGradient(x, y, 0, x, y, radius);
    haze.addColorStop(0, color);
    haze.addColorStop(1, "transparent");
    ctx.fillStyle = haze;
    ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2);
  };
  glow(width * 0.48, height * 0.64, height * 0.68, "#a182ff5e");
  glow(width * 0.26, height * 0.76, height * 0.35, "#feacc244");

  // Sparse pinpoints of light and a few larger four-point stars.
  for (let i = 0; i < 320; i++) {
    const x = random() * width;
    const y = random() * height * 0.68;
    const power = random() ** 3;
    if (i > width * height / 3600) continue;
    ctx.globalAlpha = (0.18 + power * 0.72) * (1 - y / height);
    const radius = 0.42 + power * 0.83;
    if (power > 0.87) {
      glow(x, y, 9, "#bcb3ff99");
      ctx.fillStyle = "#e0e0ff";
      ctx.fillRect(x - 0.38, y - 3.3, 0.76, 6.6);
      ctx.fillRect(x - 3.3, y - 0.38, 6.6, 0.76);
    }
    ctx.fillStyle = "#eef2ff";
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;

  // A crescent set well clear of the portrait.
  if (width > height * 0.86) {
    const x = width * 0.8, y = height * 0.23, r = size * 0.024;
    glow(x, y, r * 5, "#bab9ff29");
    glow(x, y, r * 1.8, "#d5d2ff2e");
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(-0.55);
    ctx.beginPath();
    ctx.arc(0, 0, r, Math.PI * 0.42, Math.PI * 1.58);
    ctx.arc(r * 0.5, 0, r, -Math.PI * 0.58, -Math.PI * 1.42, true);
    ctx.fillStyle = "#ece7ff";
    ctx.shadowColor = "#d6c7ff";
    ctx.shadowBlur = 9;
    ctx.fill();
    ctx.restore();
  }

  // Each row is a distant skyline. Subdivide the slopes to avoid straight edges.
  const ridge = (points: number[], top: string, bottom: string) => {
    const step = width / (points.length - 1);
    const slope = (x: number, y: number, span: number, end: number, roughness: number) => {
      if (span <= 1.5) {
        ctx.lineTo(x + span, end);
        return;
      }
      const mid = (y + end) / 2 + (random() - 0.5) * roughness;
      slope(x, y, span / 2, mid, roughness * 0.6);
      slope(x + span / 2, mid, span / 2, end, roughness * 0.6);
    };
    ctx.beginPath();
    ctx.moveTo(0, height);
    ctx.lineTo(0, height * points[0]);
    for (let i = 1; i < points.length; i++) {
      slope((i - 1) * step, height * points[i - 1], step, height * points[i], size * 0.036);
    }
    ctx.lineTo(width, height);
    ctx.closePath();
    const color = ctx.createLinearGradient(0, Math.min(...points) * height, 0, height * 0.87);
    color.addColorStop(0, top);
    color.addColorStop(1, bottom);
    ctx.fillStyle = color;
    ctx.fill();
  };
  ridge([.61, .64, .69, .67, .71, .74, .73, .76, .69, .65, .69, .65, .6], "#514e85", "#b18eb1");
  ridge([.64, .7, .69, .75, .77, .74, .79, .78, .73, .75, .71, .66, .68], "#373b6b", "#8178a4");
  ridge([.7, .72, .78, .78, .8, .83, .81, .83, .77, .78, .74, .73, .68], "#23294e", "#454469");
  ridge([.68, .74, .79, .82, .86, .84, .88, .83, .82, .78, .73], "#11162f", "#21233f");
  ridge([.78, .81, .86, .9, .94, .88, .85, .82, .77], "#0b1025", "#0d1025");

  const vignette = ctx.createRadialGradient(width / 2, height * 0.58, size * 0.18, width / 2, height * 0.58, Math.hypot(width, height) * 0.52);
  vignette.addColorStop(0, "#08092100");
  vignette.addColorStop(1, "#05061ab5");
  ctx.fillStyle = vignette;
  ctx.fillRect(0, 0, width, height);
}

export function Twilight() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current!;
    const observer = new ResizeObserver(() => drawLandscape(canvas));
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);
  return <canvas ref={ref} />;
}
