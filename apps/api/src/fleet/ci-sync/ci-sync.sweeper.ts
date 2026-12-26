import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { runAsSystemWriter } from '../../action-context/action-context';
import { bookkeeping } from '../../action-context/audit-coverage';
import { FLEET_CFG, type IFleetConfig } from '../../config/fleet.config';
import { SystemWriter } from '../../permissions/system-writer.decorator';
import { CI_TARGET_REPOSITORY, type ICiTargetRepository } from './ci-target.domain';
import { CiTargetQueue } from './ci-target.queue';

/** How long a target is left alone before the sweep takes it up: by then the outbox retries are over. */
export const CI_SWEEP_STALE_MS = 10 * 60_000;
/** Kept small: each queued target takes its turn on the outbox relay, which works one event at a time. */
export const CI_SWEEP_BATCH = 25;

/**
 * Queues the targets no event will come for again. It does not look at the outbox: reconciling a target
 * twice is harmless.
 */
@Injectable()
@SystemWriter('system.secret.ci-sync')
export class CiSyncSweeper {
  private readonly logger = new Logger(CiSyncSweeper.name);

  constructor(
    @Inject(CI_TARGET_REPOSITORY) private readonly repository: ICiTargetRepository,
    private readonly queue: CiTargetQueue,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    @Inject(FLEET_CFG) private readonly config: Pick<IFleetConfig, 'sweepEnabled'>,
  ) {}

  @Cron('*/10 * * * *')
  async scheduledSweep(): Promise<void> {
    if (!this.config.sweepEnabled) return;
    await this.sweep(new Date());
  }

  /** One pass; answers how many targets it queued. */
  sweep(now: Date): Promise<number> {
    return runAsSystemWriter(this, async () => {
      try {
        const targets = await this.repository.listSweepable(
          new Date(now.getTime() - CI_SWEEP_STALE_MS),
          CI_SWEEP_BATCH,
        );
        if (targets.length === 0) return 0;
        await this.txManager.run(() => bookkeeping('fleet.ci-sync', () => this.queue.enqueue(targets)));
        return targets.length;
      } catch (error) {
        this.logger.error(`CI sync sweep failed with ${error instanceof Error ? error.name : 'unknown'}`);
        return 0;
      }
    });
  }
}
