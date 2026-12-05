import { Inject, Injectable } from '@nestjs/common';
import { FLEET_CFG, type IFleetConfig } from '../../config/fleet.config';

/**
 * US-004: how far back a dispatch attempt still counts against the shared budget. The window is the
 * feature's own rule (`dispatch` is capped per minute, not per pass), so it lives here rather than in
 * the config: `prReviewMaxDispatch` is the count, this is the span it is counted over.
 */
export const DISPATCH_WINDOW_MS = 60_000;

/** The wait a webhook's one re-list makes before it asks for the PRs a second time. */
export const REVIEW_SLEEP_MS = 10_000;

/** The sleep a re-list awaits: injected so a spec can answer at once (a real 10 s wait is a test hazard). */
export type ReviewSleep = (ms: number) => Promise<void>;

/** The DI token of {@link ReviewSleep}. */
export const REVIEW_SLEEP = Symbol('REVIEW_SLEEP');

/** The production sleep: a promise that settles after `ms` milliseconds. */
export const reviewSleep: ReviewSleep = (ms) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * US-004 (spec §"Poller and pass"): the dispatch-attempt budget the poller and the instant webhook path
 * share. `prReviewMaxDispatch` attempts may be made in any rolling minute, no matter which of the two
 * entry points makes them — a burst of webhook deliveries cannot spend more than the poller's cap, and
 * the poller sees what the webhooks already spent.
 *
 * The budget is one API process's (out of scope: a distributed one), so plain in-process state is enough.
 * The store holds only the attempts still inside the window: every call prunes the expired ones first, so
 * a deployment that stops dispatching ends up holding nothing. Attempt timestamps are the attempts' own
 * (the caller hands the clock in), which is what makes the count rolling rather than per pass.
 *
 * Fix round 1 (F1): `record` is a *reservation*, not a report. Checking "may I attempt?" and taking the
 * slot are one synchronous step, because a caller that read `remaining` first would act on a snapshot the
 * other entry point may already have spent — two concurrent runs would then both dispatch the window's
 * last slot. `remaining` therefore stays only a cheap upper bound for a caller's own early exit; the
 * reservation decides.
 */
@Injectable()
export class ReviewDispatchLimiter {
  /** Attempt timestamps (ms), in the order they were made; entries at or before the window cut-off are dropped. */
  private attempts: number[] = [];

  constructor(@Inject(FLEET_CFG) private readonly config: Pick<IFleetConfig, 'prReviewMaxDispatch'>) {}

  /** How many dispatch attempts may still be made at `now`. A hint for the caller, never the authority. */
  remaining(now: Date): number {
    this.prune(now);
    return Math.max(0, this.config.prReviewMaxDispatch - this.attempts.length);
  }

  /**
   * Reserves one dispatch attempt made at `now`. True when the rolling window had room — the attempt is
   * stored and counts for the rest of the minute; false when it was full, and then nothing is stored. The
   * check and the store are one synchronous step, so two runs that ask at the same moment cannot both take
   * the window's last slot.
   */
  record(now: Date): boolean {
    this.prune(now);
    if (this.attempts.length >= this.config.prReviewMaxDispatch) return false;
    this.attempts.push(now.getTime());
    return true;
  }

  /**
   * Drops the attempts that are a whole window old or older. The cut-off is exclusive — an attempt made
   * exactly `DISPATCH_WINDOW_MS` ago no longer counts — so a steady stream of one attempt a minute never
   * accumulates. The scan keeps the stored order, which is the order the attempts were made in.
   */
  private prune(now: Date): void {
    const cutoff = now.getTime() - DISPATCH_WINDOW_MS;
    let kept = 0;
    for (const attempt of this.attempts) {
      if (attempt > cutoff) {
        this.attempts[kept] = attempt;
        kept += 1;
      }
    }
    this.attempts.length = kept;
  }
}
