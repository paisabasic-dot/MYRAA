export type FrameReading = {
  time: number;
  mean: number;
  floor: number;
  peak: number;
  light: boolean | null;
};

export function exposureProblem(f: FrameReading) {
  if (f.peak < 12 || (f.mean < 20 && f.peak < 44 && f.peak - f.floor < 32)) {
    return "There’s too little detail to identify anything. Aim the lens at a lit object and check that nothing covers it.";
  }
  if (f.floor > 242) return "The image is washed out. Point the lens away from the light source.";
  return "";
}

/**
 * One decision per newly decoded image, never per timer tick. A camera can
 * have older images queued even after it acknowledges a change of light.
 */
export class ExposureCheck {
  private first?: number;
  private count = 0;
  private requested?: number;
  private lit?: number;
  private litCount = 0;

  next(f: FrameReading, assist: boolean): "wait" | "illuminate" | "capture" {
    this.first ??= f.time;
    this.count++;
    if (this.requested !== undefined) {
      if (f.light === true) {
        this.lit ??= f.time;
        this.litCount++;
        if (this.litCount < 2 || f.time - this.lit < 280) return "wait";
        // Give auto exposure another chance if capture still looks like
        // the unlit frame or the first frame was blown out.
        if ((f.mean < 40 || f.mean > 216) && f.time - this.lit < 1200) return "wait";
      } else if (f.time - this.requested < 3500) return "wait";
      return "capture";
    }
    if (this.count < 2 || f.time - this.first < 150) return "wait";
    // A small bright reflection can coexist with a dark subject.
    if (f.mean < 44 && f.light === false && assist) {
      this.requested = f.time;
      return "illuminate";
    }
    if ((f.mean < 44 || f.mean > 216) && f.time - this.first < 700) return "wait";
    return "capture";
  }
}
