import { createHash } from 'crypto';
import { Inject, Injectable } from '@nestjs/common';
import { NotFoundAppException, ValidationAppException } from '@nathapp/nestjs-common';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import type {
  ThreadSpecRefusalReason,
  ThreadSpecRefusalReport,
  ThreadSpecRefusalReportResponse,
  ThreadSpecRefusedReason,
  ThreadSpecVersionUpload,
  ThreadSpecVersionUploadResponse,
} from '@nathapp/fleet-protocol';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { bookkeeping } from '../../action-context/audit-coverage';
import { FLEET_CFG, IFleetConfig } from '../../config/fleet.config';
import { FleetFenceException } from '../artifacts/bundle.exceptions';
import { isStorableRecordText } from '../common/handoff-record';
import { isThreadKind } from '../common/thread-jobs';
import { FLEET_JOB_REPOSITORY, IFleetJobRepository } from '../jobs/domain/fleet-job.domain';
import { FenceService } from '../sync/fence.service';
import { CHAT_THREAD_REPOSITORY, ChatThreadRepository } from './domain/chat-thread.domain';
import { parseSpecUiImpact } from './domain/spec-ui-impact';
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
/** The refusal reasons a runner reports: `hash_mismatch` is the route's own and never reported to it. */
const REFUSED_REASONS: readonly ThreadSpecRefusedReason[] = ['too_large', 'not_text', 'unreadable'];
/** `ThreadWorktree.specRefusalBytes` is an `Int` column, so a byte count outside its range could not be stored. */
const MAX_REFUSAL_BYTES = 2_147_483_647;

/** One refusal the route records on a worktree: why, and how many bytes were measured (null when nothing was). */
type StoredRefusal = { reason: ThreadSpecRefusalReason; bytes: number | null };
/**
 * The refusal the route decides on a draft upload: its two reasons only (a runner's report is never this), measured
 * over the content's UTF-8 bytes, which is also what the draft itself would have been counted in.
 */
type PendingDraftRefusal = { reason: 'too_large' | 'hash_mismatch'; bytes: number };

/** The two bodies the route accepts: one draft, or the runner's report that it could not read the spec file. */
type UploadRequest = ThreadSpecVersionUpload | ThreadSpecRefusalReport;

interface ParsedUpload {
  leaseEpoch: number;
  request: UploadRequest;
}

/** Whether the request is a refusal report rather than a draft. */
function isReport(request: UploadRequest): request is ThreadSpecRefusalReport {
  return 'refused' in request;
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
   *
   * A body carrying `refused` is the runner's report that it could not upload the spec file (spec-upload-refusal
   * US-002), answered as `ThreadSpecRefusalReportResponse`; any other body is a draft.
   */
  async upload(
    runnerId: string,
    jobId: string,
    leaseEpochRaw: string | undefined,
    body: unknown,
  ): Promise<ThreadSpecVersionUploadResponse | ThreadSpecRefusalReportResponse> {
    const call = parseUpload(leaseEpochRaw, body);
    if (!this.cfg.threadsEnabled) throw new ConflictAppException({}, 'threads.disabled');
    return this.txManager.run(async () => await this.store(runnerId, jobId, call.leaseEpoch, call.request));
  }

  /**
   * One transaction. The job row locks first (as every other thread path takes it), and the fences, job state and
   * turn action all read the rows under that lock: a cancel, requeue or close that committed while the request
   * waited is seen here and refused. Past the fences a draft is judged and stored (or its refusal recorded) and a
   * refusal report is recorded on the worktree it belongs to.
   */
  private async store(
    runnerId: string,
    jobId: string,
    leaseEpoch: number,
    request: UploadRequest,
  ): Promise<ThreadSpecVersionUploadResponse | ThreadSpecRefusalReportResponse> {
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
    // Past the checks above the job is a THREAD job with a thread, so `job.threadId` is set.
    const threadId = job.threadId as string;
    return isReport(request)
      ? await this.storeReport(threadId, request)
      : await this.storeDraft(job.id, threadId, request);
  }

  /**
   * spec-upload-refusal US-002: a runner's refusal report. The worktree is resolved and locked exactly as a draft's,
   * and the refusal is recorded on it under that lock; nothing else is written — no draft, no number, no mirror. A
   * report that resolves no worktree, or whose worktree row is gone at the lock, is `no_worktree` and records
   * nothing: there is no row to hold the refusal.
   */
  private async storeReport(threadId: string, report: ThreadSpecRefusalReport): Promise<ThreadSpecRefusalReportResponse> {
    const worktree = pickWorktree(await this.threads.listWorktrees(threadId), report.repoId);
    if (!worktree) return { ok: false, reason: 'no_worktree' };
    const latest = await this.versions.lockLatest(worktree.id);
    if (!latest) return { ok: false, reason: 'no_worktree' };
    await this.recordRefusal(worktree.id, { reason: report.refused.reason, bytes: report.refused.bytes ?? null });
    return { ok: true };
  }

  /**
   * The draft path: the body is judged (size, then digest) before anything is answered, the worktree is resolved
   * from the thread's rows, and — under the worktree row lock — a pending refusal is recorded on that worktree, or
   * the draft is answered as already stored (`created: false`) or numbered and stored with its worktree mirror. Every
   * `ok: true` answer clears the worktree's stored refusal, so the panel never shows a refusal beside a stored draft.
   */
  private async storeDraft(
    jobId: string,
    threadId: string,
    request: ThreadSpecVersionUpload,
  ): Promise<ThreadSpecVersionUploadResponse> {
    const bytes = Buffer.byteLength(request.content, 'utf8');
    // Both are computed before either is answered, and the size veto outranks the digest: a body that is both too
    // large and wrongly hashed is `too_large`, as it always was.
    const pending: PendingDraftRefusal | null = bytes > MAX_SPEC_BYTES
      ? { reason: 'too_large', bytes }
      : sha256Of(request.content) !== request.sha256
        ? { reason: 'hash_mismatch', bytes }
        : null;
    const worktree = pickWorktree(await this.threads.listWorktrees(threadId), request.repoId);
    if (pending) {
      // The refusal is recorded on the worktree the draft would have been stored on. When the thread resolves no
      // worktree — or its row is gone by the time it is locked — there is nothing to record it on and the answer is
      // still the pending refusal: `no_worktree` would tell the runner its repository was wrong, and it was not.
      if (worktree && await this.versions.lockLatest(worktree.id)) await this.recordRefusal(worktree.id, pending);
      return { ok: false, reason: pending.reason };
    }
    if (!worktree) return { ok: false, reason: 'no_worktree' };
    const latest = await this.versions.lockLatest(worktree.id);
    if (!latest) return { ok: false, reason: 'no_worktree' };
    // The runner uploads at the end of every turn, so most uploads repeat the draft the API already holds.
    if (latest.version !== null && latest.sha256 === request.sha256) {
      // Review A-L2: most uploads repeat the stored draft, so clear only a refusal the row holds. The row was read
      // before the lock; a refusal recorded in between is cleared by the next unchanged upload, which reads it.
      if (worktree.specRefusal != null) await this.recordRefusal(worktree.id, null);
      return { ok: true, version: latest.version, created: false };
    }
    const version = (latest.version ?? 0) + 1;
    const uiImpact = parseSpecUiImpact(request.content);
    // The draft row, its worktree mirror and the worktree's stored refusal are folded content of the runner's turn
    // (the `thread.transcript` precedent), so they are bookkeeping: the turn's outcome is what records an audit entry.
    await bookkeeping('thread.spec-version', async () => {
      await this.versions.insert({
        worktreeId: worktree.id, version, content: request.content, sha256: request.sha256, bytes, uiImpact, jobId,
      });
      await this.versions.setLatest(worktree.id, { version, sha256: request.sha256, uiImpact });
      // An accepted upload leaves the panel current: the refusal a previous upload recorded no longer describes it.
      await this.versions.setRefusal(worktree.id, null);
      // worktree-cleanup US-005 (A-L4): retention, in the same locked transaction as the insert — the newest
      // SPEC_VERSION_KEEP drafts plus the published spec's own draft, which is spared however old it is.
      // #702 A-L3: the published digest read under the lock wins over the row read before it.
      const published = latest.publishedSpecSha256 !== undefined ? latest.publishedSpecSha256 : worktree.publishedSpecSha256;
      await this.versions.pruneVersions(worktree.id, SPEC_VERSION_KEEP, published);
    });
    return { ok: true, version, created: true };
  }

  /**
   * Every refusal write — the recording of a refusal and the clearing of one — is bookkeeping of the turn's spec
   * upload, in the same `thread.spec-version` scope as the draft row and its mirror: a write outside that scope would
   * be an unaudited write (`audit-coverage.ts`). The caller holds `lockLatest`'s lock.
   */
  private async recordRefusal(worktreeId: string, refusal: StoredRefusal | null): Promise<void> {
    await bookkeeping('thread.spec-version', async () => {
      await this.versions.setRefusal(worktreeId, refusal);
    });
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
 * The query and body contract: `leaseEpoch` a non-negative integer, and a body of one of the route's two shapes.
 *
 * A body carrying the key `refused` is the runner's refusal report `{ repoId?, refused: { reason, bytes? } }`: a
 * reason from the runner's three, a byte count the `Int` column holds when one is given, and neither of a draft's own
 * keys. Any other report shape is the route's own 400 with `reason: 'refused'`.
 *
 * Any other body is a draft `{ repoId?, sha256, content }` with `sha256` and `content` strings (content storable
 * text: no NUL and no unpaired surrogate). `repoId` is the same for both: a non-empty string when present, absent
 * meaning the thread's only worktree. A missing or unusable field is the route's own 400; the value rules
 * (`too_large`, `hash_mismatch`, `no_worktree`) are the route's domain refusals, answered in the transaction below.
 */
function parseUpload(leaseEpochRaw: string | undefined, body: unknown): ParsedUpload {
  const bad = (reason: string): never => {
    throw new ValidationAppException({ reason }, 'threads.input');
  };
  if (!NON_NEG_INT.test(leaseEpochRaw ?? '')) return bad('leaseEpoch');
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return bad('body');
  const leaseEpoch = Number(leaseEpochRaw);
  const fields = body as Record<string, unknown>;

  if (Object.hasOwn(fields, 'refused')) {
    // A draft's own keys beside `refused` leave the body neither shape: it is not a report and not a draft.
    if (Object.hasOwn(fields, 'sha256') || Object.hasOwn(fields, 'content')) return bad('refused');
    const refused = parseRefused(fields.refused);
    if (refused === null) return bad('refused');
    const repoId = parseRepoId(fields.repoId, bad);
    return { leaseEpoch, request: { ...(repoId === undefined ? {} : { repoId }), refused } };
  }

  const { sha256, content } = fields;
  if (typeof sha256 !== 'string') return bad('sha256');
  // PostgreSQL TEXT cannot store a NUL, and an unpaired surrogate would be silently rewritten to U+FFFD by the
  // driver, so the stored text (and its hash) would no longer be the text the runner sent (branch fix B7).
  if (typeof content !== 'string' || !isStorableRecordText(content)) return bad('content');
  const repoId = parseRepoId(fields.repoId, bad);
  return { leaseEpoch, request: { sha256, content, ...(repoId === undefined ? {} : { repoId }) } };
}

/**
 * The optional `repoId` both body shapes carry: absent (or null) names no repository, so the thread's only live
 * worktree is addressed; a non-empty string names one. Anything else is the route's own input error.
 */
function parseRepoId(value: unknown, bad: (reason: string) => never): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.length === 0) return bad('repoId');
  return value;
}

/**
 * The `refused` object of a report: one of the runner's three reasons, and — when given — a byte count from 0 to the
 * `Int` column's maximum. Null for every other shape, which the caller answers as its 400 `refused`.
 */
function parseRefused(value: unknown): { reason: ThreadSpecRefusedReason; bytes?: number } | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const { reason, bytes } = value as Record<string, unknown>;
  if (!REFUSED_REASONS.includes(reason as ThreadSpecRefusedReason)) return null;
  if (
    bytes !== undefined
    && (typeof bytes !== 'number' || !Number.isInteger(bytes) || bytes < 0 || bytes > MAX_REFUSAL_BYTES)
  ) return null;
  return { reason: reason as ThreadSpecRefusedReason, ...(typeof bytes === 'number' ? { bytes } : {}) };
}
