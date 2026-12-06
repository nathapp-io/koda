import { Injectable, Logger } from '@nestjs/common';

/**
 * US-004: what a webhook knows that a poll does not — the PR and head SHA its delivery named. It is only a
 * list-consistency check (a head GitHub lists a moment after the event is not a reason to sit out the pass
 * until the next tick), never a filter: the step still lists, skips and claims exactly as the poller's does.
 */
export interface ReviewRunHint {
  prNumber: number;
  headSha: string;
}

/** A hint, or `null` for a run that has none (the poller's). */
export type ReviewHint = ReviewRunHint | null;

/** One repo's review pass, as the pass itself runs it; the scheduler owns only when it may run. */
export type ReviewRepoRunner = (repoId: string, hint: ReviewHint) => Promise<void>;

/** The state of a repo's run: what a request that arrives while it is in flight needs to be coalesced into. */
interface ActiveRun {
  /** Settles when the run and every follow-up run it owed have finished. */
  pending: Promise<void>;
  /** True from the moment a request arrived during this run until its follow-up run takes the mark. */
  dirty: boolean;
  /** The hint of the latest request, which is the one the follow-up run carries. */
  hint: ReviewHint;
}

const errorName = (error: unknown): string => (error instanceof Error ? error.name : 'unknown');

/**
 * US-004 (spec §"Poller and pass"): the in-process single-flight of one repo's review pass, shared by the
 * poller and the instant webhook path. A repo is reviewed by one pass at a time — a webhook delivery that
 * arrives while the poller is working the same repo does not start a second pass over it. What it does is
 * mark the repo as owing one more run, so the head it named is looked at once the run in flight ends; a
 * burst coalesces into that one follow-up, carrying the last hint the burst named.
 *
 * The map holds only repos that are running, so an idle API process holds nothing: an entry is created when
 * a run starts and deleted when its last run (the follow-up included) ends, on the error paths too.
 *
 * The scheduler does not hold the pass: a constructor reference would close the cycle pass → scheduler →
 * pass. `FleetPrReviewPass.onModuleInit` binds the runner (`bind`), so `request` — the webhook path — runs
 * the very `runRepo` the poller's step uses.
 *
 * Out of scope (the spec's): a scheduler shared by more than one API process, and debouncing a burst beyond
 * this one follow-up.
 */
@Injectable()
export class ReviewRepoScheduler {
  private readonly logger = new Logger(ReviewRepoScheduler.name);
  private runner: ReviewRepoRunner | null = null;
  /** The repos running right now, with what a request that arrives meanwhile must be folded into. */
  private readonly active = new Map<string, ActiveRun>();

  /** The background runner `request` runs; the pass binds its own `runRepo`. */
  bind(runner: ReviewRepoRunner): void {
    this.runner = runner;
  }

  /**
   * Runs `fn` for the repo, unless that repo is running, in which case nothing runs and `false` is answered.
   * The poller's step goes through here, so a repo a webhook is already reviewing is skipped rather than
   * reviewed twice at once. A request that arrives while `fn` runs is folded into one follow-up run of the
   * bound runner after it, exactly as a request during a requested run is.
   */
  async tryRun<T>(repoId: string, fn: () => Promise<T>): Promise<T | false> {
    if (this.active.has(repoId)) return false;
    // A request that lands during this run answers with a promise that settles once the run (and the
    // follow-up it then owes) has ended, so "the work you asked for is done" is true when it answers.
    let settle: () => void = () => undefined;
    const pending = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const entry: ActiveRun = { pending, dirty: false, hint: null };
    this.active.set(repoId, entry);
    try {
      return await fn();
    } finally {
      // The caller (the poller) gets its own result as soon as `fn` settles. Follow-ups a request asked for
      // drain in the background; the entry stays active, and `pending` stays open, until the last one ends.
      if (entry.dirty) {
        void this.followUps(repoId, entry).finally(() => {
          this.active.delete(repoId);
          settle();
        });
      } else {
        this.active.delete(repoId);
        settle();
      }
    }
  }

  /**
   * Runs the repo's pass in the background: now when nothing is running for it, else once more after the run
   * in flight ends, with the last hint requested. The answer settles when that work is finished and never
   * rejects — the caller is a webhook route that has already answered 202.
   */
  request(repoId: string, hint: ReviewHint): Promise<void> {
    const running = this.active.get(repoId);
    if (running !== undefined) {
      running.dirty = true;
      running.hint = hint;
      return running.pending;
    }
    const entry: ActiveRun = { pending: Promise.resolve(), dirty: false, hint };
    this.active.set(repoId, entry);
    entry.pending = this.drive(repoId, entry, hint);
    return entry.pending;
  }

  /** The requested run and whatever it owes; the entry stays until the last of them ends. */
  private async drive(repoId: string, entry: ActiveRun, hint: ReviewHint): Promise<void> {
    try {
      await this.run(repoId, hint);
      await this.followUps(repoId, entry);
    } finally {
      this.active.delete(repoId);
    }
  }

  /**
   * Drains the marks the run collected: one follow-up run per claim of the flag, each with the latest hint.
   * The loop re-checks the flag after every follow-up, so a request that arrives during the follow-up is not
   * lost either.
   */
  private async followUps(repoId: string, entry: ActiveRun): Promise<void> {
    while (entry.dirty) {
      entry.dirty = false;
      await this.run(repoId, entry.hint);
    }
  }

  /**
   * One run of the bound runner. A failed run is a warning naming the repo and the error and nothing else: the
   * next tick or delivery takes the repo again, and the caller (`request`) must never see a rejection.
   */
  private async run(repoId: string, hint: ReviewHint): Promise<void> {
    const runner = this.runner;
    if (runner === null) return;
    try {
      await runner(repoId, hint);
    } catch (error) {
      this.logger.warn(`Auto-review run of repo ${repoId} failed: ${errorName(error)}`);
    }
  }
}
