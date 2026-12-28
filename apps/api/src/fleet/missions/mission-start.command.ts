import { Inject, Injectable } from '@nestjs/common';
import { currentContext } from '../../action-context/action-context';
import type { ApprovalCommand } from '../../approvals/approval-command.registry';
import type { ApprovalRequestRecord } from '../../approvals/domain/approval.domain';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { FleetActorType } from '../../common/enums';
import { FleetActivityService } from '../activity/fleet-activity.service';
import { MISSION_REPOSITORY, type IMissionRepository, type MissionRecord } from './domain/mission.domain';

/**
 * The input of a `fleet.mission.start` request: the mission and the terms an approver agrees to. The terms are part of
 * the request so that every client that shows a request shows them; no route changes one afterwards.
 */
export interface MissionStartInput {
  missionId: string;
  repository: string;
  branch: string;
  planPath: string;
  model: string;
  /** Null for a request opened before review models: the mission keeps slice 1's behaviour. */
  reviewModel: string | null;
  kodaMayMerge: boolean;
  costCapUsd: string;
  maxPhases: number;
  minutesPerPhase: number;
  protectedPaths: string[];
  gatesRunOnRunnerHostOutsideSandbox: true;
  onePhaseCanOvershootCostCap: true;
  /** That later edits of the plan change what is built, in every language: a request is read by anyone. */
  planNotice: PlanNotice;
}
export interface PlanNotice { en: string; zh: string }
export interface MissionStartResult { applied: boolean }

export function missionStartInput(
  mission: MissionRecord, repo: { owner: string; name: string }, planNotice: PlanNotice,
): MissionStartInput {
  return {
    missionId: mission.id,
    repository: `${repo.owner}/${repo.name}`,
    branch: mission.branch,
    planPath: mission.planPath,
    model: mission.model,
    reviewModel: mission.reviewModel,
    kodaMayMerge: mission.mergeAllowed,
    costCapUsd: mission.costCapUsd,
    maxPhases: mission.maxPhases,
    minutesPerPhase: mission.phaseTimeoutSec / 60,
    protectedPaths: [...mission.protectedPaths],
    gatesRunOnRunnerHostOutsideSandbox: true,
    onePhaseCanOvershootCostCap: true,
    planNotice,
  };
}

const TEXT_FIELDS = ['missionId', 'repository', 'branch', 'planPath', 'model', 'costCapUsd'] as const;
const NUMBER_FIELDS = ['maxPhases', 'minutesPerPhase'] as const;

@Injectable()
export class MissionStartCommand implements ApprovalCommand<MissionStartInput, MissionStartResult> {
  readonly key = 'fleet.mission.start';

  constructor(
    @Inject(MISSION_REPOSITORY) private readonly missions: Pick<IMissionRepository, 'findById' | 'lockById' | 'setState'>,
    private readonly audit: AuditRecorder,
    private readonly activity: FleetActivityService,
  ) {}

  parse(input: unknown): MissionStartInput {
    if (!isStartInput(input)) throw new Error('invalid fleet mission start input');
    const {
      missionId, repository, branch, planPath, model, reviewModel, kodaMayMerge, costCapUsd, maxPhases, minutesPerPhase,
      protectedPaths, planNotice,
    } = input;
    return {
      missionId, repository, branch, planPath, model, reviewModel: reviewModel ?? null,
      kodaMayMerge: kodaMayMerge ?? false, costCapUsd, maxPhases, minutesPerPhase,
      protectedPaths: [...protectedPaths],
      gatesRunOnRunnerHostOutsideSandbox: true,
      onePhaseCanOvershootCostCap: true,
      planNotice: { en: planNotice.en, zh: planNotice.zh },
    };
  }

  async details(request: ApprovalRequestRecord): Promise<Record<string, unknown> | null> {
    const input = this.parse(request.input);
    const mission = await this.missions.findById(input.missionId);
    if (!mission) return null;
    return { kind: 'mission', state: mission.state, ...input };
  }

  async execute(input: MissionStartInput): Promise<MissionStartResult> {
    const { requestId, approverId } = approvalFromContext();
    const mission = await this.currentPending(input.missionId, requestId);
    if (!mission || !(await this.missions.setState(mission.id, ['PENDING'], 'RUNNING'))) return { applied: false };
    await this.audit.record({
      key: this.key, resourceType: 'mission', resourceId: mission.id, projectId: mission.projectId, summary: 'mission approved',
    });
    await this.activity.record({
      actorType: FleetActorType.USER, actorId: approverId, action: 'mission.approved', entityType: 'mission',
      entityId: mission.id, projectId: mission.projectId, payload: { missionId: mission.id, state: 'RUNNING' },
    });
    return { applied: true };
  }

  toResult(result: MissionStartResult): MissionStartResult {
    return result;
  }

  async onReject(input: MissionStartInput): Promise<void> {
    const requestId = currentContext()?.approval.requestId;
    if (!requestId) return;
    const mission = await this.currentPending(input.missionId, requestId);
    if (!mission) return;
    if (!(await this.missions.setState(mission.id, ['PENDING'], 'STOPPED', { reason: 'approval_rejected' }))) return;
    await this.audit.record({
      key: this.key, resourceType: 'mission', resourceId: mission.id, projectId: mission.projectId, summary: 'mission rejected',
    });
    await this.activity.record({
      actorType: FleetActorType.USER, actorId: currentContext()?.actor.id ?? 'unknown', action: 'mission.stopped',
      entityType: 'mission', entityId: mission.id, projectId: mission.projectId,
      payload: { missionId: mission.id, state: 'STOPPED', stopReason: 'approval_rejected' },
    });
  }

  private async currentPending(missionId: string, requestId: string): Promise<MissionRecord | null> {
    const mission = await this.missions.lockById(missionId);
    return mission && mission.state === 'PENDING' && mission.approvalRequestId === requestId ? mission : null;
  }
}

function approvalFromContext(): { requestId: string; approverId: string } {
  const approval = currentContext()?.approval;
  if (!approval?.requestId || !approval.approverId) throw new Error('fleet mission approval requires request and approver ids');
  return { requestId: approval.requestId, approverId: approval.approverId };
}

function isStartInput(value: unknown): value is MissionStartInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const input = value as Record<string, unknown>;
  return TEXT_FIELDS.every((field) => typeof input[field] === 'string' && input[field] !== '')
    && NUMBER_FIELDS.every((field) => Number.isInteger(input[field]))
    && isReviewModel(input.reviewModel)
    && (input.kodaMayMerge === undefined || typeof input.kodaMayMerge === 'boolean')
    && Array.isArray(input.protectedPaths) && input.protectedPaths.every((path) => typeof path === 'string')
    && isPlanNotice(input.planNotice);
}

/** A request opened before review models has no field: that is a request without one. */
function isReviewModel(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || (typeof value === 'string' && value !== '');
}

function isPlanNotice(value: unknown): value is PlanNotice {
  if (typeof value !== 'object' || value === null) return false;
  const { en, zh } = value as Record<string, unknown>;
  return typeof en === 'string' && en !== '' && typeof zh === 'string' && zh !== '';
}
