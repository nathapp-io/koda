import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { runAsSystemWriter } from '../../action-context/action-context';
import { FanOutPublisher } from '../../outbox/fan-out-publisher';
import { SystemWriter } from '../../permissions/system-writer.decorator';
import { parseCiSyncPayload, SECRET_CI_SYNC } from './ci-target.queue';
import { CiTargetReconciler } from './ci-target.reconciler';

/** Runs the reconciler for each `secret_ci_sync` event; a rejection makes the relay retry it. */
@Injectable()
@SystemWriter('system.secret.ci-sync')
export class CiSyncSubscriber implements OnModuleInit {
  private readonly logger = new Logger(CiSyncSubscriber.name);

  constructor(
    private readonly registry: FanOutPublisher,
    private readonly reconciler: CiTargetReconciler,
  ) {}

  onModuleInit(): void {
    this.registry.register(SECRET_CI_SYNC, this.handle.bind(this));
  }

  private async handle(payload: unknown): Promise<void> {
    const targetId = parseCiSyncPayload(payload);
    if (targetId === null) {
      this.logger.warn(`Skipped a ${SECRET_CI_SYNC} event without a target id`);
      return;
    }
    await runAsSystemWriter(this, () => this.reconciler.reconcile(targetId));
  }
}
