import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { runAsSystemWriter } from '../../action-context/action-context';
import { FLEET_CFG, type IFleetConfig } from '../../config/fleet.config';
import { SystemWriter } from '../../permissions/system-writer.decorator';
import { ThreadsService } from './threads.service';

/** How often the sweep looks for stranded waiting turns. */
export const WAITING_SWEEP_MS = 60_000;
/** A waiting message younger than this is left to the check its own send asked for. */
export const WAITING_STALE_MS = 60_000;
/** Threads one tick starts; the ones whose waiting message is oldest go first, with no rotation. */
export const WAITING_SWEEP_LIMIT = 50;

export interface ThreadWaitingSweepResult {
  /** Threads this tick tried to start. */
  checked: number;
  /** Threads whose start threw; the tick carried on with the next one. */
  failed: number;
}

/**
 * pre-release-fixes US-002: the floor under a stranded waiting turn.
 *
 * A send stored `waiting` asks for the check that starts its turn (US-001), but that ask is best-effort: a crash, a
 * restart, a listener whose work failed, or a turn that ended without asking leaves the message waiting with nothing
 * left to name it. Every tick takes the threads whose oldest `waiting` message has been stranded longer than
 * `WAITING_STALE_MS` — oldest first, at most `WAITING_SWEEP_LIMIT` of them — and runs the existing
 * `ThreadsService.startWaitingTurn` on each. That start re-reads what is waiting under the send's own locks, so a
 * message that a turn took meanwhile is not started twice, and a thread that cannot start is refused the way a send
 * would be.
 *
 * One failing thread never stops the batch: the failure is counted, logged by the error's class name only (a
 * failure's text may quote stored data), and the next thread still runs. The sweep is not a substitute for a
 * startable thread leaving its batch waiting a little longer: the fifty oldest threads go first, so a newer stranded
 * thread waits until enough of them start.
 */
@Injectable()
@SystemWriter('system.thread-waiting.start')
export class ThreadWaitingSweeper implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ThreadWaitingSweeper.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(
    // The class itself, so Nest resolves the token from the parameter's class metadata.
    private readonly threads: ThreadsService,
    @Inject(FLEET_CFG) private readonly fleetConfig: Pick<IFleetConfig, 'sweepEnabled'>,
  ) {}

  onModuleInit(): void {
    if (!this.fleetConfig.sweepEnabled) return;
    this.timer = setInterval(() => {
      this.tick().catch((error: unknown) => this.logger.error(`Waiting sweep failed: ${errorName(error)}`));
    }, WAITING_SWEEP_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Starts one batch of stranded waiting turns as the system component the thread's start writes under. */
  tick(now = new Date()): Promise<ThreadWaitingSweepResult> {
    return runAsSystemWriter(this, () => this.drain(now));
  }

  private async drain(now: Date): Promise<ThreadWaitingSweepResult> {
    const ids = await this.threads.staleWaitingThreadIds(new Date(now.getTime() - WAITING_STALE_MS), WAITING_SWEEP_LIMIT);
    const result: ThreadWaitingSweepResult = { checked: ids.length, failed: 0 };
    for (const threadId of ids) {
      try {
        await this.threads.startWaitingTurn(threadId);
      } catch (error) {
        result.failed += 1;
        this.logger.warn(`thread ${threadId} waiting sweep start failed: ${errorName(error)}`);
      }
    }
    if (ids.length >= WAITING_SWEEP_LIMIT) {
      this.logger.warn(`Waiting sweep started ${WAITING_SWEEP_LIMIT} threads; the next tick continues the work list`);
    }
    return result;
  }
}

/** The error's class alone: its message may quote stored data. */
function errorName(error: unknown): string {
  return error instanceof Error ? error.constructor.name : 'UnknownError';
}
