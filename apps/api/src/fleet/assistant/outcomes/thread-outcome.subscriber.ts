import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { ThreadEventBus } from '../../../live/thread-event-bus';
import { FanOutPublisher } from '../../../outbox/fan-out-publisher';
import { SystemWriter } from '../../../permissions/system-writer.decorator';
import { FLEET_THREAD_OUTCOME, THREAD_WAKE_TEXT, parseThreadOutcomePayload, type ThreadOutcomePayload } from '../../common/thread-outcome-events';
import { THREAD_WAITING_CHECK, type ThreadWaitingCheckEvent } from '../../threads/thread-waiting-check.event';
import { PermissionService } from '../../../permissions/permission.service';
import {
  THREAD_OUTCOME_REPOSITORY, requesterMayWake, threadMayWake, type ThreadOutcomeRepository,
} from './thread-outcome.domain';

/**
 * thread-pipeline-awareness US-005: the thread's side of `fleet_thread_outcome`. The event one outcome producer
 * enqueued becomes a durable transcript note plus the `ThreadOutcome` ledger row that carries its text to the
 * thread's next turn — in one transaction under the thread row lock, so a redelivered event and a deleted thread
 * both write nothing, and the live frames go out only after that transaction committed.
 *
 * US-007 adds the wake branch: a `wake: true` event that a thread may be woken for (`threadMayWake`) also inserts
 * the `origin: 'wake'` waiting message the requester's turn starts from, and asks for that turn with
 * `THREAD_WAITING_CHECK` once the commit that made the message visible is done. Nothing is dispatched from here —
 * `ThreadWaitingListener` -> `ThreadsService.startWaitingTurn` applies the send's own checks and refusals.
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
    private readonly emitter: EventEmitter2,
    private readonly permissions: PermissionService,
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
    const written = await this.txManager.run(async () => {
      // Match the transcript writer lock order, and tolerate a thread deleted before the lock is taken.
      if (!(await this.outcomes.lockThread(event.threadId))) return null;
      // A redelivered event already wrote its note and ledger row; `eventId` is unique, so this is the only guard.
      if (await this.outcomes.findByEventId(event.eventId)) return null;
      const noteMessageId = await this.outcomes.insertSystemNote(event.threadId, event.note);
      const ledger = await this.outcomes.insertOutcome({
        threadId: event.threadId, eventId: event.eventId, content: event.note, wake: event.wake, noteMessageId,
      });
      const wakeMessageId = await this.wakeIfAllowed(event, ledger.id);
      return { noteMessageId, wakeMessageId };
    });
    if (written === null) return;
    const at = new Date().toISOString();
    this.bus.publish({ id: randomUUID(), type: 'message', threadId: event.threadId, messageId: written.noteMessageId, at });
    if (written.wakeMessageId !== null) {
      this.bus.publish({ id: randomUUID(), type: 'message', threadId: event.threadId, messageId: written.wakeMessageId, at });
    }
    this.bus.publish({ id: randomUUID(), type: 'thread', threadId: event.threadId, at });
    if (written.wakeMessageId !== null) await this.emitWaitingCheck(event.threadId);
  };

  /**
   * US-007: the wake message, inside the transaction that wrote the note and the ledger row. The note is stored
   * either way — an archived thread, a wake already waiting or a full input queue only leave the turn unasked for,
   * and the note is delivered with whatever turn comes next.
   */
  private async wakeIfAllowed(event: ThreadOutcomePayload, outcomeId: string): Promise<string | null> {
    if (!event.wake) return null;
    const state = await this.outcomes.wakeState(event.threadId);
    if (!threadMayWake(state)) return null;
    const isCreator = state.createdById === event.requester.id
      && (state.createdByType ?? 'USER') === event.requester.type;
    const heldKeys = isCreator
      ? new Set<string>()
      : await this.permissions.effectiveKeys(event.requester, { projectId: state.projectId });
    if (!requesterMayWake(state, event.requester, heldKeys)) return null;
    return this.outcomes.insertWakeMessage({
      threadId: event.threadId, clientMessageId: `wake-${outcomeId}`, content: THREAD_WAKE_TEXT,
      authorUserId: event.requester.id, authorType: event.requester.type,
    });
  }

  /**
   * US-007: asks the waiting listener to start the turn the wake message asked for. Best-effort like the live
   * buses: the commit already happened, so a failing listener is logged, never thrown back into the relay that
   * dispatched this event.
   */
  private async emitWaitingCheck(threadId: string): Promise<void> {
    try {
      await this.emitter.emitAsync(THREAD_WAITING_CHECK, { threadId } satisfies ThreadWaitingCheckEvent);
    } catch (error) {
      this.logger.error(`thread ${threadId} waiting check listener failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
