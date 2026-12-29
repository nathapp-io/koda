import { Inject, Injectable } from '@nestjs/common';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { bookkeeping } from '../../action-context/audit-coverage';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { Prisma } from '../../generated/prisma/client';
import type { MissionNotice } from '../../notifications/fleet/fleet-notification-events';
import { PermissionService } from '../../permissions/permission.service';
import { FleetActivityService } from '../activity/fleet-activity.service';
import { BudgetPausedException } from '../budgets/budget.exceptions';
import {
  DuplicatePhaseJobError, FLEET_JOB_REPOSITORY, type FleetJobRecord, type IFleetJobRepository,
} from '../jobs/domain/fleet-job.domain';
import { FleetJobsService } from '../jobs/fleet-jobs.service';
import { isTerminal } from '../jobs/job-state';
import { SYSTEM_ACTOR } from '../jobs/job-transitions.service';
import {
  MISSION_REPOSITORY, type CheckpointFinding, type CheckpointRecord, type IMissionRepository, type MissionItem, type MissionRecord,
  type MissionState, type MissionStop, type NewMissionItem, type OrphanedMissionJob, type PhaseRecord, type PhaseResult,
} from './domain/mission.domain';
import { nextStep } from './mission-rules';
import { budgetRefusal } from './budget-refusal';
import { MissionBranchService } from './mission-branch.service';
import { MissionCheckpointService } from './mission-checkpoint.service';
import { MissionNotices } from './mission-notices';
import { phaseEnding } from './phase-ending';
import { agentLine } from './phase-report';
import { composePhaseTask } from './phase-task';

/** A claimed phase without a job this long was left behind by its pass. */
const CLAIM_LOST_AFTER_MS = 60_000;
/** The right to propose the mission; the approver's right to start it was checked at the approval. */
const CREATOR_KEY = 'fleet.mission.create';
const DETAIL_MAX_CHARS = 2_000;
const CREATOR_LOST: MissionStop = { reason: 'creator_lost_access', detail: 'mission creator lost access' };
/** A claimed phase that no job will ever run. */
const NEVER_RAN: PhaseResult = {
  outcome: 'failed', status: null, summary: null, unverified: [], progressed: false, headSha: null,
};
/** The share of the cap at which a mission tells its people what it has spent. */
const BUDGET_WARN_SHARE = new Prisma.Decimal('0.8');
/** The texts of the items a phase stored are one line of the notice. */
const ITEMS_TEXT_MAX_CHARS = 500;

const capReached = (mission: MissionRecord): boolean => Number(mission.spentUsd) >= Number(mission.costCapUsd);

/**
 * Whether the spend just stored is the first at or above 80% of the cap and still below it. Compared as decimals: a
 * floating-point product misses the boundary (`2.4` of `3` is not `2.4000000000000004`).
 */
function reachedBudgetWarn(before: string, after: string, cap: string): boolean {
  const capUsd = new Prisma.Decimal(cap);
  const threshold = capUsd.times(BUDGET_WARN_SHARE);
  return new Prisma.Decimal(before).lt(threshold) && new Prisma.Decimal(after).gte(threshold)
    && new Prisma.Decimal(after).lt(capUsd);
}

/**
 * The notice of a state koda's own step gave the mission. A pause with no `stop` is a person's cancel of a phase job;
 * a pause, a resume or a stop a person asked for through a route writes the row itself and never comes here.
 */
function noticeOf(to: MissionState, stop?: MissionStop): MissionNotice | null {
  if (to === 'PAUSED') return stop ? { kind: 'paused', reason: stop.reason, detail: stop.detail ?? null } : null;
  if (to === 'STOPPED') return { kind: 'stopped', reason: stop?.reason ?? null, detail: stop?.detail ?? null };
  return to === 'COMPLETED' ? { kind: 'completed' } : null;
}

/** `waiting`: a phase is claimed and was tried less than a minute ago. */
export type AdvanceOutcome = 'done' | 'waiting';

/** What `claimNext` took under the mission's lock: a phase to dispatch, or a checkpoint to prepare. */
type Claimed =
  | { kind: 'phase'; mission: MissionRecord; phase: PhaseRecord }
  | { kind: 'checkpoint'; mission: MissionRecord; checkpoint: CheckpointRecord };

/**
 * Turns finished phase jobs into finished phases, starts the next one, and hands a checkpoint to
 * `MissionCheckpointService`. Every decision that writes holds the mission's row lock; no lock is held during a
 * dispatch or a forge call.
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
    private readonly checkpoints: MissionCheckpointService,
    private readonly notices: MissionNotices,
    private readonly branches: MissionBranchService,
  ) {}

  async advance(missionId: string, now: Date): Promise<AdvanceOutcome> {
    if (!(await this.txManager.run(() => this.lockRefreshed(missionId)))) return 'done';
    const phases = await this.missions.phases(missionId);
    const open = phases.at(-1);
    if (open && open.outcome === null) {
      const jobId = open.jobId ?? await this.missions.phaseJobId(open.id);
      if (jobId === null) return this.recoverClaim(missionId, open, now);
      if (open.jobId === null) await this.record(missionId, open.id, jobId, now);
      const job = await this.jobRows.findById(jobId);
      if (!job || !isTerminal(job.state)) return 'done';
      await this.settle(missionId, open.id, job);
    }
    // A checkpoint decides what happens next while it has no outcome: no step is chosen beside it.
    const openCheckpoint = (await this.missions.checkpoints(missionId)).at(-1);
    if (openCheckpoint && openCheckpoint.outcome === null) {
      const mission = await this.missions.findById(missionId);
      if (!mission || mission.state !== 'RUNNING') return 'done';
      return this.checkpoints.advance(mission, openCheckpoint, now);
    }
    // The branch is prepared once, before phase 1: a mission that was at work before the upgrade goes on as it is.
    const prepared = await this.prepareBranch(missionId, phases.length === 0, now);
    if (prepared !== null) return prepared;
    const claimed = await this.claimNext(missionId);
    if (!claimed) return 'done';
    if (claimed.kind === 'checkpoint') return this.checkpoints.advance(claimed.mission, claimed.checkpoint, now);
    await this.dispatch(claimed.mission, claimed.phase, now);
    return 'done';
  }

  /**
   * The mission's branch, made ready once before its first phase (spec: "The mission's branch"). The forge asks
   * outside any lock; what it answers is stored under the lock, and only while the mission is still RUNNING. A
   * branch somebody else made in the meantime stops the mission instead: its work would land on theirs. Answers the
   * outcome of this pass, or null when the pass goes on to claim the next step.
   */
  private async prepareBranch(missionId: string, firstPhase: boolean, now: Date): Promise<AdvanceOutcome | null> {
    if (!firstPhase) return null;
    const mission = await this.missions.findById(missionId);
    if (!mission) return 'done';
    if (mission.branchReadyAt !== null) return null;
    // A mission that is not RUNNING is neither prepared nor claimed here: a resume that commits after this read
    // must not let this pass claim phase 1 with its branch unprepared (spec: "Before phase 1").
    if (mission.state !== 'RUNNING') return 'done';
    if (!(await this.creatorMayRun(mission))) {
      await this.txManager.run(async () => {
        const current = await this.missions.lockById(missionId);
        if (current?.state === 'RUNNING') await this.end(current, 'STOPPED', CREATOR_LOST);
      });
      return 'done';
    }
    const outcome = await this.branches.prepare(mission);
    return this.txManager.run(async (): Promise<AdvanceOutcome | null> => {
      const current = await this.missions.lockById(missionId);
      if (!current || current.state !== 'RUNNING') return 'done';
      if (outcome.kind === 'taken') {
        await this.end(current, 'STOPPED', { reason: 'branch_exists' });
        return 'done';
      }
      // Another pass was faster or the mission left RUNNING: this pass writes nothing and claims nothing.
      if (!(await this.missions.markBranchReady(missionId, now))) return 'done';
      await this.audit.record({
        key: 'system.mission.advance', resourceType: 'mission', resourceId: missionId, projectId: current.projectId,
        summary: 'mission branch ready',
      });
      return null;
    });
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

  /**
   * A claim without a job: its pass died, or its dispatch failed. Once it is a minute old, a running mission tries it
   * again and a stopped one closes it.
   */
  private async recoverClaim(missionId: string, phase: PhaseRecord, now: Date): Promise<AdvanceOutcome> {
    const lostBefore = new Date(now.getTime() - CLAIM_LOST_AFTER_MS);
    if (!(await this.missions.phaseClaimedBefore(phase.id, lostBefore))) return 'waiting';
    const mission = await this.txManager.run(async () => {
      const current = await this.lockRefreshed(missionId);
      // Read again under the lock: another process may have taken this try.
      if (!current || !(await this.missions.phaseClaimedBefore(phase.id, lostBefore))) return null;
      if (await this.missions.phaseJobId(phase.id) !== null) return null;
      if (current.state === 'STOPPED') {
        await this.closeUnrun(current, phase);
        return null;
      }
      if (current.state !== 'RUNNING') return null;
      if (capReached(current)) {
        await this.end(current, 'PAUSED', { reason: 'budget' });
        return null;
      }
      if (!(await this.creatorMayRun(current))) {
        await this.end(current, 'STOPPED', CREATOR_LOST);
        return null;
      }
      await bookkeeping('fleet.mission-bookkeeping', () => this.missions.renewClaim(phase.id, now));
      return current;
    });
    if (mission) await this.dispatch(mission, phase, now);
    return 'done';
  }

  private async closeUnrun(mission: MissionRecord, phase: PhaseRecord): Promise<void> {
    if (!(await this.missions.finishPhase(phase.id, NEVER_RAN))) return;
    await this.note(mission, `phase ${phase.number} never ran`, 'mission.phase_finished', {
      phase: phase.number, attempt: phase.attempt, outcome: NEVER_RAN.outcome,
    });
  }

  /** The next step under the mission's lock: an end of the mission is written here, a phase is claimed here. */
  private claimNext(missionId: string): Promise<Claimed | null> {
    return this.txManager.run(async () => {
      const mission = await this.lockRefreshed(missionId);
      if (!mission || mission.state !== 'RUNNING') return null;
      const phases = await this.missions.phases(missionId);
      const checkpoints = await this.missions.checkpoints(missionId);
      const openQuestions = (await this.missions.items(missionId))
        .filter((item) => item.kind === 'question' && item.answer === null).length;
      const step = nextStep(mission, phases, openQuestions, checkpoints);
      if (step.do === 'wait') return null;
      // Phase 1 is claimed only with its branch ready: a pass that found the mission paused while it looked and a
      // resume that landed before this lock must not dispatch the first phase of an unprepared branch.
      if (step.do === 'phase' && phases.length === 0 && mission.branchReadyAt === null) return null;
      if (step.do !== 'phase' && step.do !== 'checkpoint') {
        if (step.do === 'complete') await this.end(mission, 'COMPLETED', { reason: 'plan_complete' });
        else await this.end(mission, step.do === 'pause' ? 'PAUSED' : 'STOPPED', { reason: step.reason });
        return null;
      }
      // A phase and a checkpoint both need the creator's right to propose the work that follows.
      if (!(await this.creatorMayRun(mission))) {
        await this.end(mission, 'STOPPED', CREATOR_LOST);
        return null;
      }
      if (step.do === 'checkpoint') {
        const checkpoint = await this.missions.claimCheckpoint(missionId, step.number, step.phaseNumber);
        if (!checkpoint) return null;
        await this.note(mission, `checkpoint ${checkpoint.number} claimed for phase ${checkpoint.phaseNumber}`,
          'mission.checkpoint_claimed', { checkpoint: checkpoint.number, phase: checkpoint.phaseNumber });
        return { kind: 'checkpoint', mission, checkpoint };
      }
      const phase = await this.missions.claimPhase(missionId, step.number, step.attempt);
      if (!phase) return null;
      await this.note(mission, `phase ${phase.number} attempt ${phase.attempt} claimed`, 'mission.phase_claimed', {
        phase: phase.number, attempt: phase.attempt,
      });
      return { kind: 'phase', mission, phase };
    });
  }

  private async dispatch(mission: MissionRecord, phase: PhaseRecord, now: Date): Promise<void> {
    const { task, itemIds } = await this.taskFor(mission, phase);
    const remaining = new Prisma.Decimal(mission.costCapUsd).minus(mission.spentUsd).toNumber();
    let jobId: string;
    try {
      const result = await this.jobs.dispatch(mission.createdById, mission.projectId, {
        repoId: mission.repoId, command: 'PHASE', feature: `mission-${mission.name}`, maxCostUsd: remaining,
      }, {
        auditKey: 'system.mission.advance',
        // In the job's own transaction, so the items recorded are those of the job that exists.
        fence: () => bookkeeping('fleet.mission-bookkeeping', () => this.missions.setGivenItems(phase.id, itemIds)),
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
      if (error instanceof BudgetPausedException) {
        await this.pauseForBudget(mission.id, error);
        return;
      }
      if (!(error instanceof DuplicatePhaseJobError)) throw error;
      const existing = await this.missions.phaseJobId(phase.id);
      if (existing === null) throw error;
      jobId = existing;
    }
    await this.record(mission.id, phase.id, jobId, now);
  }

  /** The claimed phase stays, and is dispatched after a resume. */
  private async pauseForBudget(missionId: string, error: BudgetPausedException): Promise<void> {
    await this.txManager.run(async () => {
      const mission = await this.missions.lockById(missionId);
      if (mission?.state === 'RUNNING') await this.end(mission, 'PAUSED', { reason: null, detail: budgetRefusal(error) });
    });
  }

  private async taskFor(mission: MissionRecord, phase: PhaseRecord): Promise<{ task: string; itemIds: string[] }> {
    const previous = (await this.missions.phases(mission.id))
      .filter((candidate) => candidate.outcome !== null && candidate.outcome !== 'failed').at(-1) ?? null;
    const judged = previous?.jobId ? (await this.jobRows.findById(previous.jobId))?.phaseResult ?? null : null;
    const answered = await this.missions.undeliveredAnswers(mission.id);
    const { task, omitted } = composePhaseTask({
      name: mission.name, number: phase.number, planPath: mission.planPath, previous,
      previousGates: judged?.gates ?? [], previousViolations: judged?.violations ?? [],
      answers: answered.map((item) => ({ question: item.text, answer: item.answer ?? '' })),
      protectedPaths: mission.protectedPaths, findings: await this.checkpointFindings(mission.id),
    });
    return { task, itemIds: answered.slice(omitted).map((item) => item.id) };
  }

  /**
   * The findings of the last settled checkpoint, while it ended `findings`: every phase up to the next checkpoint
   * gets them, and a `clean` one sends none.
   */
  private async checkpointFindings(missionId: string): Promise<readonly CheckpointFinding[]> {
    const last = (await this.missions.checkpoints(missionId))
      .filter((checkpoint) => checkpoint.outcome === 'clean' || checkpoint.outcome === 'findings')
      .at(-1) ?? null;
    return last?.outcome === 'findings' ? last.findings : [];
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

  /** Finishes a phase once, with its items and delivered answers, in one transaction. */
  private async settle(missionId: string, phaseId: string, job: FleetJobRecord): Promise<void> {
    await this.txManager.run(async () => {
      const mission = await this.lockRefreshed(missionId);
      const phase = (await this.missions.phases(missionId)).find((candidate) => candidate.id === phaseId);
      if (!mission || !phase || phase.outcome !== null) return;
      const { result, items, effect } = phaseEnding(phase, job);
      if (!(await this.missions.finishPhase(phase.id, result))) return;
      const stored = await this.addNewItems(missionId, items);
      // An answer is delivered when the work of a phase that was given it was pushed.
      const pushed = result.outcome === 'green' || result.outcome === 'red';
      if (pushed && phase.givenItemIds.length > 0) await this.missions.markDelivered(phase.givenItemIds, phase.number);
      await this.note(mission, `phase ${phase.number} ${result.outcome}`, 'mission.phase_finished', {
        phase: phase.number, attempt: phase.attempt, outcome: result.outcome, jobId: job.id,
      });
      const gatesDetail = effect?.kind === 'gates_unavailable' ? effect.detail : null;
      const live = mission.state === 'RUNNING' || mission.state === 'PAUSED';
      const stopsHere = gatesDetail !== null && live;
      // The items are asked before the state this pass gives the mission, so both notices of the pass are sent.
      if (stored.length > 0 && live && !stopsHere) {
        await this.notices.record(mission, {
          kind: 'items', count: stored.length,
          text: agentLine(stored.map((item) => item.text).join(' '), ITEMS_TEXT_MAX_CHARS),
        }, stored.map((item) => item.id));
      }
      if (stopsHere && gatesDetail !== null) {
        await this.end(mission, 'STOPPED', { reason: 'gates_unavailable', detail: gatesDetail });
      }
      if (effect?.kind === 'pause' && mission.state === 'RUNNING') await this.end(mission, 'PAUSED');
    });
  }

  /** A question that is already open, from an earlier attempt for one, is not asked twice. Answers the items it stored. */
  private async addNewItems(missionId: string, items: readonly NewMissionItem[]): Promise<MissionItem[]> {
    if (items.length === 0) return [];
    const open = new Set((await this.missions.items(missionId))
      .filter((item) => item.kind === 'question' && item.answer === null)
      .map((item) => item.text));
    const fresh = items.filter((item) => {
      if (item.kind !== 'question') return true;
      if (open.has(item.text)) return false;
      open.add(item.text);
      return true;
    });
    if (fresh.length === 0) return [];
    return this.missions.addItems(fresh);
  }

  /** The mission under its lock, its spend brought up to what its jobs have cost by now (a late ingest raises one). */
  private async lockRefreshed(missionId: string): Promise<MissionRecord | null> {
    const mission = await this.missions.lockById(missionId);
    if (!mission) return null;
    const spentUsd = await this.missions.sumCost(missionId);
    if (spentUsd === mission.spentUsd) return mission;
    await bookkeeping('fleet.mission-bookkeeping', () => this.missions.setSpent(missionId, spentUsd));
    const running = mission.state === 'RUNNING' || mission.state === 'PAUSED';
    if (running && reachedBudgetWarn(mission.spentUsd, spentUsd, mission.costCapUsd)) {
      // The outbox write is counted by the audit guard, so the entry of this step is written beside it.
      await this.notices.record(mission, { kind: 'budget', spentUsd, costCapUsd: mission.costCapUsd });
      await this.audit.record({
        key: 'system.mission.advance', resourceType: 'mission', resourceId: mission.id, projectId: mission.projectId,
        summary: 'mission reached 80% of its budget',
      });
    }
    return { ...mission, spentUsd };
  }

  private async creatorMayRun(mission: MissionRecord): Promise<boolean> {
    const access = await this.missions.creatorAccess(mission);
    const keys = await this.permissions.effectiveKeys(
      { type: mission.createdByType, id: mission.createdById }, { projectId: mission.projectId },
    );
    return access.exists && !access.disabled && keys.has(CREATOR_KEY);
  }

  /** Moves a locked mission out of its state, with its audit, activity and notice entries. */
  private async end(mission: MissionRecord, to: MissionState, stop?: MissionStop): Promise<void> {
    if (!(await this.missions.setState(mission.id, [mission.state], to, stop))) return;
    // An ended mission asks nothing more of anybody: its notices are closed before its own news is recorded
    // (missions-attention US-004). A pause clears nothing, so it closes nothing.
    if (to === 'STOPPED' || to === 'COMPLETED') await this.notices.closeOver(mission.id);
    const verb = to.toLowerCase();
    await this.note(mission, `mission ${verb}`, `mission.${verb}`, { state: to, ...(stop ? { stopReason: stop.reason } : {}) });
    const notice = noticeOf(to, stop);
    if (notice) await this.notices.record(mission, notice);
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
