import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { runAsSystemWriter } from '../../action-context/action-context';
import { bookkeeping } from '../../action-context/audit-coverage';
import { FLEET_CFG, type IFleetConfig } from '../../config/fleet.config';
import { SystemWriter } from '../../permissions/system-writer.decorator';
import type { VcsPrStatus } from '../../vcs/types';
import { GitHubAppClient, type OpenPullRequest } from '../git-broker/github-app-client';
import { GithubRateLimitedException } from '../git-broker/github-rate-limit';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import {
  CI_RUN_REPOSITORY,
  classifyCiRun,
  runBelongsToPullRequest,
  type CiRunJob,
  type CiRunRecord,
  type CiRunSeenUpdate,
  type ICiRunRepository,
  type NewCiRun,
  type WatchedCiRepo,
} from './ci-run.domain';
import { GithubCiRunsClient, UnreadableAnswerException, type CiRunFacts } from './github-ci-runs.client';

/** Every write of a pass is bookkeeping: the pass only records what koda saw, nobody acted. */
const BOOKKEEPING_REASON = 'fleet.ci-watch';
/** A run counts once it ended, and only when it did not pass. */
const WATCHED_CONCLUSIONS: ReadonlySet<string> = new Set(['cancelled', 'failure', 'timed_out']);
/** `listOpenPullRequests` answers at most this many: a full page hides the rest of the open pull requests. */
const OPEN_PULL_REQUEST_PAGE = 100;
/** Watched repositories read per page: every read of the pass is bounded and the pass walks the pages. */
export const WATCHED_REPO_PAGE = 50;
/**
 * Watched-repository pages one pass walks. A fleet beyond the budget is walked across passes: the walk
 * remembers the last repository it read and the next pass continues after it, so the repositories past
 * the budget are reached instead of starved.
 */
export const WATCHED_REPO_MAX_PAGES = 20;
/** Open rows read per page: a repository with at least a hundred open pull requests pages its rows. */
export const OPEN_ROWS_PAGE = 200;
/**
 * Open-row pages one repository may spend in a pass. The final page probes one extra row to distinguish
 * exactly the budget from overflow. When there are more rows than a pass follows, the whole repository
 * pass is discarded, because a partial follow would clear rows it never looked at, and freshness is not advanced.
 */
export const OPEN_ROWS_MAX_PAGES = 25;
/** A cleared row is kept this long before a pass deletes it. */
const CLEARED_RETENTION_DAYS = 30;
const DAY_MS = 86_400_000;
/** Jobs whose notes are read at the same time: a cancelled matrix can hold hundreds of them. */
const JOB_NOTES_AT_ONCE = 5;

type PollerConfig = Pick<IFleetConfig, 'sweepEnabled' | 'ciPollSec'>;

/** What the reads of one repository answered: the runs of its open pull requests and the rows to insert. */
interface RepoRead {
  token: string;
  /** Every run read from an open pull request's head commit, by run id (step 2). */
  runs: ReadonlyMap<string, CiRunFacts>;
  /** How many open pull requests GitHub answered, forks included. */
  openPullRequests: number;
  /** The rows of runs that ended badly at their first attempt and have none yet (step 3). */
  newRows: NewCiRun[];
}

/** What a pass will write about the open rows of one repository (steps 5 and 6). */
interface RowFollow {
  /** Only the observations that changed something: an unchanged row is not written again. */
  seen: CiRunSeenUpdate[];
  cleared: string[];
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
/** A forge refusal names itself by its fixed reason, which is what a log line can carry safely. */
const reasonOf = (error: unknown): string =>
  (error instanceof GithubRateLimitedException ? 'rate_limited' : error instanceof RepoCheckException ? error.reason : error instanceof Error ? error.name : 'unknown');

/**
 * operator-ci-rerun US-004/US-005: watches the CI of the pull requests of the repositories whose switch is
 * on. A timer of its own, like `OperatorTicker`: every `ciPollSec`, never with `sweepEnabled` off, and never
 * two passes at once. US-004 finds and stores the runs that ended badly at their first attempt; US-005
 * follows the stored rows afterwards, clears the ones whose run ended or whose pull request moved on, and
 * deletes the rows that were cleared long ago.
 */
@Injectable()
@SystemWriter('system.ci.watch')
export class CiRunPoller implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CiRunPoller.name);
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  /**
   * The id the next pass starts its watched-repository walk after: set when a pass reached its page
   * budget, so the repositories past it are read by the next pass instead of waiting for ever.
   */
  private watchedRepoAfterId: string | null = null;

  constructor(
    @Inject(CI_RUN_REPOSITORY) private readonly repo: ICiRunRepository,
    private readonly github: GitHubAppClient,
    private readonly ciRuns: GithubCiRunsClient,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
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
      // The watched repositories are read a page at a time, so a fleet of any size is a bounded read.
      // A fleet larger than the page budget is walked across passes: the walk resumes after the last
      // repository this pass read, so the repositories past the budget are reached by the next pass.
      let afterId = this.watchedRepoAfterId;
      let complete = false;
      for (let page = 1; page <= WATCHED_REPO_MAX_PAGES; page += 1) {
        const repos = await this.repo.listWatchedRepos({ afterId, take: WATCHED_REPO_PAGE });
        for (const repo of repos) {
          try {
            await this.watchRepo(repo, now);
          } catch (error) {
            // One repository's failure is not the pass's: its rows and `ciCheckedAt` stay as they are, and
            // the next repository is read. No message here carries the token.
            this.logger.warn(`CI watch could not read ${repo.owner}/${repo.name}: ${reasonOf(error)}`);
          }
        }
        if (repos.length < WATCHED_REPO_PAGE) {
          complete = true;
          break;
        }
        afterId = repos[repos.length - 1].id;
      }
      // A walk that saw every watched repository starts from the beginning next time; one cut short by
      // the page budget resumes where it stopped.
      this.watchedRepoAfterId = complete ? null : afterId;
      if (!complete) {
        this.logger.warn(
          `CI watch reached its ${WATCHED_REPO_PAGE * WATCHED_REPO_MAX_PAGES}-repository limit; the rest wait for the next pass`,
        );
      }
      // After the repositories, the rows that were cleared more than 30 days ago are deleted.
      const cutoff = new Date(now.getTime() - CLEARED_RETENTION_DAYS * DAY_MS);
      await this.txManager.run(async () => {
        await this.repo.pruneCleared(cutoff);
      });
    });
  }

  /**
   * Steps 1 to 7 of the pass over one repository. Every read happens before the first write, and the writes
   * then commit together: a read that fails leaves the repository's rows and `ciCheckedAt` as they are.
   */
  private async watchRepo(repo: WatchedCiRepo, now: Date): Promise<void> {
    const read = await this.readRepo(repo, now);
    const follow = await this.followOpenRows(repo, read);
    // The repository holds more open rows than a pass follows: nothing is written and `ciCheckedAt`
    // stays as it is — a partial follow would clear the rows of the pages this pass never read.
    if (follow === null) return;
    await this.txManager.run(async () => {
      // The switch may have been turned off — or off and on again — while this pass was reading GitHub. The
      // repository row is locked before anything is written, and a switch that is not the one this pass was
      // counted against discards the whole pass: a stale read must not stamp the new period as checked,
      // nor restore the `ciCheckedAt` a disable cleared.
      const current = await this.repo.lockWatchedRepo(repo.id);
      if (!this.sameWatchPeriod(repo, current)) return;
      await this.repo.insertMany(read.newRows);
      await this.repo.updateSeenMany(follow.seen);
      await this.repo.clear(follow.cleared, now);
      await this.repo.markChecked(repo.id, now);
    });
  }

  /**
   * Whether the locked repository is still the one this pass read: watched, at the same installation, with
   * the same enablement moment. A disable (null) and a disable followed by an enable (a new moment) both
   * make the observations of this pass belong to a period that is over.
   */
  private sameWatchPeriod(watched: WatchedCiRepo, current: WatchedCiRepo | null): boolean {
    if (current === null) return false;
    return current.id === watched.id
      && current.githubInstallationId === watched.githubInstallationId
      && (current.enabledAt?.getTime() ?? null) === (watched.enabledAt?.getTime() ?? null);
  }

  /**
   * Steps 1, 2 and 3 of one repository as reads only: every run of an open pull request's head commit, and
   * the rows of the runs that ended badly at their first attempt and have none yet. Nothing is stored until
   * every read of the repository has answered; a run whose jobs cannot be read is left out and read again by
   * the next pass.
   */
  private async readRepo(repo: WatchedCiRepo, now: Date): Promise<RepoRead> {
    const { token } = await this.github.mintCiReadToken(repo.githubInstallationId, repo.name);
    const pullRequests = await this.github.listOpenPullRequests(token, repo.owner, repo.name);

    const runs = new Map<string, CiRunFacts>();
    const candidates: { pullRequest: OpenPullRequest; run: CiRunFacts }[] = [];
    for (const pullRequest of pullRequests) {
      if (!this.isOwnHead(repo, pullRequest)) continue;
      const listed = await this.ciRuns.listPullRequestRuns(token, repo.owner, repo.name, pullRequest.headSha);
      for (const run of listed) {
        // A commit can be shared by this pull request, a fork's pull request and a closed one: the run's
        // own head repository and pull request decide whose run it is, never the commit it was found by.
        // A run of another pull request is not one this pass read in step 2, so an open row of a closed
        // pull request that shares the commit is still cleared by step 6.
        if (!runBelongsToPullRequest(run, this.fullName(repo), pullRequest.number)) continue;
        runs.set(run.runId, run);
        if (this.isWatched(repo, run)) candidates.push({ pullRequest, run });
      }
    }

    const known = new Set(candidates.length === 0
      ? []
      : await this.repo.knownRunIds(repo.id, candidates.map(({ run }) => run.runId)));
    const newRows: NewCiRun[] = [];
    for (const { pullRequest, run } of candidates) {
      if (known.has(run.runId)) continue;
      // Two pull requests can name the same head commit: its run is read and staged once.
      known.add(run.runId);
      const jobs = await this.readJobsOrSkip(repo, run, token);
      if (jobs === null) continue;
      const { timedOutJobs, blockedBy } = classifyCiRun(jobs);
      newRows.push({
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
        // A run without a timeout is only remembered, so the next pass does not read its jobs again.
        clearedAt: timedOutJobs.length === 0 ? now : null,
      });
    }
    return { token, runs, openPullRequests: pullRequests.length, newRows };
  }

  /**
   * Steps 4, 5 and 6 of one repository as reads, a bounded page of open rows at a time. A row whose run the
   * open pull requests no longer show is read with `getRun`, so a rerun that ended just before its pull
   * request merged or got a new commit is not lost. Its attempt, status and conclusion are stored, and it is
   * cleared when that rerun succeeded or when the pull request moved on. A full page of open pull requests
   * hides the rest of them, so then the row's own pull request is read, once per pass, and the row is cleared
   * when that one is closed or has a newer commit, or when the run no longer exists.
   *
   * Answers null when the repository holds more open rows than the page budget follows: the pass is
   * discarded rather than committed on a partial read, which would clear rows it never looked at.
   */
  private async followOpenRows(repo: WatchedCiRepo, read: RepoRead): Promise<RowFollow | null> {
    const seen: CiRunSeenUpdate[] = [];
    const cleared = new Set<string>();
    const pageFull = read.openPullRequests >= OPEN_PULL_REQUEST_PAGE;
    const pullRequests = new Map<number, VcsPrStatus | null>();
    let after: { endedAt: Date; id: string } | null = null;
    for (let page = 1; page <= OPEN_ROWS_MAX_PAGES; page += 1) {
      // Probe one extra row on the final page without following it or increasing the forge-read budget.
      const take = OPEN_ROWS_PAGE + (page === OPEN_ROWS_MAX_PAGES ? 1 : 0);
      const rows = await this.repo.findOpen(repo.id, { after, take });
      if (rows.length > OPEN_ROWS_PAGE) break;
      for (const row of rows) {
        const listed = read.runs.get(row.runId);
        let facts: CiRunFacts | null;
        if (listed !== undefined) {
          facts = listed;
        } else {
          facts = await this.ciRuns.getRun(read.token, repo.owner, repo.name, row.runId);
        }
        if (facts !== null) {
          // An observation that says what the row already says is not written again: a pass over a hundred
          // open rows that changed nothing writes nothing about them.
          if (row.attempt !== facts.attempt || row.status !== facts.status || row.conclusion !== facts.conclusion) {
            seen.push({ id: row.id, attempt: facts.attempt, status: facts.status, conclusion: facts.conclusion });
          }
          if (facts.attempt > 1 && facts.status === 'completed' && facts.conclusion === 'success') cleared.add(row.id);
        }
        if (listed === undefined) {
          const over = !pageFull || facts === null || await this.pullRequestMovedOn(repo, read.token, row, pullRequests);
          if (over) cleared.add(row.id);
        }
      }
      if (rows.length < take) return { seen, cleared: [...cleared] };
      const last = rows[rows.length - 1];
      after = { endedAt: last.endedAt, id: last.id };
    }
    this.logger.warn(
      `CI watch stopped following the open rows of ${repo.owner}/${repo.name} after ${OPEN_ROWS_PAGE * OPEN_ROWS_MAX_PAGES} rows; the pass is discarded`,
    );
    return null;
  }

  /** Whether the row's pull request is closed or got a new commit; each one is read once per pass. */
  private async pullRequestMovedOn(
    repo: WatchedCiRepo, token: string, row: Pick<CiRunRecord, 'prNumber' | 'headSha'>, read: Map<number, VcsPrStatus | null>,
  ): Promise<boolean> {
    let pullRequest = read.get(row.prNumber);
    if (pullRequest === undefined) {
      pullRequest = await this.github.getPullRequest(token, repo.owner, repo.name, row.prNumber);
      read.set(row.prNumber, pullRequest);
    }
    return pullRequest === null || pullRequest.state !== 'open' || pullRequest.headSha !== row.headSha;
  }

  /** `owner/name` of the repository, the identity a run's head repository is compared with, without case. */
  private fullName(repo: WatchedCiRepo): string {
    return `${repo.owner}/${repo.name}`;
  }

  /** A fork's pull request never counts: only a head that is the repository itself, compared without case. */
  private isOwnHead(repo: WatchedCiRepo, pullRequest: OpenPullRequest): boolean {
    if (pullRequest.headRepoFullName === null) return false;
    return pullRequest.headRepoFullName.toLowerCase() === this.fullName(repo).toLowerCase();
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

  /**
   * `readJobs`, or null when GitHub's answer about this one run cannot be used, so the other runs of the
   * repository are still stored. An outage, a rate limit or a missing permission still ends the read.
   */
  private async readJobsOrSkip(repo: WatchedCiRepo, run: CiRunFacts, token: string): Promise<CiRunJob[] | null> {
    try {
      return await this.readJobs(repo, run, token);
    } catch (error) {
      if (!(error instanceof UnreadableAnswerException)) throw error;
      this.logger.warn(`CI watch could not read run ${run.runId} of ${repo.owner}/${repo.name}; it is left out of this pass`);
      return null;
    }
  }

  /** The run's jobs, each with the notes of its check run when GitHub cancelled it. */
  private async readJobs(repo: WatchedCiRepo, run: CiRunFacts, token: string): Promise<CiRunJob[]> {
    const jobs = await this.ciRuns.listJobs(token, repo.owner, repo.name, run.runId);
    const read: CiRunJob[] = [];
    for (let from = 0; from < jobs.length; from += JOB_NOTES_AT_ONCE) {
      read.push(...await Promise.all(jobs.slice(from, from + JOB_NOTES_AT_ONCE).map(async (job): Promise<CiRunJob> => ({
        name: job.name,
        conclusion: job.conclusion,
        startedAt: job.startedAt,
        completedAt: job.completedAt,
        notes: job.conclusion === 'cancelled'
          ? await this.ciRuns.listJobNotes(token, repo.owner, repo.name, job.id)
          : [],
      }))));
    }
    return read;
  }
}
