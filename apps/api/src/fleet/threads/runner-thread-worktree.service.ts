import { Inject, Injectable } from '@nestjs/common';
import { NotFoundAppException, ValidationAppException } from '@nathapp/nestjs-common';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import type {
  ThreadOpenWorktreeRequest, ThreadOpenWorktreeResponse, ThreadWorktreeAssign,
} from '@nathapp/fleet-protocol';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { FleetCommandType } from '../../common/enums';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { FLEET_CFG, IFleetConfig } from '../../config/fleet.config';
import { VCS_CFG, IVcsConfig } from '../../config/vcs.config';
import { PermissionService } from '../../permissions/permission.service';
import { FleetFenceException } from '../artifacts/bundle.exceptions';
import { isThreadKind, THREAD_LIMITS } from '../common/thread-jobs';
import { cloneUrlFor } from '../git-broker/clone-url';
import { FEATURE_RE, GIT_REF_RE } from '../jobs/dispatch-input';
import {
  FLEET_JOB_REPOSITORY, FleetRepoRef, IFleetJobRepository,
} from '../jobs/domain/fleet-job.domain';
import { fetchableProjectRepos } from '../jobs/project-repos-assign';
import { FenceService } from '../sync/fence.service';
import { CHAT_THREAD_REPOSITORY, ChatThreadRepository } from './domain/chat-thread.domain';
import type { ThreadWorktreeRecord } from './domain/thread-worktree.domain';

/** The same bound the log upload and the koda tool route enforce on their `leaseEpoch` query. */
const NON_NEG_INT = /^(0|[1-9][0-9]{0,15})$/;
/** The job state the route admits: RUNNING only. UPLOADING means the turn's session is over. */
const RUNNING_STATE = 'RUNNING';
/** The turn a worktree is opened by: a PUBLISH or DISCARD job of the same thread claims nothing new. */
const SESSION_ACTION = 'SESSION';
/**
 * The permission key the job's requester must hold to open one of its thread's worktrees, and the audit key the
 * insert is recorded under (opening is a thread write: no new key was added for it).
 */
const OPEN_WORKTREE_KEY = 'thread.create';

interface ParsedOpen {
  leaseEpoch: number;
  request: ThreadOpenWorktreeRequest;
}

/**
 * thread-grow-in-place US-009: the runner's open-worktree route. One PROJECT session turn opens one checkout per
 * repository of its project while it runs; the row is the record of that checkout (`ThreadWorktree`), and the
 * runner prepares it on disk from the branch the open names.
 *
 * The route is job-scoped, exactly as the koda tool route (`RunnerToolService`): the runner proves it holds the
 * job's lease with `?leaseEpoch=<n>`, and the thread the worktree belongs to is the job's `threadId`. The fences are
 * HTTP errors of the route; every domain refusal past them is `{ ok: false, reason }` data the agent reads.
 */
@Injectable()
export class RunnerThreadWorktreeService {
  constructor(
    @Inject(FLEET_JOB_REPOSITORY) private readonly jobs: Pick<IFleetJobRepository,
      'lockById' | 'findPendingCommand' | 'findThreadTokenScope' | 'findProjectRepoByName'>,
    @Inject(CHAT_THREAD_REPOSITORY) private readonly threads: Pick<ChatThreadRepository,
      'threadGate' | 'listWorktrees' | 'lockRepo' | 'findActiveWorktreeHolder' | 'insertWorktree' | 'deleteWorktree'>,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    private readonly fence: FenceService,
    private readonly permissions: PermissionService,
    private readonly audit: AuditRecorder,
    @Inject(FLEET_CFG) private readonly cfg: Pick<IFleetConfig, 'threadsEnabled'>,
    @Inject(VCS_CFG) private readonly vcs: Pick<IVcsConfig, 'githubApiUrl' | 'gitlabApiUrl'>,
  ) {}

  /**
   * The route's checks — the tool route's fences, then the SESSION-only turn — and the worktree claim in one
   * transaction. Every check that can go stale while the claim waits runs again inside that transaction under the
   * job and thread row locks (branch fix B1): a cancel, requeue or archive that committed in between is seen here
   * and refused, never acted on. The caller never queues an ABANDON: the sync path owns it.
   */
  async open(
    runnerId: string,
    jobId: string,
    leaseEpochRaw: string | undefined,
    body: unknown,
  ): Promise<ThreadOpenWorktreeResponse> {
    const call = parseOpenWorktree(leaseEpochRaw, body);
    if (!this.cfg.threadsEnabled) throw new ConflictAppException({}, 'threads.disabled');
    return this.txManager.run(async () => await this.claim(runnerId, jobId, call.leaseEpoch, call.request));
  }

  /**
   * One transaction. The job row locks first, then the thread row (`job` before `thread`, as every other thread
   * path takes them), and the fences, job state, pending close, turn action and thread gate all read the rows under
   * those locks. The repository is then resolved by name (unbounded, branch fix B5) and locked (`lockRepo`) before
   * the existing-row and holder checks, so two claims of one feature serialize on the repository row.
   */
  private async claim(
    runnerId: string,
    jobId: string,
    leaseEpoch: number,
    request: ThreadOpenWorktreeRequest,
  ): Promise<ThreadOpenWorktreeResponse> {
    const job = await this.jobs.lockById(jobId);
    if (!job) throw new NotFoundAppException({}, 'fleet.jobs');
    if (!this.fence.holds(job, runnerId, leaseEpoch)) throw new FleetFenceException();
    if (!isThreadKind(job.command) || !job.threadId) throw new ConflictAppException({}, 'fleet.notThreadJob');
    if (job.state !== RUNNING_STATE) throw new ConflictAppException({ state: job.state }, 'fleet.jobState');
    const closing = await this.jobs.findPendingCommand({ jobId, type: FleetCommandType.THREAD_CLOSE, leaseEpoch: job.leaseEpoch });
    if (closing) throw new ConflictAppException({}, 'threads.closing');
    // The open arrives on a running session turn; a PUBLISH or DISCARD turn of the same thread opens nothing.
    const turn = await this.jobs.findThreadTokenScope(jobId);
    if (turn?.action !== SESSION_ACTION) throw new ConflictAppException({}, 'threads.sessionTurn');
    // Past the checks above the job is a THREAD job with a thread, so `job.threadId` is set.
    const threadId = job.threadId as string;
    const gate = await this.threads.threadGate(threadId, { lock: true });
    if (!gate || gate.kind !== 'PROJECT' || gate.status !== 'ACTIVE') return { ok: false, reason: 'thread_not_project' };
    const named = splitRepo(request.repo);
    const repo = named === null ? null : await this.jobs.findProjectRepoByName(job.projectId, named.owner, named.name);
    if (!repo) return { ok: false, reason: 'repo_unknown' };
    if (fetchableProjectRepos([repo]).length !== 1) return { ok: false, reason: 'repo_not_fetchable' };
    if (!FEATURE_RE.test(request.feature) || request.feature.includes('..')) return { ok: false, reason: 'feature_invalid' };
    if (request.baseRef !== undefined && (!GIT_REF_RE.test(request.baseRef) || request.baseRef.includes('..'))) {
      return { ok: false, reason: 'baseRef_invalid' };
    }
    const requester = { type: job.requestedByType ?? 'USER', id: job.requestedById } as const;
    if (!(await this.permissions.effectiveKeys(requester, { projectId: job.projectId })).has(OPEN_WORKTREE_KEY)) {
      return { ok: false, reason: 'forbidden' };
    }
    await this.threads.lockRepo(repo.id);
    const worktrees = await this.threads.listWorktrees(threadId);
    const existing = worktrees.find((row) => row.repoId === repo.id);
    if (existing && existing.removedAt === null) {
      // A retried open of the same feature is idempotent; another feature on the same repository is not one thread's
      // to hold — a thread keeps one worktree per repository of its project.
      return existing.feature === request.feature
        ? { ok: true, created: false, worktree: assignOf(existing, repo, this.vcs) }
        : { ok: false, reason: 'worktree_exists' };
    }
    // review-deferred-lows US-005: this open would add a live row (no row for the repository, or its row is removed),
    // so a thread already holding the cap refuses it before anything is deleted or inserted. The idempotent reopen of
    // a live row answered above is the one exemption.
    if (worktrees.filter((row) => row.removedAt === null).length >= THREAD_LIMITS.maxWorktrees) {
      return { ok: false, reason: 'worktree_limit' };
    }
    if (await this.threads.findActiveWorktreeHolder(repo.id, request.feature, threadId) !== null) {
      return { ok: false, reason: 'feature_taken' };
    }
    // worktree-cleanup US-004: a removed row is history. Opening the repository again deletes it (its spec versions
    // cascade with it) and inserts a fresh row in this same transaction — whatever feature the removed row held.
    const removed = existing ? await this.threads.deleteWorktree(existing.id) : null;
    // The removed row keeps its say in where mocks go until a new draft is uploaded. For the same feature the checkout
    // still holds the mocks it published (on the kept branch, or merged), and the next publish must know of them to take
    // stale ones out. A PR closed unmerged leaves neither: that branch is deleted with the worktree.
    const mocksRemain = existing?.feature === request.feature
      && !(existing.removedReason === 'pr_done' && existing.prState === 'closed');
    const kept = removed === null ? {} : {
      latestSpecUiImpact: removed.latestSpecUiImpact,
      ...(mocksRemain ? { publishedMockSetSha256: removed.publishedMockSetSha256 } : {}),
    };
    const worktree = await this.threads.insertWorktree({
      threadId, repoId: repo.id, feature: request.feature, baseRef: request.baseRef ?? repo.defaultBranch,
      specPath: `.nax/features/${request.feature}/spec.md`, ...kept,
    });
    // Opening is a thread write under the requester's own `thread.create` key, so the entry commits with the row.
    await this.audit.record({
      key: OPEN_WORKTREE_KEY, resourceType: 'thread', resourceId: threadId, projectId: job.projectId,
      summary: `opened worktree ${repo.owner}/${repo.name} on feat/${request.feature}`,
    });
    return { ok: true, created: true, worktree: assignOf(worktree, repo, this.vcs) };
  }
}

/**
 * One worktree as the runner is answered it: `cloneUrl` built the way `withProjectRepos` builds it, and the forge
 * (branch fix B4) the repository lives on so a publication of this worktree selects its own `gh` or `glab`.
 */
function assignOf(
  worktree: ThreadWorktreeRecord,
  repo: FleetRepoRef,
  vcs: { githubApiUrl: string; gitlabApiUrl: string },
): ThreadWorktreeAssign {
  return {
    repoId: repo.id, owner: repo.owner, name: repo.name, defaultBranch: repo.defaultBranch,
    cloneUrl: cloneUrlFor(repo, vcs), feature: worktree.feature, baseRef: worktree.baseRef,
    provider: repo.provider,
    ...(repo.host ? { host: repo.host } : {}),
  };
}

/** `owner/name` as every fleet surface names a repository; null when it is not two non-empty segments. */
function splitRepo(repo: string): { owner: string; name: string } | null {
  const parts = repo.split('/');
  if (parts.length !== 2) return null;
  const [owner, name] = parts;
  return owner.length > 0 && name.length > 0 ? { owner, name } : null;
}

/**
 * The query and body contract: `leaseEpoch` a non-negative integer, the body `{ repo, feature, baseRef? }` with the
 * two first names strings. A missing or unusable field is the route's own 400; the value rules (`repo_unknown`,
 * `feature_invalid`, `baseRef_invalid`) are the route's domain refusals, answered in the transaction below.
 */
function parseOpenWorktree(leaseEpochRaw: string | undefined, body: unknown): ParsedOpen {
  const bad = (reason: string): never => {
    throw new ValidationAppException({ reason }, 'threads.input');
  };
  if (!NON_NEG_INT.test(leaseEpochRaw ?? '')) return bad('leaseEpoch');
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return bad('body');
  const { repo, feature, baseRef } = body as Record<string, unknown>;
  if (typeof repo !== 'string' || repo.length === 0) return bad('repo');
  if (typeof feature !== 'string') return bad('feature');
  if (baseRef !== undefined && baseRef !== null && typeof baseRef !== 'string') return bad('baseRef');
  return {
    leaseEpoch: Number(leaseEpochRaw),
    request: { repo, feature, ...(typeof baseRef === 'string' ? { baseRef } : {}) },
  };
}
