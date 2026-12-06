import { Inject, Injectable, Logger } from '@nestjs/common';
import { NotFoundAppException, ValidationAppException } from '@nathapp/nestjs-common';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { BudgetPausedException } from '../budgets/budget.exceptions';
import { FleetDispatchException } from '../jobs/fleet-dispatch.exception';
import { bookkeeping } from '../../action-context/audit-coverage';
import type { OpenPullRequest } from '../git-broker/github-app-client';
import { FleetJobsService } from '../jobs/fleet-jobs.service';
import { exceptionResponse } from './dispatch-error';
import { reviewClaimFence } from './review-claim-fence';
import { ReviewClaimFenceError, ReviewClaimLostError } from './review-claim-errors';
import type { FleetRepoRecord } from '../repos/domain/fleet-repo.domain';
import {
  FLEET_PR_REVIEW_REPOSITORY,
  type FleetPrReviewRecord,
  type IFleetPrReviewRepository,
} from './domain/fleet-pr-review.domain';

/** What one repo's pass needs: the pass time, one poll interval, and the calls it may still make (spec call 9). */
export interface DispatchRepoOptions {
  now: Date;
  /**
   * `prReviewClaimStaleMs`: a `pending` row older than this is a claim a dead pass left behind (spec call 8). It also
   * bounds the stale claim's job lookup window (US-006). US-003: it is its own setting, no longer the poll
   * interval — how often the pass runs says nothing about how long a claim may stay unsettled.
   */
  claimStaleMs: number;
  /**
   * An upper bound on this repo's dispatch attempts: the shared budget as the pass last read it. US-004 (fix round
   * 1): this is only the caller's own early exit — it is a snapshot, so two concurrent runs can both hold the same
   * value. `reserveAttempt` is what actually keeps the total inside the budget.
   */
  remaining: number;
  /**
   * Reserves one dispatch attempt from the shared rolling budget, at the moment the attempt is made (spec call 9
   * counts attempts, not successes). True admits the attempt; false means the window is full and the repo's pass
   * stops there, with the heads it did not look at left to the next tick.
   *
   * US-003 reported attempts through this hook; US-004 (fix round 1) made it the reservation itself, because a
   * count taken after the fact cannot stop two runs that read the same `remaining` from both spending the last
   * slot. The reservation also covers a run that fails after dispatching: the attempt is already spent when the
   * claim is written.
   */
  reserveAttempt: () => boolean;
  /**
   * US-003: gives back the attempt an outcome spent without dispatching — today only a `ConflictAppException`
   * with prefix `fleet.jobs`, the active-job index refusing a second `REVIEW` for a head already under review.
   * That attempt bought nothing, so it must not hold a slot of the shared budget; the next PR of this repo,
   * and the next repo of the run, then see the window they actually have. No other outcome calls it.
   */
  releaseAttempt: () => void;
}

/** What one dispatch attempt did: whether the repo's pass stops, and whether the attempt bought nothing. */
interface AttemptOutcome {
  /** A shared project budget pause ends this repo's pass: the heads left were not looked at. */
  stopRepo: boolean;
  /** The attempt lost to a running review, so the caller gives its slot back and stops counting it. */
  release: boolean;
}

const DISPATCHED: AttemptOutcome = { stopRepo: false, release: false };
const STOP_REPO: AttemptOutcome = { stopRepo: true, release: false };
const RELEASE_ATTEMPT: AttemptOutcome = { stopRepo: false, release: true };

const PENDING = 'pending';

/**
 * Fleet auto-review (spec §"The dispatcher"): claims eligible PR heads of one repo and dispatches a bounded
 * number of `REVIEW` jobs. Failure outcomes are US-007; repo orchestration and the pass-wide cap are US-009.
 */
@Injectable()
export class ReviewHeadDispatcher {
  private readonly logger = new Logger(ReviewHeadDispatcher.name);

  constructor(
    @Inject(FLEET_PR_REVIEW_REPOSITORY) private readonly reviews: IFleetPrReviewRepository,
    private readonly jobs: FleetJobsService,
  ) {}

  /**
   * Walks `prs` in ascending `number`, skipping the heads the spec's call 5 excludes, and returns how many
   * `dispatch` calls it made. No transaction is open around `dispatch`: a 409 from the active-job index must
   * not poison one (the `ScheduleTicker` rule).
   */
  async dispatchRepo(repo: FleetRepoRecord, prs: readonly OpenPullRequest[], opts: DispatchRepoOptions): Promise<number> {
    const actorId = repo.autoReviewEnabledById;
    // `autoReview` is only true while an enabler is stored (US-002 writes the flag and the enabler together),
    // so a repo without one cannot be dispatched on anyone's behalf.
    if (actorId === null) return 0;

    const staleBefore = opts.now.getTime() - opts.claimStaleMs;
    const ordered = [...prs].sort((left, right) => left.number - right.number);
    let calls = 0;

    for (const pr of ordered) {
      if (skips(repo, pr)) continue;
      if (!(await this.headIsOpen(repo, pr, staleBefore, opts.claimStaleMs))) continue;
      if (calls >= opts.remaining) break;
      // F1: the attempt is reserved from the shared budget before the claim is written, so two runs that read the
      // same `remaining` cannot both spend the window's last slot. A refusal ends this repo's pass: the heads left
      // were not looked at, so the pass leaves the repo due. Reserving first is also the order that needs no undo —
      // a claim is never written for an attempt the budget refused.
      if (!opts.reserveAttempt()) break;
      const pending = await bookkeeping('fleet.pr-review-bookkeeping', () => this.reviews.insertPending(repo.id, pr.number, pr.headSha));
      if (pending === null) continue;
      calls += 1;
      const outcome = await this.dispatch(actorId, repo, pr, pending);
      // US-003: the attempt lost to a running review, so it bought nothing — hand the slot back and stop
      // counting it, leaving this repo's own allowance free for its next PR.
      if (outcome.release) {
        calls -= 1;
        opts.releaseAttempt();
      }
      if (outcome.stopRepo) break;
    }

    return calls;
  }

  /**
   * Call 6: a `dispatched` or `failed:` row settles the head for good; a `pending` row still inside one poll
   * interval belongs to a running pass. An older one is a claim whose pass died between insert and dispatch
   * (call 8): US-006 first looks for the job that pass may already have created, and only removes the claim
   * when none is found.
   */
  private async headIsOpen(repo: FleetRepoRecord, pr: OpenPullRequest, staleBefore: number, claimStaleMs: number): Promise<boolean> {
    const row = await this.reviews.findHead(repo.id, pr.number, pr.headSha);
    return row === null || (await this.reopenStaleClaim(row, staleBefore, claimStaleMs));
  }

  /**
   * US-006: a job created inside the claim's dispatch window is this head's job (the pass dispatches within
   * seconds of its insert), so the claim is linked to it and the head is settled. The link is conditional, so
   * a claim another pass settled or removed in the meantime is left alone and no job is dispatched twice.
   * A lookup that fails leaves the claim as it is for this pass: the PR is skipped, not unclaimed.
   *
   * The removal is conditional for the same reason: another stale-claim path can link a job between this
   * lookup and the delete, and an unconditional delete would drop that freshly settled claim and let the head
   * be dispatched again. Only a removal this pass actually made reopens the head.
   */
  private async reopenStaleClaim(row: FleetPrReviewRecord, staleBefore: number, claimStaleMs: number): Promise<boolean> {
    if (row.outcome !== PENDING) return false;
    if (row.createdAt.getTime() >= staleBefore) return false;
    let jobId: string | null;
    try {
      jobId = await this.jobs.findReviewJobIdBetween(row.repoId, row.prNumber, row.createdAt, new Date(row.createdAt.getTime() + claimStaleMs));
    } catch (error) {
      this.logger.warn(`Review job lookup failed for repo ${row.repoId} PR ${row.prNumber}: ${error instanceof Error ? error.constructor.name : 'UnknownError'}`);
      return false;
    }
    if (jobId !== null) {
      await bookkeeping('fleet.pr-review-bookkeeping', () => this.reviews.markDispatchedIfPending(row.id, jobId));
      return false;
    }
    return await bookkeeping('fleet.pr-review-bookkeeping', () => this.reviews.removeStalePending(row.id, new Date(staleBefore)));
  }

  /**
   * Call 5 and, on success, the job link: the review is dispatched on the enabler's behalf, and the claim records
   * its job inside that same insert transaction (the fence). Retryable failures remove the claim; permanent
   * failures settle it as failed. A shared project budget pause stops this repo's pass; a conflict with a running
   * review gives the attempt back (US-003) because the head it named was not the head this attempt could review.
   */
  private async dispatch(actorId: string, repo: FleetRepoRecord, pr: OpenPullRequest, pending: FleetPrReviewRecord): Promise<AttemptOutcome> {
    try {
      await this.jobs.dispatch(
        actorId,
        repo.projectId,
        {
          command: 'REVIEW',
          repoId: repo.id,
          prNumber: pr.number,
          profiles: repo.autoReviewProfiles,
          maxCostUsd: Number(repo.autoReviewMaxCostUsd),
        },
        {
          auditKey: 'system.pr-review.dispatch',
          // Review B4: the claim is fenced on the insert. A stale-claim sweep reads its job lookup before this
          // insert commits, so its conditional delete can land between the lookup and here; when it does, the
          // claim is gone and this fence loses, rolling the job back rather than leaving a job no claim owns.
          // When this fence wins, the claim is `dispatched` with this job id in the same commit, so that sweep's
          // delete matches no row and cannot drop it.
          fence: reviewClaimFence(this.reviews, pending.id),
        },
      );
    } catch (error) {
      if (error instanceof ReviewClaimLostError) return DISPATCHED;
      if (error instanceof ReviewClaimFenceError) throw error.cause;
      if (error instanceof BudgetPausedException) {
        await bookkeeping('fleet.pr-review-bookkeeping', () => this.reviews.remove(pending.id));
        return STOP_REPO;
      }
      if (error instanceof ConflictAppException && exceptionResponse(error).prefix === 'fleet.jobs') {
        await bookkeeping('fleet.pr-review-bookkeeping', () => this.reviews.remove(pending.id));
        return RELEASE_ATTEMPT;
      }
      if (error instanceof ValidationAppException || error instanceof NotFoundAppException || error instanceof FleetDispatchException) {
        const response = exceptionResponse(error);
        const reason = error instanceof ValidationAppException && typeof response.args?.reason === 'string'
          ? response.args.reason
          : error.constructor.name;
        await bookkeeping('fleet.pr-review-bookkeeping', () => this.reviews.markFailed(pending.id, `failed:${reason}`.slice(0, 200)));
        return DISPATCHED;
      }
      this.logger.warn(`Review dispatch failed for repo ${repo.id} PR ${pr.number}: ${error instanceof Error ? error.constructor.name : 'UnknownError'}`);
      await bookkeeping('fleet.pr-review-bookkeeping', () => this.reviews.remove(pending.id));
      return DISPATCHED;
    }
    return DISPATCHED;
  }
}

/** Call 5: exclude drafts, forks/deleted heads and PRs predating auto-review enablement. */
function skips(repo: FleetRepoRecord, pr: OpenPullRequest): boolean {
  if (pr.draft) return true;
  if (pr.headRepoFullName === null) return true;
  if (pr.headRepoFullName.toLowerCase() !== `${repo.owner}/${repo.name}`.toLowerCase()) return true;
  return repo.autoReviewEnabledAt !== null && pr.updatedAt.getTime() < repo.autoReviewEnabledAt.getTime();
}
