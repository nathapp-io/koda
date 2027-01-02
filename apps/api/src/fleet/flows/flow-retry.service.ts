import { Inject, Injectable } from '@nestjs/common';
import { NotFoundAppException } from '@nathapp/nestjs-common';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { OutboxService } from '@nathapp/nestjs-outbox';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { PermissionService } from '../../permissions/permission.service';
import type { PrincipalRef } from '../../permissions/permissions.types';
import { FleetActivityService } from '../activity/fleet-activity.service';
import { FLEET_THREAD_OUTCOME, type ThreadOutcomePayload } from '../common/thread-outcome-events';
import type { FleetJobRecord } from '../jobs/domain/fleet-job.domain';
import { FleetJobsService, type RequeuedJob } from '../jobs/fleet-jobs.service';
import { FleetReposService } from '../repos/fleet-repos.service';
import { mayDispatch } from '../schedules/schedule-access';
import { ThreadsService } from '../threads/threads.service';
import { FleetJobTicketEffects } from '../tickets/fleet-job-ticket.effects';
import { FLEET_FLOW_STEP_REPOSITORY, type IFleetFlowStepRepository } from './domain/fleet-flow-step.domain';
import { FLEET_FLOW_REPOSITORY, type FleetFlowRecord, type IFleetFlowRepository } from './domain/fleet-flow.domain';
import type { FlowCreator } from './fleet-flows.service';
import { FlowRetryFactsService } from './flow-retry-facts.service';
import { flowRetryOffer } from './flow-retry-rules';
import { FleetFlowState } from './flow-states';
import { remainingCapUsd } from './flow-step-dispatch';
import type { FlowStep } from './flow-steps';
import { flowRetriedNote } from './flow-thread-notes';

/** The failure the caller saw: a job keeps its id when it fails again, so the time of the stop tells two failures apart. */
export interface SeenFailure { jobId: string; stoppedAt: string }

/**
 * flow-retry-step: runs the failed step of a stopped flow again, in the same flow. The failed job is requeued and
 * keeps its link to the flow, so the flow tick then goes on as if the step had not ended yet.
 */
@Injectable()
export class FlowRetryService {
  constructor(
    @Inject(FLEET_FLOW_REPOSITORY) private readonly flows: IFleetFlowRepository,
    @Inject(FLEET_FLOW_STEP_REPOSITORY) private readonly steps: IFleetFlowStepRepository,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    private readonly facts: FlowRetryFactsService,
    private readonly threads: ThreadsService,
    private readonly repos: FleetReposService,
    private readonly jobs: FleetJobsService,
    private readonly permissions: PermissionService,
    private readonly audit: AuditRecorder,
    private readonly activity: FleetActivityService,
    private readonly outbox: OutboxService,
    private readonly ticketEffects: FleetJobTicketEffects,
  ) {}

  /** A stale page, or an approval that came late, never retries a failure its caller did not see. */
  async retry(projectId: string, flowId: string, failure: SeenFailure, actor: FlowCreator, now = new Date()): Promise<FleetFlowRecord> {
    const seen = await this.flows.findById(flowId);
    if (!seen || seen.projectId !== projectId) throw new NotFoundAppException({}, 'fleet.flows.notFound');
    const seenJob = await this.offeredJob(seen, failure);
    // The forge is read outside the transaction; the flow and its job are compared with what was read, under the locks.
    await this.facts.assertUnchanged(seen, seenJob);

    let result: { flow: FleetFlowRecord; requeued: RequeuedJob };
    try {
      result = await this.txManager.run(() => this.restart(seen, failure, actor, now));
    } catch (error) {
      throw await this.jobs.requeueError(error, failure.jobId);
    }
    await this.jobs.finishRequeue(result.requeued);
    await this.startTickets(flowId, result.requeued);
    return result.flow;
  }

  /**
   * A requeued RUN starts its own tickets. After the RUN, the flow goes on with its PR, and only a ticket in progress
   * moves when that merges, so work that was stopped after the failure starts again here too.
   */
  private async startTickets(flowId: string, { job, actor }: RequeuedJob): Promise<void> {
    if (job.command === 'RUN' || !job.flowFeatureId) return;
    const runId = await this.steps.latestRunJobId(flowId, job.flowFeatureId);
    if (runId !== null) await this.ticketEffects.onRunRequeued(runId, actor);
  }

  /** The state change and the requeue commit together: between them the tick would cancel the job or stop the flow. */
  private async restart(
    seen: FleetFlowRecord, failure: SeenFailure, actor: FlowCreator, now: Date,
  ): Promise<{ flow: FleetFlowRecord; requeued: RequeuedJob }> {
    // Parent, then flow, then job: the lock order of every other flow change.
    const parent = await this.lockParent(seen);
    const flow = await this.flows.lockById(seen.id);
    if (!parent || !flow) throw new ConflictAppException({}, 'fleet.flows.notRetryable');
    const job = await this.offeredJob(flow, failure);
    if (flow.specSha !== seen.specSha) {
      throw new ConflictAppException({}, 'fleet.flows.retryStale');
    }
    if (flow.threadId !== null && (job.flowStep === 'SPEC_REVIEW' || job.flowStep === 'PLAN') && parent.publishedSha !== flow.specSha) {
      throw new ConflictAppException({}, 'fleet.flows.retrySpecChanged');
    }
    await this.assertNoOtherLiveFlow(flow);
    const remaining = remainingCapUsd(flow.costCapUsd, await this.steps.sumCost(flow.id));
    if (remaining === null) throw new ConflictAppException({}, 'fleet.flows.retryCapSpent');
    if (!(await this.creatorMayDispatch(flow))) throw new ConflictAppException({}, 'fleet.flows.retryCreator');

    // The flow first: a requeue detaches the job of a flow that is still STOPPED.
    const restarted = await this.flows.restart(flow.id);
    const requeued = await this.jobs.requeueLocked(actor.id, flow.projectId, job.id, { maxCostUsd: remaining, queuedAt: now }, now);
    await this.record(flow, requeued.job, actor);
    return { flow: restarted, requeued };
  }

  private async offeredJob(flow: FleetFlowRecord, failure: SeenFailure): Promise<FleetJobRecord> {
    // Another press may have won: the flow runs again, and advising a new one would be wrong.
    if (flow.state !== FleetFlowState.STOPPED) throw new ConflictAppException({}, 'fleet.flows.retryStale');
    const newest = await this.steps.latestJob(flow.id);
    const offer = flowRetryOffer(flow, newest);
    if (offer === null || ('blocked' in offer && offer.blocked === 'several_features')) {
      throw new ConflictAppException({}, 'fleet.flows.notRetryable');
    }
    if (newest === null || 'blocked' in offer || offer.jobId !== failure.jobId || flow.endedAt?.toISOString() !== failure.stoppedAt) throw new ConflictAppException({}, 'fleet.flows.retryStale');
    return newest;
  }

  private async lockParent(flow: FleetFlowRecord): Promise<{ publishedSha?: string | null } | null> {
    if (flow.threadId !== null) return this.threads.lockForFlowTransition(flow.projectId, flow.threadId, flow.repoId);
    return (await this.repos.lockById(flow.repoId)) === null ? null : {};
  }

  private async assertNoOtherLiveFlow(flow: FleetFlowRecord): Promise<void> {
    const ofThread = flow.threadId === null ? null : await this.flows.findLiveForThread(flow.threadId, flow.repoId);
    if (ofThread) throw new ConflictAppException({ flowId: ofThread.id }, 'fleet.flows.threadBusy');
    const ofBranch = await this.flows.findLiveForBranch(flow.repoId, flow.branch);
    if (ofBranch) throw new ConflictAppException({ flowId: ofBranch.id }, 'fleet.flows.branchBusy');
  }

  private async creatorMayDispatch(flow: FleetFlowRecord): Promise<boolean> {
    const creator: PrincipalRef = { type: flow.createdByType, id: flow.createdById };
    const access = await this.steps.creatorAccess(creator);
    return mayDispatch(access, await this.permissions.effectiveKeys(creator, { projectId: flow.projectId }));
  }

  private async record(flow: FleetFlowRecord, job: FleetJobRecord, actor: FlowCreator): Promise<void> {
    const step = job.flowStep as FlowStep;
    await this.audit.record({
      key: 'fleet.job.requeue', resourceType: 'flow', resourceId: flow.id, projectId: flow.projectId, summary: `flow step ${step} retried`,
    });
    await this.activity.record({
      actorType: actor.type, actorId: actor.id, action: 'flow.retried', entityType: 'flow', entityId: flow.id,
      projectId: flow.projectId, payload: { flowId: flow.id, step, jobId: job.id },
    });
    if (flow.threadId === null) return;
    const eventId = `${flow.id}:retried:${job.id}:${job.leaseEpoch}`;
    const payload: ThreadOutcomePayload = {
      eventId, threadId: flow.threadId, projectId: flow.projectId, wake: false,
      note: flowRetriedNote(flow.id, flow.features[0].feature, step, job.id),
      requester: { type: flow.createdByType, id: flow.createdById },
    };
    await this.outbox.record({ type: FLEET_THREAD_OUTCOME, payload, metadata: { projectId: flow.projectId, eventId } });
  }
}
