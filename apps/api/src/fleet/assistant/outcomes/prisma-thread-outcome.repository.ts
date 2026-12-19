import { Inject, Injectable } from '@nestjs/common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { AbstractPrismaRepository, PrismaClientLike, PrismaModelDelegate, PrismaService } from '@nathapp/nestjs-prisma';
import { PrismaClient, type ThreadOutcome as Model } from '../../../generated/prisma/client';
import { allocateThreadSeq } from '../../threads/domain/chat-thread.domain';
import { THREAD_QUEUED_INPUT_STATUSES } from '../../threads/thread-send-rules';
import {
  NewThreadOutcome, NewThreadWakeMessage, ThreadOutcomeRecord, ThreadOutcomeRepository, ThreadWakeState,
} from './thread-outcome.domain';

/**
 * thread-pipeline-awareness US-005: the `ThreadOutcome` ledger behind `THREAD_OUTCOME_REPOSITORY`, provided only
 * inside `AssistantModule`. The lock and the sequence allocation are the ones the transcript writers use: the
 * thread row lock orders this write against `sendMessage` and every other note, and `allocateThreadSeq` keeps the
 * new `system` message's `seq` unique in the thread.
 *
 * US-007 adds the wake writes: the queries a wake is judged on and the `origin: 'wake'` waiting message the turn
 * starts from, allocated in the same sequence and inserted under the same thread lock.
 */
@Injectable()
export class PrismaThreadOutcomeRepository
  extends AbstractPrismaRepository<ThreadOutcomeRecord, Model, string>
  implements ThreadOutcomeRepository {
  constructor(@Inject(TRANSACTION_MANAGER) tx: ITransactionManager, private readonly prisma: PrismaService<PrismaClient>) { super(tx); }
  private get db() { return this.prisma.client; }
  protected modelDelegate(client: PrismaClientLike): PrismaModelDelegate<Model, string> { return (client as unknown as PrismaClient).threadOutcome as unknown as PrismaModelDelegate<Model, string>; }
  protected toDomain(model: Model): ThreadOutcomeRecord { return { ...model }; }
  protected toPersistenceCreate(record: ThreadOutcomeRecord) { return { ...record }; }
  protected toPersistenceUpdate(patch: Partial<ThreadOutcomeRecord>) { return { ...patch }; }

  async lockThread(threadId: string): Promise<boolean> {
    const rows = await this.db.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "ChatThread" WHERE "id" = ${threadId} FOR UPDATE`;
    return rows.length > 0;
  }

  async findByEventId(eventId: string): Promise<ThreadOutcomeRecord | null> {
    const row = await this.db.threadOutcome.findUnique({ where: { eventId } });
    return row ? this.toDomain(row) : null;
  }

  async insertSystemNote(threadId: string, content: string): Promise<string> {
    const seq = await allocateThreadSeq(this.db, threadId);
    const row = await this.db.chatMessage.create({ data: { threadId, seq, role: 'system', status: 'complete', content } });
    return row.id;
  }

  async insertOutcome(outcome: NewThreadOutcome): Promise<ThreadOutcomeRecord> {
    const row = await this.db.threadOutcome.create({ data: {
      threadId: outcome.threadId, eventId: outcome.eventId, content: outcome.content,
      wake: outcome.wake, noteMessageId: outcome.noteMessageId,
    } });
    return this.toDomain(row);
  }

  /**
   * US-007: the facts a wake is judged on, read under the thread row lock the subscriber holds. The wake query looks
   * for the message a previous wake inserted (`origin: 'wake'`), never for a waiting message a person or an agent
   * sent — theirs is a turn this event's wake would only queue behind.
   */
  async wakeState(threadId: string): Promise<ThreadWakeState | null> {
    const [thread, wake, queuedInput] = await Promise.all([
      this.db.chatThread.findUnique({
        where: { id: threadId },
        select: { status: true, kind: true, projectId: true, createdById: true, createdByType: true },
      }),
      this.db.chatMessage.findFirst({ where: { threadId, status: 'waiting', origin: 'wake' }, select: { id: true } }),
      this.db.chatMessage.count({ where: { threadId, status: { in: [...THREAD_QUEUED_INPUT_STATUSES] } } }),
    ]);
    return thread ? {
      status: thread.status, wakePending: wake !== null, queuedInput, kind: thread.kind, projectId: thread.projectId,
      createdById: thread.createdById, createdByType: thread.createdByType,
    } : null;
  }

  /**
   * US-007: the wake message is the `waiting` user message `ThreadsService.startWaitingTurn` starts the thread from,
   * so `origin: 'wake'` is what tells the person's own waiting message apart from this one. `allocateThreadSeq`
   * takes the next `seq` under the caller's thread lock, exactly as the note and a send do.
   */
  async insertWakeMessage(wake: NewThreadWakeMessage): Promise<string> {
    const seq = await allocateThreadSeq(this.db, wake.threadId);
    const row = await this.db.chatMessage.create({ data: {
      threadId: wake.threadId, seq, role: 'user', status: 'waiting', origin: 'wake',
      authorUserId: wake.authorUserId, authorType: wake.authorType,
      clientMessageId: wake.clientMessageId, content: wake.content,
    } });
    return row.id;
  }
}
