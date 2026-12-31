import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { runAsSystemWriter } from '../../action-context/action-context';
import { bookkeeping } from '../../action-context/audit-coverage';
import { FLEET_CFG, type IFleetConfig } from '../../config/fleet.config';
import { SystemWriter } from '../../permissions/system-writer.decorator';
import { GitHubAppClient, type OpenPullRequest } from '../git-broker/github-app-client';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import {
  CI_RUN_REPOSITORY,
  classifyCiRun,
  type CiRunJob,
  type ICiRunRepository,
  type WatchedCiRepo,
} from './ci-run.domain';
import { GithubCiRunsClient, type CiRunFacts } from './github-ci-runs.client';

/** Every write of a pass is bookkeeping: the pass only records what koda saw, nobody acted. */
const BOOKKEEPING_REASON = 'fleet.ci-watch';
/** A run counts once it ended, and only when it did not pass. */
const WATCHED_CONCLUSIONS: ReadonlySet<string> = new Set(['cancelled', 'failure', 'timed_out']);

type PollerConfig = Pick<IFleetConfig, 'sweepEnabled' | 'ciPollSec'>;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
/** A forge refusal names itself by its fixed reason, which is what a log line can carry safely. */
const reasonOf = (error: unknown): string =>
  (error instanceof RepoCheckException ? error.reason : error instanceof Error ? error.name : 'unknown');

/**
 * operator-ci-rerun US-004: watches the CI of the pull requests of the repositories whose switch is on. A
 * timer of its own, like `OperatorTicker`: every `ciPollSec`, never with `sweepEnabled` off, and never two
 * passes at once. US-004 finds and stores the runs that ended badly at their first attempt; US-005 follows
 * the stored rows afterwards.
 */
@Injectable()
@SystemWriter('system.ci.watch')
export class CiRunPoller implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CiRunPoller.name);
  private timer: NodeJS.Timeout | null = null;
  private polling = false;

  constructor(
    @Inject(CI_RUN_REPOSITORY) private readonly repo: ICiRunRepository,
    private readonly github: GitHubAppClient,
    private readonly ciRuns: GithubCiRunsClient,
    @Inject(FLEET_CFG) private readonly config: PollerConfig,
  ) {}

  onModuleInit(): void {
    if (!this.config.sweepEnabled) return;
    this.timer = setInterval(() => {
      this.poll(new Date()).catch((error: unknown) => this.logger.error(`CI watch pass failed: ${messageOf(error)}`));
    }, this.config.ciPollSec * 1000);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * One pass over the watched repositories, as the `ci` system component (the permission key names it).
   * Answers at once while an earlier pass still runs: two passes would read the same runs twice.
   */
  async poll(now: Date = new Date()): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      await runAsSystemWriter(this, () => this.watchRepos(now));
    } finally {
      this.polling = false;
    }
  }

  private watchRepos(now: Date): Promise<void> {
    return bookkeeping(BOOKKEEPING_REASON, async () => {
      for (const repo of await this.repo.listWatchedRepos()) {
        try {
          await this.watchRepo(repo, now);
        } catch (error) {
          // One repository's failure is not the pass's: its rows and `ciCheckedAt` stay as they are, and
          // the next repository is read. No message here carries the token.
          this.logger.warn(`CI watch could not read ${repo.owner}/${repo.name}: ${reasonOf(error)}`);
        }
      }
    });
  }

  /** Steps 1, 2, 3 and 7 of the pass over one repository. */
  private async watchRepo(repo: WatchedCiRepo, now: Date): Promise<void> {
    const { token } = await this.github.mintCiReadToken(repo.githubInstallationId, repo.name);
    const pullRequests = await this.github.listOpenPullRequests(token, repo.owner, repo.name);
    for (const pullRequest of pullRequests) {
      if (!this.isOwnHead(repo, pullRequest)) continue;
      await this.watchPullRequest(repo, pullRequest, token);
    }
    await this.repo.markChecked(repo.id, now);
  }

  /** Step 2 and 3 of one pull request: the runs of its head commit that ended badly and have no row yet. */
  private async watchPullRequest(repo: WatchedCiRepo, pullRequest: OpenPullRequest, token: string): Promise<void> {
    const runs = await this.ciRuns.listPullRequestRuns(token, repo.owner, repo.name, pullRequest.headSha);
    const candidates = runs.filter((run) => this.isWatched(repo, run));
    if (candidates.length === 0) return;

    const known = new Set(await this.repo.knownRunIds(repo.id, candidates.map((run) => run.runId)));
    for (const run of candidates) {
      if (known.has(run.runId)) continue;
      const jobs = await this.readJobs(repo, run, token);
      const { timedOutJobs, blockedBy } = classifyCiRun(jobs);
      await this.repo.insert({
        repoId: repo.id,
        runId: run.runId,
        workflow: run.workflow,
        prNumber: pullRequest.number,
        headSha: pullRequest.headSha,
        url: run.url,
        timedOutJobs,
        blockedBy,
        endedAt: run.updatedAt,
        attempt: run.attempt,
        status: run.status,
        conclusion: run.conclusion,
      });
    }
  }

  /** A fork's pull request never counts: only a head that is the repository itself, compared without case. */
  private isOwnHead(repo: WatchedCiRepo, pullRequest: OpenPullRequest): boolean {
    if (pullRequest.headRepoFullName === null) return false;
    return pullRequest.headRepoFullName.toLowerCase() === `${repo.owner}/${repo.name}`.toLowerCase();
  }

  /**
   * A run this story stores: it ended and did not pass, it is still at its first attempt, and it changed
   * after the repository's switch was turned on.
   */
  private isWatched(repo: WatchedCiRepo, run: CiRunFacts): boolean {
    if (run.status !== 'completed') return false;
    if (run.conclusion === null || !WATCHED_CONCLUSIONS.has(run.conclusion)) return false;
    if (run.attempt !== 1) return false;
    return repo.enabledAt === null || run.updatedAt.getTime() > repo.enabledAt.getTime();
  }

  /** The run's jobs, each with the notes of its check run when GitHub cancelled it. */
  private async readJobs(repo: WatchedCiRepo, run: CiRunFacts, token: string): Promise<CiRunJob[]> {
    const jobs = await this.ciRuns.listJobs(token, repo.owner, repo.name, run.runId);
    return Promise.all(jobs.map(async (job): Promise<CiRunJob> => ({
      name: job.name,
      conclusion: job.conclusion,
      startedAt: job.startedAt,
      completedAt: job.completedAt,
      notes: job.conclusion === 'cancelled'
        ? await this.ciRuns.listJobNotes(token, repo.owner, repo.name, job.id)
        : [],
    })));
  }
}
