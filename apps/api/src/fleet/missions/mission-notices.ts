import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { OutboxService } from '@nathapp/nestjs-outbox';
import {
  FLEET_MISSION_NOTICE, type FleetMissionNoticePayload, type MissionNotice,
} from '../../notifications/fleet/fleet-notification-events';
import { MissionNoticeTracker, type TrackedNoticeKind } from '../../notifications/fleet/mission-notice-tracker.service';
import type { MissionRecord } from './domain/mission.domain';

const trackedKind = (kind: MissionNotice['kind']): kind is TrackedNoticeKind =>
  kind === 'items' || kind === 'paused' || kind === 'budget';

/**
 * The enqueue side of `fleet_mission_notice`: one outbox event per notice the mission engine gives. It opens no
 * transaction — the caller records the notice in the transaction that changes the mission, so a notice exists
 * exactly when its change does.
 *
 * `noticeId` names the notice: a redelivered event gives the same notification. A budget notice is named by its
 * mission, so a redelivery of the one crossing of 80% cannot notify twice; every other notice is its own.
 *
 * missions-attention US-003: a notice that asks something of a person (items, paused, budget) also keeps a row in
 * `FleetMissionNotice` so that it can be closed once its need is gone. The payload of the event does not change.
 */
@Injectable()
export class MissionNotices {
  constructor(private readonly outbox: OutboxService, private readonly tracker: MissionNoticeTracker) {}

  async record(mission: MissionRecord, notice: MissionNotice, itemIds: readonly string[] = []): Promise<void> {
    const noticeId = notice.kind === 'budget' ? `${mission.id}:budget:${mission.costCapUsd}` : randomUUID();
    if (trackedKind(notice.kind)) {
      await this.tracker.open({
        id: noticeId,
        missionId: mission.id,
        kind: notice.kind,
        itemIds: notice.kind === 'items' ? [...itemIds] : [],
      });
    }
    const payload: FleetMissionNoticePayload = {
      noticeId, missionId: mission.id, projectId: mission.projectId, mission: mission.name,
      approvalRequestId: mission.approvalRequestId, creatorType: mission.createdByType, creatorId: mission.createdById,
      notice,
    };
    await this.outbox.record({
      type: FLEET_MISSION_NOTICE,
      payload,
      metadata: { projectId: mission.projectId, eventId: noticeId },
    });
  }
}
