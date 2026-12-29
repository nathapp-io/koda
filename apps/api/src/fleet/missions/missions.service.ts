import { Inject, Injectable } from '@nestjs/common';
import { ForbiddenAppException, I18nWrapper, NotFoundAppException, type IPageOption } from '@nathapp/nestjs-common';
import { TRANSACTION_MANAGER, type IPageResult, type ITransactionManager } from '@nathapp/nestjs-data';
import { ApprovalAskService } from '../../approvals/approval-ask.service';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { FleetActivityService } from '../activity/fleet-activity.service';
import { FleetJobsService } from '../jobs/fleet-jobs.service';
import { FleetReposService } from '../repos/fleet-repos.service';
import {
  MISSION_REPOSITORY, type CheckpointRecord, type IMissionRepository, type MissionItem, type MissionOverview, type MissionRecord,
  type MissionState, type PhaseRecord,
} from './domain/mission.domain';
import { checkAnswer, normalizeMissionInput, type NormalizedMissionInput, type StartMissionInput } from './mission-input';
import { MissionPlanReader } from './mission-plan.reader';
import { missionStartInput, type PlanNotice } from './mission-start.command';

/** Who acts: the principal a start request is opened on behalf of, or who steers. */
export interface MissionActor { type: 'USER' | 'AGENT'; id: string }

export interface CreatedMission { mission: MissionRecord; approvalRequestId: string }

export interface MissionDetail {
  mission: MissionRecord; phases: PhaseRecord[]; items: MissionItem[]; checkpoints: CheckpointRecord[]; overview: MissionOverview;
}
export interface MissionListItem { mission: MissionRecord; overview: MissionOverview }
export interface MissionPage { total: number; current: number; size: number; hasNext: boolean; hasPrev: boolean; records: MissionListItem[] }

type ProjectRepo = NonNullable<Awaited<ReturnType<FleetReposService['findReviewRepo']>>>;

@Injectable()
export class MissionsService {
  constructor(
    @Inject(MISSION_REPOSITORY) private readonly missions: IMissionRepository,
    private readonly repos: FleetReposService,
    private readonly plans: MissionPlanReader,
    private readonly asks: ApprovalAskService,
    private readonly audit: AuditRecorder,
    private readonly activity: FleetActivityService,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    private readonly jobs: FleetJobsService,
    private readonly i18n: I18nWrapper,
  ) {}

  async list(projectId: string, page: IPageOption): Promise<MissionPage> {
    const result = await this.missions.list(projectId, page);
    const overviews = await this.missions.overviews(result.records.map(({ id }) => id));
    const records = result.records.map((mission) => {
      const overview = overviews.get(mission.id);
      if (!overview) throw new Error(`Mission overview missing for ${mission.id}`);
      return { mission, overview };
    });
    return { ...result, records };
  }

  async planFiles(projectId: string, repoId: string): Promise<{ ref: string; files: string[]; truncated: boolean }> {
    const repo = githubRepoOf(await this.repos.findReviewRepo(repoId), projectId);
    const files = await this.plans.list(repo);
    return { ref: repo.defaultBranch, ...files };
  }

  async get(projectId: string, id: string): Promise<MissionRecord> {
    return inProject(await this.missions.findById(id), projectId);
  }

  async detail(projectId: string, id: string): Promise<MissionDetail> {
    const mission = await this.get(projectId, id);
    const [phases, items, checkpoints] = await Promise.all([
      this.missions.phases(id), this.missions.items(id), this.missions.checkpoints(id),
    ]);
    const overview = (await this.missions.overviews([id])).get(id);
    if (!overview) throw new NotFoundAppException({}, 'fleet.missions.notFound');
    return { mission, phases, items, checkpoints, overview };
  }

  async create(projectId: string, input: StartMissionInput, creator: MissionActor, now = new Date()): Promise<CreatedMission> {
    const insert = await this.prepareCreate(projectId, input, creator, now);
    return insert();
  }

  /**
   * Everything that reads the forge, then the insert as a callback. The mission and its approval request are written in
   * one transaction, so a failing ask leaves no mission.
   */
  async prepareCreate(
    projectId: string, input: StartMissionInput, creator: MissionActor, now = new Date(),
  ): Promise<() => Promise<CreatedMission>> {
    const terms = normalizeMissionInput(input);
    const repo = githubRepoOf(await this.repos.findReviewRepo(terms.repoId), projectId);
    await this.plans.assertOnDefaultBranch(repo, terms.planPath);
    return () => this.txManager.run(() => this.insert(projectId, terms, repo.defaultBranch, creator, now));
  }

  pause(projectId: string, id: string, actor: MissionActor): Promise<MissionRecord> {
    return this.move(projectId, id, actor, ['RUNNING'], 'PAUSED', 'paused');
  }

  resume(projectId: string, id: string, actor: MissionActor): Promise<MissionRecord> {
    return this.move(projectId, id, actor, ['PAUSED'], 'RUNNING', 'resumed');
  }

  async stop(projectId: string, id: string, actor: MissionActor, now = new Date()): Promise<MissionRecord> {
    const { mission, cancellation } = await this.txManager.run(async () => {
      const current = await this.lockedIn(projectId, id, ['PENDING', 'RUNNING', 'PAUSED']);
      await this.missions.setState(id, [current.state], 'STOPPED', { reason: 'stopped_by_person' });
      const cancellation = await this.jobs.cancelForMissionStop(id, actor, now);
      // A decision may hold the ask: the start command then finds the mission stopped and does nothing.
      if (current.approvalRequestId !== null) {
        await this.asks.close(current.approvalRequestId, { status: 'cancelled', reason: 'mission_stopped' }, now);
      }
      await this.recordSteer(current, actor, 'stopped', { stopReason: 'stopped_by_person' });
      return { mission: inProject(await this.missions.findById(id), projectId), cancellation };
    });
    this.jobs.publishCancellation(cancellation);
    return mission;
  }

  async answer(projectId: string, id: string, itemId: string, answer: string, actor: MissionActor): Promise<MissionItem> {
    if (actor.type !== 'USER') throw new ForbiddenAppException({}, 'fleet.missions.answerHumanOnly');
    const text = checkAnswer(answer);
    return this.txManager.run(async () => {
      // A stopped or completed mission runs no phase, so an answer would never be read.
      const mission = await this.lockedIn(projectId, id, ['PENDING', 'RUNNING', 'PAUSED']);
      const item = (await this.missions.items(id)).find((candidate) => candidate.id === itemId);
      if (!item) throw new NotFoundAppException({}, 'fleet.missions.itemNotFound');
      if (!(await this.missions.answerItem(id, itemId, { answer: text, answeredById: actor.id }))) {
        throw new ConflictAppException({}, 'fleet.missions.answered');
      }
      await this.audit.record({
        key: 'fleet.mission.answer', resourceType: 'mission', resourceId: mission.id, projectId, summary: 'mission item answered',
      });
      await this.activity.record({
        actorType: actor.type, actorId: actor.id, action: 'mission.answered', entityType: 'mission',
        entityId: mission.id, projectId, payload: { missionId: mission.id, itemId },
      });
      return { ...item, answer: text, answeredById: actor.id };
    });
  }

  /** Inside the caller's transaction. */
  private async insert(
    projectId: string, terms: NormalizedMissionInput, defaultBranch: string, creator: MissionActor, now: Date,
  ): Promise<CreatedMission> {
    // The repository is read again under its lock: the forge was asked before this transaction opened.
    const repo = githubRepoOf(await this.repos.lockById(terms.repoId), projectId);
    if (repo.defaultBranch !== defaultBranch) {
      throw new ConflictAppException({}, 'fleet.missions.defaultBranchChanged');
    }
    const created = await this.missions.create({
      ...terms, mergeAllowed: repo.missionMerge, projectId, createdByType: creator.type, createdById: creator.id,
    });
    const outcome = await this.asks.open({
      key: 'fleet.mission.start', projectId, component: 'mission',
      onBehalfOf: { type: creator.type, id: creator.id }, origin: 'system',
      input: missionStartInput(created, repo, this.planNotice()), deadline: null,
    }, now);
    // `fleet.mission.start` is critical, so no policy can lower it to "no approval".
    if (outcome.status === 'not-needed') throw new Error('fleet.mission.start resolved to no approval');
    const mission = await this.missions.setApprovalRequestId(created.id, outcome.request.id);
    await this.audit.record({
      key: 'fleet.mission.create', resourceType: 'mission', resourceId: mission.id, projectId, summary: `mission ${mission.name} create`,
    });
    await this.activity.record({
      actorType: creator.type, actorId: creator.id, action: 'mission.created', entityType: 'mission',
      entityId: mission.id, projectId, payload: { missionId: mission.id, state: mission.state },
    });
    return { mission, approvalRequestId: outcome.request.id };
  }

  private planNotice(): PlanNotice {
    const inLanguage = (lang: string): string => this.i18n.translate('fleet.missions.planReadEveryPhase', { lang }) as string;
    return { en: inLanguage('en'), zh: inLanguage('zh') };
  }

  private move(
    projectId: string, id: string, actor: MissionActor, from: MissionState[], to: MissionState, verb: 'paused' | 'resumed',
  ): Promise<MissionRecord> {
    return this.txManager.run(async () => {
      const current = await this.lockedIn(projectId, id, from);
      await this.missions.setState(id, from, to);
      await this.recordSteer(current, actor, verb, {});
      return inProject(await this.missions.findById(id), projectId);
    });
  }

  /** The mission under its lock, when it is of the project and in one of `states`. */
  private async lockedIn(projectId: string, id: string, states: readonly MissionState[]): Promise<MissionRecord> {
    const mission = inProject(await this.missions.lockById(id), projectId);
    if (!states.includes(mission.state)) throw new ConflictAppException({ state: mission.state }, 'fleet.missions.state');
    return mission;
  }

  private async recordSteer(
    mission: MissionRecord, actor: MissionActor, verb: 'paused' | 'resumed' | 'stopped', extra: Record<string, unknown>,
  ): Promise<void> {
    await this.audit.record({
      key: 'fleet.mission.steer', resourceType: 'mission', resourceId: mission.id, projectId: mission.projectId,
      summary: `mission ${verb}`,
    });
    await this.activity.record({
      actorType: actor.type, actorId: actor.id, action: `mission.${verb}`, entityType: 'mission',
      entityId: mission.id, projectId: mission.projectId, payload: { missionId: mission.id, ...extra },
    });
  }
}

function inProject(mission: MissionRecord | null, projectId: string): MissionRecord {
  if (!mission || mission.projectId !== projectId) throw new NotFoundAppException({}, 'fleet.missions.notFound');
  return mission;
}

/** Missions are GitHub only for now: a GitLab write credential cannot be narrowed to the mission's push. */
function githubRepoOf<T extends Pick<ProjectRepo, 'projectId' | 'provider'>>(repo: T | null, projectId: string): T {
  if (!repo || repo.projectId !== projectId) throw new NotFoundAppException({}, 'fleet.missions.repoNotFound');
  if (repo.provider !== 'github') throw new ConflictAppException({}, 'fleet.missions.githubOnly');
  return repo;
}
