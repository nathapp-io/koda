import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { runAsSystemWriter } from '../../action-context/action-context';
import { SystemWriter } from '../../permissions/system-writer.decorator';
import { THREAD_WAITING_CHECK, type ThreadWaitingCheckEvent } from './thread-waiting-check.event';
import { ThreadsService } from './threads.service';

/**
 * thread-steer US-004: starts the turn a thread's `waiting` messages asked for.
 *
 * `THREAD_WAITING_CHECK` is emitted after the transaction that left those messages behind commits (US-003), so this
 * listener never runs inside it. It asks the service for the start — which re-reads what is waiting under the send's
 * own locks instead of trusting the event — and fails quietly: the emitter that committed must not be failed by a
 * listener, and a logged failure leaves the batch for the next check (any later event) to retry.
 *
 * The start writes as the system component its key declares, never as whoever emitted the event (a runner's sync
 * request): the turn's requester is the lead message's stored author, which `startWaitingTurn` reads from the row.
 */
@Injectable()
@SystemWriter('system.thread-waiting.start')
export class ThreadWaitingListener {
  private readonly logger = new Logger(ThreadWaitingListener.name);

  constructor(private readonly threads: ThreadsService) {}

  @OnEvent(THREAD_WAITING_CHECK)
  async onWaitingCheck(event: ThreadWaitingCheckEvent): Promise<void> {
    try {
      await runAsSystemWriter(this, () => this.threads.startWaitingTurn(event.threadId));
    } catch (error) {
      // The class only: a failure's text may quote stored data.
      this.logger.warn(
        `thread ${event.threadId} waiting start failed: ${error instanceof Error ? error.constructor.name : 'UnknownError'}`,
      );
    }
  }
}
