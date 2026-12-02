import { SystemWriter } from '../../permissions/system-writer.decorator';
import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { FleetHealthAlertsRepository } from './fleet-health-alerts.repository';
import { NotificationsRepository } from '../notifications.repository';
import { FanOutPublisher } from '../../outbox/fan-out-publisher';
import { NotificationEligibility } from '../notification-eligibility';
import { NotificationWriter } from '../notification-writer';
import { healthDrafts } from './fleet-notification-drafts';
import { FLEET_HEALTH_ALERT, parseHealthAlertPayload } from './fleet-notification-events';

/** Fleet S4a §2.4 (D507): fleet_health_alert -> every global admin (FLEET_HEALTH), once per opened episode. */
@Injectable()
@SystemWriter('system.notification.fleet')
export class FleetHealthAlertSubscriber implements OnModuleInit {
  private readonly logger = new Logger(FleetHealthAlertSubscriber.name);

  constructor(
    private readonly registry: FanOutPublisher,
    private readonly eligibility: NotificationEligibility,
    private readonly writer: NotificationWriter,
    private readonly alerts: FleetHealthAlertsRepository,
    private readonly notifications: NotificationsRepository,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
  ) {}

  onModuleInit(): void {
    this.registry.register(FLEET_HEALTH_ALERT, this.handle);
  }

  readonly handle = async (payload: unknown): Promise<void> => {
    const p = parseHealthAlertPayload(payload);
    if (!p) {
      this.logger.warn(`${FLEET_HEALTH_ALERT}: malformed payload skipped`);
      return;
    }
    await this.writer.deliver(healthDrafts(await this.eligibility.findGlobalAdminIds(), p));
    // Delivery commits first: if the close beat the insert, reconcile under the alert's share lock.
    await this.txManager.run(async () => {
      if (await this.alerts.isClosed(p.alertId)) {
        await this.notifications.resolveBySource('fleet_health_alert', [p.alertId], new Date());
      }
    });
  };
}
