import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { FanOutPublisher } from '../../outbox/fan-out-publisher';
import { SystemWriter } from '../../permissions/system-writer.decorator';
import { NotificationEligibility } from '../notification-eligibility';
import { NotificationWriter } from '../notification-writer';
import { ciTargetAddedDrafts } from './fleet-notification-drafts';
import { FLEET_CI_TARGET_ADDED, parseCiTargetAddedPayload } from './fleet-notification-events';
import { FleetNotificationReader } from './fleet-notification.reader';

/** fleet_ci_target_added -> every global admin (FLEET_HEALTH). */
@Injectable()
@SystemWriter('system.notification.fleet')
export class FleetCiTargetAddedSubscriber implements OnModuleInit {
  private readonly logger = new Logger(FleetCiTargetAddedSubscriber.name);

  constructor(
    private readonly registry: FanOutPublisher,
    private readonly eligibility: NotificationEligibility,
    private readonly reader: FleetNotificationReader,
    private readonly writer: NotificationWriter,
  ) {}

  onModuleInit(): void {
    this.registry.register(FLEET_CI_TARGET_ADDED, this.handle);
  }

  readonly handle = async (payload: unknown): Promise<void> => {
    const p = parseCiTargetAddedPayload(payload);
    if (!p) {
      this.logger.warn(`${FLEET_CI_TARGET_ADDED}: malformed payload skipped`);
      return;
    }
    const slug = p.scope === 'GLOBAL' ? null : await this.reader.projectSlug(p.projectId);
    if (p.scope !== 'GLOBAL' && !slug) return; // the project is gone: nothing to link to
    await this.writer.deliver(ciTargetAddedDrafts(await this.eligibility.findGlobalAdminIds(), p, slug));
  };
}
