import { SystemWriter } from '../../permissions/system-writer.decorator';
import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { runAsSystemWriter } from '../../action-context/action-context';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { FLEET_CFG, IFleetConfig } from '../../config/fleet.config';
import { IVcsRepository, VCS_REPOSITORY } from '../../vcs/domain/vcs.repository';
import type { PrStateWriteResult } from '../../vcs/domain/vcs.repository';
import { mapPrState } from '../../vcs/pr-state';
import type { VcsPrStatus } from '../../vcs/types';
import { VcsPrSyncService } from '../../vcs/vcs-pr-sync.service';
import { GitHubAppClient } from '../git-broker/github-app-client';
import { GitLabAccessChecker } from '../git-broker/gitlab-access-checker';
import { GitLabRepoCredentials } from '../git-broker/gitlab-repo-credentials';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import { PrismaFleetTicketsRepository } from './prisma-fleet-tickets.repository';
import type { RefreshableLink, RefreshRepo } from './prisma-fleet-tickets.repository';
import { KNOWLEDGE_REPO_MERGED, type KnowledgeRepoMergedEvent } from '../common/knowledge-events';
import { CHAT_THREAD_REPOSITORY, type ChatThreadRepository, type RefreshableWorktreePr } from '../threads/domain/chat-thread.domain';
import { FLEET_JOB_REPOSITORY, type IFleetJobRepository, type JobPrAttempt, type RefreshableJobPr } from '../jobs/domain/fleet-job.domain';

export interface RefreshSummary {
  skipped: boolean;
  checked: number;
  changed: number;
  failedRepos: number;
}

type ReadPr = (number: number) => Promise<VcsPrStatus | null>;

/** Branch fix B2: each read is written back for the exact job attempt (`leaseEpoch`) it was made for. */
const jobAttempts = (jobs: readonly RefreshableJobPr[]): JobPrAttempt[] =>
  jobs.map(({ id, leaseEpoch }) => ({ id, leaseEpoch }));

const errorName = (error: unknown): string =>
  error instanceof RepoCheckException ? error.reason : error instanceof Error ? error.name : 'unknown';

/**
 * Fleet C9 §3.4 (D456): keeps fleet PR links current without a VcsConnection, through the
 * koda-fleet GitHub App or the project's GitLab token. In process (single API instance), like
 * FleetSweeper; one pass at a time; never throws.
 */
@Injectable()
@SystemWriter('system.ticket-link.pr-refresh')
export class FleetPrStateRefresher implements OnModuleInit, OnModuleDestroy {
  static readonly BATCH = 500; // plan P5

  private readonly logger = new Logger(FleetPrStateRefresher.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly repo: PrismaFleetTicketsRepository,
    private readonly github: GitHubAppClient,
    private readonly gitlab: GitLabAccessChecker,
    private readonly credentials: GitLabRepoCredentials,
    @Inject(VCS_REPOSITORY) private readonly vcsRepo: Pick<IVcsRepository, 'updateTicketLinkWithPrState'>,
    private readonly prSync: VcsPrSyncService,
    @Inject(FLEET_CFG) private readonly config: Pick<IFleetConfig, 'sweepEnabled' | 'prRefreshMs'>,
    private readonly events: EventEmitter2,
    private readonly audit: AuditRecorder,
    @Inject(CHAT_THREAD_REPOSITORY) private readonly threads: Pick<ChatThreadRepository, 'findRefreshableWorktreePrs' | 'setWorktreePrState' | 'touchWorktreePrRefresh'>,
    // attention-resolved-failures US-004: the unresolved-failure PR phase of the same pass.
    @Inject(FLEET_JOB_REPOSITORY) private readonly jobs: Pick<IFleetJobRepository, 'findRefreshableJobPrs' | 'setJobPrState' | 'touchJobPrRefresh'>,
  ) {}

  onModuleInit(): void {
    if (!this.config.sweepEnabled) return; // plan P3
    this.timer = setInterval(() => void this.refresh(), this.config.prRefreshMs);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Permissions P2 US-004: the refresh interval is the background entry; one pass runs as `ticket-link`. */
  refresh(): Promise<RefreshSummary> {
    return runAsSystemWriter(this, () => this.pass());
  }

  private async pass(): Promise<RefreshSummary> {
    if (this.running) return { skipped: true, checked: 0, changed: 0, failedRepos: 0 };
    this.running = true;
    const summary: RefreshSummary = { skipped: false, checked: 0, changed: 0, failedRepos: 0 };
    try {
      const readerFor = this.readersFor(summary);
      const byRepo = new Map<string, RefreshableLink[]>();
      for (const link of await this.repo.findRefreshableFleetLinks(FleetPrStateRefresher.BATCH)) {
        byRepo.set(link.repo.id, [...(byRepo.get(link.repo.id) ?? []), link]);
      }
      for (const links of byRepo.values()) {
        const counts = await this.refreshRepo(links, readerFor);
        summary.checked += counts.checked;
        summary.changed += counts.changed;
      }
      // worktree-cleanup US-002: the worktree-PR phase, in the same pass through the same per-repository reader. It
      // emits no events, so a worktree merge never triggers the repository-knowledge hook ticket links own.
      const worktreesByRepo = new Map<string, RefreshableWorktreePr[]>();
      for (const worktree of await this.threads.findRefreshableWorktreePrs(FleetPrStateRefresher.BATCH)) {
        worktreesByRepo.set(worktree.repo.id, [...(worktreesByRepo.get(worktree.repo.id) ?? []), worktree]);
      }
      for (const worktrees of worktreesByRepo.values()) {
        const counts = await this.refreshWorktreeRepo(worktrees, readerFor);
        summary.checked += counts.checked;
        summary.changed += counts.changed;
      }
      // attention-resolved-failures US-004: the unresolved-failure PR phase, in the same pass through the same
      // per-repository reader. Like the worktree phase it emits no events, so a merged failure PR never triggers
      // the repository-knowledge hook the ticket links own.
      const jobsByRepo = new Map<string, RefreshableJobPr[]>();
      for (const job of await this.jobs.findRefreshableJobPrs(FleetPrStateRefresher.BATCH)) {
        jobsByRepo.set(job.repo.id, [...(jobsByRepo.get(job.repo.id) ?? []), job]);
      }
      for (const jobs of jobsByRepo.values()) {
        const counts = await this.refreshJobRepo(jobs, readerFor);
        summary.checked += counts.checked;
        summary.changed += counts.changed;
      }
    } catch (error) {
      this.logger.warn(`Fleet PR refresh failed: ${errorName(error)}`);
    } finally {
      this.running = false;
    }
    return summary;
  }

  /**
   * One forge reader per repository for the whole pass, shared by every phase. A repository whose reader cannot be
   * built answers `null`, logs once, and counts once in `failedRepos` — the phases behind the first one then skip it
   * too, exactly as the ticket phase does. Only repositories with something to read ever build one.
   */
  private readersFor(summary: RefreshSummary): (repo: RefreshRepo) => Promise<ReadPr | null> {
    const readers = new Map<string, Promise<ReadPr | null>>();
    return (repo) => {
      const existing = readers.get(repo.id);
      if (existing) return existing;
      const built = this.readerFor(repo).catch((error: unknown) => {
        this.logger.warn(`Fleet PR refresh: ${repo.owner}/${repo.name} skipped (${errorName(error)})`);
        summary.failedRepos += 1;
        return null;
      });
      readers.set(repo.id, built);
      return built;
    };
  }

  private async refreshRepo(
    links: readonly RefreshableLink[],
    readerFor: (repo: RefreshRepo) => Promise<ReadPr | null>,
  ): Promise<{ checked: number; changed: number }> {
    const read = await readerFor(links[0].repo);
    if (read === null) return { checked: 0, changed: 0 };
    let checked = 0;
    let changed = 0;
    for (const link of links) {
      try {
        const pr = await read(link.prNumber);
        checked += 1;
        if (await this.apply(link, pr)) changed += 1;
      } catch (error) {
        this.logger.debug(`Fleet PR refresh: link ${link.id} skipped (${errorName(error)})`);
      }
    }
    return { checked, changed };
  }

  /** worktree-cleanup US-002: one repository's worktree PRs, read with that repository's forge reader. */
  private async refreshWorktreeRepo(
    worktrees: readonly RefreshableWorktreePr[],
    readerFor: (repo: RefreshRepo) => Promise<ReadPr | null>,
  ): Promise<{ checked: number; changed: number }> {
    const read = await readerFor(worktrees[0].repo);
    // Branch fix B3: a row whose repository has no reader is skipped for this pass like the ticket phase skips its
    // links, but its attempt is still recorded — otherwise a repository whose credentials are broken would hold the
    // head of every batch forever and no worktree behind it would ever be read.
    if (read === null) {
      await this.touchWorktrees(worktrees.map((worktree) => worktree.id));
      return { checked: 0, changed: 0 };
    }
    let checked = 0;
    let changed = 0;
    for (const worktree of worktrees) {
      try {
        const pr = await read(worktree.prNumber);
        checked += 1;
        // Review A-M1: a PR the forge cannot find (404) is unknown, not closed. GitHub PRs cannot be deleted, so a
        // 404 is a moved repository or lost access, and `closed` would offer the worktree for pr_done removal. Only
        // the attempt is recorded, so the row still rotates behind the rest of the queue.
        if (pr === null) {
          await this.touchWorktrees([worktree.id]);
          continue;
        }
        if (await this.applyWorktree(worktree, pr)) changed += 1;
      } catch (error) {
        this.logger.debug(`Fleet PR refresh: worktree ${worktree.id} skipped (${errorName(error)})`);
        await this.touchWorktrees([worktree.id]);
      }
    }
    return { checked, changed };
  }

  /** Branch fix B3: record the attempt alone. A failure here only costs rotation, so it is logged, never raised. */
  private async touchWorktrees(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    try {
      await this.threads.touchWorktreePrRefresh(ids);
    } catch (error) {
      this.logger.debug(`Fleet PR refresh: worktree attempt not recorded (${errorName(error)})`);
    }
  }

  /**
   * attention-resolved-failures US-004: one repository's unresolved-failure jobs, through that repository's forge
   * reader. Jobs naming the same pull request are one group, so a pull request several failures share is read and
   * written once.
   */
  private async refreshJobRepo(
    jobs: readonly RefreshableJobPr[],
    readerFor: (repo: RefreshRepo) => Promise<ReadPr | null>,
  ): Promise<{ checked: number; changed: number }> {
    const read = await readerFor(jobs[0].repo);
    // A repository with no reader touches its jobs like the worktree phase does — the attempt is recorded, so a
    // repository whose credentials are broken cannot hold the head of every batch forever.
    if (read === null) {
      await this.touchJobs(jobAttempts(jobs));
      return { checked: 0, changed: 0 };
    }
    const byPullRequest = new Map<number, RefreshableJobPr[]>();
    for (const job of jobs) {
      byPullRequest.set(job.prNumber, [...(byPullRequest.get(job.prNumber) ?? []), job]);
    }
    let checked = 0;
    let changed = 0;
    for (const group of byPullRequest.values()) {
      const counts = await this.refreshJobPr(group, read);
      checked += counts.checked;
      changed += counts.changed;
    }
    return { checked, changed };
  }

  /**
   * One pull request of unresolved failures: read once, then written for every job that names it. A pull request
   * the forge cannot find (404) is unknown, not closed — `closed` would tell the home page the failure is over — so
   * only the attempt is recorded. No event is emitted for a job PR.
   */
  private async refreshJobPr(
    jobs: readonly RefreshableJobPr[],
    read: ReadPr,
  ): Promise<{ checked: number; changed: number }> {
    const attempts = jobAttempts(jobs);
    let pr: VcsPrStatus | null;
    try {
      pr = await read(jobs[0].prNumber);
    } catch (error) {
      this.logger.debug(`Fleet PR refresh: job PR ${jobs[0].prNumber} skipped (${errorName(error)})`);
      await this.touchJobs(attempts);
      return { checked: 0, changed: 0 };
    }
    if (pr === null) {
      await this.touchJobs(attempts);
      return { checked: 1, changed: 0 };
    }
    const next = mapPrState(pr);
    // The attempt is stored even when the state did not change, so an open pull request rotates behind the rest of
    // the queue instead of filling every batch.
    const stateChanged = jobs.some((job) => job.prState !== next);
    const written = await this.writeJobs(attempts, next);
    return { checked: 1, changed: stateChanged && written > 0 ? 1 : 0 };
  }

  /** Stores the read state for every job of one pull request; a failed write costs the rotation, never the pass. */
  private async writeJobs(attempts: readonly JobPrAttempt[], prState: string): Promise<number> {
    try {
      return await this.jobs.setJobPrState(attempts, prState);
    } catch (error) {
      this.logger.debug(`Fleet PR refresh: job PR state not stored (${errorName(error)})`);
      return 0;
    }
  }

  /** Records the attempt alone. A failure here only costs rotation, so it is logged, never raised. */
  private async touchJobs(attempts: readonly JobPrAttempt[]): Promise<void> {
    if (attempts.length === 0) return;
    try {
      await this.jobs.touchJobPrRefresh(attempts);
    } catch (error) {
      this.logger.debug(`Fleet PR refresh: job PR attempt not recorded (${errorName(error)})`);
    }
  }

  /**
   * True when this pass changed the worktree. The caller handles a PR the forge cannot find (review A-M1); the head
   * is the forge's `headSha` or null when it reported none. No event is emitted for a worktree PR.
   *
   * Branch fix B3: the attempt is stored even when the state did not change, so an unchanged PR rotates behind the
   * rest of the queue instead of filling every batch. Branch fix B1: the write is conditioned on the PR number the
   * read was for, so a delayed read that raced a publish onto a new PR stores nothing and counts as unchanged.
   */
  private async applyWorktree(worktree: RefreshableWorktreePr, pr: VcsPrStatus): Promise<boolean> {
    const next = mapPrState(pr);
    const head = pr.headSha ?? null;
    const stateChanged = next !== worktree.prState || head !== worktree.prHeadSha;
    const written = await this.threads.setWorktreePrState(worktree.id, worktree.prNumber, next, head);
    return stateChanged && written;
  }

  private async readerFor(repo: RefreshRepo): Promise<ReadPr> {
    if (repo.provider === 'github') {
      if (repo.githubInstallationId === null) throw new RepoCheckException('app_not_installed');
      const { token } = await this.github.mintInstallationToken(repo.githubInstallationId, repo.name);
      return (number) => this.github.getPullRequest(token, repo.owner, repo.name, number);
    }
    // US-002: the MR is read with the repo's own read credential, on the repo's own host.
    return (number) => this.credentials.call(repo, 'read', (access) => this.gitlab.getMergeRequest(access, number));
  }

  /**
   * True when this pass changed the link. A deleted PR (null) becomes closed, like the VCS poll's 404.
   * A merge that was actually applied is the S5b freshness hook: the repository's docs just changed, so the
   * index pass is requested with `KNOWLEDGE_REPO_MERGED` (1c-c-D11). An unchanged link returns above and a
   * link already `merged` is no longer refreshable, so one merge emits once.
   */
  private async apply(link: RefreshableLink, pr: VcsPrStatus | null): Promise<boolean> {
    const next = pr === null ? 'closed' : mapPrState(pr);
    if (next === link.prState) return false;
    const merged = pr !== null && next === 'merged';
    const outcome: PrStateWriteResult = merged
      ? await this.prSync.applyMergedPr(link, pr)
      : (await this.audit.audited(
        () => this.vcsRepo.updateTicketLinkWithPrState(link.id, next),
        // Review B1: the summary names the state the write replaced, read under the row lock.
        (written) => written.result !== 'updated' || written.previousState === next ? [] : [{
          key: 'system.ticket-link.pr-refresh',
          resourceType: 'ticket-link',
          resourceId: link.id,
          projectId: link.ticket.projectId,
          summary: `pr ${written.previousState ?? 'none'} -> ${next}`,
        }],
      )).result;
    if (outcome !== 'updated') return false;
    if (merged) this.events.emit(KNOWLEDGE_REPO_MERGED, { repoId: link.repo.id } satisfies KnowledgeRepoMergedEvent);
    return true;
  }
}
