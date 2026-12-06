import { Inject, Injectable } from '@nestjs/common';
import { FLEET_CFG, type IFleetConfig } from '../../config/fleet.config';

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
 * share. `prReviewMaxDispatch` attempts may be made in any rolling `prReviewDispatchWindowMs`, no matter
 * which of the two entry points makes them — a burst of webhook deliveries cannot spend more than the
 * poller's cap, and the poller sees what the webhooks already spent.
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
 *
 * US-003: an attempt that turned out to dispatch nothing — a `REVIEW` the active-job index refused because
 * the head is already being reviewed — gives its slot back through `release`, so a webhook burst cannot
 * spend the instance-wide budget on reviews that never ran. The window is a setting again
 * (`prReviewDispatchWindowMs`), five minutes by default: the restored pre-#584 ceiling.
 */
@Injectable()
export class ReviewDispatchLimiter {
  /** Attempt timestamps (ms), in the order they were made; entries at or before the window cut-off are dropped. */
  private attempts: number[] = [];

  constructor(
    @Inject(FLEET_CFG) private readonly config: Pick<IFleetConfig, 'prReviewMaxDispatch' | 'prReviewDispatchWindowMs'>,
  ) {}

  /** How many dispatch attempts may still be made at `now`. A hint for the caller, never the authority. */
  remaining(now: Date): number {
    this.prune(now);
    return Math.max(0, this.config.prReviewMaxDispatch - this.attempts.length);
  }

  /**
   * Reserves one dispatch attempt made at `now`. True when the rolling window had room — the attempt is
   * stored and counts for the rest of the window; false when it was full, and then nothing is stored. The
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
   * US-003: gives back the most recently recorded attempt, for a dispatch that spent a slot and then found
   * the head already being reviewed. It frees a *slot*, not the caller's own timestamp: the poller and a
   * webhook run interleave, so only the window's total count is meaningful. With nothing held this is a
   * no-op — a release cannot conjure a slot.
   */
  release(): void {
    this.attempts.pop();
  }

  /**
   * Drops the attempts that are a whole window old or older. The cut-off is exclusive — an attempt made
   * exactly `prReviewDispatchWindowMs` ago no longer counts — so a steady stream of one attempt a window
   * never accumulates. The scan keeps the stored order, which is the order the attempts were made in.
   */
  private prune(now: Date): void {
    const cutoff = now.getTime() - this.config.prReviewDispatchWindowMs;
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
