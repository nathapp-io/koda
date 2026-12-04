import { Inject, Injectable, Logger } from '@nestjs/common';
import { runAsSystem, runAsSystemWriter } from '../../action-context/action-context';
import { FLEET_CFG, IFleetConfig } from '../../config/fleet.config';
import type { PrincipalRef } from '../../permissions/permissions.types';
import { SystemWriter } from '../../permissions/system-writer.decorator';
import { GitHubAppClient } from '../git-broker/github-app-client';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import { GitLabRepoCredentials } from '../git-broker/gitlab-repo-credentials';
import { GitLabAccessChecker } from '../git-broker/gitlab-access-checker';
import type { FleetRepoRecord } from '../repos/domain/fleet-repo.domain';
import { FleetReposService } from '../repos/fleet-repos.service';
import { FleetReviewSettingsService } from '../repos/fleet-review-settings.service';
import { EnablerGate } from './enabler-gate';
import { ReviewHeadDispatcher } from './review-head-dispatcher';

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
 */
@Injectable()
@SystemWriter('system.pr-review.dispatch')
export class FleetPrReviewPass {
  /** Spec §"The pass and the poller" call 1: one page of at most 50 due repos, longest-waiting first. */
  static readonly REPO_PAGE = 50;

  private readonly logger = new Logger(FleetPrReviewPass.name);

  constructor(
    private readonly repos: FleetReposService,
    private readonly gate: EnablerGate,
    private readonly github: GitHubAppClient,
    private readonly dispatcher: ReviewHeadDispatcher,
    @Inject(FLEET_CFG) private readonly config: Pick<IFleetConfig, 'prReviewMaxDispatch' | 'prReviewClaimStaleMs'>,
    private readonly gitlabCredentials: GitLabRepoCredentials,
    private readonly gitlab: GitLabAccessChecker,
    /** US-003: the instance timing the due rule falls back to. */
    private readonly settings: FleetReviewSettingsService,
  ) {}

  /**
   * One pass at the given time. The poller owns the timer and single-flight (US-010); an error reading
   * the repo list escapes, so the poller logs it at error level.
   */
  run(now: Date): Promise<void> {
    return runAsSystemWriter(this, () => this.pass(now));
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

    // Call 9: the cap is the pass's, not the repo's — calls earlier repos made leave the later ones less.
    let remaining = this.config.prReviewMaxDispatch;
    for (const repo of repos) {
      // A repo whose step cannot dispatch anything stays due: it is not stamped, so the next tick sees it.
      if (remaining <= 0) return;
      const budget = remaining;
      const attempts = await this.pollRepo(repo, now, budget);
      remaining -= attempts;
      // Cut short by the cap: heads this repo still had were never looked at, so it stays due too.
      if (attempts >= budget) return;
      await this.stamp(repo.id, now);
    }
  }

  /**
   * US-003: the repo has had its step, so it is stamped as polled and the next tick skips it until its
   * interval elapses again. A stamp that fails is not fatal: the repo is reviewed again next tick, which
   * is the safe direction, and the pass moves on to the next repo.
   */
  private async stamp(repoId: string, now: Date): Promise<void> {
    try {
      await this.repos.markAutoReviewPolled(repoId, now);
    } catch (error) {
      this.logger.warn(`Auto-review pass could not stamp repo ${repoId}: ${errorName(error)}`);
    }
  }

  /**
   * Call 2 for one repo: re-check the enabler, read its open PRs through the App, then dispatch within
   * what is left of the cap. One repo cannot fail the pass: every failure is a warning naming the repo
   * and the error, and the next repo is polled.
   */
  private async pollRepo(repo: FleetRepoRecord, now: Date, remaining: number): Promise<number> {
    const enabler = storedEnabler(repo);
    // Call 9 counts attempts, not successes: a run that dispatches and then fails has still spent them, and
    // its return value never arrives, so the dispatcher reports each attempt as it makes it.
    let attempts = 0;
    const countAttempt = () => { attempts += 1; };
    try {
      // The gate's turn-off audit runs inside this context too, so it carries the enabler as well.
      return await runAsSystem(
        COMPONENT,
        async () => {
          if ((await this.gate.check(repo)) === null) return 0;
          const prs = repo.provider === 'gitlab'
            ? await this.gitlabCredentials.call(repo, 'read', (access) => this.gitlab.listOpenMergeRequests(access, `${repo.owner}/${repo.name}`))
            : await this.githubList(repo);
          return await this.dispatcher.dispatchRepo(repo, prs, {
            now,
            claimStaleMs: this.config.prReviewClaimStaleMs,
            remaining,
            onAttempt: countAttempt,
          });
        },
        enabler === null ? undefined : { onBehalfOf: enabler },
      );
    } catch (error) {
      this.logger.warn(`Auto-review pass skipped repo ${repo.id}: ${errorName(error)}`);
      return attempts;
    }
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
