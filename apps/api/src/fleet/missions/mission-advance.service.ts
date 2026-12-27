import { Inject, Injectable } from '@nestjs/common';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { PermissionService } from '../../permissions/permission.service';
import { FleetActivityService } from '../activity/fleet-activity.service';
import {
  DuplicatePhaseJobError, FLEET_JOB_REPOSITORY, type FleetJobRecord, type IFleetJobRepository,
} from '../jobs/domain/fleet-job.domain';
import { FleetJobsService } from '../jobs/fleet-jobs.service';
import { isTerminal } from '../jobs/job-state';
import { SYSTEM_ACTOR } from '../jobs/job-transitions.service';
import {
  MISSION_REPOSITORY, type IMissionRepository, type MissionRecord, type MissionState, type MissionStop,
  type OrphanedMissionJob, type PhaseRecord,
} from './domain/mission.domain';
import { nextStep } from './mission-rules';
import { phaseEnding } from './phase-ending';
import { agentLine } from './phase-report';
import { answerBlock, composePhaseTask } from './phase-task';

/** A claimed phase without a job this long was left behind by its pass. */
const CLAIM_LOST_AFTER_MS = 60_000;
const START_KEY = 'fleet.mission.start';
const DETAIL_MAX_CHARS = 2_000;
const CREATOR_LOST: MissionStop = { reason: 'engine_failed', detail: 'mission creator lost access' };

/** `waiting`: a phase is claimed and may still be dispatched by the pass that claimed it. */
export type AdvanceOutcome = 'done' | 'waiting';

/**
 * Turns finished phase jobs into finished phases and starts the next one. Every decision that writes holds the
 * mission's row lock; no lock is held during a dispatch.
 */
@Injectable()
export class MissionAdvanceService {
  constructor(
    @Inject(MISSION_REPOSITORY) private readonly missions: IMissionRepository,
    @Inject(FLEET_JOB_REPOSITORY) private readonly jobRows: Pick<IFleetJobRepository, 'findById'>,
    private readonly jobs: FleetJobsService,
    private readonly permissions: PermissionService,
    private readonly audit: AuditRecorder,
    private readonly activity: FleetActivityService,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
  ) {}

  async advance(missionId: string, now: Date): Promise<AdvanceOutcome> {
    const open = (await this.missions.phases(missionId)).at(-1);
    if (open && open.outcome === null) {
      const jobId = open.jobId ?? await this.missions.phaseJobId(open.id);
      if (jobId === null) return this.recoverClaim(missionId, open, now);
      if (open.jobId === null) await this.record(missionId, open.id, jobId, now);
      const job = await this.jobRows.findById(jobId);
      if (!job || !isTerminal(job.state)) return 'done';
      await this.settle(missionId, open.id, job);
    }
    const claimed = await this.claimNext(missionId);
    if (claimed) await this.dispatch(claimed.mission, claimed.phase, now);
    return 'done';
  }

  async stopFailedMission(missionId: string, detail: string, now: Date): Promise<boolean> {
    const stopped = await this.txManager.run(async () => {
      const mission = await this.missions.lockById(missionId);
      if (!mission || (mission.state !== 'RUNNING' && mission.state !== 'PAUSED')) return null;
      await this.end(mission, 'STOPPED', { reason: 'engine_failed', detail: agentLine(detail, DETAIL_MAX_CHARS) || 'internal error' });
      return this.jobs.cancelForMissionStop(missionId, SYSTEM_ACTOR, now);
    });
    if (stopped) this.jobs.publishCancellation(stopped);
    return stopped !== null;
  }

  /** A pending mission whose request closed without approval frees its repository. */
  async stopUnapproved(missionId: string): Promise<void> {
    await this.txManager.run(async () => {
      const mission = await this.missions.lockById(missionId);
      if (!mission || mission.state !== 'PENDING' || !(await this.missions.askClosedWithoutApproval(missionId))) return;
      await this.end(mission, 'STOPPED', { reason: 'approval_rejected' });
    });
  }

  /** Ends a live job whose mission has stopped, and links it to its phase so that its end is still judged. */
  async cancelOrphanedJob(job: OrphanedMissionJob, now: Date): Promise<void> {
    const cancellation = await this.txManager.run(async () => {
      if ((await this.missions.lockById(job.missionId))?.state !== 'STOPPED') return null;
      const phase = (await this.missions.phases(job.missionId)).find((candidate) => candidate.id === job.missionPhaseId);
      if (phase && phase.jobId === null) await this.missions.setPhaseJob(phase.id, job.id);
      const result = await this.jobs.cancelForMissionStop(job.missionId, SYSTEM_ACTOR, now);
      await this.audit.record({
        key: 'system.mission.advance', resourceType: 'fleet-job', resourceId: job.id, projectId: job.projectId,
        summary: `cancelled a job left by stopped mission ${job.missionId}`,
      });
      return result;
    });
    if (cancellation) this.jobs.publishCancellation(cancellation);
  }

  /** A claim whose pass died: dispatched again once it is old enough, unless the mission no longer runs. */
  private async recoverClaim(missionId: string, phase: PhaseRecord, now: Date): Promise<AdvanceOutcome> {
    if (!(await this.missions.phaseClaimedBefore(phase.id, new Date(now.getTime() - CLAIM_LOST_AFTER_MS)))) return 'waiting';
    const mission = await this.txManager.run(async () => {
      const current = await this.missions.lockById(missionId);
      if (!current || current.state !== 'RUNNING') return null;
      if (await this.creatorMayStart(current)) return current;
      await this.end(current, 'STOPPED', CREATOR_LOST);
      return null;
    });
    if (mission) await this.dispatch(mission, phase, now);
    return 'done';
  }

  /** The next step under the mission's lock: an end of the mission is written here, a phase is claimed here. */
  private claimNext(missionId: string): Promise<{ mission: MissionRecord; phase: PhaseRecord } | null> {
    return this.txManager.run(async () => {
      const mission = await this.missions.lockById(missionId);
      if (!mission || mission.state !== 'RUNNING') return null;
      const phases = await this.missions.phases(missionId);
      const openQuestions = (await this.missions.items(missionId))
        .filter((item) => item.kind === 'question' && item.answer === null).length;
      const step = nextStep(mission, phases, openQuestions);
      if (step.do === 'wait') return null;
      if (step.do !== 'phase') {
        await this.end(mission, step.do === 'complete' ? 'COMPLETED' : 'STOPPED',
          { reason: step.do === 'complete' ? 'plan_complete' : step.reason });
        return null;
      }
      if (!(await this.creatorMayStart(mission))) {
        await this.end(mission, 'STOPPED', CREATOR_LOST);
        return null;
      }
      const phase = await this.missions.claimPhase(missionId, step.number, step.attempt);
      if (!phase) return null;
      await this.note(mission, `phase ${phase.number} attempt ${phase.attempt} claimed`, 'mission.phase_claimed', {
        phase: phase.number, attempt: phase.attempt,
      });
      return { mission, phase };
    });
  }

  private async dispatch(mission: MissionRecord, phase: PhaseRecord, now: Date): Promise<void> {
    const task = await this.taskFor(mission, phase);
    const remaining = Number((Number(mission.costCapUsd) - Number(mission.spentUsd)).toFixed(4));
    let jobId: string;
    try {
      const result = await this.jobs.dispatch(mission.createdById, mission.projectId, {
        repoId: mission.repoId, command: 'PHASE', feature: `mission-${mission.name}`, maxCostUsd: remaining,
      }, {
        auditKey: 'system.mission.advance',
        phase: {
          missionId: mission.id, phaseId: phase.id,
          input: {
            branch: mission.branch, missionName: mission.name, number: phase.number, task, model: mission.model,
            timeoutSec: mission.phaseTimeoutSec, protectedPaths: [...mission.protectedPaths],
          },
        },
      });
      jobId = result.job.id;
    } catch (error) {
      if (!(error instanceof DuplicatePhaseJobError)) throw error;
      const existing = await this.missions.phaseJobId(phase.id);
      if (existing === null) throw error;
      jobId = existing;
    }
    await this.record(mission.id, phase.id, jobId, now);
  }

  private async taskFor(mission: MissionRecord, phase: PhaseRecord): Promise<string> {
    const previous = (await this.missions.phases(mission.id))
      .filter((candidate) => candidate.outcome !== null && candidate.outcome !== 'failed').at(-1) ?? null;
    const judged = previous?.jobId ? (await this.jobRows.findById(previous.jobId))?.phaseResult ?? null : null;
    const answers = (await this.missions.undeliveredAnswers(mission.id))
      .map((item) => ({ question: item.text, answer: item.answer ?? '' }));
    return composePhaseTask({
      name: mission.name, number: phase.number, planPath: mission.planPath, previous,
      previousGates: judged?.gates ?? [], previousViolations: judged?.violations ?? [],
      answers, protectedPaths: mission.protectedPaths,
    }).task;
  }

  /**
   * Stores the job of a phase. The mission is read again: a stop that landed during the dispatch did not see this job,
   * so it is cancelled here. A pause lets it run.
   */
  private async record(missionId: string, phaseId: string, jobId: string, now: Date): Promise<void> {
    const cancellation = await this.txManager.run(async () => {
      const mission = await this.missions.lockById(missionId);
      if (!mission) return null;
      await this.missions.setPhaseJob(phaseId, jobId);
      await this.audit.record({
        key: 'system.mission.advance', resourceType: 'mission', resourceId: missionId, projectId: mission.projectId,
        summary: `mission phase job ${jobId}`,
      });
      return mission.state === 'STOPPED' ? this.jobs.cancelForMissionStop(missionId, SYSTEM_ACTOR, now) : null;
    });
    if (cancellation) this.jobs.publishCancellation(cancellation);
  }

  /** Finishes a phase once, with its cost, items and delivered answers, in one transaction. */
  private async settle(missionId: string, phaseId: string, job: FleetJobRecord): Promise<void> {
    await this.txManager.run(async () => {
      const mission = await this.missions.lockById(missionId);
      const phase = (await this.missions.phases(missionId)).find((candidate) => candidate.id === phaseId);
      if (!mission || !phase || phase.outcome !== null) return;
      const { result, items, effect } = phaseEnding(phase, job);
      if (!(await this.missions.finishPhase(phase.id, result))) return;
      const cost = Number(job.costSpentUsd) + Number(job.costCarriedUsd);
      if (cost > 0) await this.missions.setSpent(missionId, (Number(mission.spentUsd) + cost).toFixed(4));
      if (items.length > 0) await this.missions.addItems(items);
      if (result.outcome !== 'failed') await this.markDelivered(missionId, phase.number, job.phaseInput?.task ?? '');
      await this.note(mission, `phase ${phase.number} ${result.outcome}`, 'mission.phase_finished', {
        phase: phase.number, attempt: phase.attempt, outcome: result.outcome, jobId: job.id,
      });
      if (effect?.kind === 'gates_unavailable' && (mission.state === 'RUNNING' || mission.state === 'PAUSED')) {
        await this.end(mission, 'STOPPED', { reason: 'gates_unavailable', detail: effect.detail });
      }
      if (effect?.kind === 'pause' && mission.state === 'RUNNING') await this.end(mission, 'PAUSED');
    });
  }

  /** An answer is delivered when the task of a phase that ran holds it. */
  private async markDelivered(missionId: string, number: number, task: string): Promise<void> {
    const delivered = (await this.missions.undeliveredAnswers(missionId))
      .filter((item) => task.includes(`${answerBlock({ question: item.text, answer: item.answer ?? '' })}\n`));
    if (delivered.length > 0) await this.missions.markDelivered(delivered.map((item) => item.id), number);
  }

  private async creatorMayStart(mission: MissionRecord): Promise<boolean> {
    const access = await this.missions.creatorAccess(mission);
    const keys = await this.permissions.effectiveKeys(
      { type: mission.createdByType, id: mission.createdById }, { projectId: mission.projectId },
    );
    return access.exists && !access.disabled && keys.has(START_KEY);
  }

  /** Moves a locked mission out of its state, with its audit and activity entries. */
  private async end(mission: MissionRecord, to: MissionState, stop?: MissionStop): Promise<void> {
    if (!(await this.missions.setState(mission.id, [mission.state], to, stop))) return;
    const verb = to.toLowerCase();
    await this.note(mission, `mission ${verb}`, `mission.${verb}`, { state: to, ...(stop ? { stopReason: stop.reason } : {}) });
  }

  private async note(mission: MissionRecord, summary: string, action: string, payload: Record<string, unknown>): Promise<void> {
    await this.audit.record({
      key: 'system.mission.advance', resourceType: 'mission', resourceId: mission.id, projectId: mission.projectId, summary,
    });
    await this.activity.record({
      actorType: 'SYSTEM', actorId: 'mission', action, entityType: 'mission', entityId: mission.id,
      projectId: mission.projectId, payload: { missionId: mission.id, ...payload },
    });
  }
}
