/** Keep time against the display clock. Carry sub-frame rounding forward so
 * a target of 24 fps on a 60 Hz screen doesn't become 20 fps indefinitely. */
export class FramePacer {
  private last = 0;
  private due = 0;
  private interval = 0;

  reset(now: number): void {
    this.last = now;
    this.interval = 0;
  }

  step(now: number, fps: number): number {
    const interval = 1000 / fps;
    if (this.interval !== interval) {
      this.interval = interval;
      this.due = this.last + interval;
    }
    const elapsed = now - this.last;
    if (now + 0.75 < this.due || elapsed <= 0) return 0;
    this.last = now;
    // Discard missed frames after a stall instead of rendering a burst.
    this.due = now - this.due >= interval ? now + interval : this.due + interval;
    return elapsed / 1000;
  }
}
