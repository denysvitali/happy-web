/** Runs at once when it has been quiet for `ms`, else once at the end of the
 * window: a lone event lands immediately, a storm costs one run per window. */
export class Throttle {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private last = -Infinity;

  constructor(
    private readonly ms: number,
    private readonly run: () => void,
  ) {}

  soon(): void {
    if (this.timer !== undefined) return;
    const wait = this.last + this.ms - performance.now();
    if (wait <= 0) this.now();
    else this.timer = setTimeout(() => this.now(), wait);
  }

  /** Runs now, taking over a waiting run. */
  now(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.last = performance.now();
    this.run();
  }

  /** Runs a waiting call now; does nothing when none waits. */
  flush(): void {
    if (this.timer !== undefined) this.now();
  }
}
