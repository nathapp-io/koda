import { Inject, Injectable } from '@nestjs/common';
import { NotFoundAppException } from '@nathapp/nestjs-common';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { ApprovalAskService } from '../../approvals/approval-ask.service';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { FleetActivityService } from '../activity/fleet-activity.service';
import {
  MISSION_REPOSITORY, type IMissionRepository, type MissionChange, type MissionRecord,
} from './domain/mission.domain';
import type { MissionExtendInput } from './mission-extend.command';
import {
  floorPassed, planLimitChange, sameLimits, type ChangeLimitsInput, type MissionLimits,
} from './mission-limits';
import type { MissionActor } from './missions.service';

export interface MissionChangeResult { mission: MissionRecord; change: MissionChange }

/**
 * Asking for a change to the limits of a mission (missions-limits US-003).
 *
 * A lowering or a change of nothing that raises takes effect at once; a raise waits for a person's approval under
 * `fleet.mission.extend`. Both happen in one transaction under the mission's lock, so two changes are taken one after
 * the other and only one of two raises can wait.
 */
@Injectable()
export class MissionChangesService {
  constructor(
    @Inject(MISSION_REPOSITORY) private readonly missions: IMissionRepository,
    @Inject(ApprovalAskService) private readonly asks: Pick<ApprovalAskService, 'open' | 'close'>,
    private readonly audit: AuditRecorder,
    private readonly activity: FleetActivityService,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
  ) {}

  async propose(
    projectId: string, missionId: string, input: ChangeLimitsInput, actor: MissionActor, now = new Date(),
  ): Promise<MissionChangeResult> {
    return this.txManager.run(async () => {
      const mission = inProject(await this.missions.lockById(missionId), projectId);
      if (mission.state !== 'RUNNING' && mission.state !== 'PAUSED') {
        throw new ConflictAppException({ state: mission.state }, 'fleet.missions.state');
      }
      const change = planLimitChange(mission, input);
      const spentUsd = await this.readFloor(missionId, change.after, change.before);
      const waiting = await this.missions.openChange(missionId);
      if (waiting !== null && change.needsApproval) {
        if (sameLimits(waiting.before, change.before)) throw new ConflictAppException({}, 'fleet.missions.changeOpen');
        // The waiting change showed values the mission no longer has, so it can never apply.
        await this.missions.settleChange(waiting.id, 'terms_changed', now);
        await this.closeRequest(waiting, now);
      }

      const stored = await this.missions.createChange({
        missionId, before: change.before, after: change.after, askedByType: actor.type, askedById: actor.id,
      });

      if (change.needsApproval) {
        const accepted = await this.wait(stored, mission, spentUsd, projectId, actor, now);
        await this.recordSteer(mission, stored, actor, 'asked');
        return { mission, change: accepted };
      }

      await this.missions.settleChange(stored.id, 'applied', now);
      await this.missions.setLimits(missionId, change.after);
      if (waiting !== null) await this.supersede(waiting, now);
      const applied = inProject(await this.missions.findById(missionId), projectId);
      await this.recordSteer(mission, stored, actor, 'changed');
      return { mission: applied, change: { ...stored, outcome: 'applied', settledAt: now } };
    });
  }

  /** The spend and the last claimed phase the floor is compared with, or the refusal they make. */
  private async readFloor(missionId: string, after: MissionLimits, before: MissionLimits): Promise<string> {
    const [spentUsd, phases] = await Promise.all([this.missions.sumCost(missionId), this.missions.phases(missionId)]);
    const lastPhase = phases.reduce((highest, phase) => Math.max(highest, phase.number), 0);
    const floor = floorPassed(after, before, { spentUsd, lastPhase });
    if (floor === 'costCapUsd') throw new ConflictAppException({}, 'fleet.missions.capBelowSpent');
    if (floor === 'maxPhases') throw new ConflictAppException({}, 'fleet.missions.phasesBelowDone');
    return spentUsd;
  }

  /**
   * Opens the request a raise waits on. The mission keeps its values; a request that cannot be opened fails the
   * whole transaction, so no change is stored.
   */
  private async wait(
    change: MissionChange, mission: MissionRecord, spentUsd: string, projectId: string, actor: MissionActor, now: Date,
  ): Promise<MissionChange> {
    const repository = await this.repositoryOf(change.missionId);
    const outcome = await this.asks.open<MissionExtendInput>({
      key: 'fleet.mission.extend', projectId, component: 'mission-change',
      onBehalfOf: { type: actor.type, id: actor.id }, origin: 'system',
      input: extendInput(mission, change, repository, spentUsd), deadline: null,
    }, now);
    // `fleet.mission.extend` is critical, so no policy can lower it to "no approval".
    if (outcome.status === 'not-needed') throw new Error('fleet.mission.extend resolved to no approval');
    await this.missions.setChangeRequest(change.id, outcome.request.id);
    return { ...change, approvalRequestId: outcome.request.id };
  }

  /** `owner/name` of the mission's repository, as the list and detail answer it. */
  private async repositoryOf(missionId: string): Promise<string> {
    const overview = (await this.missions.overviews([missionId])).get(missionId);
    if (!overview) throw new NotFoundAppException({}, 'fleet.missions.notFound');
    return overview.repository;
  }

  /**
   * Settles a waiting change as superseded when its request was cancelled. A close that answers null found the
   * request held by an in-flight decision: its change is left alone, and that approval finds other terms.
   */
  private async supersede(waiting: MissionChange, now: Date): Promise<void> {
    if (await this.closeRequest(waiting, now)) await this.missions.settleChange(waiting.id, 'superseded', now);
  }

  /** Closes the waiting change's request; false when it is gone, decided, or held by an in-flight decision. */
  private async closeRequest(waiting: MissionChange, now: Date): Promise<boolean> {
    if (waiting.approvalRequestId === null) return false;
    const closed = await this.asks.close(waiting.approvalRequestId, { status: 'cancelled', reason: 'mission_limits_changed' }, now);
    return closed !== null;
  }

  private async recordSteer(
    mission: MissionRecord, change: MissionChange, actor: MissionActor, verb: 'changed' | 'asked',
  ): Promise<void> {
    await this.audit.record({
      key: 'fleet.mission.steer', resourceType: 'mission', resourceId: mission.id, projectId: mission.projectId,
      summary: `mission limits ${verb}`,
    });
    await this.activity.record({
      actorType: actor.type, actorId: actor.id, action: `mission.limits_${verb}`, entityType: 'mission',
      entityId: mission.id, projectId: mission.projectId, payload: { missionId: mission.id, changeId: change.id },
    });
  }
}

/** The input an approver reads: the mission and its repository by name, and the values before and after. */
function extendInput(
  mission: MissionRecord, change: MissionChange, repository: string, spentUsd: string,
): MissionExtendInput {
  return {
    missionId: mission.id, changeId: change.id, mission: mission.name, repository, spentUsd,
    before: change.before, after: change.after,
  };
}

function inProject(mission: MissionRecord | null, projectId: string): MissionRecord {
  if (!mission || mission.projectId !== projectId) throw new NotFoundAppException({}, 'fleet.missions.notFound');
  return mission;
}
