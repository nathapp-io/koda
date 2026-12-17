import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { ThreadEventBus } from '../../../live/thread-event-bus';
import { FanOutPublisher } from '../../../outbox/fan-out-publisher';
import { SystemWriter } from '../../../permissions/system-writer.decorator';
import { FLEET_THREAD_OUTCOME, parseThreadOutcomePayload } from '../../common/thread-outcome-events';
import { THREAD_OUTCOME_REPOSITORY, type ThreadOutcomeRepository } from './thread-outcome.domain';

/**
 * thread-pipeline-awareness US-005: the thread's side of `fleet_thread_outcome`. The event one outcome producer
 * enqueued becomes a durable transcript note plus the `ThreadOutcome` ledger row that carries its text to the
 * thread's next turn — in one transaction under the thread row lock, so a redelivered event and a deleted thread
 * both write nothing, and the live frames go out only after that transaction committed.
 *
 * US-007 adds the wake branch (the `origin: 'wake'` waiting message, its message frame and `THREAD_WAITING_CHECK`).
 */
@Injectable()
@SystemWriter('system.thread.ingest')
export class ThreadOutcomeSubscriber implements OnModuleInit {
  private readonly logger = new Logger(ThreadOutcomeSubscriber.name);

  constructor(
    private readonly registry: FanOutPublisher,
    @Inject(THREAD_OUTCOME_REPOSITORY) private readonly outcomes: ThreadOutcomeRepository,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    private readonly bus: ThreadEventBus,
  ) {}

  onModuleInit(): void {
    this.registry.register(FLEET_THREAD_OUTCOME, this.handle);
  }

  /** Keep the relay's outbox system context; database errors must reach its retry loop. */
  private readonly handle = async (payload: unknown): Promise<void> => {
    const event = parseThreadOutcomePayload(payload);
    if (!event) {
      this.logger.warn(`${FLEET_THREAD_OUTCOME}: malformed payload skipped`);
      return;
    }
    const noteMessageId = await this.txManager.run(async () => {
      // Match the transcript writer lock order, and tolerate a thread deleted before the lock is taken.
      if (!(await this.outcomes.lockThread(event.threadId))) return null;
      // A redelivered event already wrote its note and ledger row; `eventId` is unique, so this is the only guard.
      if (await this.outcomes.findByEventId(event.eventId)) return null;
      const id = await this.outcomes.insertSystemNote(event.threadId, event.note);
      await this.outcomes.insertOutcome({
        threadId: event.threadId, eventId: event.eventId, content: event.note, wake: event.wake, noteMessageId: id,
      });
      return id;
    });
    if (noteMessageId === null) return;
    const at = new Date().toISOString();
    this.bus.publish({ id: randomUUID(), type: 'message', threadId: event.threadId, messageId: noteMessageId, at });
    this.bus.publish({ id: randomUUID(), type: 'thread', threadId: event.threadId, at });
  };
}
