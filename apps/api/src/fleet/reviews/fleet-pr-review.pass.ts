import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { bookkeeping } from '../../action-context/audit-coverage';
import { runAsSystem, runAsSystemWriter } from '../../action-context/action-context';
import { FLEET_CFG, IFleetConfig } from '../../config/fleet.config';
import type { PrincipalRef } from '../../permissions/permissions.types';
import { SystemWriter } from '../../permissions/system-writer.decorator';
import { GitHubAppClient, type OpenPullRequest } from '../git-broker/github-app-client';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import { GitLabRepoCredentials } from '../git-broker/gitlab-repo-credentials';
import { GitLabAccessChecker } from '../git-broker/gitlab-access-checker';
import type { FleetRepoRecord } from '../repos/domain/fleet-repo.domain';
import { FleetReposService } from '../repos/fleet-repos.service';
import { FleetReviewSettingsService } from '../repos/fleet-review-settings.service';
import { EnablerGate } from './enabler-gate';
import { ReviewHeadDispatcher } from './review-head-dispatcher';
import { REVIEW_SLEEP, REVIEW_SLEEP_MS, ReviewDispatchLimiter, type ReviewSleep } from './review-dispatch-limiter';
import { ReviewRepoScheduler, type ReviewHint } from './review-repo-scheduler';

/** The system component id: the second segment of `system.pr-review.dispatch` (action-context rule). */
const COMPONENT = 'pr-review';

const errorName = (error: unknown): string =>
  error instanceof RepoCheckException ? error.reason : error instanceof Error ? error.name : 'unknown';

/** The principal that enabled auto-review, off the repo row; null when the row names none. */
function storedEnabler(repo: FleetRepoRecord): PrincipalRef | null {
  const id = repo.autoReviewEnabledById;
  const type = repo.autoReviewEnabledByType;
  return id === null || type === null ? null : { type, id };
}

/**
 * Fleet auto-review (spec §"The pass and the poller"): one polling pass over the repos whose enabler
 * still holds `fleet.job.dispatch`. It reads through the koda-fleet App — GitHub cannot call koda — and
 * dispatches each review as the enabler, inside the `pr-review` component's context, so the turn-off
 * audit and the dispatch audit both name the principal the work is for.
 *
 * The pass is the system writer of `system.pr-review.dispatch`: the whole body runs in its scope.
 *
 * US-004 adds the instant path: `runRepo` is the same per-repo step for one repo a webhook named, and
 * `ReviewRepoScheduler` is what keeps the two entry points off each other's repo. The dispatch budget is
 * `ReviewDispatchLimiter`'s rolling one, so a burst of deliveries and a tick share a single minute's cap.
 */
@Injectable()
@SystemWriter('system.pr-review.dispatch')
export class FleetPrReviewPass implements OnModuleInit, OnModuleDestroy {
  /** Spec §"The pass and the poller" call 1: one page of at most 50 due repos, longest-waiting first. */
  static readonly REPO_PAGE = 50;

  private readonly logger = new Logger(FleetPrReviewPass.name);
  /**
   * US-009 (REVIEW-MEM-1): the pass's own lifetime, handed to the re-list wait. Shutting the module down aborts
   * it, so a wait a delivery started ends now instead of after its 10 s.
   */
  private readonly abort = new AbortController();

  constructor(
    private readonly repos: FleetReposService,
    private readonly gate: EnablerGate,
    private readonly github: GitHubAppClient,
    private readonly dispatcher: ReviewHeadDispatcher,
    @Inject(FLEET_CFG) private readonly config: Pick<IFleetConfig, 'prReviewClaimStaleMs'>,
    private readonly gitlabCredentials: GitLabRepoCredentials,
    private readonly gitlab: GitLabAccessChecker,
    /** US-003: the instance timing the due rule falls back to. */
    private readonly settings: FleetReviewSettingsService,
    /** US-004: the per-repo single flight the poller and the webhook path share. */
    private readonly scheduler: ReviewRepoScheduler,
    /** US-004: the rolling dispatch-attempt budget both entry points spend from. */
    private readonly limiter: ReviewDispatchLimiter,
    /** US-004: the wait before a webhook's one re-list (injected, so a spec answers at once). */
    @Inject(REVIEW_SLEEP) private readonly sleep: ReviewSleep,
  ) {}

  /**
   * US-004: the scheduler is given the pass's own per-repo run, rather than holding the pass in its
   * constructor — the two would close a cycle. `request` (the webhook path) therefore runs exactly the
   * step the poller's loop runs.
   */
  onModuleInit(): void {
    this.scheduler.bind((repoId, hint) => this.runRepo(repoId, hint));
  }

  /**
   * US-009 (REVIEW-MEM-1): the pass is going away, so a re-list it is waiting on has nothing left to do. The
   * signal ends that wait at once; a delivery already queued behind it finishes on its own, and a shutdown
   * never waits out a 10 s sleep.
   */
  onModuleDestroy(): void {
    this.abort.abort();
  }

  /**
   * One pass at the given time. The poller owns the timer and single-flight (US-010); an error reading
   * the repo list escapes, so the poller logs it at error level.
   */
  run(now: Date): Promise<void> {
    return runAsSystemWriter(this, () => this.pass(now));
  }

  /**
   * US-004: one repo's step, as the instant path runs it. `hint` is the PR and head SHA the delivery named;
   * it only makes the listing re-list once when that head is not there yet (a head GitHub lists a moment
   * after the event), and never narrows what is dispatched: the skips, the claims and the budget decide
   * that, exactly as they do for a tick. A repo that is unknown or off is nothing to do.
   */
  runRepo(repoId: string, hint: ReviewHint): Promise<void> {
    return runAsSystemWriter(this, () => this.runRepoStep(repoId, hint));
  }

  private async runRepoStep(repoId: string, hint: ReviewHint): Promise<void> {
    const repo = await this.repos.findAutoReviewRepo(repoId);
    if (repo === null || !repo.autoReview) return;
    // US-004: the budget is the process's rolling one, so it is read at the moment of the step; a step that
    // starts with none is cut short before it costs a request, and its repo stays due for the next tick.
    const now = new Date();
    const remaining = this.limiter.remaining(now);
    if (remaining <= 0) return;
    await this.stepAndStamp(repo, now, remaining, hint);
  }

  private async pass(now: Date): Promise<void> {
    // US-003: the due rule needs the instance timing, so it is read before the repo page is asked for.
    const setting = await this.settings.get();
    const repos = await this.repos.listDueAutoReviewRepos(now, setting, FleetPrReviewPass.REPO_PAGE);
    if (repos.length >= FleetPrReviewPass.REPO_PAGE) {
      this.logger.warn(
        `Auto-review pass read a full page of ${FleetPrReviewPass.REPO_PAGE} due repos; the rest wait for a later tick`,
      );
    }

    // Call 9: the budget is the process's, not the repo's — attempts an instant run (or an earlier repo)
    // made leave this tick less.
    for (const repo of repos) {
      // A repo whose step cannot dispatch anything stays due: it is not stamped, so the next tick sees it.
      const remaining = this.limiter.remaining(now);
      if (remaining <= 0) return;
      // US-004: a repo an instant run is already reviewing is skipped, not reviewed twice at once, and a
      // skip is not a poll: the repo stays due.
      const outcome = await this.scheduler.tryRun(repo.id, () => this.stepAndStamp(repo, now, remaining, null));
      if (outcome === false) continue;
      // Cut short by the cap: heads this repo still had were never looked at, so it stays due too.
      if (cutShortOf(outcome, remaining)) return;
    }
  }

  /**
   * One repo's step and, unless the budget cut it short, its stamp. Both run inside the repo's own scheduled
   * run: `tryRun` answers as soon as this fn settles, and the follow-up runs a delivery asked for drain in the
   * background afterwards. The stamp therefore happens before any follow-up, and a follow-up `runRepo` stamps
   * its own, newer pass time after it, so the repo's polling state never moves backwards.
   */
  private async stepAndStamp(repo: FleetRepoRecord, now: Date, remaining: number, hint: ReviewHint): Promise<StepOutcome> {
    const outcome = await this.step(repo, now, remaining, hint);
    if (!cutShortOf(outcome, remaining)) await this.stamp(repo.id, now);
    return outcome;
  }

  /**
   * US-003: the repo has had its step, so it is stamped as polled and the next tick skips it until its
   * interval elapses again. A stamp that fails is not fatal: the repo is reviewed again next tick, which
   * is the safe direction, and the pass moves on to the next repo.
   *
   * The stamp is bookkeeping, not a domain write: it only starts the repo's next backup interval and records
   * nothing a reader audits. A dispatch the pass made records `system.pr-review.dispatch` itself, so a quiet
   * pass (gate turned the repo off, or nothing to dispatch) must not fail its own audit coverage.
   */
  private async stamp(repoId: string, now: Date): Promise<void> {
    try {
      await bookkeeping('fleet.pr-review-poll-stamp', () => this.repos.markAutoReviewPolled(repoId, now));
    } catch (error) {
      this.logger.warn(`Auto-review pass could not stamp repo ${repoId}: ${errorName(error)}`);
    }
  }

  /**
   * Call 2 for one repo: re-check the enabler, read its open PRs through the App, then dispatch within
   * what is left of the budget. One repo cannot fail the pass: every failure is a warning naming the repo
   * and the error, and the next repo is polled.
   */
  private async step(repo: FleetRepoRecord, now: Date, remaining: number, hint: ReviewHint): Promise<StepOutcome> {
    const enabler = storedEnabler(repo);
    // Call 9 counts attempts, not successes: a run that dispatches and then fails has still spent them, and
    // its return value never arrives, so it is accounted for as each attempt is made. US-004: the dispatcher
    // reserves every attempt from the shared limiter, at the moment it is made — a refusal is what "cut short"
    // means here, and a snapshot allowance can only under-count, never over-count.
    let attempts = 0;
    let cutShort = false;
    const reserveAttempt = (): boolean => {
      if (!this.limiter.record(new Date())) {
        cutShort = true;
        return false;
      }
      attempts += 1;
      return true;
    };
    // US-003: an attempt that lost to a running review bought nothing, so it is given back to the shared budget
    // and stops counting here — otherwise this repo's step would look as if it had spent its allowance and the
    // repos after it in the same run would be left for the next tick.
    const releaseAttempt = (): void => {
      this.limiter.release();
      attempts = Math.max(0, attempts - 1);
    };
    try {
      // The gate's turn-off audit runs inside this context too, so it carries the enabler as well.
      return await runAsSystem(
        COMPONENT,
        async () => {
          if ((await this.gate.check(repo)) === null) return { attempts, cutShort };
          const prs = await this.listPrs(repo, hint);
          await this.dispatcher.dispatchRepo(repo, prs, {
            now,
            claimStaleMs: this.config.prReviewClaimStaleMs,
            remaining,
            reserveAttempt,
            releaseAttempt,
          });
          return { attempts, cutShort };
        },
        enabler === null ? undefined : { onBehalfOf: enabler },
      );
    } catch (error) {
      this.logger.warn(`Auto-review pass skipped repo ${repo.id}: ${errorName(error)}`);
      return { attempts, cutShort };
    }
  }

  /**
   * US-004: the repo's open PRs. A run that carries a hint waits 10 s and lists once more when the first
   * listing has no PR with that number and head SHA: a delivery can arrive before the forge lists the head
   * it names. Two listings at most — a head still missing is the poller's backup to find, and the second
   * listing is dispatched from either way. US-009: the wait carries the pass's own signal, so a shutdown ends
   * it rather than waiting it out.
   */
  private async listPrs(repo: FleetRepoRecord, hint: ReviewHint): Promise<readonly OpenPullRequest[]> {
    const first = await this.listOnce(repo);
    if (hint === null || hasHead(first, hint)) return first;
    await this.sleep(REVIEW_SLEEP_MS, this.abort.signal);
    return this.listOnce(repo);
  }

  private listOnce(repo: FleetRepoRecord): Promise<readonly OpenPullRequest[]> {
    return repo.provider === 'gitlab'
      ? this.gitlabCredentials.call(repo, 'read', (access) => this.gitlab.listOpenMergeRequests(access, `${repo.owner}/${repo.name}`))
      : this.githubList(repo);
  }

  private async githubList(repo: FleetRepoRecord) {
    const { token } = await this.github.mintInstallationToken(this.installationId(repo), repo.name);
    return this.github.listOpenPullRequests(token, repo.owner, repo.name);
  }

  /** The repo page only returns rows with an installation id; a row that lost one has nothing to mint with. */
  private installationId(repo: FleetRepoRecord): bigint {
    if (repo.githubInstallationId === null) throw new RepoCheckException('app_not_installed');
    return repo.githubInstallationId;
  }
}

/** US-004: whether a listing carries the PR the hint named, at the very head it named. */
function hasHead(prs: readonly OpenPullRequest[], hint: ReviewHint): boolean {
  return hint !== null && prs.some((pr) => pr.number === hint.prNumber && pr.headSha === hint.headSha);
}

/**
 * What one repo's step did: how many dispatch attempts the shared budget admitted, and whether the budget
 * refused one (US-004 fix round 1). The dispatcher's own count is not enough — a run that fails after
 * dispatching leaves no return value behind, and a refusal is exactly what makes the repo stay due.
 */
interface StepOutcome {
  attempts: number;
  cutShort: boolean;
}

/**
 * US-003/DD: a repo whose step was cut short by the dispatch limit stays due for the next tick — it either
 * started with nothing left (`remaining` 0, handled before the step) or had an attempt refused, or it spent
 * every attempt its allowance held, in which case heads it still had were never looked at.
 */
function cutShortOf(outcome: StepOutcome, remaining: number): boolean {
  return outcome.cutShort || outcome.attempts >= remaining;
}
