import { FleetPrRulingsService } from '../rulings/fleet-pr-rulings.service';
import { ReviewDecisionsService } from '../../memory/review-decisions.service';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ForbiddenAppException, NotFoundAppException, ValidationAppException } from '@nathapp/nestjs-common';
import type { IPageOption } from '@nathapp/nestjs-common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import type { IPageResult } from '@nathapp/nestjs-data';
import type { HandoffRecordFile } from '@nathapp/fleet-protocol';
import { AuditRecorder, type AuditRecordInput } from '../../audit/audit-recorder.service';
import { remapPage } from '../../common/dto/koda-page.query';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { FleetCommandType, FleetJobKind, FleetJobState } from '../../common/enums';
import { FleetActivityService } from '../activity/fleet-activity.service';
import { addUsd } from '../budgets/money';
import { BudgetGate } from '../budgets/budget-gate';
import { budgetReason, jobGateKeys } from '../budgets/budget-rules';
import { normalizeDispatch, type DispatchInput } from './dispatch-input';
import type { PhaseAssign } from '../common/phase-jobs';
import { actorTypeFor } from '../../action-context/action-context';
import { responsibleUserOf } from '../common/responsible-user';
import { isConfigKind } from '../common/config-jobs';
import { CONFIG_EDIT_REPOSITORY, type IConfigEditRepository } from '../repo-config/domain/config-edit.domain';
import type { FleetJobConfigEditDto } from '../repo-config/dto/config-edit.dto';
import { FleetDispatchException } from './fleet-dispatch.exception';
import { FleetJobLivePublisher } from './fleet-job-live.publisher';
import type { LiveFleetJobEvent } from '../../live/live-event';
import { isThreadKind } from '../common/thread-jobs';
import type { FlowStep } from '../flows/flow-steps';
import { canTransition, isTerminal } from './job-state';
import { OPERATOR_STOPPED_REASON } from './cancel-reasons';
import { JobTransitionsService, SYSTEM_ACTOR, type TransitionActorRef } from './job-transitions.service';
import { RunnerNotifier } from './runner-notifier';
import { lacksBuiltinExplore, PERMANENT_MISFITS, toPlacementJob } from './placement-rules';
import { PlacementService } from './placement.service';
import { DuplicateActiveJobError, DuplicatePhaseJobError, DuplicateMissionReviewError, FLEET_JOB_REPOSITORY, FleetJobFilters, FleetJobRecord, IFleetJobRepository } from './domain/fleet-job.domain';
import { FleetApprovalAskStore } from '../approvals/fleet-approval-ask.store';
import { DispatchFleetJobDto } from './dto/dispatch-fleet-job.dto';
import { DispatchResultDto, FleetJobDto } from './dto/fleet-job.dto';
import { FleetJobEventDto } from './dto/fleet-job-event.dto';
import { FleetJobTicketDto } from '../tickets/dto/ticket-fleet-job.dto';
import { FleetTicketsService, TicketActor } from '../tickets/fleet-tickets.service';
import { FleetJobTicketEffects } from '../tickets/fleet-job-ticket.effects';
import { jobFeatureFor } from '../common/readable-thread';
import { PrismaFleetJobLabelsRepository } from './prisma-fleet-job-labels.repository';

/** What a budget stop did to its jobs (plan D157). Publish `live` and notify `wake` after the transaction commits. */
export interface BudgetCancelResult {
  /** Ended on the server: QUEUED, or ASSIGNED whose ASSIGN was never acked. */
  cancelled: string[];
  /** cancelRequestedAt + one CANCEL; the runner reports CANCELLED and keeps the budget reason (plan D156). */
  requested: string[];
  live: LiveFleetJobEvent[];
  wake: string[];
}

/** US-001: how many of a soft-deleted project's unstarted jobs one quiesce pass ends. */
export const PROJECT_QUIESCE_LIMIT = 500;

/**
 * attention-resolved-failures US-005: the states whose failure a person may dismiss. A job that ended
 * anywhere else (still active, COMPLETED or CANCELLED) has no failure to dismiss.
 */
const DISMISSIBLE_FAILURE_STATES: readonly FleetJobState[] = [
  FleetJobState.FAILED, FleetJobState.ESCALATED, FleetJobState.CRASHED,
];

/** US-001: the `cancelReason` (and `stateReason`) of a job a project delete ended. */
export const PROJECT_DELETED_REASON = 'project_deleted';
export const RUNNER_DISABLED_REASON = 'runner_disabled';
/** US-003: the cancelReason (and stateReason) of a step job a stopped flow asked to end. */
export const FLOW_STOPPED_REASON = 'flow stopped';
/** Missions: the cancelReason (and stateReason) of a phase job a stopped mission asked to end. */
export const MISSION_STOPPED_REASON = 'mission stopped';
// Operator actions US-004: the reason lives in its leaf module, so the outcomes recorder can read it without
// importing this service (jobs -> job-transitions -> job-outcome -> jobs would be a file-level cycle); it is
// re-exported here beside the other reasons.
export { OPERATOR_STOPPED_REASON };

/** What a project-delete quiesce did: the ids it ended, and the live events to publish after the commit. */
export interface ProjectQuiesceResult {
  cancelled: string[];
  live: LiveFleetJobEvent[];
}

/** A job requeued in a transaction that may not have committed yet, with the event to publish once it has. */
/** `actor` is who asked for the new attempt, which may be somebody else than the job's first requester. */
export interface RequeuedJob { job: FleetJobRecord; live: LiveFleetJobEvent; actor: { type: 'USER' | 'AGENT'; id: string } }

/**
 * Operator actions US-004: the one job the operator may stop. Everything else has an owner with rules of its
 * own, so it is left alone:
 * - only a `RUNNING` job of a `RUN` command beats, and only a beating command can be judged silent (US-001);
 * - a job of a flow or a mission, and a mission review, end on their owner's stop;
 * - a job whose cancel was already requested needs no second request;
 * - silence is the last heartbeat, or the start when the job never beat, before `silentBefore`.
 */
function isSilentRunForOperator(job: FleetJobRecord, silentBefore: Date): boolean {
  if (job.state !== FleetJobState.RUNNING || job.command !== FleetJobKind.RUN) return false;
  if (job.flowId || job.missionId || job.missionReviewKey) return false;
  if (job.cancelRequestedAt) return false;
  const silentSince = job.lastHeartbeatAt ?? job.startedAt;
  return silentSince !== null && silentSince < silentBefore;
}

@Injectable()
export class FleetJobsService {
  private readonly logger = new Logger(FleetJobsService.name);

  constructor(
    @Inject(FLEET_JOB_REPOSITORY) private readonly repo: IFleetJobRepository,
    private readonly placement: PlacementService,
    private readonly activity: FleetActivityService,
    private readonly live: FleetJobLivePublisher,
    private readonly transitions: JobTransitionsService,
    private readonly notifier: RunnerNotifier,
    private readonly budgets: BudgetGate,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    private readonly approvals: FleetApprovalAskStore,
    private readonly fleetTickets: FleetTicketsService,
    private readonly ticketEffects: FleetJobTicketEffects,
    @Inject(CONFIG_EDIT_REPOSITORY) private readonly configEdits: Pick<IConfigEditRepository, 'findByJobId'>,
    private readonly audit: AuditRecorder,
    private readonly reviewDecisions: ReviewDecisionsService,
    private readonly prRulings: FleetPrRulingsService,
    @Optional() private readonly labels?: PrismaFleetJobLabelsRepository,
  ) {}

  /** Spec §5.1: validate, insert QUEUED (409 on an active duplicate), record, place. */
  async dispatch(actorId: string, projectId: string, dto: DispatchInput, opts: { phase?: { missionId: string; phaseId: string; input: PhaseAssign }; missionReview?: { missionId: string; key: string }; scheduleId?: string; ticketActor?: TicketActor; threadId?: string; originThreadId?: string; flowId?: string; flowStep?: FlowStep; flowFeatureId?: string; handoff?: HandoffRecordFile[]; auditKey?: 'fleet.job.dispatch' | 'thread.plan' | 'thread.run' | 'system.schedule.dispatch' | 'system.pr-review.dispatch' | 'system.pr-fix.follow-up' | 'system.flow.advance' | 'system.thread-pr-review.dispatch' | 'system.pr-command.dispatch' | 'system.mission.advance'; fence?: (jobId: string) => Promise<void> } = {}): Promise<DispatchResultDto> {
    const repo = await this.repo.findRepo(dto.repoId);
    if (!repo || repo.projectId !== projectId) throw new NotFoundAppException({}, 'fleet.repos');
    const input = normalizeDispatch(dto, repo.defaultBranch, opts.phase?.input);
    if (opts.missionReview && input.command !== FleetJobKind.AGENT) throw new ValidationAppException({}, 'fleet.dispatchInput');
    const tickets = await this.fleetTickets.resolveForDispatch(projectId, dto.ticketRefs); // C9 D450

    // C9 follow-up (#231): a RUN on a ticket that already has an open VCS PR
    // would leave two open PRs for the same work. Refuse unless the caller
    // acknowledges it (the web confirms first, then resends with the flag).
    if (input.command === 'RUN' && tickets.length > 0 && !dto.acknowledgeOpenPr) {
      const openPrs = await this.fleetTickets.findOpenVcsPrLinks(tickets.map((t) => t.id));
      if (openPrs.length > 0) {
        const refs = openPrs.map((p) => tickets.find((t) => t.id === p.ticketId)?.ref ?? p.ticketId);
        throw new ConflictAppException({ refs: refs.join(', ') }, 'fleet.dispatchOpenPr');
      }
    }

    if (input.pinnedRunnerId) {
      const verdict = await this.placement.evaluatePinned(input.pinnedRunnerId, toPlacementJob(input, repo));
      if (verdict === 'not_found') throw new NotFoundAppException({}, 'fleet.runners');
      if (verdict !== null && PERMANENT_MISFITS.has(verdict)) throw new FleetDispatchException(verdict);
    }

    // Stop before creating a flow job that would wait forever on an older fleet.
    // Placement checks the same capability again on assignment and requeue.
    if (opts.flowId && input.agentInput?.name === 'explore') {
      const runners = await this.repo.findPlacementRunners(input.pinnedRunnerId ? [input.pinnedRunnerId] : undefined);
      if (lacksBuiltinExplore(toPlacementJob(input, repo), runners)) {
        throw new ValidationAppException({ reason: 'runner nax too old for built-in explore. Upgrade nax and koda-runner or set FLEET_FLOW_REVIEW_AGENT to a custom agent.' }, 'fleet.dispatchInput');
      }
    }

    // S1b §2.3: no new job in a paused scope, the pinned runner's included.
    await this.budgets.assertNotPaused(jobGateKeys({ projectId, repoId: repo.id, pinnedRunnerId: input.pinnedRunnerId }), new Date());

    // Snapshot once, before the insert transaction. Selection failures must abort dispatch.
    const reviewDecisions = input.command === FleetJobKind.REVIEW || input.command === FleetJobKind.FIX
      ? await this.reviewDecisions.selectForReview(projectId, repo.id)
      : undefined;

    const prRulings = input.command === FleetJobKind.FIX && dto.prNumber !== undefined
      ? await this.prRulings.snapshotForFix(repo, dto.prNumber) : undefined;

    let job: FleetJobRecord;
    try {
      job = await this.txManager.run(async () => {
        // US-008 (review finding 4): a caller authorized this dispatch before the transaction opened, and a
        // project soft delete may have committed since. The project is locked and its liveness decided here,
        // before the job and every row that depends on it, so a delete either already reads as gone (refuse)
        // or waits for this transaction to end.
        if (!(await this.repo.lockLiveProject(projectId))) throw new NotFoundAppException({}, 'projects');
        if (opts.threadId && !(await this.repo.lockIdleThread(opts.threadId))) throw new ConflictAppException({}, 'threads.busy');
        const created = await this.repo.createJob({
          ...(prRulings !== undefined ? { prRulings } : {}),
          ...(reviewDecisions !== undefined ? { reviewDecisions } : {}),
          ...input, projectId, requestedById: actorId, requestedByType: actorTypeFor(actorId),
          ...(opts.scheduleId ? { scheduleId: opts.scheduleId } : {}),
          ...(opts.phase ? { missionId: opts.phase.missionId, missionPhaseId: opts.phase.phaseId } : {}),
          ...(opts.missionReview ? { missionId: opts.missionReview.missionId, missionReviewKey: opts.missionReview.key } : {}),
          ...(opts.threadId ? { threadId: opts.threadId } : {}),
          // US-003: the thread that started the job, recorded on the row without binding the job to it: it is
          // stored by this insert alone — no idle-thread lock, no foreign key — so the thread keeps its own turn.
          ...(opts.originThreadId ? { originThreadId: opts.originThreadId } : {}),
          // US-004: a flow step's link is written by the same insert, so the next tick finds this job even if
          // the process dies before the bookkeeping that follows the dispatch.
          ...(opts.flowId ? { flowId: opts.flowId } : {}),
          ...(opts.flowId && opts.flowStep ? { flowStep: opts.flowStep } : {}),
          // US-001: the job is scoped to the flow feature it belongs to, written with the flow link: a job
          // dispatched without a flow has no feature either.
          ...(opts.flowId && opts.flowFeatureId ? { flowFeatureId: opts.flowFeatureId } : {}),
          // US-006 (#477): the chat run's record is stored with the job that takes it over. Only a
          // RUN carries one: every other command stores none, whatever the caller passed.
          handoff: input.command === FleetJobKind.RUN ? (opts.handoff ?? null) : null,
        });
        await this.fleetTickets.link(created.id, tickets); // C9 D450: same transaction
        // Review B4: the caller's conditional claim is fenced on this insert, in the same transaction. The fence
        // throws when its claim was removed or settled in the meantime (a stale-claim sweep that won the race), and
        // that throw rolls the insert back: no job exists for a claim that is no longer its owner's. A sweep that
        // loses the race instead blocks on the claim row and finds it already dispatched, so it cannot drop it.
        if (opts.fence) await opts.fence(created.id);
        await this.repo.appendEvent(created.id, { leaseEpoch: 0, runnerSeq: null, type: 'state', payload: { from: null, to: 'QUEUED', by: 'server', reason: null } });
        await this.activity.record({
          actorType: 'USER', actorId, action: 'job.dispatched', entityType: 'job', entityId: created.id, jobId: created.id,
          projectId, responsibleUserId: actorId,
          payload: {
            repoId: repo.id, feature: created.feature, command: created.command, ref: created.ref,
            ...(opts.scheduleId ? { scheduleId: opts.scheduleId } : {}),
            ...(tickets.length > 0 ? { ticketRefs: tickets.map((t) => t.ref) } : {}),
          },
        });
        await this.audit.record({
          key: opts.auditKey ?? 'fleet.job.dispatch', resourceType: 'fleet-job', resourceId: created.id, projectId: created.projectId,
          summary: `${created.command} on repo ${created.repoId}${created.threadId ? `, thread ${created.threadId}` : ''}${created.scheduleId ? `, schedule ${created.scheduleId}` : ''}`,
        });
        return created;
      });
    } catch (error) {
      if (!(error instanceof DuplicateActiveJobError)) throw error;
      // The failed insert aborted that transaction; look the winner up outside it.
      // Missions: a second dispatch of one phase collides with the active feature too, and PostgreSQL names only one
      // of the two indexes, so the phase is asked for itself.
      if (opts.phase && await this.repo.hasPhaseJob(opts.phase.phaseId)) throw new DuplicatePhaseJobError();
      if (opts.missionReview && await this.repo.hasMissionReviewJob(opts.missionReview.key)) throw new DuplicateMissionReviewError();
      const activeJobId = await this.repo.findActiveJobId(repo.id, input.feature);
      throw new ConflictAppException({ activeJobId: activeJobId ?? 'unknown' }, 'fleet.jobs');
    }

    this.live.publish([this.live.event(job)]);
    const outcome = await this.placement.placeJob(job.id);
    const fresh = (await this.repo.findById(job.id)) ?? job;
    if (input.command === 'RUN' && tickets.length > 0 && opts.ticketActor) {
      await this.ticketEffects.onRunDispatched(opts.ticketActor, job.id);   // C9 D452, after commit
    }
    return Object.assign(new DispatchResultDto(), {
      job: Object.assign(FleetJobDto.from(fresh), {
        tickets: tickets.map((t) => Object.assign(new FleetJobTicketDto(), { ref: t.ref, title: t.title, status: t.status })),
      }),
      placement: { assigned: outcome.assigned, runnerId: outcome.runnerId, misfits: outcome.misfits },
    });
  }

  async findReviewJobIdBetween(repoId: string, prNumber: number, from: Date, to: Date): Promise<string | null> {
    return await this.repo.findReviewJobIdBetween(repoId, prNumber, from, to);
  }

  /**
   * US-004: links an already-created job to a flow step, for a job dispatched before its flow was known.
   * The repository's conditional update is the whole rule: a job whose `flowId` is already set — by this flow's own
   * dispatch, or by another flow — is left untouched and the answer is `false`. Call inside the caller's
   * transaction (US-016 records the adoption there).
   * US-001: the flow feature is written in the same update, so an adopted job is scoped like a dispatched one.
   */
  async adoptForFlow(jobId: string, flowId: string, flowFeatureId: string, step: FlowStep): Promise<boolean> {
    return await this.repo.adoptForFlow(jobId, flowId, flowFeatureId, step);
  }

  async list(filters: FleetJobFilters, page: IPageOption, viewerId: string): Promise<IPageResult<FleetJobDto>> {
    const pageResult = await this.repo.findPage(filters, page);
    // Plan D272: one grouped count per page, never one per row.
    const pending = await this.approvals.countPendingByJob(pageResult.records.map((r) => r.id));
    const dtos = remapPage(pageResult, (r) => FleetJobDto.summary(r, pending.get(r.id) ?? 0));
    if (!this.labels) return dtos;
    const labels = await this.labels.read(pageResult.records.map(({ requestedById, threadId }) => ({ requestedById, threadId })), viewerId);
    dtos.records.forEach((dto, index) => {
      const threadId = pageResult.records[index].threadId;
      dto.requesterName = labels.names.get(dto.requestedById) ?? null;
      dto.threadTitle = threadId ? (labels.threads.get(threadId) ?? null) : null;
      dto.threadId = dto.threadTitle === null ? null : threadId;
      dto.feature = jobFeatureFor(pageResult.records[index], dto.threadId !== null);
    });
    return dtos;
  }

  /**
   * Spec §5.3 cancel. QUEUED: server-side. ASSIGNED with the ASSIGN never acked: server-side,
   * the assign withdrawn and the epoch bumped (plan D4). Otherwise: cancelRequestedAt + one
   * CANCEL; the runner reports CANCELLED. UPLOADING and terminal jobs refuse cancellation.
   * Repeating a pending cancel is a no-op before UPLOADING.
   */
  async cancel(actorId: string, projectId: string, jobId: string, canOperate: boolean): Promise<FleetJobDto> {
    const now = new Date();
    const actor = { type: actorTypeFor(actorId), id: actorId };
    const { job, live, wake } = await this.txManager.run(async () => {
      const current = await this.repo.lockById(jobId);
      if (!current || current.projectId !== projectId) throw new NotFoundAppException({}, 'fleet.jobs');
      // Permissions P1d (US-003): the route's key is `fleet.job.cancel`, so a caller who holds neither
      // it nor the job is refused with the permission code the route family uses.
      if (!canOperate && current.requestedById !== actorId) throw new ForbiddenAppException({}, 'permissions');
      if (isTerminal(current.state)) throw new ConflictAppException({ state: current.state }, 'fleet.jobState');
      if (current.state === FleetJobState.UPLOADING) throw new ConflictAppException({ state: current.state }, 'fleet.jobState');

      if (current.state === FleetJobState.QUEUED) {
        const r = await this.transitions.apply({ job: current, to: 'CANCELLED', by: 'server', now, actor, reason: 'cancelled before assignment', extra: { cancelRequestedById: actorId, cancelRequestedByType: actor.type } });
        await this.audit.record({ key: 'fleet.job.cancel', resourceType: 'fleet-job', resourceId: current.id, projectId: current.projectId, summary: `cancelled from ${current.state}` });
        return { ...r, wake: null };
      }
      if (current.state === FleetJobState.ASSIGNED) {
        const unacked = await this.repo.findPendingCommand({ jobId, type: FleetCommandType.ASSIGN, leaseEpoch: current.leaseEpoch });
        if (unacked) {
          const r = await this.transitions.apply({ job: current, to: 'CANCELLED', by: 'server', now, actor, reason: 'cancelled before the runner took it', extra: { cancelRequestedById: actorId, cancelRequestedByType: actor.type } });
          await this.audit.record({ key: 'fleet.job.cancel', resourceType: 'fleet-job', resourceId: current.id, projectId: current.projectId, summary: `cancelled from ${current.state}` });
          return { ...r, wake: null };
        }
      }
      if (current.cancelRequestedAt) return { job: current, live: null, wake: null };
      // Reachable only in ASSIGNED (assign acked) / RUNNING, both of which have a
      // runner assigned by casAssign. Fail fast if a future state change breaks that
      // invariant (DB FK on FleetCommand.runnerId would surface as a less obvious 500).
      if (!current.runnerId) throw new Error(`cancel path reached without runnerId for job ${jobId} (state ${current.state})`);
      const updated = await this.repo.update(jobId, { cancelRequestedAt: now, cancelRequestedById: actorId, cancelRequestedByType: actor.type });
      await this.repo.createCommand({ runnerId: current.runnerId, jobId, type: FleetCommandType.CANCEL, leaseEpoch: current.leaseEpoch, payload: {} });
      await this.repo.appendEvent(jobId, { leaseEpoch: current.leaseEpoch, runnerSeq: null, type: 'lifecycle', payload: { level: 'info', message: 'cancel requested' } });
      await this.activity.record({
        actorType: 'USER', actorId, action: 'job.cancel_requested', entityType: 'job', entityId: jobId, jobId,
        projectId, responsibleUserId: responsibleUserOf(current), payload: { state: current.state },
      });
      await this.audit.record({ key: 'fleet.job.cancel', resourceType: 'fleet-job', resourceId: current.id, projectId: current.projectId, summary: `cancel requested in ${current.state}` });
      return { job: updated, live: this.live.event(updated), wake: current.runnerId };
    });
    if (live) this.live.publish([live]);
    if (wake) this.notifier.notify(wake);
    return this.withDetail(job);
  }

  /**
   * #428 thread Stop: cancel the job server-side only while no runner holds it (QUEUED, or ASSIGNED with the ASSIGN
   * never acked), checked under the job lock, and record `alsoAudit` in the same transaction. Every other case
   * answers false with nothing written. It never throws for a job state: a caller inside an approval execution's
   * transaction then falls back without poisoning it (a nested `txManager.run` that throws poisons the outer one).
   * The caller has already authorized the cancel (the thread's stop key and creator check).
   */
  async cancelBeforeRunner(actorId: string, projectId: string, jobId: string, alsoAudit: AuditRecordInput): Promise<boolean> {
    const now = new Date();
    const actor = { type: actorTypeFor(actorId), id: actorId };
    const outcome = await this.txManager.run(async () => {
      const current = await this.repo.lockById(jobId);
      if (!current || current.projectId !== projectId) return null;
      const unacked = current.state === FleetJobState.ASSIGNED
        && await this.repo.findPendingCommand({ jobId, type: FleetCommandType.ASSIGN, leaseEpoch: current.leaseEpoch });
      if (current.state !== FleetJobState.QUEUED && !unacked) return null;
      const reason = current.state === FleetJobState.QUEUED ? 'cancelled before assignment' : 'cancelled before the runner took it';
      const r = await this.transitions.apply({ job: current, to: 'CANCELLED', by: 'server', now, actor, reason, extra: { cancelRequestedById: actorId, cancelRequestedByType: actor.type } });
      await this.audit.record({ key: 'fleet.job.cancel', resourceType: 'fleet-job', resourceId: current.id, projectId: current.projectId, summary: `cancelled from ${current.state}` });
      await this.audit.record(alsoAudit);
      return { live: r.live };
    });
    if (!outcome) return false;
    if (outcome.live) this.live.publish([outcome.live]);
    return true;
  }

  /** S1.5 2a: one pending-approval count for the single job (plan D272). */
  private async withPending(r: FleetJobRecord): Promise<FleetJobDto> {
    return FleetJobDto.from(r, (await this.approvals.countPendingByJob([r.id])).get(r.id) ?? 0);
  }

  /** C9 D460: single-job responses (detail, cancel, requeue) carry the linked tickets; lists keep null. S3 §4.3 adds configEdit. */
  private async withDetail(r: FleetJobRecord): Promise<FleetJobDto> {
    const dto = Object.assign(await this.withPending(r), { tickets: await this.fleetTickets.forJob(r.id), configEdit: await this.configEditFor(r) });
    if (this.labels && r.attentionDismissedById) {
      const labels = await this.labels.read([{ requestedById: r.requestedById, threadId: null, attentionDismissedById: r.attentionDismissedById }], null);
      dto.attentionDismissedByName = labels.names.get(r.attentionDismissedById) ?? null;
    }
    return dto;
  }

  /** S3 §4.3: the stored result once the job is terminal (copied in the terminal transition), else the live mirror. */
  private async configEditFor(r: FleetJobRecord): Promise<FleetJobConfigEditDto | null> {
    if (!isConfigKind(r.command)) return null;
    const edit = await this.configEdits.findByJobId(r.id);
    if (!edit) return null;
    return { mode: edit.mode, files: edit.edits.map((e) => e.path), prTitle: edit.prTitle, result: isTerminal(r.state) ? (edit.result ?? r.configResult) : r.configResult };
  }

  /**
   * Review B3: every path that locks more than one job row takes the distinct ids in job-ID order (the order the
   * disable sweep already reads them in), so two paths whose batches name the same jobs in opposite orders cannot
   * deadlock — the transaction manager does not retry one. Callers still process their own order through the map.
   */
  private async lockJobs(ids: readonly string[]): Promise<Map<string, FleetJobRecord | null>> {
    const locked = new Map<string, FleetJobRecord | null>();
    for (const id of [...new Set(ids)].sort()) locked.set(id, await this.repo.lockById(id));
    return locked;
  }

  /**
   * S1b §2.2 hard stop: the scope's QUEUED jobs, and (runningJobs = cancel) its ASSIGNED and RUNNING jobs.
   * A system action: the activity actor is SYSTEM, the responsible user the policy's last editor.
   * Call inside txManager.run (the evaluator holds the policy lock); jobs are re-checked under their own row lock.
   */
  async cancelForBudget(jobIds: readonly string[], policy: { id: string; responsibleUserId: string }, now = new Date()): Promise<BudgetCancelResult> {
    const reason = budgetReason(policy.id);
    const result: BudgetCancelResult = { cancelled: [], requested: [], live: [], wake: [] };
    const locked = await this.lockJobs(jobIds);   // B3: one shared lock order, the policy's own order below
    // B5: the evaluator builds its list from a QUEUED query and a held-jobs query, so one job can appear in both (it
    // was placed between the two). Each id is processed once, in first-seen policy order: a second pass would reuse
    // the pre-transition snapshot taken by `lockJobs`, sending a second CANCEL — or one after the first pass already
    // ended the job on the server.
    for (const id of new Set(jobIds)) {
      const job = locked.get(id) ?? null;
      if (!job || job.cancelRequestedAt) continue;
      const unacked = job.state === FleetJobState.ASSIGNED &&
        (await this.repo.findPendingCommand({ jobId: id, type: FleetCommandType.ASSIGN, leaseEpoch: job.leaseEpoch })) !== null;
      if (job.state === FleetJobState.QUEUED || unacked) {
        const r = await this.transitions.apply({ job, to: FleetJobState.CANCELLED, by: 'server', now, actor: SYSTEM_ACTOR, reason, extra: { cancelReason: reason } });
        result.cancelled.push(id);
        result.live.push(r.live);
        continue;
      }
      if ((job.state !== FleetJobState.ASSIGNED && job.state !== FleetJobState.RUNNING) || !job.runnerId) continue;
      const updated = await this.repo.update(id, { cancelRequestedAt: now, cancelReason: reason });
      await this.repo.createCommand({ runnerId: job.runnerId, jobId: id, type: FleetCommandType.CANCEL, leaseEpoch: job.leaseEpoch, payload: {} });
      await this.repo.appendEvent(id, { leaseEpoch: job.leaseEpoch, runnerSeq: null, type: 'lifecycle', payload: { level: 'info', message: `cancel requested (${reason})` } });
      await this.activity.record({
        actorType: 'SYSTEM', actorId: SYSTEM_ACTOR.id, action: 'job.cancel_requested', entityType: 'job', entityId: id, jobId: id,
        projectId: job.projectId, responsibleUserId: policy.responsibleUserId, payload: { state: job.state, reason },
      });
      result.requested.push(id);
      result.live.push(this.live.event(updated));
      result.wake.push(job.runnerId);
    }
    return result;
  }

  /**
   * Cancels runnable jobs held by a disabled runner. The caller owns the transaction; each candidate is re-read
   * under its row lock so a completed, already-cancelled, or otherwise changed job is left alone. CONFIG jobs and
   * UPLOADING jobs are deliberately excluded. Publish the returned live events and wake runners after commit.
   */
  async cancelForRunnerDisabled(runnerId: string, responsibleUserId: string, now = new Date()): Promise<BudgetCancelResult> {
    const result: BudgetCancelResult = { cancelled: [], requested: [], live: [], wake: [] };
    const cancellableCommands = new Set<FleetJobKind>([
      FleetJobKind.RUN, FleetJobKind.PLAN, FleetJobKind.REVIEW, FleetJobKind.FIX, FleetJobKind.THREAD, FleetJobKind.AGENT, FleetJobKind.PHASE,
    ]);
    const held = await this.repo.findRunnerHeld(runnerId);
    const candidates = held.filter((candidate) => cancellableCommands.has(candidate.command));
    // B3: the held rows already come in id order; taking every distinct lock first keeps that the one global order.
    const locked = await this.lockJobs(candidates.map((candidate) => candidate.id));
    for (const candidate of candidates) {
      const job = locked.get(candidate.id) ?? null;
      if (!job || job.runnerId !== runnerId || job.cancelRequestedAt || !cancellableCommands.has(job.command)) continue;
      if (job.state === FleetJobState.ASSIGNED) {
        const unacked = await this.repo.findPendingCommand({ jobId: job.id, type: FleetCommandType.ASSIGN, leaseEpoch: job.leaseEpoch });
        if (unacked) {
          const transition = await this.transitions.apply({
            job, to: FleetJobState.CANCELLED, by: 'server', now, actor: SYSTEM_ACTOR,
            reason: RUNNER_DISABLED_REASON, extra: { cancelReason: RUNNER_DISABLED_REASON },
          });
          result.cancelled.push(job.id);
          result.live.push(transition.live);
          continue;
        }
      }
      if ((job.state !== FleetJobState.ASSIGNED && job.state !== FleetJobState.RUNNING) || !job.runnerId) continue;
      const updated = await this.repo.update(job.id, { cancelRequestedAt: now, cancelReason: RUNNER_DISABLED_REASON });
      await this.repo.createCommand({ runnerId: job.runnerId, jobId: job.id, type: FleetCommandType.CANCEL, leaseEpoch: job.leaseEpoch, payload: {} });
      await this.repo.appendEvent(job.id, {
        leaseEpoch: job.leaseEpoch, runnerSeq: null, type: 'lifecycle',
        payload: { level: 'info', message: `cancel requested (${RUNNER_DISABLED_REASON})` },
      });
      await this.activity.record({
        actorType: 'SYSTEM', actorId: SYSTEM_ACTOR.id, action: 'job.cancel_requested', entityType: 'job', entityId: job.id, jobId: job.id,
        projectId: job.projectId, responsibleUserId, payload: { state: job.state, reason: RUNNER_DISABLED_REASON },
      });
      result.requested.push(job.id);
      result.live.push(this.live.event(updated));
      result.wake.push(job.runnerId);
    }
    return result;
  }

  /**
   * US-003: ends a stopped flow's live step jobs, in the caller's transaction — the flow stop calls this
   * right after it moves the flow to STOPPED.
   *
   * QUEUED, and ASSIGNED whose ASSIGN the runner never acked, end on the server with `flow stopped` as the
   * reason and the acting principal as who asked. An acked ASSIGNED or a RUNNING job gets a cancel request
   * and one CANCEL command; the runner reports the job CANCELLED and keeps the reason. UPLOADING and terminal
   * jobs are left alone: a finished step's upload completes and its result is ignored by the stopped flow.
   * Every candidate is re-read under its row lock in job-id order, so a job that finished, was cancelled or
   * left this flow in the meantime is skipped. The flow's own `fleet.flow.stop` audit entry records the stop;
   * no per-job audit row is written. Publish the returned result with `publishCancellation` after commit.
   */
  async cancelForFlowStop(flowId: string, actor: { type: 'USER' | 'AGENT'; id: string }, now: Date): Promise<BudgetCancelResult> {
    const candidates = await this.repo.findFlowLiveJobs(flowId);
    return this.cancelFlowJobs(flowId, candidates.map((candidate) => candidate.id), actor, now);
  }

  /**
   * Missions: ends the live phase job of a stopping mission, in the caller's transaction, with the rules of
   * `cancelForFlowStop`: whatever the job's state before its upload. The actor is the person who stopped, or the
   * system when the mission engine ends a job the stop did not see. Publish with `publishCancellation` after commit.
   */
  async cancelForMissionStop(missionId: string, actor: TransitionActorRef, now: Date): Promise<BudgetCancelResult> {
    const candidates = await this.repo.findMissionLiveJobs(missionId);
    const ids = candidates.map((candidate) => candidate.id);
    return this.cancelOwnedJobs(ids, (job) => job.missionId === missionId, MISSION_STOPPED_REASON, actor, now);
  }

  /**
   * #721: ends one step job a stopped flow's advance pass dispatched, in the caller's transaction. The stop read
   * the flow's live jobs before this job's insert committed, so it never saw it; the pass's record transaction
   * finds the flow stopped and calls this. Same rules as `cancelForFlowStop`, with the system as the actor: no
   * person asked for this cancel, so no requester is stored. Publish the result with `publishCancellation`.
   */
  async cancelDispatchedForFlowStop(flowId: string, jobId: string, now: Date): Promise<BudgetCancelResult> {
    return this.cancelFlowJobs(flowId, [jobId], SYSTEM_ACTOR, now);
  }

  private cancelFlowJobs(
    flowId: string, jobIds: readonly string[], actor: TransitionActorRef, now: Date,
  ): Promise<BudgetCancelResult> {
    return this.cancelOwnedJobs(jobIds, (job) => job.flowId === flowId, FLOW_STOPPED_REASON, actor, now);
  }

  /**
   * Operator actions US-004: asks for the cancel of a job the operator found silent, in the caller's transaction.
   *
   * It goes through `cancelOwnedJobs`, so the job is read again under its row lock and the decision is made on
   * that row: `isSilentRunForOperator` decides whether the job is one the operator may stop at all. When it is
   * not, the answer is null and nothing is written — no cancel request, no command, no event, no activity.
   * The reason is `OPERATOR_STOPPED_REASON` and the actor is the system, so no requester is stored.
   *
   * The answered job is the row as this transaction left it, and the cancellation is the caller's to publish
   * with `publishCancellation` once the transaction committed.
   */
  async cancelForOperator(
    jobId: string, silentBefore: Date, now: Date,
  ): Promise<{ job: FleetJobRecord; cancellation: BudgetCancelResult } | null> {
    const qualified: { job: FleetJobRecord | null } = { job: null };
    const cancellation = await this.cancelOwnedJobs(
      [jobId],
      (job) => {
        if (!isSilentRunForOperator(job, silentBefore)) return false;
        qualified.job = job;
        return true;
      },
      OPERATOR_STOPPED_REASON, SYSTEM_ACTOR, now,
    );
    // A job that qualified but got nothing written — a RUNNING row without a runner — is not a stop either.
    const job = qualified.job;
    if (!job || (cancellation.cancelled.length === 0 && cancellation.requested.length === 0)) return null;
    return { job: (await this.repo.findById(jobId)) ?? job, cancellation };
  }

  /** The shared body of the flow-stop and mission-stop cancels: each job re-read under its row lock, in job-id order. */
  private async cancelOwnedJobs(
    jobIds: readonly string[], owns: (job: FleetJobRecord) => boolean, reason: string, actor: TransitionActorRef, now: Date,
  ): Promise<BudgetCancelResult> {
    const result: BudgetCancelResult = { cancelled: [], requested: [], live: [], wake: [] };
    // Only a person or agent is stored as the requester; a system cancel leaves those columns empty.
    const requester = actor.type === 'USER' || actor.type === 'AGENT'
      ? { cancelRequestedById: actor.id, cancelRequestedByType: actor.type } : {};
    // B3: every distinct job row lock first, in the one global job-id order.
    const locked = await this.lockJobs(jobIds);
    for (const jobId of jobIds) {
      const job = locked.get(jobId) ?? null;
      if (!job || !owns(job) || job.cancelRequestedAt) continue;
      const unacked = job.state === FleetJobState.ASSIGNED
        && (await this.repo.findPendingCommand({ jobId: job.id, type: FleetCommandType.ASSIGN, leaseEpoch: job.leaseEpoch })) !== null;
      if (job.state === FleetJobState.QUEUED || unacked) {
        const transition = await this.transitions.apply({
          job, to: FleetJobState.CANCELLED, by: 'server', now, actor, reason,
          extra: { cancelReason: reason, ...requester },
        });
        result.cancelled.push(job.id);
        result.live.push(transition.live);
        continue;
      }
      if ((job.state !== FleetJobState.ASSIGNED && job.state !== FleetJobState.RUNNING) || !job.runnerId) continue;
      const updated = await this.repo.update(job.id, { cancelRequestedAt: now, cancelReason: reason, ...requester });
      await this.repo.createCommand({ runnerId: job.runnerId, jobId: job.id, type: FleetCommandType.CANCEL, leaseEpoch: job.leaseEpoch, payload: {} });
      await this.repo.appendEvent(job.id, {
        leaseEpoch: job.leaseEpoch, runnerSeq: null, type: 'lifecycle',
        payload: { level: 'info', message: `cancel requested (${reason})` },
      });
      await this.activity.record({
        actorType: actor.type, actorId: actor.id, action: 'job.cancel_requested', entityType: 'job', entityId: job.id, jobId: job.id,
        projectId: job.projectId, responsibleUserId: responsibleUserOf(job), payload: { state: job.state, reason },
      });
      result.requested.push(job.id);
      result.live.push(this.live.event(updated));
      result.wake.push(job.runnerId);
    }
    return result;
  }

  /**
   * US-003: the effects of a cancellation result, called after the caller's transaction committed. One live
   * publish for the events, and one wake per distinct runner; both defer to the outermost commit themselves
   * (`committedEffect`). An empty result calls neither.
   */
  publishCancellation(result: BudgetCancelResult): void {
    if (result.live.length > 0) this.live.publish(result.live);
    for (const runnerId of new Set(result.wake)) this.notifier.notify(runnerId);
  }

  /**
   * US-001: ends the unstarted jobs of a soft-deleted project, in the caller's transaction.
   *
   * A deleted project's QUEUED jobs would still be placed on the next runner sync and spend real budget
   * for a project every route 404s on. QUEUED, and ASSIGNED whose ASSIGN the runner never acked, end on
   * the server through `JobTransitionsService` with `project_deleted` as the reason; each row is re-read
   * under its own lock, so a job that started, finished or was cancelled in the meantime is skipped.
   * RUNNING, UPLOADING and an acked ASSIGNED job keep running and report as usual (spec ruling 15).
   *
   * Call inside `txManager.run`; publish the returned `live` after that transaction commits.
   */
  async cancelForProjectDelete(projectId: string, now = new Date()): Promise<ProjectQuiesceResult> {
    const ids = await this.repo.findProjectUnstartedIds(projectId, PROJECT_QUIESCE_LIMIT);
    if (ids.length >= PROJECT_QUIESCE_LIMIT) {
      this.logger.warn(
        `project ${projectId} has at least ${PROJECT_QUIESCE_LIMIT} unstarted jobs; only the oldest ${PROJECT_QUIESCE_LIMIT} were cancelled`,
      );
    }

    const result: ProjectQuiesceResult = { cancelled: [], live: [] };
    // D-1: share the batch lock order with budget/runner cancellation, but process oldest first below.
    const locked = await this.lockJobs(ids);
    for (const id of ids) {
      const job = locked.get(id) ?? null;
      if (!job || job.cancelRequestedAt) continue;
      const unacked = job.state === FleetJobState.ASSIGNED &&
        (await this.repo.findPendingCommand({ jobId: id, type: FleetCommandType.ASSIGN, leaseEpoch: job.leaseEpoch })) !== null;
      if (job.state !== FleetJobState.QUEUED && !unacked) continue;
      const r = await this.transitions.apply({
        job, to: FleetJobState.CANCELLED, by: 'server', now, actor: SYSTEM_ACTOR,
        reason: PROJECT_DELETED_REASON, extra: { cancelReason: PROJECT_DELETED_REASON },
      });
      result.cancelled.push(id);
      result.live.push(r.live);
    }
    return result;
  }

  /**
   * Spec §5.3 requeue: CRASHED | FAILED | CANCELLED -> QUEUED, run fields cleared, epoch + 1, then placement.
   * US-003: `opts.originThreadId` names the thread the new attempt is reported to — the one that asked for this
   * requeue, so a thread's own requeue tells it about the new attempt. Without it (the job page, a budget override)
   * the job keeps the origin thread it already has, which therefore hears about the new attempt too.
   * A job of a stopped flow leaves that flow: the new attempt stands on its own.
   */
  async requeue(actorId: string, projectId: string, jobId: string, opts: { originThreadId?: string } = {}): Promise<DispatchResultDto> {
    const now = new Date();
    let requeued: RequeuedJob;
    try {
      requeued = await this.txManager.run(() => this.requeueLocked(actorId, projectId, jobId, opts, now));
    } catch (error) {
      throw await this.requeueError(error, jobId);
    }
    return this.finishRequeue(requeued);
  }

  /**
   * The database part of a requeue, for a caller that holds the transaction. The caller passes its error to
   * `requeueError` and the result to `finishRequeue` once it has committed.
   * `maxCostUsd` replaces the job's cap: a retried flow step may spend only what its flow has left. `queuedAt` starts
   * its time again; absent, the job keeps its place in the queue.
   */
  async requeueLocked(
    actorId: string, projectId: string, jobId: string, opts: { originThreadId?: string; maxCostUsd?: string; queuedAt?: Date }, now: Date,
  ): Promise<RequeuedJob> {
    const current = await this.repo.lockById(jobId);
    if (!current || current.projectId !== projectId) throw new NotFoundAppException({}, 'fleet.jobs');
    if (!canTransition(current.state, FleetJobState.QUEUED, 'server')) throw new ConflictAppException({ state: current.state }, 'fleet.jobState');
    // S5a: a THREAD job is never requeued; a new session goes through the send route, which applies the cost cap and runner checks.
    if (isThreadKind(current.command)) throw new ConflictAppException({ state: current.state }, 'fleet.jobState');
    // Missions: a PHASE job is never requeued; only the mission engine starts another attempt, as a new job.
    if (current.command === FleetJobKind.PHASE) throw new ConflictAppException({}, 'fleet.phaseRequeue');
    if (current.missionReviewKey) throw new ConflictAppException({}, 'fleet.missionReviewRequeue');
    // US-003 R1: a config edit that ended in conflict or invalid repeats the same failure on requeue (its baseSha is pinned),
    // so the job is refused before any transition. Only mode 'edit'; regenerate and drift stay requeueable.
    if (isConfigKind(current.command)) await this.refuseUnrecoverableConfigEdit(jobId, current);
    // S3 D495: a budget pause never holds a config job, so only nax jobs are gate-checked here.
    if (!isConfigKind(current.command)) await this.budgets.assertNotPaused(jobGateKeys(current), now);
    // Plan D4: a requeue is a fresh lease (the transition carries `bumpEpoch: true`).
    // Withdraw pending non-ABANDON commands from the prior epoch so a late runner
    // can no longer ack them, and so the next sync sees no orphan ASSIGN/CANCEL.
    // ABANDON rows are deliberately preserved (they are server-issued).
    await this.repo.withdrawPendingCommands(jobId, now);
    // A person asked for this attempt after the flow stopped, so it is no longer the flow's: the flow tick cancels
    // every live job a stopped flow still owns (#730). A stop that commits while this runs still ends the job.
    await this.repo.detachFromStoppedFlow(jobId);
    const result = await this.transitions.apply({
      job: current, to: 'QUEUED', by: 'server', now, actor: { type: 'USER', id: actorId }, reason: 'requeued',
      extra: {
        runnerId: null, runnerBootId: null, assignedAt: null, startedAt: null, finishedAt: null, cancelRequestedAt: null, cancelRequestedById: null, cancelRequestedByType: null,
        naxRunId: null, naxLogRunId: null, naxCostRunId: null, progress: null, currentStoryId: null, currentPhase: null,
        // S1b §2.1: requeue keeps spend; the attempt's cost moves into costCarriedUsd.
        ...(opts.maxCostUsd === undefined ? {} : { maxCostUsd: opts.maxCostUsd }),
        ...(opts.queuedAt === undefined ? {} : { queuedAt: opts.queuedAt }),
        costSpentUsd: '0', costCarriedUsd: addUsd(current.costCarriedUsd, current.costSpentUsd), cancelReason: null,
        lastHeartbeatAt: null, finishResult: null, escalationReason: null, exitCode: null,
        resultBranch: null, resultSha: null, resultPrUrl: null, wipPush: null, stories: null, storiesTruncated: false, postRun: null, workflow: null,
        // US-006: a requeue starts a new attempt, so the old PR refresh and dismissal belong to the old one.
        prState: null, prRefreshedAt: null, attentionDismissedAt: null, attentionDismissedById: null, attentionDismissedByType: null,
        // D475, US-004: every attempt reports its own result — the config edit's, and the FIX outcome's.
        configResult: null, fixOutcome: null, fixReady: null, ackedRunnerSeq: 0, bumpEpoch: true,
        // US-003: the new attempt reports its own agent result; the AGENT input is dispatch-time and stays.
        agentResult: null,
        // Missions: likewise the phase result; the assignment stays.
        phaseResult: null,
        // US-003: a requeue from a thread re-points the origin at that thread — never clearing it, so the
        // thread that started the job keeps hearing about later attempts. Absent keeps the value as it is.
        ...(opts.originThreadId ? { originThreadId: opts.originThreadId } : {}),
      },
    });
    await this.audit.record({ key: 'fleet.job.requeue', resourceType: 'fleet-job', resourceId: current.id, projectId: current.projectId, summary: `requeued from ${current.state}` });
    return { ...result, actor: { type: actorTypeFor(actorId), id: actorId } };
  }

  /** The answer for a requeue that failed: another active job of the repository and feature is named. */
  async requeueError(error: unknown, jobId: string): Promise<unknown> {
    if (!(error instanceof DuplicateActiveJobError)) return error;
    const job = await this.repo.findById(jobId);
    const activeJobId = job === null ? null : await this.repo.findActiveJobId(job.repoId, job.feature);
    return new ConflictAppException({ activeJobId: activeJobId ?? 'unknown' }, 'fleet.jobs');
  }

  /** After the commit: publishes the requeued job and looks for a runner. */
  async finishRequeue({ job, live, actor }: RequeuedJob): Promise<DispatchResultDto> {
    this.live.publish([live]);
    const outcome = await this.placement.placeJob(job.id);
    if (job.command === FleetJobKind.RUN) await this.ticketEffects.onRunRequeued(job.id, actor);
    const fresh = (await this.repo.findById(job.id)) ?? job;
    return Object.assign(new DispatchResultDto(), {
      job: await this.withDetail(fresh),
      placement: { assigned: outcome.assigned, runnerId: outcome.runnerId, misfits: outcome.misfits },
    });
  }

  /**
   * attention-resolved-failures US-005: dismiss a failed job's attention for everyone in the project, without
   * changing its state. The row lock decides the race (AC-6): a repeated request reads the stored dismissal
   * and answers the job unchanged, with no write, audit entry or live event. A job that did not end in FAILED,
   * ESCALATED or CRASHED has no failure to dismiss (409 fleet.jobState). The live event is published after
   * the transaction commits, so every open page reloads the job.
   */
  async dismiss(actorId: string, projectId: string, jobId: string): Promise<FleetJobDto> {
    const now = new Date();
    const actor = { type: actorTypeFor(actorId), id: actorId };
    const outcome = await this.txManager.run(async () => {
      const current = await this.repo.lockById(jobId);
      if (!current || current.projectId !== projectId) throw new NotFoundAppException({}, 'fleet.jobs');
      if (!DISMISSIBLE_FAILURE_STATES.includes(current.state)) throw new ConflictAppException({ state: current.state }, 'fleet.jobState');
      if (current.attentionDismissedAt) return { job: current, live: null };
      const updated = await this.repo.update(jobId, {
        attentionDismissedAt: now, attentionDismissedById: actorId, attentionDismissedByType: actor.type,
      });
      await this.audit.record({
        key: 'fleet.job.dismiss', resourceType: 'fleet-job', resourceId: current.id, projectId: current.projectId,
        summary: `dismissed from ${current.state}`,
      });
      return { job: updated, live: this.live.event(updated) };
    });
    if (outcome.live) this.live.publish([outcome.live]);
    return this.withDetail(outcome.job);
  }

  /**
   * attention-resolved-failures US-006: undo a job's dismissal for everyone in the project, without changing
   * its state. The row lock decides the race (AC-15): a job that is not dismissed answers unchanged, with no
   * write, audit entry or live event. A job that did not end in FAILED, ESCALATED or CRASHED has no failure
   * to undismiss (409 fleet.jobState). The live event is published after the transaction commits, so every
   * open page reloads the job. The audit summary differs from the one dismissing recorded.
   */
  async undismiss(actorId: string, projectId: string, jobId: string): Promise<FleetJobDto> {
    const outcome = await this.txManager.run(async () => {
      const current = await this.repo.lockById(jobId);
      if (!current || current.projectId !== projectId) throw new NotFoundAppException({}, 'fleet.jobs');
      if (!DISMISSIBLE_FAILURE_STATES.includes(current.state)) throw new ConflictAppException({ state: current.state }, 'fleet.jobState');
      if (!current.attentionDismissedAt) return { job: current, live: null };
      const updated = await this.repo.update(jobId, {
        attentionDismissedAt: null, attentionDismissedById: null, attentionDismissedByType: null,
      });
      await this.audit.record({
        key: 'fleet.job.dismiss', resourceType: 'fleet-job', resourceId: current.id, projectId: current.projectId,
        summary: `undismissed from ${current.state}`,
      });
      return { job: updated, live: this.live.event(updated) };
    });
    if (outcome.live) this.live.publish([outcome.live]);
    return this.withDetail(outcome.job);
  }

  /** US-003 R1: throws 409 `fleet.configRequeue` when the job's edit ended in conflict or invalid. The outcome is the edit's stored result, else the job's. */
  private async refuseUnrecoverableConfigEdit(jobId: string, current: FleetJobRecord): Promise<void> {
    const edit = await this.configEdits.findByJobId(jobId);
    if (!edit || edit.mode !== 'edit') return;
    const outcome = edit.result?.outcome ?? current.configResult?.outcome;
    if (outcome === 'conflict' || outcome === 'invalid') throw new ConflictAppException({ outcome }, 'fleet.configRequeue');
  }

  /** Resolve the requester before opening a cancellation approval request. */
  async requesterOf(projectId: string, jobId: string): Promise<string> {
    return (await this.findInProject(projectId, jobId)).requestedById;
  }

  async get(projectId: string, id: string, viewerId: string): Promise<FleetJobDto> {
    const job = await this.findInProject(projectId, id);
    const dto = await this.withDetail(job);
    if (!this.labels) return dto;
    const labels = await this.labels.read([{ requestedById: job.requestedById, threadId: job.threadId }], viewerId);
    dto.requesterName = labels.names.get(job.requestedById) ?? null;
    dto.threadTitle = job.threadId ? (labels.threads.get(job.threadId) ?? null) : null;
    dto.threadId = dto.threadTitle === null ? null : job.threadId;
    dto.feature = jobFeatureFor(job, dto.threadId !== null);
    return dto;
  }

  async events(projectId: string, id: string, page: IPageOption): Promise<IPageResult<FleetJobEventDto>> {
    await this.findInProject(projectId, id);
    return remapPage(await this.repo.findEventPage(id, page), FleetJobEventDto.from);
  }

  protected async findInProject(projectId: string, id: string): Promise<FleetJobRecord> {
    const job = await this.repo.findById(id);
    if (!job || job.projectId !== projectId) throw new NotFoundAppException({}, 'fleet.jobs');
    return job;
  }
}
