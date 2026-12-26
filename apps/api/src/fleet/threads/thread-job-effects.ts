import { Inject, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '../../generated/prisma/client';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { FleetCommandType, FleetJobState } from '../../common/enums';
import type { ThreadLiveEvent } from '../../live/thread-event-bus';
import { isThreadKind } from '../common/thread-jobs';
import type { FleetCommandRecord, FleetJobRecord } from '../jobs/domain/fleet-job.domain';
import type { ThreadSession, ThreadWriteResult } from './domain/chat-thread.domain';
import { allocateThreadSeq } from './domain/chat-thread.domain';
import { APPROVAL_DELIVERY_DETAIL_MAX, readPendingApprovals, setApprovalDelivery } from './domain/pending-approvals';
import { readApprovalDecision } from './thread-decision';
import { THREAD_WAITING_CHECK, type ThreadWaitingCheckEvent } from './thread-waiting-check.event';
import { ThreadUndeliveredHooks } from './thread-undelivered-hooks';

/** Job ends that mean the runner died or failed; the session snapshot shows them as `failed`, the rest as `closed`. */
const FAILED_END_STATES: readonly string[] = [FleetJobState.CRASHED, FleetJobState.FAILED];

const ERROR_REASON_MAX = 200;

/** The runner's fixed job reasons for a thread that could not get its secrets, as the message codes the page words. */
const VARIABLE_FAILURE_CODES: ReadonlyMap<string, string> = new Map([
  ['job variables: secret store unavailable', 'secret_store_unavailable'],
  ['job variables: too many or too large', 'variables_limit'],
  ['job variables: timeout', 'variables_timeout'],
]);

/** The `errorReason` of the messages a job's end leaves unanswered: a known failure's code, else the job state. */
function endErrorReason({ state, stateReason }: FleetJobRecord): string {
  const code = state === FleetJobState.FAILED ? VARIABLE_FAILURE_CODES.get(stateReason ?? '') : undefined;
  return code ?? state.toLowerCase();
}

/** review-deferred-lows US-005: the ack detail a publish refusal note prints, and the runs it collapses to one space. */
const PUBLISH_ACK_DETAIL_MAX = 64;
const CONTROL_OR_SEPARATOR_RUN = /[\p{Cc}\p{Zl}\p{Zp}]+/gu;

/** US-005: the detail cut to 64 characters, every run of control or line-separator characters replaced by one space. */
function publishAckDetail(detail: string): string {
  return detail.slice(0, PUBLISH_ACK_DETAIL_MAX).replace(CONTROL_OR_SEPARATOR_RUN, ' ');
}

/**
 * The effects of a THREAD command ack and of a THREAD job ending, run inside the ack and the
 * terminal-transition transaction. `archivedThreadIds` is a read, so it stays on
 * `CHAT_THREAD_REPOSITORY`, which SyncModule already imports through ThreadStoreModule.
 *
 * thread-steer US-003: an effect that leaves a message behind for a later turn (`steering` → `waiting`, or a batch
 * fan-out that errors one) returns that message's live event, and asks for the `THREAD_WAITING_CHECK` that starts the
 * waiting turn — deferred to the commit of the transaction this ran in, never emitted from inside it.
 */
@Injectable()
export class ThreadJobEffects {
  private readonly logger = new Logger(ThreadJobEffects.name);

  constructor(
    private readonly prisma: PrismaService<PrismaClient>,
    @Inject(TRANSACTION_MANAGER) private readonly txManager?: ITransactionManager,
    private readonly emitter?: EventEmitter2,
    private readonly undelivered?: ThreadUndeliveredHooks,
  ) {}

  /**
   * The effects of one thread command's ack. Answers the thread live events the open page must see: the messages the
   * ack changed, then one thread event (`[]` when it changed nothing the page shows).
   */
  async onInputAck(command: FleetCommandRecord, result: string, detail: string): Promise<ThreadLiveEvent[]> {
    if (command.type === FleetCommandType.THREAD_PUBLISH) {
      const noteId = await this.onPublishAck(command, result, detail);
      return noteId === null ? [] : this.publishNoteEvents(noteId);
    }
    if (command.type === FleetCommandType.THREAD_INPUT) {
      return this.onTextInputAck(command, result, detail);
    }
    if (command.type === FleetCommandType.THREAD_STEER) {
      return this.onSteerAck(command, result);
    }
    const { requestId, decision } = command.payload as { requestId?: unknown; decision?: unknown };
    const decided = readApprovalDecision(decision);
    // B3: a decision carries its own outcome back to the page. `command()` answers 200 as soon as the command is queued,
    // so only the runner's ack says whether the session took it; a rejection leaves the request pending and is stored on
    // it, which is what lets the card stop waiting and say why.
    const decidedThreadId = typeof requestId === 'string' && decided !== null
      ? await this.recordDecisionDelivery(command.jobId, requestId, decided, result, detail)
      : null;
    // US-008 F2: only a text answer answers the pending question. A decision shares the command type but not the
    // pending list — the two are written by independent ingest paths, so they can hold the same request id, and an
    // accepted decision must not delete a question nobody answered.
    if (decided === null && result === 'ok' && typeof requestId === 'string') {
      await this.clearAnsweredQuestion(command.jobId, requestId);
    }
    await this.replaceCommandPayload(command.id, { requestId });
    // The pending list changed, so the page's own stream is told to refetch it (published after this transaction commits).
    return decidedThreadId === null ? [] : this.threadChanged(decidedThreadId);
  }

  /**
   * thread-steer US-003: a rejected `THREAD_INPUT` never reached the session, so its message fails with the terminal
   * state and, because a joined message is `pending` with its lead, the batch it led fails with it. An ok ack rewrites
   * the payload alone: the message stays `pending` for the turn that took it.
   */
  private async onTextInputAck(command: FleetCommandRecord, result: string, detail: string): Promise<ThreadLiveEvent[]> {
    const { messageId } = command.payload as { messageId?: unknown };
    if (typeof messageId !== 'string') return [];
    const db = this.prisma.client;
    const lead = await db.chatMessage.findUnique({ where: { id: messageId }, select: { id: true, threadId: true } });
    if (result === 'rejected' && detail === 'idle_released' && lead) {
      const ids = await this.restoreWaitingBatch(lead.threadId, [messageId]);
      await this.replaceCommandPayload(command.id, { messageId });
      return [...this.messagesChanged(lead.threadId, ids), ...this.threadChanged(lead.threadId)];
    }
    const joined = result === 'rejected' && lead
      ? await db.chatMessage.findMany({ where: { batchLeadId: messageId, status: 'pending' }, select: { id: true } })
      : [];
    const failed = result === 'rejected' && lead ? [lead.id, ...joined.map(({ id }) => id)] : [];
    if (failed.length) {
      await db.chatMessage.updateMany({ where: { id: { in: failed } }, data: { status: 'errored', errorReason: detail.slice(0, ERROR_REASON_MAX) } });
      if (lead) await this.undelivered?.run(lead.threadId, failed);
    }
    await this.replaceCommandPayload(command.id, { messageId });
    return lead ? [...this.messagesChanged(lead.threadId, failed), ...(failed.length ? this.threadChanged(lead.threadId) : [])] : [];
  }

  /**
   * thread-steer US-003: the running turn's answer to a steer. A rejection means the turn never took the text, so the
   * message waits for the next one and the check that would start it follows this transaction's commit. A message no
   * longer `steering` (already steered, already waiting, discarded) is a replay and takes no verdict; the payload is
   * scrubbed either way, so no message text stays in the command row.
   */
  private async onSteerAck(command: FleetCommandRecord, result: string): Promise<ThreadLiveEvent[]> {
    const { messageId } = command.payload as { messageId?: unknown };
    if (typeof messageId !== 'string') return [];
    const db = this.prisma.client;
    const message = await db.chatMessage.findUnique({ where: { id: messageId }, select: { id: true, threadId: true, status: true } });
    const waiting = result === 'rejected' && message?.status === 'steering';
    if (waiting && message) {
      await db.chatMessage.updateMany({ where: { id: message.id, status: 'steering' }, data: { status: 'waiting' } });
    }
    await this.replaceCommandPayload(command.id, { messageId });
    if (!waiting || !message) return [];
    await this.requestWaitingCheck(message.threadId);
    return [...this.messagesChanged(message.threadId, [message.id]), ...this.threadChanged(message.threadId)];
  }

  /** Only inputs known to be unconsumed can be retried. Rebuild the batch under the normal waiting rules. */
  private async restoreWaitingBatch(threadId: string, leads: string[]): Promise<string[]> {
    if (!leads.length) return [];
    const where = { threadId, role: 'user', status: 'pending', OR: [{ id: { in: leads } }, { batchLeadId: { in: leads } }] };
    const rows = await this.prisma.client.chatMessage.findMany({ where, select: { id: true } });
    await this.prisma.client.chatMessage.updateMany({
      where, data: { status: 'waiting', batchLeadId: null, jobId: null, turnId: null },
    });
    return rows.map(row => row.id);
  }

  /**
   * A THREAD job ended: its pending and streaming messages become errored, its pending question clears and a live
   * session snapshot of this job closes. Runs inside the terminal transition; the returned live events are published
   * only after that transition commits (fleet S5a #264), so an open page refetches the messages and the thread.
   *
   * thread-steer US-003: a steer the ended turn never took is recovered as `waiting` rather than lost, and the job's end
   * asks for the waiting check — the closing `session_closed` / `session_failed` line cannot, because the job is still
   * RUNNING when it folds.
   */
  async onJobEnded(job: FleetJobRecord): Promise<ThreadLiveEvent[]> {
    if (!isThreadKind(job.command) || !job.threadId) return [];
    const threadId = job.threadId;
    // Lock order job -> thread -> messages, like the ingest fold and send; it also keeps findMany and updateMany on one set.
    await this.prisma.client.$queryRaw`SELECT "id" FROM "ChatThread" WHERE "id" = ${threadId} FOR UPDATE`;
    // A send can commit between the sync response and the idle close report. Recover commands that
    // never left the API before the terminal transition withdraws them. Delivered inputs may have run.
    let restored: string[] = [];
    if (job.state === FleetJobState.COMPLETED && job.stateReason === 'idle') {
      const inputs = await this.prisma.client.fleetCommand.findMany({
        where: { jobId: job.id, leaseEpoch: job.leaseEpoch, type: FleetCommandType.THREAD_INPUT, deliveredAt: null, ackedAt: null },
        select: { payload: true },
      });
      restored = await this.restoreWaitingBatch(threadId, inputs.flatMap(({ payload }) => {
        const id = (payload as { messageId?: unknown } | null)?.messageId;
        return typeof id === 'string' ? [id] : [];
      }));
    }
    const open = { threadId, status: { in: ['pending', 'streaming'] } };
    const errored = await this.prisma.client.chatMessage.findMany({ where: open, select: { id: true } });
    await this.prisma.client.chatMessage.updateMany({ where: open, data: { status: 'errored', errorReason: endErrorReason(job) } });
    await this.undelivered?.run(threadId, errored.map(({ id }) => id));
    // A message already `waiting` is the queued batch the next turn starts with: it stays untouched.
    const steering = await this.prisma.client.chatMessage.findMany({ where: { threadId, status: 'steering' }, select: { id: true } });
    await this.prisma.client.chatMessage.updateMany({ where: { threadId, status: 'steering' }, data: { status: 'waiting' } });
    await this.prisma.client.chatThread.updateMany({
      where: { id: threadId },
      // thread-agents-modes US-007: the ended session waits on no decision, so its pending approvals go with the question.
      data: { pendingQuestion: Prisma.DbNull, pendingApprovals: Prisma.DbNull },
    });
    const at = (job.finishedAt ?? new Date()).toISOString();
    await this.closeSnapshot(job, threadId, at);
    await this.requestWaitingCheck(threadId);
    return [
      ...this.messagesChanged(threadId, [...restored, ...[...errored, ...steering].map(({ id }) => id)], at),
      ...this.threadChanged(threadId, at),
    ];
  }

  /**
   * thread-steer US-003: tells the waiting listener (US-004) to look at this thread once the transaction that produced
   * the waiting message committed.
   *
   * The ack and the terminal transition both run inside an owning transaction, and a nested `run()` joins it, so the
   * check waits for the commit the rows actually become visible at — a check emitted earlier could start a turn for
   * messages a rollback erases. `afterCommit` is the transaction manager's own hook, flushed by the outermost `run()`.
   * Best-effort, like the live buses: a failing listener is logged, never thrown back into the committing caller.
   */
  private async requestWaitingCheck(threadId: string): Promise<void> {
    const afterCommit = this.txManager?.afterCommit?.bind(this.txManager);
    if (afterCommit && this.txManager?.isInTransaction()) {
      afterCommit(() => this.emitWaitingCheck(threadId));
      return;
    }
    await this.emitWaitingCheck(threadId);
  }

  private async emitWaitingCheck(threadId: string): Promise<void> {
    if (!this.emitter) return;
    try {
      await this.emitter.emitAsync(THREAD_WAITING_CHECK, { threadId } satisfies ThreadWaitingCheckEvent);
    } catch (error) {
      this.logger.error(`thread ${threadId} waiting check listener failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** The `message` live event of each changed message, so an open page refetches them. */
  private messagesChanged(threadId: string, messageIds: readonly string[], at = new Date().toISOString()): ThreadLiveEvent[] {
    const base = { threadId, at };
    return messageIds.map((messageId) => ({ ...base, id: randomUUID(), type: 'message' as const, messageId }));
  }

  private threadChanged(threadId: string, at = new Date().toISOString()): ThreadLiveEvent[] {
    return [{ id: randomUUID(), type: 'thread', threadId, at }];
  }

  /** Closes the session snapshot only while it is still `live` and belongs to this job; the runner's own close wins. */
  private async closeSnapshot(job: FleetJobRecord, threadId: string, at: string): Promise<void> {
    const thread = await this.prisma.client.chatThread.findUnique({ where: { id: threadId }, select: { session: true } });
    const session = thread?.session as unknown as ThreadSession | null | undefined;
    if (!session || session.jobId !== job.id || session.state !== 'live') return;
    const closed: ThreadSession = {
      ...session,
      state: FAILED_END_STATES.includes(job.state) ? 'failed' : 'closed',
      reason: job.stateReason ?? job.state.toLowerCase(),
      at,
    };
    await this.prisma.client.chatThread.update({ where: { id: threadId }, data: { session: closed as unknown as Prisma.InputJsonValue } });
  }

  /**
   * A rejected Publish ack records `publish_failed` on the thread so the page can show why. A `publishing` detail is
   * a second click while the first publish runs; its own result line follows and must not be overwritten. An ok ack
   * writes nothing: the `published` line follows on the stream (fleet S5a §4). Caller holds the job lock.
   *
   * review-deferred-lows US-005: when the worktree lookup finds no single row to record it on, the refusal is noted
   * on the thread transcript and the note's id answers the caller, so `onInputAck` publishes its live events.
   */
  private async onPublishAck(command: FleetCommandRecord, result: string, detail: string): Promise<string | null> {
    if (result !== 'rejected' || detail === 'publishing') return null;
    const job = await this.prisma.client.fleetJob.findUnique({ where: { id: command.jobId }, select: { id: true, threadId: true } });
    const threadId = job?.threadId;
    if (!threadId) return null;
    const lastWrite: ThreadWriteResult = {
      kind: 'publish_failed', jobId: command.jobId, at: new Date().toISOString(), reason: detail.slice(0, PUBLISH_ACK_DETAIL_MAX),
    };
    const data = { lastWrite: lastWrite as unknown as Prisma.InputJsonValue };
    // Like ingest, take job -> thread locks before resolving the checkout.
    await this.prisma.client.$queryRaw`SELECT "id" FROM "ChatThread" WHERE "id" = ${threadId} FOR UPDATE`;
    const repoId = (command.payload as { repoId?: unknown } | null)?.repoId;
    const worktrees = await this.prisma.client.threadWorktree.findMany({
      // Review A-L1: only a live row (not removed by the cleanup pass) can take the refusal.
      where: { threadId, removedAt: null, ...(typeof repoId === 'string' ? { repoId } : {}) }, select: { id: true }, take: 2,
    });
    if (worktrees.length === 1) {
      await this.prisma.client.threadWorktree.updateMany({ where: { id: worktrees[0].id }, data });
      return null;
    }
    const seq = await allocateThreadSeq(this.prisma.client, threadId);
    const note = await this.prisma.client.chatMessage.create({ data: {
      threadId, seq, role: 'system', status: 'complete',
      content: `Runner refused a publish (${publishAckDetail(detail)}) that matches no worktree of this thread; it was not recorded.`,
    } });
    return note.id;
  }

  /** US-005: the live events of the note just written for a refused publish, so an open page refetches it. */
  private async publishNoteEvents(noteId: string): Promise<ThreadLiveEvent[]> {
    const note = await this.prisma.client.chatMessage.findUnique({ where: { id: noteId }, select: { threadId: true } });
    return note === null ? [] : [...this.messagesChanged(note.threadId, [noteId]), ...this.threadChanged(note.threadId)];
  }

  /**
   * B3: records the runner's acknowledgement of a decision on the request it decided, and answers the thread id when the
   * thread row changed (so the caller can publish its live event).
   *
   * A rejection is the case this exists for — the `POST` returned 200 the moment the command was queued, and the page
   * was left saying "queued" with both buttons disabled while the session still waited. The entry stays: the runner
   * refused the decision, not the request. An ok ack is recorded too, so a later page load shows the decision was
   * delivered rather than still in flight. A request the session already resolved is gone from the list and nothing is
   * written. Caller holds the job lock, like the ingest fold that appends and removes these entries.
   */
  private async recordDecisionDelivery(
    jobId: string, requestId: string, decision: 'allow' | 'deny', result: string, detail: string,
  ): Promise<string | null> {
    // `stale` and `withdrawn` never reach here (the ack processor settles them before the thread effects), and any other
    // value is not something this version can word, so it stores nothing rather than a delivery the page cannot show.
    if (result !== 'ok' && result !== 'rejected') return null;
    const job = await this.prisma.client.fleetJob.findUnique({ where: { id: jobId }, select: { id: true, threadId: true } });
    if (!job?.threadId) return null;
    const thread = await this.prisma.client.chatThread.findUnique({ where: { id: job.threadId }, select: { pendingApprovals: true } });
    const next = setApprovalDelivery(readPendingApprovals(thread?.pendingApprovals ?? null), requestId, {
      decision, result, detail: detail === '' ? null : detail.slice(0, APPROVAL_DELIVERY_DETAIL_MAX), at: new Date().toISOString(),
    });
    if (next === null) return null;
    await this.prisma.client.chatThread.update({ where: { id: job.threadId }, data: { pendingApprovals: next as unknown as Prisma.InputJsonValue } });
    return job.threadId;
  }

  /** Clears the thread's `pendingQuestion` when the runner accepted an answer to that question (B2-D3). Caller holds the job lock. */
  private async clearAnsweredQuestion(jobId: string, requestId: string): Promise<void> {
    const job = await this.prisma.client.fleetJob.findUnique({ where: { id: jobId }, select: { id: true, threadId: true } });
    if (!job?.threadId) return;
    const thread = await this.prisma.client.chatThread.findUnique({ where: { id: job.threadId }, select: { pendingQuestion: true } });
    const question = thread?.pendingQuestion as { requestId?: unknown } | null | undefined;
    if (!question || question.requestId !== requestId) return;
    await this.prisma.client.chatThread.update({ where: { id: job.threadId }, data: { pendingQuestion: Prisma.DbNull } });
  }

  private async replaceCommandPayload(commandId: string, payload: unknown): Promise<void> {
    await this.prisma.client.fleetCommand.update({ where: { id: commandId }, data: { payload: payload as Prisma.InputJsonValue } });
  }
}
