import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { SystemWriter } from '../../permissions/system-writer.decorator';
import { FanOutPublisher } from '../../outbox/fan-out-publisher';
import { NotificationsRepository } from '../notifications.repository';
import { NotificationWriter } from '../notification-writer';
import { missionNoticeDraft } from './fleet-notification-drafts';
import { FLEET_MISSION_NOTICE, parseMissionNoticePayload } from './fleet-notification-events';
import { FleetNotificationReader } from './fleet-notification.reader';
import { MissionNoticeTracker } from './mission-notice-tracker.service';

@Injectable()
@SystemWriter('system.notification.fleet')
export class FleetMissionNoticeSubscriber implements OnModuleInit {
  private readonly logger = new Logger(FleetMissionNoticeSubscriber.name);
  constructor(
    private readonly registry: FanOutPublisher,
    private readonly reader: FleetNotificationReader,
    private readonly writer: NotificationWriter,
    private readonly tracker: MissionNoticeTracker,
    private readonly notifications: NotificationsRepository,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
  ) {}
  onModuleInit(): void { this.registry.register(FLEET_MISSION_NOTICE, this.handle); }
  readonly handle = async (payload: unknown): Promise<void> => {
    const p = parseMissionNoticePayload(payload);
    if (!p) { this.logger.warn(`${FLEET_MISSION_NOTICE}: malformed payload skipped`); return; }
    const slug = await this.reader.projectSlug(p.projectId);
    if (!slug) return;
    const userIds = new Set<string>();
    if (p.creatorType === 'USER') userIds.add(p.creatorId);
    if (p.approvalRequestId) {
      const approverId = await this.reader.approverOf(p.approvalRequestId);
      if (approverId) userIds.add(approverId);
    }
    if (userIds.size) await this.writer.deliver([...userIds].map((userId) => missionNoticeDraft(p, slug, userId)));
    // Delivery commits first: if the close beat the insert, reconcile under the notice's share lock (US-003).
    await this.txManager.run(async () => {
      if (await this.tracker.isClosed(p.noticeId)) {
        await this.notifications.resolveBySource('fleet_mission', [p.noticeId], new Date());
      }
    });
  };
}
