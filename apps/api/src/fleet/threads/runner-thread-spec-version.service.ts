import { createHash } from 'crypto';
import { Inject, Injectable } from '@nestjs/common';
import { NotFoundAppException, ValidationAppException } from '@nathapp/nestjs-common';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import type { ThreadSpecVersionUpload, ThreadSpecVersionUploadResponse } from '@nathapp/fleet-protocol';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { bookkeeping } from '../../action-context/audit-coverage';
import { FLEET_CFG, IFleetConfig } from '../../config/fleet.config';
import { FleetFenceException } from '../artifacts/bundle.exceptions';
import { isStorableRecordText } from '../common/handoff-record';
import { isThreadKind } from '../common/thread-jobs';
import { FLEET_JOB_REPOSITORY, IFleetJobRepository } from '../jobs/domain/fleet-job.domain';
import { FenceService } from '../sync/fence.service';
import { CHAT_THREAD_REPOSITORY, ChatThreadRepository } from './domain/chat-thread.domain';
import { THREAD_SPEC_VERSION_REPOSITORY, ThreadSpecVersionRepository, SPEC_VERSION_KEEP } from './domain/thread-spec-version.domain';
import type { ThreadWorktreeRecord } from './domain/thread-worktree.domain';

/** The same bound the open-worktree and koda tool routes enforce on their `leaseEpoch` query. */
const NON_NEG_INT = /^(0|[1-9][0-9]{0,15})$/;
/** The job state the route admits: RUNNING only. UPLOADING means the turn's session is over. */
const RUNNING_STATE = 'RUNNING';
/** The turn a draft is uploaded on: a PUBLISH or DISCARD job of the same thread drafts nothing new. */
const SESSION_ACTION = 'SESSION';
/** The largest draft the route stores: 256 KiB of the spec file's UTF-8 bytes. */
const MAX_SPEC_BYTES = 262_144;

interface ParsedUpload {
  leaseEpoch: number;
  request: ThreadSpecVersionUpload;
}

/**
 * thread-spec-panel-flow US-002: the runner's spec-version upload route.
 *
 * A PROJECT thread drafts a spec inside each checkout its agent opened, but the owner cannot read the draft until it
 * is published — a `write_doc` line carries only a path and a byte count. The runner therefore uploads the file
 * itself at the end of a turn (US-004), and this route stores it numbered per worktree so the panel (US-003) can
 * read it.
 *
 * The route is job-scoped, exactly as the open-worktree route: the runner proves it holds the job's lease with
 * `?leaseEpoch=<n>`, and the thread the worktree belongs to is the job's `threadId`. The fences are HTTP errors of
 * the route (threads disabled, stale lease, not a RUNNING THREAD job, a turn that is not a SESSION); every domain
 * refusal past them is `{ ok: false, reason }` data the runner logs and retries. A pending THREAD_CLOSE is not a
 * fence: the runner's final upload pass runs before it acknowledges the close, while the job is still RUNNING.
 */
@Injectable()
export class RunnerThreadSpecVersionService {
  constructor(
    @Inject(FLEET_JOB_REPOSITORY) private readonly jobs: Pick<IFleetJobRepository,
      'lockById' | 'findThreadTokenScope'>,
    @Inject(CHAT_THREAD_REPOSITORY) private readonly threads: Pick<ChatThreadRepository, 'listWorktrees'>,
    @Inject(THREAD_SPEC_VERSION_REPOSITORY) private readonly versions: ThreadSpecVersionRepository,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    private readonly fence: FenceService,
    @Inject(FLEET_CFG) private readonly cfg: Pick<IFleetConfig, 'threadsEnabled'>,
  ) {}

  /**
   * The route's checks — the open-worktree route's fences — then the store, in one transaction under the job row
   * lock and, once the worktree is resolved, the worktree row lock. The caller never queues an ABANDON: the sync path
   * owns it.
   */
  async upload(
    runnerId: string,
    jobId: string,
    leaseEpochRaw: string | undefined,
    body: unknown,
  ): Promise<ThreadSpecVersionUploadResponse> {
    const call = parseUpload(leaseEpochRaw, body);
    if (!this.cfg.threadsEnabled) throw new ConflictAppException({}, 'threads.disabled');
    return this.txManager.run(async () => await this.store(runnerId, jobId, call.leaseEpoch, call.request));
  }

  /**
   * One transaction. The job row locks first (as every other thread path takes it), and the fences, job state and
   * turn action all read the rows under that lock: a cancel, requeue or close that committed while the request
   * waited is seen here and refused. Past the fences the body is judged (size, then digest), the
   * worktree is resolved from the thread's rows, and — under the worktree row lock — the draft is either answered
   * as already stored (`created: false`) or numbered and stored with its worktree mirror.
   */
  private async store(
    runnerId: string,
    jobId: string,
    leaseEpoch: number,
    request: ThreadSpecVersionUpload,
  ): Promise<ThreadSpecVersionUploadResponse> {
    const job = await this.jobs.lockById(jobId);
    if (!job) throw new NotFoundAppException({}, 'fleet.jobs');
    if (!this.fence.holds(job, runnerId, leaseEpoch)) throw new FleetFenceException();
    if (!isThreadKind(job.command) || !job.threadId) throw new ConflictAppException({}, 'fleet.notThreadJob');
    if (job.state !== RUNNING_STATE) throw new ConflictAppException({ state: job.state }, 'fleet.jobState');
    // R-M3: a THREAD_CLOSE that is pending but not yet applied does not refuse the upload. The runner's close pass is
    // its last chance to deliver the final draft, and it runs while the command is still unacknowledged; the lease and
    // the RUNNING state above still end it, so nothing lands after the session left the turn.
    // The upload arrives on a running session turn; a PUBLISH or DISCARD turn of the same thread drafts nothing new.
    const turn = await this.jobs.findThreadTokenScope(jobId);
    if (turn?.action !== SESSION_ACTION) throw new ConflictAppException({}, 'threads.sessionTurn');
    const bytes = Buffer.byteLength(request.content, 'utf8');
    if (bytes > MAX_SPEC_BYTES) return { ok: false, reason: 'too_large' };
    if (sha256Of(request.content) !== request.sha256) return { ok: false, reason: 'hash_mismatch' };
    // Past the checks above the job is a THREAD job with a thread, so `job.threadId` is set.
    const worktree = pickWorktree(await this.threads.listWorktrees(job.threadId as string), request.repoId);
    if (!worktree) return { ok: false, reason: 'no_worktree' };
    const latest = await this.versions.lockLatest(worktree.id);
    if (!latest) return { ok: false, reason: 'no_worktree' };
    // The runner uploads at the end of every turn, so most uploads repeat the draft the API already holds.
    if (latest.version !== null && latest.sha256 === request.sha256) {
      return { ok: true, version: latest.version, created: false };
    }
    const version = (latest.version ?? 0) + 1;
    // The draft row and its worktree mirror are folded content of the runner's turn (the `thread.transcript`
    // precedent), so they are bookkeeping: the turn's outcome is what records an audit entry.
    await bookkeeping('thread.spec-version', async () => {
      await this.versions.insert({
        worktreeId: worktree.id, version, content: request.content, sha256: request.sha256, bytes, jobId: job.id,
      });
      await this.versions.setLatest(worktree.id, { version, sha256: request.sha256 });
      // worktree-cleanup US-005 (A-L4): retention, in the same locked transaction as the insert — the newest
      // SPEC_VERSION_KEEP drafts plus the published spec's own draft, which is spared however old it is.
      await this.versions.pruneVersions(worktree.id, SPEC_VERSION_KEEP, worktree.publishedSpecSha256);
    });
    return { ok: true, version, created: true };
  }
}

/** The lowercase hex SHA-256 the runner's `sha256` is checked against, over the content's UTF-8 bytes. */
function sha256Of(content: string): string {
  return createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex');
}

/**
 * The worktree a draft belongs to: the one on the named repository, or — without one — the thread's only live
 * worktree. A repository the thread has no live worktree on, and a thread with none or two-plus, are both
 * `no_worktree` (the runner names the repository when the thread holds more than one).
 */
function pickWorktree(worktrees: ThreadWorktreeRecord[], repoId: string | undefined): ThreadWorktreeRecord | undefined {
  // worktree-cleanup US-004: a removed row is history, so an upload naming it answers `no_worktree`.
  const live = worktrees.filter((row) => row.removedAt === null);
  if (repoId !== undefined) return live.find((row) => row.repoId === repoId);
  return live.length === 1 ? live[0] : undefined;
}

/**
 * The query and body contract: `leaseEpoch` a non-negative integer, the body `{ repoId?, sha256, content }` with
 * `sha256` and `content` strings (content storable text: no NUL and no unpaired surrogate) and `repoId` a non-empty
 * string when present. A missing or unusable field is the route's own 400; the value rules (`too_large`,
 * `hash_mismatch`, `no_worktree`) are the route's domain refusals, answered in the transaction below.
 */
function parseUpload(leaseEpochRaw: string | undefined, body: unknown): ParsedUpload {
  const bad = (reason: string): never => {
    throw new ValidationAppException({ reason }, 'threads.input');
  };
  if (!NON_NEG_INT.test(leaseEpochRaw ?? '')) return bad('leaseEpoch');
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return bad('body');
  const { repoId, sha256, content } = body as Record<string, unknown>;
  if (typeof sha256 !== 'string') return bad('sha256');
  // PostgreSQL TEXT cannot store a NUL, and an unpaired surrogate would be silently rewritten to U+FFFD by the
  // driver, so the stored text (and its hash) would no longer be the text the runner sent (branch fix B7).
  if (typeof content !== 'string' || !isStorableRecordText(content)) return bad('content');
  if (repoId !== undefined && repoId !== null && (typeof repoId !== 'string' || repoId.length === 0)) return bad('repoId');
  return {
    leaseEpoch: Number(leaseEpochRaw),
    request: { sha256, content, ...(typeof repoId === 'string' ? { repoId } : {}) },
  };
}
