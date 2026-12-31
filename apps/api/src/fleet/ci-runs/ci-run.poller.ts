import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { runAsSystemWriter } from '../../action-context/action-context';
import { bookkeeping } from '../../action-context/audit-coverage';
import { FLEET_CFG, type IFleetConfig } from '../../config/fleet.config';
import { SystemWriter } from '../../permissions/system-writer.decorator';
import { GitHubAppClient, type OpenPullRequest } from '../git-broker/github-app-client';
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
import { GithubCiRunsClient, type CiRunFacts } from './github-ci-runs.client';

/** Every write of a pass is bookkeeping: the pass only records what koda saw, nobody acted. */
const BOOKKEEPING_REASON = 'fleet.ci-watch';
/** A run counts once it ended, and only when it did not pass. */
const WATCHED_CONCLUSIONS: ReadonlySet<string> = new Set(['cancelled', 'failure', 'timed_out']);
/** `listOpenPullRequests` answers at most this many: a full page hides the rest of the open pull requests. */
const OPEN_PULL_REQUEST_PAGE = 100;
/** Watched repositories read per page: every read of the pass is bounded and the pass walks the pages. */
const WATCHED_REPO_PAGE = 50;
/** Open rows read per page: a repository with at least a hundred open pull requests pages its rows. */
const OPEN_ROWS_PAGE = 200;
/** A cleared row is kept this long before a pass deletes it. */
const CLEARED_RETENTION_DAYS = 30;
const DAY_MS = 86_400_000;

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
  (error instanceof RepoCheckException ? error.reason : error instanceof Error ? error.name : 'unknown');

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
      let afterId: string | null = null;
      for (;;) {
        const page = await this.repo.listWatchedRepos({ afterId, take: WATCHED_REPO_PAGE });
        for (const repo of page) {
          try {
            await this.watchRepo(repo, now);
          } catch (error) {
            // One repository's failure is not the pass's: its rows and `ciCheckedAt` stay as they are, and
            // the next repository is read. No message here carries the token.
            this.logger.warn(`CI watch could not read ${repo.owner}/${repo.name}: ${reasonOf(error)}`);
          }
        }
        if (page.length < WATCHED_REPO_PAGE) break;
        afterId = page[page.length - 1].id;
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
    const openRows = await this.readOpenRows(repo.id);
    const read = await this.readRepo(repo);
    const follow = await this.followRows(repo, openRows, read);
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

  /** Every open row of one repository, read a bounded page at a time, oldest end first. */
  private async readOpenRows(repoId: string): Promise<CiRunRecord[]> {
    const rows: CiRunRecord[] = [];
    let after: { endedAt: Date; id: string } | null = null;
    for (;;) {
      const page = await this.repo.findOpen(repoId, { after, take: OPEN_ROWS_PAGE });
      rows.push(...page);
      if (page.length < OPEN_ROWS_PAGE) return rows;
      const last = page[page.length - 1];
      after = { endedAt: last.endedAt, id: last.id };
    }
  }

  /**
   * Steps 1, 2 and 3 of one repository as reads only: every run of an open pull request's head commit, and
   * the rows of the runs that ended badly at their first attempt and have none yet. Nothing is stored until
   * every read of the repository has answered.
   */
  private async readRepo(repo: WatchedCiRepo): Promise<RepoRead> {
    const { token } = await this.github.mintCiReadToken(repo.githubInstallationId, repo.name);
    const pullRequests = await this.github.listOpenPullRequests(token, repo.owner, repo.name);

    const runs = new Map<string, CiRunFacts>();
    const candidates: { pullRequest: OpenPullRequest; run: CiRunFacts }[] = [];
    for (const pullRequest of pullRequests) {
      if (!this.isOwnHead(repo, pullRequest)) continue;
      const listed = await this.ciRuns.listPullRequestRuns(token, repo.owner, repo.name, pullRequest.headSha);
      for (const run of listed) {
        runs.set(run.runId, run);
        // A commit can be shared by this pull request, a fork's pull request and a closed one: the run's
        // own head repository and pull request decide whose run it is, never the commit it was found by.
        if (this.isWatched(repo, run)
          && runBelongsToPullRequest(run, this.fullName(repo), pullRequest.number)) {
          candidates.push({ pullRequest, run });
        }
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
      const jobs = await this.readJobs(repo, run, token);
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
      });
    }
    return { token, runs, openPullRequests: pullRequests.length, newRows };
  }

  /**
   * Steps 4, 5 and 6 of one repository as reads. A row whose run the open pull requests no longer show is
   * read with `getRun`, so a rerun that ended just before its pull request merged or got a new commit is not
   * lost. Its attempt, status and conclusion are stored, and it is cleared when that rerun succeeded or when
   * the pull request moved on. A full page of open pull requests hides the rest of them, so then only a row
   * whose run no longer exists is cleared.
   */
  private async followRows(repo: WatchedCiRepo, openRows: readonly CiRunRecord[], read: RepoRead): Promise<RowFollow> {
    const seen: CiRunSeenUpdate[] = [];
    const cleared = new Set<string>();
    const pageFull = read.openPullRequests >= OPEN_PULL_REQUEST_PAGE;
    for (const row of openRows) {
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
      if (listed === undefined && (!pageFull || facts === null)) cleared.add(row.id);
    }
    return { seen, cleared: [...cleared] };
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
