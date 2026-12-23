import { ThreadUndeliveredHooks } from '../thread-undelivered-hooks';
import { mapThreadWorktree, THREAD_WITH_WORKTREES } from '../domain/thread-worktree.domain';
import { PUBLISHED_TURN_SELECT, readPublishedMockSet } from './published-mock-set.queries';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { THREAD_SPEC_PUBLISHED, type ThreadSpecPublishedEvent } from './thread-spec-published.event';
import { THREAD_WAITING_CHECK, type ThreadWaitingCheckEvent } from '../thread-waiting-check.event';
import { randomUUID } from 'node:crypto';
import { AuditRecorder } from '../../../audit/audit-recorder.service';
import { runAsSystem } from '../../../action-context/action-context';
import { bookkeeping } from '../../../action-context/audit-coverage';
import type { ThreadLiveEvent } from '../../../live/thread-event-bus';
import { Prisma, PrismaClient } from '../../../generated/prisma/client';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { BudgetEvaluator } from '../../budgets/budget-evaluator';
import { jobSpendKeys } from '../../budgets/budget-rules';
import { round4 } from './thread-cost';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import type { ThreadIngestBatch, ThreadIngestRepository, FoldResult, UnfoldedStream } from './domain/thread-ingest.domain';
import { allocateThreadSeq } from '../domain/chat-thread.domain';
import {
  appendPendingApproval, readPendingApprovals, removePendingApproval, type ThreadPendingApproval,
} from '../domain/pending-approvals';
import { ACTIVE_STATES, isTerminal } from '../../jobs/job-state';
import type { ApprovalRequestedThreadLine, AssistantThreadLine, InputExpandedThreadLine, McpStatusThreadLine, QuestionThreadLine, SessionThreadLine, SteerResultThreadLine, ThreadLine, TodoListThreadLine, ToolThreadLine, UsageThreadLine } from './thread-line';
import { writeLinePatch, type WriteFoldPatch, type WriteLine } from './thread-write-fold';
import { foldMcpStatusLine, mcpStatusOf } from './mcp-status-fold';
import { ProjectMcpService } from '../../../projects/mcp/project-mcp.service';
import type { ChatMessageInputExpansion, ThreadMcpCatalogEntry, ThreadMcpStatus, ThreadTodos } from '../domain/chat-thread.domain';
import { THREAD_MCP_CATALOG_LIMITS } from '../../common/thread-jobs';
import { THREAD_BATCH_JOINED_STATUSES } from '../thread-waiting-batch';
import {
  upsertInformationalQuestion, upsertToolSummary, type ToolSummaryEntry,
} from './tool-summary';

const ERROR_REASON_MAX = 200;

/** Startup catch-up cap per boot (US-007). */
const UNFOLDED_STREAM_LIMIT = 200;

const QUESTION_TEXT_MAX = 2048;

/** A ThreadSession as stored in `ChatThread.session` (the API `session` JSON). */
interface StoredSession { jobId: string; state: 'live' | 'closed' | 'failed'; resumed: boolean; contextReset: boolean; reason: string | null; at: string; kodaToolsUnavailableOn?: string; projectCodeUnavailableOn?: string; mcp?: ThreadMcpStatus; mcpCatalog?: Record<string, ThreadMcpCatalogEntry> }

/** JSONB rejects lone UTF-16 surrogates; replace malformed code units while preserving valid pairs. */
function wellFormedJsonString(value: string): string {
  let result = '';
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        result += value[index] + value[index + 1];
        index += 1;
      } else result += '\uFFFD';
    } else if (unit >= 0xdc00 && unit <= 0xdfff) result += '\uFFFD';
    else result += value[index];
  }
  return result;
}

/** Reads a message's stored `toolSummary` (JSON, written only by this fold) as its typed entries. */
const readSummary = (json: Prisma.JsonValue | null): ToolSummaryEntry[] => (json as unknown as ToolSummaryEntry[] | null) ?? [];

const isToolLine = (line: ThreadLine): line is ToolThreadLine =>
  line.type === 'tool_call' || line.type === 'tool_result' || line.type === 'approval_requested' || line.type === 'approval_resolved';
const isSessionLine = (line: ThreadLine): line is SessionThreadLine =>
  line.type === 'session_started' || line.type === 'session_closed' || line.type === 'session_failed';
const isWriteLine = (line: ThreadLine): line is WriteLine =>
  line.type === 'write_doc' || line.type === 'published' || line.type === 'publish_failed' || line.type === 'discarded' || line.type === 'discard_failed';
const isMcpStatusLine = (line: ThreadLine): line is McpStatusThreadLine => line.type === 'mcp_status';
const isAssistantLine = (line: ThreadLine): line is AssistantThreadLine =>
  line.type === 'turn_start' || line.type === 'text_delta' || line.type === 'stream_reset' || line.type === 'usage' || line.type === 'turn_end';

@Injectable()
export class PrismaThreadIngestRepository implements ThreadIngestRepository {
  private readonly logger = new Logger(PrismaThreadIngestRepository.name);

  constructor(
    private readonly prisma: PrismaService<PrismaClient>,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    private readonly budgets: BudgetEvaluator,
    private readonly audit: AuditRecorder,
    private readonly projectMcp: ProjectMcpService,
    private readonly emitter: EventEmitter2,
    private readonly undelivered?: ThreadUndeliveredHooks,
  ) {}

  /** Startup catch-up candidates (US-007): a THREAD attempt whose stream holds bytes past its cursor, at most 200. */
  async findUnfolded(): Promise<UnfoldedStream[]> {
    const rows = await this.prisma.client.$queryRaw<Array<{ jobId: string; leaseEpoch: number }>>`
      SELECT j."id" AS "jobId", l."leaseEpoch" AS "leaseEpoch"
      FROM "FleetJob" j
      JOIN "FleetJobLog" l ON l."jobId" = j."id" AND l."stream" = 'thread'
      LEFT JOIN "ThreadIngestCursor" c ON c."jobId" = l."jobId" AND c."leaseEpoch" = l."leaseEpoch"
      WHERE j."command" = 'THREAD'
        AND (j."state" IN (${Prisma.join([...ACTIVE_STATES])})
          OR j."finishedAt" >= now() - interval '24 hours')
        AND l."sizeBytes" > COALESCE(c."offset", 0)
      ORDER BY j."queuedAt" ASC, j."id" ASC
      LIMIT ${UNFOLDED_STREAM_LIMIT}
    `;
    return rows;
  }

  async readCursor(jobId: string, leaseEpoch: number): Promise<{ offset: number; skippedLines: number }> {
    const cursor = await this.prisma.client.threadIngestCursor.findUnique({
      where: { jobId_leaseEpoch: { jobId, leaseEpoch } },
      select: { offset: true, skippedLines: true },
    });
    return { offset: Number(cursor?.offset ?? 0n), skippedLines: cursor?.skippedLines ?? 0 };
  }

  async fold(batch: ThreadIngestBatch): Promise<FoldResult> {
    let spendKeys: string[] = [];
    const publications: ThreadSpecPublishedEvent[] = [];
    // thread-steer US-003: the thread a batch left something waiting for, coalesced to one check per batch. A
    // `session_closed` / `session_failed` line never sets it: the job is still RUNNING then, and its own terminal
    // transition asks for the check once it has ended, so a batch is never sent to a closing session.
    let waitingCheck: string | null = null;
    // branch fix B1: a batch that closed or failed the session it belongs to asks for no check at all — even when the
    // same batch folded a `turn_end` or a steer the turn did not take first. The job is still RUNNING at that moment,
    // so a check would hand the waiting messages to a session that is already gone (the runner refuses the input, the
    // turn is errored). The job's own terminal transition asks for the check once the job has ended.
    let sessionEnded = false;
    // Permissions P2 US-007: the transcript, its cost mirror rows and the session fields *are* the domain rows a
    // runner's stream produces, so the whole transaction body is bookkeeping. The `turn_end` entry still counts —
    // bookkeeping drops writes only, never entries recorded through AuditRecorder.
    const result = await this.txManager.run(() => bookkeeping('thread.transcript', async (): Promise<FoldResult> => {
        const db = this.prisma.client;
        await db.$queryRaw`SELECT "id" FROM "FleetJob" WHERE "id" = ${batch.jobId} FOR UPDATE`;
        const job = await db.fleetJob.findUnique({ where: { id: batch.jobId }, select: {
          id: true, command: true, threadId: true, leaseEpoch: true, projectId: true, repoId: true, runnerId: true, state: true,
          assignedAt: true,
        } });
        let threadId: string | null = null;
        if (job) spendKeys = jobSpendKeys(job);
        if (job?.command === 'THREAD' && job.threadId) {
          await db.$queryRaw`SELECT "id" FROM "ChatThread" WHERE "id" = ${job.threadId} FOR UPDATE`;
          threadId = job.threadId;
        }
        if (!threadId || !job) return { costChanged: false, events: [] };
        let skippedLines = 0;
        let costChanged = false;
        const changedTurns = new Set<string>();
        const messageEventTurns = new Set<string>();
        const messageIds = new Set<string>();
        /** thread-mcp-composer US-006: the batch's expansion notes, folded in one pass once the loop is done (M2). */
        const expandedNotes: InputExpandedThreadLine[] = [];
        const deltaText = new Map<string, string>();
        const resetTurns = new Set<string>();
        const questions: Array<{ requestId: string; text: string }> = [];
        // An attempt that is over (the job reached a terminal state) or that no longer holds the job (a requeue gave the
        // thread a new leaseEpoch) is a boot catch-up replay: its transcript still folds, but its session state must not.
        const stale = isTerminal(job.state) || batch.leaseEpoch !== job.leaseEpoch;
        let threadChanged = false;
        if (threadId && job) {
          for (const { line } of batch.lines) {
            if ('bad' in line) {
              skippedLines += 1;
              continue;
            }
            if (line.type === 'input_consumed') {
              for (const consumed of await this.foldInputConsumed(threadId, line.messageId)) messageIds.add(consumed);
              messageIds.add(line.messageId);
            }
            // branch fix B3: a turn the person stopped before it was sent writes no `turn_end`, so this line is what says
            // the turn is over. The thread's waiting check is what starts a follow-up queued behind it — without this,
            // that message waited for the stranded-waiting sweep or the session's own end.
            else if (line.type === 'turn_stopped') {
              waitingCheck = threadId;
            }
            else if (isToolLine(line)) {
              const folded = await this.foldToolLine(threadId, line);
              skippedLines += folded.skipped;
              // thread-agents-modes US-007: the pending list folds on its own, so a request with no callId still
              // lists (the tool-summary fold only knows lines that name a call). A replay never moves it (US-007 F1).
              if (await this.foldPendingApproval(threadId, line, stale)) threadChanged = true;
              if ('turnId' in line && folded.messageId) {
                changedTurns.add(line.turnId);
                messageEventTurns.add(line.turnId);
              } else if (folded.messageId) {
                messageIds.add(folded.messageId);
              }
            }
            else if (line.type === 'question') {
              const skipped = await this.foldQuestion(threadId, line);
              skippedLines += skipped;
              if (!skipped) {
                if (line.answerable) {
                  questions.push({ requestId: line.requestId, text: line.text });
                  threadChanged = true;
                }
                else {
                  changedTurns.add(line.turnId);
                  messageEventTurns.add(line.turnId);
                }
              }
            }
            else if (isSessionLine(line)) {
              const folded = await this.foldSessionLine(batch, threadId, line, stale, job.runnerId);
              for (const id of folded.errored) messageIds.add(id);
              if (folded.ended) sessionEnded = true;
              threadChanged = true;
            }
            else if (isWriteLine(line)) {
              const folded = await this.foldWriteLine(batch, threadId, line);
              if (folded.publication) publications.push(folded.publication);
              if (folded.noteId) messageIds.add(folded.noteId);
              threadChanged = true;
            }
            else if (line.type === 'mcp_catalog') {
              if (await this.foldMcpCatalog(batch, threadId, line, stale)) threadChanged = true;
            }
            // thread-mcp-composer US-006: the notes the runner reported for one message's expanded input. They land on
            // the named message when it is a `user` message of this thread; the message's own live event is what tells
            // the open page to re-read it. A line naming an assistant message, another thread's message, or no message
            // at all is skipped without a write. Branch fix M2: the lines are collected here and folded once, after the
            // loop, so a batch of notes costs one write per message instead of a read and a write per line.
            else if (line.type === 'input_expanded') {
              expandedNotes.push(line);
            }
            else if (isMcpStatusLine(line)) {
              await this.foldMcpStatus(batch, job.projectId, threadId, line, stale, job.assignedAt);
              threadChanged = true;
            }
            // thread-todo US-003: the agent's current list. Unlike `mcp_status`, a stale attempt changes nothing at
            // all — no column and no live event — so a replay never resurrects a finished session's list.
            else if (line.type === 'todo_list') {
              if (await this.foldTodoList(threadId, line, stale)) threadChanged = true;
            }
            else if (line.type === 'usage') {
              const folded = await this.foldUsage(batch, job, threadId, line);
              skippedLines += Number(folded.skipped);
              costChanged = folded.costChanged || costChanged;
              threadChanged = folded.changed || threadChanged;
              if (folded.changed) changedTurns.add(line.turnId);
            }
            // thread-steer US-003: the turn's verdict on a steer. `applied: true` completes it as `steered` (also for a
            // message the turn's own ack already parked `waiting`, US-010); `false` leaves it `waiting` for the next
            // turn, which is what asks for the waiting check below. A message in neither status (a replay, a
            // discarded one, or another thread's) takes no verdict.
            else if (line.type === 'steer_result') {
              const folded = await this.foldSteerResult(threadId, batch.jobId, line);
              if (folded.changed) {
                messageIds.add(line.messageId);
                threadChanged = true;
              }
              if (folded.waiting) waitingCheck = threadId;
            }
            else if (isAssistantLine(line)) {
              if (line.type === 'turn_end') costChanged = await this.foldTurnEnd(batch, job, threadId, line) || costChanged;
              const skipped = await this.foldAssistantLine(batch, threadId, line);
              skippedLines += skipped;
              if (!skipped && line.type === 'turn_end') {
                await runAsSystem('thread', () => this.audit.record({
                  key: 'system.thread.ingest', resourceType: 'thread', resourceId: threadId,
                  projectId: job.projectId, summary: `turn ended ${line.status}`,
                }));
              }
              if (!skipped && 'turnId' in line) {
                if (line.type === 'turn_end') {
                  threadChanged = true;
                  // A finished turn is what a waiting message was waiting for.
                  waitingCheck = threadId;
                }
                changedTurns.add(line.turnId);
                if (line.type === 'text_delta') deltaText.set(line.turnId, (deltaText.get(line.turnId) ?? '') + line.text);
                else messageEventTurns.add(line.turnId);
                if (line.type === 'stream_reset') resetTurns.add(line.turnId);
              }
            }
          }
          // thread-mcp-composer US-006 (branch fix M2): the batch's `input_expanded` lines fold here, in one pass over
          // the messages they name, instead of a read and a write per line inside the loop. Each written message joins
          // the live events below, exactly as its own line did before.
          for (const expanded of await this.foldInputExpanded(threadId, expandedNotes)) messageIds.add(expanded);
          if (costChanged) await this.rederiveCosts(batch, job, threadId, changedTurns);
        }
        await db.threadIngestCursor.upsert({
          where: { jobId_leaseEpoch: { jobId: batch.jobId, leaseEpoch: batch.leaseEpoch } },
          create: { jobId: batch.jobId, leaseEpoch: batch.leaseEpoch, offset: BigInt(batch.endOffset), skippedLines: batch.badLines + skippedLines },
          update: { offset: BigInt(batch.endOffset), skippedLines: { increment: batch.badLines + skippedLines } },
        });
        const liveEvents: ThreadLiveEvent[] = [];
        if (threadId) {
          const turns = [...changedTurns];
          const messages = turns.length ? await db.chatMessage.findMany({
            where: { threadId, role: 'assistant', turnId: { in: turns } }, select: { id: true, turnId: true },
          }) : [];
          const at = new Date().toISOString();
          const base = { id: randomUUID(), threadId, at };
          for (const messageId of messageIds) liveEvents.push({ ...base, id: randomUUID(), type: 'message', messageId });
          for (const message of messages) {
            if (message.turnId && messageEventTurns.has(message.turnId)) {
              liveEvents.push({ ...base, id: randomUUID(), type: 'message', messageId: message.id });
            }
          }
          for (const message of messages) {
            const text = message.turnId ? deltaText.get(message.turnId) : undefined;
            if (text && !resetTurns.has(message.turnId as string)) liveEvents.push({ ...base, id: randomUUID(), type: 'delta', messageId: message.id, text });
          }
          for (const question of questions) liveEvents.push({ ...base, id: randomUUID(), type: 'question', ...question });
          if (threadChanged) liveEvents.push({ ...base, id: randomUUID(), type: 'thread' });
        }
        return { costChanged, events: liveEvents };
    }));
    if (result.costChanged) this.budgets.signal(spendKeys);
    // Best-effort, after commit and outside transcript bookkeeping. One failing listener must not
    // reject a committed fold or prevent emission of the batch's remaining publications.
    //
    // branch fix B1: `sessionEnded` suppresses the check even when this batch also folded a `turn_end` or a steer the
    // turn did not take — the session is over, so the next one is the terminal transition's to ask for.
    if (waitingCheck && sessionEnded) {
      this.logger.debug(`thread ${waitingCheck} closed its session in this batch; the job end asks for the waiting check`);
      waitingCheck = null;
    }
    if (waitingCheck) {
      // STEER-PERF-1: fired, never awaited. The listener starts a whole turn — its own transactions, placement and
      // runner wake — so a fold that waited for it held the ingest worker, and the runner's upload, on work the next
      // loop turn owns. The rejection is logged here instead of being handed back to the caller that committed.
      const threadId = waitingCheck;
      void this.emitter
        .emitAsync(THREAD_WAITING_CHECK, { threadId } satisfies ThreadWaitingCheckEvent)
        .catch((error: unknown) => {
          this.logger.error(`thread ${threadId} waiting check listener failed: ${error instanceof Error ? error.message : String(error)}`);
        });
    }
    for (const event of publications) {
      try {
        await this.emitter.emitAsync(THREAD_SPEC_PUBLISHED, event);
      } catch (error) {
        this.logger.error(`thread ${event.threadId} spec publish listener failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return result;
  }

  private async foldUsage(batch: ThreadIngestBatch, job: { id: string; leaseEpoch: number; projectId: string; repoId: string; runnerId: string | null }, threadId: string, line: UsageThreadLine): Promise<{ costChanged: boolean; skipped: boolean; changed: boolean }> {
    const db = this.prisma.client;
    const message = await db.chatMessage.findFirst({ where: { threadId, turnId: line.turnId, role: 'assistant' } });
    if (!message) return { costChanged: false, skipped: true, changed: false };
    const source = line.costSource ?? 'computed';
    let inserted = true;
    if (source !== 'unpriced') {
      const thread = await db.chatThread.findUniqueOrThrow({ where: { id: threadId }, select: { id: true, backend: true, feature: true } });
      const create = await db.fleetCostEvent.createMany({ data: [this.costEventData(batch, job, thread, {
        resolvedModel: line.resolvedModel,
        callId: `${line.turnId}:${line.round}`, inputTokens: line.inputTokens, outputTokens: line.outputTokens,
        cacheReadTokens: line.cacheRead, cacheWriteTokens: line.cacheWrite, costUsd: line.costUsd,
        at: line.at ? new Date(line.at) : new Date(), pricingSource: source,
      })], skipDuplicates: true });
      inserted = create.count > 0;
    }
    if (!inserted) return { costChanged: false, skipped: false, changed: false };
    const previous = (message.usage as { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } | null) ?? {};
    const increments = { input: line.inputTokens, output: line.outputTokens, cacheRead: line.cacheRead, cacheWrite: line.cacheWrite };
    await db.chatMessage.update({ where: { id: message.id }, data: {
      usage: { input: (previous.input ?? 0) + increments.input, output: (previous.output ?? 0) + increments.output,
        cacheRead: (previous.cacheRead ?? 0) + increments.cacheRead, cacheWrite: (previous.cacheWrite ?? 0) + increments.cacheWrite },
      ...(source !== 'unpriced' ? { costSource: source } : {}),
    } });
    const thread = await db.chatThread.findUniqueOrThrow({ where: { id: threadId }, select: { tokens: true, estimatedCostUsd: true } });
    const prior = (thread.tokens as { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } | null) ?? {};
    const estimatedCostUsd = source === 'unpriced' && line.estimatedCostUsd !== undefined && line.estimatedCostUsd > 0
      ? Prisma.Decimal.min(
        (thread.estimatedCostUsd ?? new Prisma.Decimal(0)).add(new Prisma.Decimal(line.estimatedCostUsd)),
        new Prisma.Decimal('999999.999999'),
      )
      : undefined;
    await db.chatThread.update({ where: { id: threadId }, data: { tokens: {
      input: (prior.input ?? 0) + increments.input, output: (prior.output ?? 0) + increments.output,
      cacheRead: (prior.cacheRead ?? 0) + increments.cacheRead, cacheWrite: (prior.cacheWrite ?? 0) + increments.cacheWrite,
    }, ...(estimatedCostUsd ? { estimatedCostUsd } : {}) } });
    return { costChanged: source !== 'unpriced' && line.costUsd > 0, skipped: false, changed: true };
  }

  private async foldTurnEnd(batch: ThreadIngestBatch, job: { id: string; projectId: string; repoId: string; runnerId: string | null }, threadId: string, line: Extract<AssistantThreadLine, { type: 'turn_end' }>): Promise<boolean> {
    const db = this.prisma.client;
    const message = await db.chatMessage.findFirst({ where: { threadId, turnId: line.turnId, role: 'assistant' } });
    if (!message) return false;
    const previous = (message.usage as { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } | null) ?? {};
    const totals = { input: line.usage.inputTokens, output: line.usage.outputTokens, cacheRead: line.usage.cacheReadTokens, cacheWrite: line.usage.cacheWriteTokens };
    const additions = { input: Math.max(0, totals.input - (previous.input ?? 0)), output: Math.max(0, totals.output - (previous.output ?? 0)),
      cacheRead: Math.max(0, totals.cacheRead - (previous.cacheRead ?? 0)), cacheWrite: Math.max(0, totals.cacheWrite - (previous.cacheWrite ?? 0)) };
    if (Object.values(additions).some((value) => value > 0)) {
      const usage = { input: (previous.input ?? 0) + additions.input, output: (previous.output ?? 0) + additions.output,
        cacheRead: (previous.cacheRead ?? 0) + additions.cacheRead, cacheWrite: (previous.cacheWrite ?? 0) + additions.cacheWrite };
      await db.chatMessage.update({ where: { id: message.id }, data: { usage } });
      const thread = await db.chatThread.findUniqueOrThrow({ where: { id: threadId }, select: { tokens: true } });
      const prior = (thread.tokens as typeof usage | null) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      await db.chatThread.update({ where: { id: threadId }, data: { tokens: {
        input: (prior.input ?? 0) + additions.input, output: (prior.output ?? 0) + additions.output,
        cacheRead: (prior.cacheRead ?? 0) + additions.cacheRead, cacheWrite: (prior.cacheWrite ?? 0) + additions.cacheWrite,
      } } });
    }
    if (line.costSource === 'unpriced' || line.costUsd === 0) return false;
    const turnSpend = await this.sumTurnCost(job.id, line.turnId, batch.leaseEpoch);
    const reconcile = new Prisma.Decimal(String(line.costUsd)).sub(turnSpend);
    if (reconcile.lte(0)) return false;
    const thread = await db.chatThread.findUniqueOrThrow({ where: { id: threadId }, select: { id: true, backend: true, feature: true } });
    const result = await db.fleetCostEvent.createMany({ data: [this.costEventData(batch, job, thread, {
      resolvedModel: line.resolvedModel,
      callId: `${line.turnId}:turn_end`, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
      costUsd: reconcile, at: new Date(), pricingSource: line.costSource ?? 'computed',
    })], skipDuplicates: true });
    return result.count > 0;
  }

  private costEventData(
    batch: ThreadIngestBatch,
    job: { id: string; projectId: string; repoId: string; runnerId: string | null },
    thread: { id: string; backend: Prisma.JsonValue; feature: string | null },
    fields: {
      resolvedModel?: string;
      callId: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number;
      costUsd: number | Prisma.Decimal; at: Date; pricingSource: string;
    },
  ) {
    const backend = thread.backend as { kind?: string; agent?: string; model?: string };
    return {
      jobId: job.id, leaseEpoch: batch.leaseEpoch, projectId: job.projectId, repoId: job.repoId, runnerId: job.runnerId,
      at: fields.at, agentName: backend.kind === 'native' ? 'native' : backend.agent ?? 'native',
      // Explicit selections win. Older runners and ACP defaults may not report a concrete ID.
      model: backend.model ?? (backend.kind === 'native' ? fields.resolvedModel : undefined) ?? 'default',
      profile: 'read', stage: 'thread',
      // 1a-R1: a PROJECT thread has no feature, so the cost row is named after the thread.
      featureName: thread.feature ?? `thread-${thread.id}`,
      callId: fields.callId, inputTokens: fields.inputTokens, outputTokens: fields.outputTokens,
      cacheReadTokens: fields.cacheReadTokens, cacheWriteTokens: fields.cacheWriteTokens,
      costUsd: new Prisma.Decimal(String(fields.costUsd)), pricingSource: fields.pricingSource,
    };
  }

  private async rederiveCosts(batch: ThreadIngestBatch, job: { id: string }, threadId: string, changedTurns: ReadonlySet<string>): Promise<void> {
    const db = this.prisma.client;
    const jobSum = await db.fleetCostEvent.aggregate({ where: { jobId: job.id }, _sum: { costUsd: true } });
    await db.fleetJob.update({ where: { id: job.id }, data: { costSpentUsd: round4(new Prisma.Decimal(jobSum._sum.costUsd ?? 0)) } });
    const threadSum = await db.fleetCostEvent.aggregate({ where: { job: { threadId } }, _sum: { costUsd: true } });
    await db.chatThread.update({ where: { id: threadId }, data: { costUsd: round4(new Prisma.Decimal(threadSum._sum.costUsd ?? 0)) } });
    if (!changedTurns.size) return;
    // Re-derive all touched messages in one round trip while the fold holds the job/thread locks.
    await db.$executeRaw`
      WITH totals AS (
        SELECT m."id", COALESCE(SUM(e."costUsd"), 0)::decimal AS "total"
        FROM "ChatMessage" m
        LEFT JOIN "FleetCostEvent" e
          ON e."jobId" = COALESCE(m."jobId", ${batch.jobId})
          AND left(e."callId", char_length(m."turnId") + 1) = m."turnId" || ':'
          AND substring(e."callId" FROM char_length(m."turnId") + 2) ~ '^(turn_end|[0-9]+)$'
        WHERE m."threadId" = ${threadId} AND m."role" = 'assistant'
          AND m."turnId" IN (${Prisma.join([...changedTurns])})
        GROUP BY m."id"
      )
      UPDATE "ChatMessage" m SET "costUsd" = ROUND(t."total", 4)
      FROM totals t WHERE m."id" = t."id"
    `;
  }

  private async sumTurnCost(jobId: string, turnId: string, leaseEpoch?: number): Promise<Prisma.Decimal> {
    const prefix = `${turnId}:`;
    const rows = await this.prisma.client.$queryRaw<Array<{ total: Prisma.Decimal }>>`
      SELECT COALESCE(SUM("costUsd"), 0)::decimal AS "total"
      FROM "FleetCostEvent"
      WHERE "jobId" = ${jobId}
        ${leaseEpoch === undefined ? Prisma.empty : Prisma.sql`AND "leaseEpoch" = ${leaseEpoch}`}
        AND left("callId", char_length(${prefix})) = ${prefix}
        AND substring("callId" FROM char_length(${prefix}) + 1) ~ '^(turn_end|[0-9]+)$'
    `;
    return rows[0]?.total ?? new Prisma.Decimal(0);
  }

  /**
   * thread-steer US-003: completes the message the runner consumed and every pending message joined to it. A joined
   * message is `pending` with its lead — the turn reads the batch as one input — so the lead's consumption consumes the
   * whole batch. Answers the messages it completed, for their live events. Caller holds the thread row lock.
   */
  private async foldInputConsumed(threadId: string, messageId: string): Promise<string[]> {
    const db = this.prisma.client;
    const message = await db.chatMessage.findUnique({ where: { id: messageId } });
    if (!message || message.threadId !== threadId || message.role !== 'user') throw new Error('input_consumed message does not belong to this thread');
    const pending = await db.chatMessage.findMany({
      where: { threadId, status: 'pending', OR: [{ id: message.id }, { batchLeadId: message.id }] },
      select: { id: true },
    });
    if (!pending.length) return [];
    await db.chatMessage.updateMany({ where: { id: { in: pending.map(({ id }) => id) } }, data: { status: 'complete' } });
    return pending.map(({ id }) => id);
  }

  /**
   * thread-steer US-003: folds the running turn's verdict on one steer. A `steering` message of this thread takes it —
   * another thread's message, or a replay of a verdict already applied, changes nothing at all. `applied: false`
   * leaves the message `waiting`, which is what the batch then asks the waiting check to start.
   *
   * US-010 (STEER-BUG-6): a verdict can arrive after the message was already parked `waiting` — the ack and the stream
   * are two paths to the same fact, and the ack can win. An `applied: true` there is still the turn's answer, so the
   * message becomes `steered` instead of waiting for a turn that would repeat the text it already took. A message that
   * led a batch hands the lead to the lowest-`seq` message still joined to it, and a joined message taken alone is
   * released (`batchLeadId` null), so nothing is left pointing at a turn that never ran.
   *
   * US-010 (STEER-BUG-3): an applied steer was taken inside the turn that consumed it, so the message's `turnId`
   * becomes that turn's — the `turnId` of the assistant message of the same job with the highest `seq`. A false verdict
   * took no turn, so it never relabels one.
   */
  private async foldSteerResult(threadId: string, jobId: string, line: SteerResultThreadLine): Promise<{ changed: boolean; waiting: boolean }> {
    const db = this.prisma.client;
    const message = await db.chatMessage.findUnique({
      where: { id: line.messageId },
      select: { id: true, threadId: true, status: true, batchLeadId: true },
    });
    if (!message || message.threadId !== threadId) return { changed: false, waiting: false };
    // A `waiting` message takes the verdict only when the turn applied it: a false verdict says nothing new about one
    // that is already waiting, and it must not rewind a `steered` or a discarded message either.
    const takes = message.status === 'steering' || (line.applied && message.status === 'waiting');
    if (!takes) return { changed: false, waiting: false };
    const data: { status: string; batchLeadId?: string | null; turnId?: string } = {
      status: line.applied ? 'steered' : 'waiting',
    };
    if (line.applied) {
      if (message.batchLeadId !== null) data.batchLeadId = null;
      else await this.handOverBatchLead(threadId, message.id);
      const turnId = await this.turnOfJob(jobId);
      if (turnId !== null) data.turnId = turnId;
    }
    await db.chatMessage.update({ where: { id: message.id }, data });
    return { changed: true, waiting: !line.applied };
  }

  /**
   * US-010 (STEER-BUG-6): a lead that will never run hands its batch on. The lowest-`seq` message still joined to it
   * becomes the lead of the rest, so the messages behind it are startable by their own next turn instead of following a
   * lead nothing will start. A message no longer waiting for a turn (`steered`, `complete`, `errored`) is not a
   * candidate. Caller holds the thread row lock.
   */
  private async handOverBatchLead(threadId: string, leadId: string): Promise<void> {
    const db = this.prisma.client;
    const joined = await db.chatMessage.findMany({
      where: { threadId, batchLeadId: leadId, status: { in: [...THREAD_BATCH_JOINED_STATUSES] } },
      orderBy: { seq: 'asc' },
      select: { id: true },
    });
    const [next, ...rest] = joined;
    if (!next) return;
    await db.chatMessage.updateMany({ where: { id: next.id, batchLeadId: leadId }, data: { batchLeadId: null } });
    if (rest.length === 0) return;
    await db.chatMessage.updateMany({
      where: { id: { in: rest.map(({ id }) => id) }, batchLeadId: leadId },
      data: { batchLeadId: next.id },
    });
  }

  /** US-010 (STEER-BUG-3): the turn an applied steer was folded into — the newest assistant message of this job. */
  private async turnOfJob(jobId: string): Promise<string | null> {
    const message = await this.prisma.client.chatMessage.findFirst({
      where: { jobId, role: 'assistant' },
      orderBy: { seq: 'desc' },
      select: { turnId: true },
    });
    return message?.turnId ?? null;
  }

  /** Folds one assistant-side line. Returns 1 when the line is bad (unknown or duplicate turn), else 0. */
  private async foldAssistantLine(batch: ThreadIngestBatch, threadId: string, line: Exclude<AssistantThreadLine, UsageThreadLine>): Promise<number> {
    const db = this.prisma.client;
    if (line.type === 'turn_start') {
      const existing = await db.chatMessage.findFirst({ where: { threadId, turnId: line.turnId, role: 'assistant' }, select: { id: true } });
      if (existing) return 1;
      const seq = await this.allocateSeq(threadId);
      await db.chatMessage.create({ data: { threadId, seq, role: 'assistant', status: 'streaming', content: '', jobId: batch.jobId, turnId: line.turnId, firstTextAt: null, turnEndedAt: null } });
      return 0;
    }
    const message = await db.chatMessage.findFirst({ where: { threadId, turnId: line.turnId, role: 'assistant' } });
    if (!message) return 1;
    if (line.type === 'text_delta') {
      const roundChanged = message.streamRound !== line.round;
      await db.chatMessage.update({ where: { id: message.id }, data: {
        content: message.content + line.text,
        ...(roundChanged ? { streamRound: line.round, streamRoundStart: message.content.length } : {}),
        ...(line.text !== '' && message.firstTextAt == null ? { firstTextAt: new Date() } : {}),
      } });
      return 0;
    }
    if (line.type === 'stream_reset') {
      if (message.streamRound === line.round && message.streamRoundStart !== null) {
        await db.chatMessage.update({ where: { id: message.id }, data: { content: message.content.slice(0, message.streamRoundStart) } });
      }
      return 0;
    }
    // Drop provisional provider JSON when the adapter identifies a catalog rejection.
    const rejectedModel = line.status === 'errored' && line.error?.code === 'model_not_found';
    const finalOutput = line.status === 'completed' && line.output !== '' && line.outputTruncated !== true;
    const streaming = message.status === 'streaming';
    await db.chatMessage.update({ where: { id: message.id }, data: {
      ...(finalOutput ? { content: line.output } : {}),
      ...(streaming ? { status: line.status === 'completed' ? 'complete' : line.status } : {}),
      ...(streaming && rejectedModel ? { content: '', errorReason: 'model_not_found' } :
        streaming && line.status === 'errored' ? { errorReason: (line.error?.message ?? line.error?.code ?? null)?.slice(0, ERROR_REASON_MAX) ?? null } : {}),
      ...(message.turnEndedAt == null ? { turnEndedAt: new Date() } : {}),
    } });
    await db.chatThread.update({ where: { id: threadId }, data: { pendingQuestion: Prisma.DbNull, lastActivityAt: new Date() } });
    return 0;
  }

  /**
   * Folds a tool or approval line into the `toolSummary` of the turn's assistant message. Approval lines carry no turnId,
   * so they match the message whose summary already holds the request. Returns 1 for a tool_* line with no message.
   */
  private async foldToolLine(threadId: string, line: ToolThreadLine): Promise<{ skipped: number; messageId?: string }> {
    const db = this.prisma.client;
    if (line.type === 'approval_requested' && line.callId === undefined) return { skipped: 0 };
    if (line.type === 'approval_requested' || line.type === 'approval_resolved') {
      // The message whose summary holds the call (requested) or the request (resolved). Matched by containment on the JSON.
      // Newest first, so a callId reused across turns always resolves to the same message.
      const holds = line.type === 'approval_requested' ? { callId: line.callId } : { requestId: line.requestId };
      const message = await db.chatMessage.findFirst({
        where: { threadId, role: 'assistant', toolSummary: { array_contains: [holds] } },
        orderBy: { seq: 'desc' },
        select: { id: true, toolSummary: true },
      });
      if (!message) return { skipped: 0 };
      const entries = readSummary(message.toolSummary);
      const next = upsertToolSummary(entries, line);
      if (JSON.stringify(entries) === JSON.stringify(next)) return { skipped: 0 };
      await db.chatMessage.update({ where: { id: message.id }, data: { toolSummary: next as unknown as Prisma.InputJsonValue } });
      return { skipped: 0, messageId: message.id };
    }
    const message = await db.chatMessage.findFirst({ where: { threadId, turnId: line.turnId, role: 'assistant' }, select: { id: true, toolSummary: true } });
    if (!message) return { skipped: 1 };
    const entries = readSummary(message.toolSummary);
    const next = upsertToolSummary(entries, line);
    if (JSON.stringify(entries) === JSON.stringify(next)) return { skipped: 0 };
    await db.chatMessage.update({ where: { id: message.id }, data: { toolSummary: next as unknown as Prisma.InputJsonValue } });
    return { skipped: 0, messageId: message.id };
  }

  /**
   * thread-agents-modes US-007: keeps `ChatThread.pendingApprovals` — the answerable requests the session is waiting
   * on, oldest first and at most `MAX_PENDING_APPROVALS`. An `approval_requested` line that is answerable and complete
   * appends its entry; the matching `approval_resolved` removes it. It runs beside the tool-summary fold, so a request
   * with no callId still lists, and a minimal or informational line changes nothing. The caller holds the thread row
   * lock.
   *
   * A `stale` attempt (its job is over, or a requeue moved the job to another leaseEpoch) never moves the list
   * (US-007 F1): a crashed stream need not carry a closing event, so a boot catch-up would otherwise append a request
   * the job-end cleanup already dropped — or resolve a newer session's request — long after the session is gone.
   *
   * Returns whether the thread row changed (which publishes its live event).
   */
  private async foldPendingApproval(threadId: string, line: ToolThreadLine, stale: boolean): Promise<boolean> {
    if (line.type !== 'approval_requested' && line.type !== 'approval_resolved') return false;
    if (stale) return false;
    const entry = line.type === 'approval_requested' ? this.pendingEntryOf(line) : null;
    if (line.type === 'approval_requested' && entry === null) return false;
    const db = this.prisma.client;
    const thread = await db.chatThread.findUnique({ where: { id: threadId }, select: { pendingApprovals: true } });
    const current = readPendingApprovals(thread?.pendingApprovals ?? null);
    const next = entry === null ? removePendingApproval(current, line.requestId) : appendPendingApproval(current, entry);
    if (next === null) return false;
    await db.chatThread.update({ where: { id: threadId }, data: { pendingApprovals: next as unknown as Prisma.InputJsonValue } });
    return true;
  }

  /** The pending entry an answerable, complete request line yields; null for a minimal or informational one. */
  private pendingEntryOf(line: ApprovalRequestedThreadLine): ThreadPendingApproval | null {
    if (line.tool === undefined || line.summary === undefined || line.expiresAt === undefined || line.answerable === false) return null;
    return {
      requestId: line.requestId, tool: line.tool, summary: line.summary, expiresAt: line.expiresAt,
      ...(line.command !== undefined ? { command: line.command } : {}),
      ...(line.reason !== undefined ? { reason: line.reason } : {}),
      ...(line.unsandboxed === true ? { unsandboxed: true as const } : {}),
      ...(line.webExposure === true ? { webExposure: true as const } : {}),
      ...(line.webExposure === true && line.webReview !== undefined ? { webReview: line.webReview } : {}),
    };
  }

  /**
   * An answerable question sets the thread's `pendingQuestion`; an informational one becomes an `ask_human` tool entry.
   * Returns 1 when the question names a turn with no assistant message.
   */
  private async foldQuestion(threadId: string, line: QuestionThreadLine): Promise<number> {
    const db = this.prisma.client;
    const message = await db.chatMessage.findFirst({ where: { threadId, turnId: line.turnId, role: 'assistant' }, select: { id: true, toolSummary: true } });
    if (!message) return 1;
    if (line.answerable) {
      await db.chatThread.update({ where: { id: threadId }, data: {
        pendingQuestion: { requestId: line.requestId, text: [...line.text].slice(0, QUESTION_TEXT_MAX).join(''), expiresAt: line.expiresAt },
      } });
      return 0;
    }
    const next = upsertInformationalQuestion(readSummary(message.toolSummary), line.requestId, line.text);
    await db.chatMessage.update({ where: { id: message.id }, data: { toolSummary: next as unknown as Prisma.InputJsonValue } });
    return 0;
  }

  /**
   * Folds a runner session line into `ChatThread.session`. `session_failed` also errors the thread's pending and
   * streaming messages with the reason, keeping their content (fleet S5a §8).
   *
   * `ended` is true exactly when this line wrote a closed/failed snapshot for the batch's job — the fact the ingest uses
   * (branch fix B1) to suppress the waiting check of a batch that also folded a `turn_end`.
   */
  private async foldSessionLine(batch: ThreadIngestBatch, threadId: string, line: SessionThreadLine, stale: boolean, runnerId: string | null): Promise<{ errored: string[]; ended: boolean }> {
    const db = this.prisma.client;
    const at = line.at ?? new Date().toISOString();
    if (line.type === 'session_started') {
      // A start folded after its attempt is over (the job ended, or was requeued under a new leaseEpoch) is a boot
      // catch-up replay: it must not re-open the snapshot ThreadJobEffects.onJobEnded closed (#265). The caller holds
      // the job row lock, so the state and epoch are current.
      if (stale) return { errored: [], ended: false };
      const turn = await db.fleetThreadTurn.findUnique({ where: { jobId: batch.jobId }, select: { resume: true } });
      // 1b-D4 / 1c-b-D8: the runner that hosts the session decides whether it has koda tools and project code at all.
      const notice = await this.sessionNotices(threadId, runnerId);
      const session: StoredSession = {
        jobId: batch.jobId, state: 'live', resumed: line.resumed, contextReset: turn?.resume === true && !line.resumed, reason: null, at,
        ...notice,
      };
      await db.chatThread.update({ where: { id: threadId }, data: { session: session as unknown as Prisma.InputJsonValue } });
      // A start replaces the complete stale set. Legacy stale can only address a sole checkout.
      if (line.staleRepoIds !== undefined) {
        await db.threadWorktree.updateMany({ where: { threadId, repoId: { in: line.staleRepoIds } }, data: { stale: true } });
        await db.threadWorktree.updateMany({ where: { threadId, repoId: { notIn: line.staleRepoIds } }, data: { stale: false } });
      } else if (line.stale === true) {
        // Review A-L1: a removed row (cleanup pass) is not a checkout; only live rows can be the sole one.
        const worktrees = await db.threadWorktree.findMany({ where: { threadId, removedAt: null }, select: { id: true }, take: 2 });
        if (worktrees.length === 1) await db.threadWorktree.updateMany({ where: { id: worktrees[0].id }, data: { stale: true } });
        else this.logger.warn('thread ingest: stale without worktree');
      } else {
        await db.threadWorktree.updateMany({ where: { threadId }, data: { stale: false } });
      }
      return { errored: [], ended: false };
    }
    // A close or failure keeps resumed and contextReset only when the stored session belongs to this job; otherwise
    // (no session yet, or a previous job's session) they are false, so a new job never inherits the old flags.
    const previous = (await db.chatThread.findUnique({ where: { id: threadId }, select: { session: true } }))?.session as unknown as StoredSession | null | undefined;
    // A replayed close of an attempt that is over never touches another job's live session or its messages (#265);
    // the one-active-job rule makes that session the newer one. A current job's close still replaces it (US-004 AC15).
    if (stale && previous && previous.jobId !== batch.jobId && previous.state === 'live') return { errored: [], ended: false };
    const current = previous?.jobId === batch.jobId ? previous : null;
    const session: StoredSession = {
      jobId: batch.jobId,
      state: line.type === 'session_closed' ? 'closed' : 'failed',
      resumed: current?.resumed ?? false,
      contextReset: current?.contextReset ?? false,
      // A same-job close keeps the session's own facts (1b-D4's and 1c-b-D8's notices).
      ...(current?.kodaToolsUnavailableOn !== undefined ? { kodaToolsUnavailableOn: current.kodaToolsUnavailableOn } : {}),
      ...(current?.projectCodeUnavailableOn !== undefined ? { projectCodeUnavailableOn: current.projectCodeUnavailableOn } : {}),
      // thread-mcp US-008: the status the session opened with outlives the session itself.
      ...(current?.mcp === undefined ? {} : { mcp: current.mcp }),
      ...(current?.mcpCatalog === undefined ? {} : { mcpCatalog: current.mcpCatalog }),
      reason: line.reason,
      at,
    };
    // thread-agents-modes US-007: a session that closed or failed is not waiting on any decision, so its pending list
    // goes with the snapshot. Both clears ride the same update, under the thread lock the caller already holds.
    const closedData = { session: session as unknown as Prisma.InputJsonValue, pendingApprovals: Prisma.DbNull };
    await db.chatThread.update({ where: { id: threadId }, data: closedData });
    if (line.type !== 'session_failed') return { errored: [], ended: true };
    const affected = await db.chatMessage.findMany({
      where: { threadId, status: { in: ['pending', 'streaming'] } }, select: { id: true },
    });
    await db.chatMessage.updateMany({
      where: { threadId, status: { in: ['pending', 'streaming'] } },
      data: { status: 'errored', errorReason: line.reason.slice(0, ERROR_REASON_MAX) },
    });
    await this.undelivered?.run(threadId, affected.map(({ id }) => id));
    return { errored: affected.map(({ id }) => id), ended: true };
  }

  /**
   * 1b-D4 / 1c-b-D8 / 1d2-D9: the runner the job ran on decides whether the session it hosts has koda tools and
   * whether it can read project code. A runner row whose stored capabilities lack the capability names itself on the
   * session; a job with no runner, or a runner row that is gone, stores no notice. The same capability reads gate the
   * ASSIGN descriptors and repository list (1b-D3, 1c-b-D7), so the two agree except across a re-probe between the assign and
   * the session start (a runner restart, which also ends the session).
   *
   * Every kind of thread, WORKSPACE included, gets the tools notice: a workspace session proxies the same koda tools
   * (1d2-D2), so a runner without the capability loses it just as much as a REPO or PROJECT one.
   *
   * The project-code notice is a PROJECT thread's alone: a REPO thread has its own checkout, so a runner without
   * `projectCode` loses it nothing. `ChatThread.kind` defaults to `REPO`.
   */
  private async sessionNotices(threadId: string, runnerId: string | null): Promise<Pick<StoredSession, 'kodaToolsUnavailableOn' | 'projectCodeUnavailableOn'>> {
    if (!runnerId) return {};
    const runner = await this.prisma.client.runner.findUnique({
      where: { id: runnerId },
      select: { name: true, capabilities: true },
    });
    if (!runner) return {};
    const capabilities = runner.capabilities as { kodaTools?: unknown; projectCode?: unknown } | null;
    const thread = await this.prisma.client.chatThread.findUnique({ where: { id: threadId }, select: { kind: true } });
    return {
      ...(capabilities?.kodaTools === true ? {} : { kodaToolsUnavailableOn: runner.name }),
      ...(thread?.kind === 'PROJECT' && capabilities?.projectCode !== true ? { projectCodeUnavailableOn: runner.name } : {}),
    };
  }

  /** Fold one catalog only into the session owned by this current job attempt. */
  private async foldMcpCatalog(
    batch: ThreadIngestBatch,
    threadId: string,
    line: Extract<ThreadLine, { type: 'mcp_catalog' }>,
    stale: boolean,
  ): Promise<boolean> {
    if (stale) return false;
    const db = this.prisma.client;
    const previous = (await db.chatThread.findUnique({ where: { id: threadId }, select: { session: true } }))?.session as unknown as StoredSession | null | undefined;
    if (previous?.jobId !== batch.jobId) return false;
    const catalog = previous.mcpCatalog ?? {};
    const serverId = wellFormedJsonString(line.serverId);
    if (!Object.hasOwn(catalog, serverId) && Object.keys(catalog).length >= THREAD_MCP_CATALOG_LIMITS.maxServers) return false;
    const entry: ThreadMcpCatalogEntry = {
      at: wellFormedJsonString(line.at),
      resources: line.resources.map((resource) => ({
        uri: wellFormedJsonString(resource.uri),
        name: wellFormedJsonString(resource.name),
        ...(resource.description === undefined ? {} : { description: wellFormedJsonString(resource.description) }),
        ...(resource.mimeType === undefined ? {} : { mimeType: wellFormedJsonString(resource.mimeType) }),
      })),
      prompts: line.prompts.map((prompt) => ({
        name: wellFormedJsonString(prompt.name),
        ...(prompt.description === undefined ? {} : { description: wellFormedJsonString(prompt.description) }),
        arguments: prompt.arguments.map((argument) => ({
          name: wellFormedJsonString(argument.name),
          ...(argument.description === undefined ? {} : { description: wellFormedJsonString(argument.description) }),
          required: argument.required,
        })),
      })),
      ...(line.truncated === true ? { truncated: true as const } : {}),
    };
    const session: StoredSession = { ...previous, mcpCatalog: { ...catalog, [serverId]: entry } };
    await db.chatThread.update({ where: { id: threadId }, data: { session: session as unknown as Prisma.InputJsonValue } });
    return true;
  }

  /**
   * thread-mcp-composer US-006: stores the notes an `input_expanded` line reported on the message it names. Only a
   * `user` message of this thread takes them: an assistant message, another thread's message, or an id no message has
   * is skipped without a write, so a foreign or stale line can never annotate someone else's transcript. The line's
   * value is written whole (a later line replaces an earlier one) and the typed message content is never touched.
   *
   * Every string goes through `wellFormedJsonString` for the reason the catalog fold does: JSONB refuses an unpaired
   * surrogate, so one such value would fail the fold transaction and every line in it.
   *
   * Branch fix M2: the whole batch folds in one call. A line's candidate value is built as the loop reads it, so the
   * write per distinct message is the only round trip left — each write names the thread and the `user` role in its own
   * filter, which is what fences a foreign message out without a read to compare against. Answers the messages written,
   * which is what publishes their `message` live events.
   */
  private async foldInputExpanded(threadId: string, lines: readonly InputExpandedThreadLine[]): Promise<string[]> {
    if (lines.length === 0) return [];
    const db = this.prisma.client;
    // A later line for the same message replaces an earlier one, exactly as folding them one at a time did.
    const notes = new Map<string, ChatMessageInputExpansion>();
    for (const line of lines) {
      notes.set(line.messageId, {
        ...(line.prompt === undefined ? {} : { prompt: {
          serverId: wellFormedJsonString(line.prompt.serverId), name: wellFormedJsonString(line.prompt.name),
        } }),
        mentions: line.mentions.map((mention) => ({
          ref: wellFormedJsonString(mention.ref),
          status: wellFormedJsonString(mention.status),
          note: wellFormedJsonString(mention.note),
        })),
      });
    }
    const written: string[] = [];
    for (const [messageId, expansion] of notes) {
      const { count } = await db.chatMessage.updateMany({
        where: { id: messageId, threadId, role: 'user' },
        data: { inputExpansion: expansion as unknown as Prisma.InputJsonValue },
      });
      if (count > 0) written.push(messageId);
    }
    return written;
  }

  /**
   * thread-mcp US-008: folds an `mcp_status` line. The session keeps the status only when the stored session belongs to
   * this very job and the attempt is current — a replay from an older job or a stale attempt must not overwrite the
   * session a newer attempt owns. The project servers the line names are always updated: a withheld tool is a fact about
   * the repository or the server, not about one attempt, so even a replay still fills the approval inbox.
   *
   * The caller holds the thread row lock and the job's lock, and this runs inside the fold transaction, so the
   * pending-tool replacement commits with the cursor that records the line as folded.
   */
  private async foldMcpStatus(
    batch: ThreadIngestBatch,
    projectId: string,
    threadId: string,
    line: McpStatusThreadLine,
    stale: boolean,
    configuredAt: Date | null,
  ): Promise<void> {
    const db = this.prisma.client;
    const previous = (await db.chatThread.findUnique({ where: { id: threadId }, select: { session: true } }))?.session as unknown as StoredSession | null | undefined;
    if (!stale && previous?.jobId === batch.jobId) {
      const session: StoredSession = { ...previous, mcp: mcpStatusOf(line) };
      await db.chatThread.update({ where: { id: threadId }, data: { session: session as unknown as Prisma.InputJsonValue } });
    }
    await foldMcpStatusLine(line, { projectId, at: line.at ?? new Date().toISOString(), configuredAt, projectMcp: this.projectMcp });
  }

  /**
   * Folds one write-path line (fleet S5a §4) into the addressed worktree row: its write state, its PR and its review
   * live there since thread-grow-in-place US-003/US-016. The caller holds the thread row lock, so the row read here is
   * the one the single update writes back over.
   *
   * review-deferred-lows US-005: a result line (`published`, `publish_failed`, `discarded`, `discard_failed`) that
   * resolves to no worktree of the thread is noted on the transcript instead of dropped with only a warn. The note's
   * id answers the caller so it joins the batch's `messageIds` and its message live event is published. A `write_doc`
   * line carries no outcome and keeps the warn alone.
   */
  private async foldWriteLine(
    batch: ThreadIngestBatch, threadId: string, line: WriteLine,
  ): Promise<{ publication: ThreadSpecPublishedEvent | null; noteId: string | null }> {
    const db = this.prisma.client;
    const thread = await db.chatThread.findUnique({ where: { id: threadId }, select: THREAD_WITH_WORKTREES });
    if (!thread) throw new Error(`write-path line for missing thread ${threadId}`);
    // Review A-L1: a removed row (cleanup pass) has no checkout to have written or published anything.
    const worktrees = (thread.worktrees ?? []).filter((row) => !row.removedAt).map((row) => mapThreadWorktree(row, null));
    const worktree = line.repoId !== undefined ? worktrees.find((row) => row.repoId === line.repoId) : worktrees.length === 1 ? worktrees[0] : undefined;
    if (!worktree) {
      this.logger.warn('thread ingest: write line has no worktree');
      return { publication: null, noteId: line.type === 'write_doc' ? null : await this.noteUnmatchedResult(threadId, line.type) };
    }
    const previousSha = worktree.publishedSha;
    const previousPrNumber = worktree.prNumber;
    // US-011 (PUBLISH-ENH-2): whether this turn asked for a draft PR is the turn's own input, read only for the one
    // line that can report a PR. A turn row that is gone asks for nothing.
    const turn = line.type === 'published'
      ? await db.fleetThreadTurn.findUnique({ where: { jobId: batch.jobId }, select: PUBLISHED_TURN_SELECT })
      : null;
    const mockSet = line.type === 'published'
      ? await readPublishedMockSet(db, { jobId: batch.jobId, leaseEpoch: batch.leaseEpoch, repoId: worktree.repoId, turn })
      : undefined;
    const patch: WriteFoldPatch = writeLinePatch(
      { writtenPaths: worktree.writtenPaths, openPr: turn?.openPr === true, prNumber: worktree.prNumber, mockSet },
      line,
      { jobId: batch.jobId, at: new Date().toISOString() },
    );
    // A patch with no keys (a duplicate path, or a path past the cap) has nothing to write, and Prisma rejects an
    // update with empty data. The caller still marks the thread changed, so the live event is emitted.
    const data = this.worktreePatchData(patch);
    if (Object.keys(data).length > 0) await db.threadWorktree.updateMany({ where: { id: worktree.id }, data });
    return {
      publication: line.type === 'published' ? {
        threadId, repoId: worktree.repoId, sha: line.sha, paths: line.paths, previousSha, previousPrNumber,
        ...(line.pr !== undefined ? { pr: line.pr } : {}),
      } : null,
      noteId: null,
    };
  }

  /** US-005: the system note one unmatched result line leaves on the thread. Caller holds the thread row lock. */
  private async noteUnmatchedResult(threadId: string, type: Exclude<WriteLine['type'], 'write_doc'>): Promise<string> {
    const seq = await this.allocateSeq(threadId);
    const message = await this.prisma.client.chatMessage.create({ data: {
      threadId, seq, role: 'system', status: 'complete',
      content: `Runner reported a ${type} result that matches no worktree of this thread; it was not recorded.`,
    } });
    return message.id;
  }

  /**
   * Maps a fold patch onto `ThreadWorktree` columns. Keys the patch leaves out are not touched; `stale` is the
   * patch's own (`discarded` clears it — a `session_started` clears and sets it from the line itself).
   */
  private worktreePatchData(patch: WriteFoldPatch): Prisma.ThreadWorktreeUpdateManyMutationInput {
    const data: Prisma.ThreadWorktreeUpdateManyMutationInput = {};
    if (patch.writtenPaths !== undefined) data.writtenPaths = patch.writtenPaths;
    if (patch.publishedSha !== undefined) data.publishedSha = patch.publishedSha;
    if (patch.prUrl !== undefined) data.prUrl = patch.prUrl;
    if (patch.prNumber !== undefined) data.prNumber = patch.prNumber;
    if (patch.prError !== undefined) data.prError = patch.prError;
    // worktree-cleanup US-002: a new PR number clears the previous PR's refreshed state in the same write.
    if (patch.prState !== undefined) data.prState = patch.prState;
    if (patch.prHeadSha !== undefined) data.prHeadSha = patch.prHeadSha;
    // Branch fix B3: the refresh attempt is cleared with them, so the new PR is read like a never-attempted row.
    if (patch.prRefreshedAt !== undefined) data.prRefreshedAt = patch.prRefreshedAt;
    if (patch.specPublished !== undefined) data.specPublished = patch.specPublished;
    // US-003: a published line always carries the key, null included, so a publish with no committed spec clears it.
    if (patch.publishedSpecSha256 !== undefined) data.publishedSpecSha256 = patch.publishedSpecSha256;
    if (patch.publishedMockSetSha256 !== undefined) data.publishedMockSetSha256 = patch.publishedMockSetSha256;
    if (patch.mockSkipReason !== undefined) data.mockSkipReason = patch.mockSkipReason;
    if (patch.mockSkipSetSha256 !== undefined) data.mockSkipSetSha256 = patch.mockSkipSetSha256;
    if (patch.lastWrite !== undefined) data.lastWrite = patch.lastWrite as unknown as Prisma.InputJsonValue;
    if (patch.stale !== undefined) data.stale = patch.stale;
    return data;
  }

  /**
   * thread-todo US-003: folds a `todo_list` line into `ChatThread.todos`. The list the agent last reported replaces
   * the stored one wholesale (only the current list is kept), and an empty list writes SQL NULL — the page reads that
   * as no panel. A line from a stale attempt (its job is over, or a requeue moved the job to another lease epoch)
   * writes nothing: a replay must not resurrect the list of a session that is gone.
   *
   * Returns whether the thread row changed, so the caller publishes the batch's `type: 'thread'` event only then.
   * Caller holds the thread row lock.
   */
  private async foldTodoList(threadId: string, line: TodoListThreadLine, stale: boolean): Promise<boolean> {
    if (stale) return false;
    const todos = todoListOf(line, new Date().toISOString());
    await this.prisma.client.chatThread.update({ where: { id: threadId }, data: {
      // A literal `null` is not a value Prisma accepts for a Json column: clearing the list is `Prisma.DbNull`.
      todos: todos === null ? Prisma.DbNull : todos as unknown as Prisma.InputJsonValue,
    } });
    return true;
  }

  /** Caller holds the thread row lock. */
  private allocateSeq(threadId: string): Promise<number> {
    return allocateThreadSeq(this.prisma.client, threadId);
  }
}

/**
 * thread-todo US-003: the `ChatThread.todos` value one `todo_list` line stores, or null when the line lists no item
 * (the panel goes). `updatedAt` is the runner's own time for the list, or the fold's when the line carried none.
 */
export function todoListOf(line: TodoListThreadLine, at: string): ThreadTodos | null {
  return line.items.length === 0 ? null : { items: line.items, source: line.source, updatedAt: line.at ?? at };
}
