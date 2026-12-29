import { Inject, Injectable } from '@nestjs/common';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { currentContext } from '../../action-context/action-context';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { FleetActorType } from '../../common/enums';
import { FleetActivityService } from '../activity/fleet-activity.service';
import { MISSION_REPOSITORY, type IMissionRepository } from './domain/mission.domain';
import type { ApprovalCommand } from '../../approvals/approval-command.registry';
import { floorPassed, sameLimits } from './mission-limits';
import type { MissionLimits } from './mission-limits';

/**
 * The input of a `fleet.mission.extend` request: the values the mission has and the ones it would get, with the
 * mission and its repository by name so that every client that shows a request shows what it changes.
 */
export interface MissionExtendInput {
  missionId: string; changeId: string; mission: string; repository: string; spentUsd: string;
  before: MissionLimits; after: MissionLimits;
}

const TEXT_FIELDS = ['missionId', 'changeId', 'mission', 'repository', 'spentUsd'] as const;
const LIMIT_FIELDS = ['costCapUsd', 'maxPhases', 'model', 'reviewModel'] as const;

/**
 * The command of `fleet.mission.extend`: the request a change to the limits of a mission waits on. `ApprovalAskService`
 * needs a registered command for the key before it opens a request, so the command is here; deciding the change comes
 * with US-004, which writes `execute`. Until then `execute` throws, so that no approval reads as executed while nothing
 * was applied.
 */
export interface MissionExtendResult { applied: boolean; outcome: import('./domain/mission.domain').SettledOutcome | null }

@Injectable()
export class MissionExtendCommand implements ApprovalCommand<MissionExtendInput, MissionExtendResult> {
  readonly key = 'fleet.mission.extend';

  constructor(
    @Inject(MISSION_REPOSITORY) private readonly missions: Pick<IMissionRepository, 'lockById' | 'sumCost' | 'phases' | 'settleChange' | 'setLimits'>,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    private readonly audit: AuditRecorder,
    private readonly activity: FleetActivityService,
  ) {}

  parse(input: unknown): MissionExtendInput {
    if (!isExtendInput(input)) throw new Error('invalid fleet mission extend input');
    const { missionId, changeId, mission, repository, spentUsd, before, after } = input;
    return { missionId, changeId, mission, repository, spentUsd, before: limitsOf(before), after: limitsOf(after) };
  }

  async execute(input: MissionExtendInput): Promise<MissionExtendResult> {
    const approval = currentContext()?.approval;
    if (!approval?.requestId || !approval.approverId) throw new Error('fleet mission approval requires request and approver ids');
    return this.txManager.run(async () => {
      const mission = await this.missions.lockById(input.missionId);
      if (!mission) return { applied: false, outcome: 'mission_ended' };

      let outcome: import('./domain/mission.domain').SettledOutcome | null = null;
      if (mission.state !== 'RUNNING' && mission.state !== 'PAUSED') outcome = 'mission_ended';
      else if (!sameLimits({
        costCapUsd: mission.costCapUsd, maxPhases: mission.maxPhases, model: mission.model, reviewModel: mission.reviewModel,
      }, input.before)) outcome = 'terms_changed';
      else {
        const [spentUsd, phases] = await Promise.all([this.missions.sumCost(mission.id), this.missions.phases(mission.id)]);
        const lastPhase = phases.reduce((highest, phase) => Math.max(highest, phase.number), 0);
        if (floorPassed(input.after, input.before, { spentUsd, lastPhase }) !== null) outcome = 'floor_passed';
        else outcome = 'applied';
      }
      const settled = await this.missions.settleChange(input.changeId, outcome, new Date(), approval.approverId);
      if (!settled) return { applied: false, outcome: null };
      if (outcome !== 'applied') return { applied: false, outcome };

      await this.missions.setLimits(mission.id, input.after);
      await this.audit.record({
        key: this.key, resourceType: 'mission', resourceId: mission.id, projectId: mission.projectId,
        summary: 'mission limits extended',
      });
      await this.activity.record({
        actorType: FleetActorType.USER, actorId: approval.approverId, action: 'mission.limits_changed',
        entityType: 'mission', entityId: mission.id, projectId: mission.projectId,
        payload: { missionId: mission.id, changeId: input.changeId },
      });
      return { applied: true, outcome };
    });
  }

  toResult(result: MissionExtendResult): MissionExtendResult { return result; }
}

function limitsOf(limits: MissionLimits): MissionLimits {
  return { costCapUsd: limits.costCapUsd, maxPhases: limits.maxPhases, model: limits.model, reviewModel: limits.reviewModel };
}

function isExtendInput(value: unknown): value is MissionExtendInput {
  if (!isRecord(value)) return false;
  return TEXT_FIELDS.every((field) => isNonEmptyString(value[field]))
    && isLimits(value.before) && isLimits(value.after);
}

/** The four values of a mission's limits: the review model is null for a mission that has none. */
function isLimits(value: unknown): value is MissionLimits {
  if (!isRecord(value)) return false;
  return LIMIT_FIELDS.every((field) => Object.hasOwn(value, field))
    && isNonEmptyString(value.costCapUsd) && Number.isInteger(value.maxPhases)
    && isNonEmptyString(value.model)
    && (value.reviewModel === null || isNonEmptyString(value.reviewModel));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}
