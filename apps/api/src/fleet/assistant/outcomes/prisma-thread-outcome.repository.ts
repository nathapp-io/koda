import { Inject, Injectable } from '@nestjs/common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { AbstractPrismaRepository, PrismaClientLike, PrismaModelDelegate, PrismaService } from '@nathapp/nestjs-prisma';
import { PrismaClient, type ThreadOutcome as Model } from '../../../generated/prisma/client';
import { allocateThreadSeq } from '../../threads/domain/chat-thread.domain';
import { NewThreadOutcome, ThreadOutcomeRecord, ThreadOutcomeRepository } from './thread-outcome.domain';

/**
 * thread-pipeline-awareness US-005: the `ThreadOutcome` ledger behind `THREAD_OUTCOME_REPOSITORY`, provided only
 * inside `AssistantModule`. The lock and the sequence allocation are the ones the transcript writers use: the
 * thread row lock orders this write against `sendMessage` and every other note, and `allocateThreadSeq` keeps the
 * new `system` message's `seq` unique in the thread.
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
}
