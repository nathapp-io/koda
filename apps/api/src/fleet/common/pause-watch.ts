/** A tick later than this was not only a busy event loop. Short, because a runner counts as offline after 90 s. */
const LATE_TICK_MS = 30_000;
/** More pauses than this are not remembered: a laptop wakes for a moment many times in one night. */
const MAX_PAUSES = 100;

/** A time in which this process did not run: between two ticks of its own timer. */
export interface Pause {
  from: Date;
  to: Date;
}

export interface PauseWatchOptions {
  /** How often the timer ticks. */
  intervalMs: number;
  /** When the process started; the first grace counts from here. */
  bootedAtMs: number;
  /** How long after the start nothing may be concluded from what is silent. */
  bootGraceMs: number;
  /** The same after a pause. */
  resumeGraceMs: number;
}

/**
 * Tells a timer that the host slept, or that the process was stopped for a while. What is judged by its silence
 * (a runner, a job, a heartbeat) was silent in that time for koda's own reason, so the timer waits out a grace
 * before it concludes anything, as it does after a start. In memory: a new process begins with the grace of a start.
 */
export class PauseWatch {
  private lastTickMs: number;
  private graceUntilMs: number;
  private pauses: readonly Pause[] = [];

  constructor(private readonly options: PauseWatchOptions) {
    this.lastTickMs = options.bootedAtMs;
    this.graceUntilMs = options.bootedAtMs + options.bootGraceMs;
  }

  /**
   * To be called at every tick of the timer, before any guard that can skip the tick: a pause during a run that is
   * still going must be seen too. Answers the pause this tick ended, or null.
   */
  tick(nowMs: number = Date.now()): Pause | null {
    const from = this.lastTickMs;
    this.lastTickMs = nowMs;
    if (nowMs < from) {
      // The clock was set back: a grace that was counted on the old clock must not last for hours.
      this.graceUntilMs = Math.min(this.graceUntilMs, nowMs + this.options.resumeGraceMs);
      return null;
    }
    if (nowMs - from <= this.options.intervalMs + LATE_TICK_MS) return null;
    this.graceUntilMs = Math.max(this.graceUntilMs, nowMs + this.options.resumeGraceMs);
    const pause = { from: new Date(from), to: new Date(nowMs) };
    this.pauses = [...this.pauses, pause].slice(-MAX_PAUSES);
    return pause;
  }

  /** Whether `now` is still inside the grace of the start or of the last pause. */
  inGrace(now: Date): boolean {
    return now.getTime() < this.graceUntilMs;
  }

  /** The pauses this process saw, the oldest first. */
  get recentPauses(): readonly Pause[] {
    return this.pauses;
  }
}
