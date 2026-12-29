import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { OutboxService } from '@nathapp/nestjs-outbox';
import {
  FLEET_MISSION_NOTICE, type FleetMissionNoticePayload, type MissionNotice,
} from '../../notifications/fleet/fleet-notification-events';
import { MissionNoticeTracker, type TrackedNoticeKind } from '../../notifications/fleet/mission-notice-tracker.service';
import { MISSION_REPOSITORY, type IMissionRepository, type MissionRecord } from './domain/mission.domain';
import { FLEET_MISSION_CHECKPOINT, type MissionCheckpointPayload } from './mission-checkpoint-event';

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
 *
 * missions-attention US-004: `closeOver` closes the notices of a mission whose need the change has taken away.
 */
@Injectable()
export class MissionNotices {
  constructor(
    private readonly outbox: OutboxService,
    private readonly tracker: MissionNoticeTracker,
    @Inject(MISSION_REPOSITORY) private readonly missions: IMissionRepository,
  ) {}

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

  /**
   * missions-attention US-006: asks for the comment on the checkpoint's pull request. Runs in the transaction that
   * ends the checkpoint (it opens none of its own); the checkpoint's id names the event, so a redelivery reads the
   * same comment.
   */
  async checkpointEnded(mission: MissionRecord, checkpointId: string): Promise<void> {
    const payload: MissionCheckpointPayload = {
      checkpointId, missionId: mission.id, projectId: mission.projectId,
    };
    await this.outbox.record({
      type: FLEET_MISSION_CHECKPOINT,
      payload,
      metadata: { projectId: mission.projectId, eventId: checkpointId },
    });
  }

  /**
   * Closes the notices of the mission that what it now is no longer needs: an item answered, a mission resumed, a
   * mission ended. Runs in the transaction that changes the mission (it opens none of its own), after the change is
   * written and before the notice of that change is recorded. Reads no mission it cannot find: nothing to close.
   */
  async closeOver(missionId: string, now: Date = new Date()): Promise<void> {
    const mission = await this.missions.findById(missionId);
    if (!mission) return;
    const openItemIds = (await this.missions.items(missionId))
      .filter((item) => item.answer === null)
      .map((item) => item.id);
    await this.tracker.closeOver(missionId, { state: mission.state, openItemIds }, now);
  }
}
