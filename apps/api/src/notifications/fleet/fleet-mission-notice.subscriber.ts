import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { SystemWriter } from '../../permissions/system-writer.decorator';
import { FanOutPublisher } from '../../outbox/fan-out-publisher';
import { NotificationWriter } from '../notification-writer';
import { missionNoticeDraft } from './fleet-notification-drafts';
import { FLEET_MISSION_NOTICE, parseMissionNoticePayload } from './fleet-notification-events';
import { FleetNotificationReader } from './fleet-notification.reader';

@Injectable()
@SystemWriter('system.notification.fleet')
export class FleetMissionNoticeSubscriber implements OnModuleInit {
  private readonly logger = new Logger(FleetMissionNoticeSubscriber.name);
  constructor(private readonly registry: FanOutPublisher, private readonly reader: FleetNotificationReader, private readonly writer: NotificationWriter) {}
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
  };
}
