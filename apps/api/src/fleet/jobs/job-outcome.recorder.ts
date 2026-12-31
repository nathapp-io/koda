import { Inject, Injectable } from '@nestjs/common';
import { OutboxService } from '@nathapp/nestjs-outbox';
import { FleetJobState } from '../../common/enums';
import {
  buildJobOutcomePayload, FLEET_JOB_OUTCOME, JobOutcome, jobOutcomeOf,
} from '../../notifications/fleet/fleet-notification-events';
import { FLEET_JOB_REPOSITORY, FleetJobRecord, IFleetJobRepository } from './domain/fleet-job.domain';
import { isThreadKind } from '../common/thread-jobs';
import { buildFixFollowUpPayload, FIX_FOLLOW_UP, fixFollowUpEventId } from '../common/fix-follow-up-events';
import { prNumberOfReviewFeature } from '../common/review-jobs';
import { FLEET_THREAD_OUTCOME, jobThreadNote } from '../common/thread-outcome-events';
import { OPERATOR_STOPPED_REASON } from './cancel-reasons';

/** US-002: an agent requested the job, so nothing that reads a user is meaningful for its requester. */
const isAgentRequested = (job: Pick<FleetJobRecord, 'requestedByType'>): boolean => job.requestedByType === 'AGENT';

/** Missions: a phase job is a step of its mission, so it tells its requester nothing of its own. */
const isMissionPhase = (job: Pick<FleetJobRecord, 'command' | 'missionReviewKey'>): boolean => job.command === 'PHASE' || !!job.missionReviewKey;

/**
 * Fleet S4a §2.4 (D513): the enqueue side of `fleet_job_outcome`. Always called inside the caller's transaction,
 * so the outbox row commits or rolls back with the state change. The source id is `<jobId>:<leaseEpoch>` read
 * after the update: a requeued attempt that ends the same way notifies again; a retry of the same attempt does not.
 *
 * US-002: a job an agent requested enqueues nothing — a job-outcome notification is addressed to the requester's
 * user rows (in-app notification, watchers), and agents have none.
 */
@Injectable()
export class FleetJobOutcomeRecorder {
  constructor(
    @Inject(FLEET_JOB_REPOSITORY) private readonly repo: Pick<IFleetJobRepository, 'findRepo'>,
    private readonly outbox: OutboxService,
  ) {}

  async onTerminal(job: FleetJobRecord): Promise<void> {
    if (typeof job.originThreadId === 'string' && job.originThreadId.length > 0 &&
      (job.flowId === null || job.flowId === undefined) && !isThreadKind(job.command)) {
      const repo = await this.repo.findRepo(job.repoId);
      const requestedByType = job.requestedByType === 'AGENT' ? 'AGENT' : 'USER';
      const requesterCancelled = job.state === FleetJobState.CANCELLED
        && job.cancelRequestedById === job.requestedById
        && job.cancelRequestedByType === requestedByType;
      // US-004: the operator stopped a job that went silent. The thread still gets the note — it started the
      // work and must hear how it ended — but no model turn is started on a job the operator ended.
      const operatorStopped = job.cancelReason === OPERATOR_STOPPED_REASON;
      await this.outbox.record({
        type: FLEET_THREAD_OUTCOME,
        payload: {
          eventId: `${job.id}:${job.leaseEpoch}:thread`,
          threadId: job.originThreadId,
          projectId: job.projectId,
          note: jobThreadNote(job, repo),
          wake: !requesterCancelled && !operatorStopped && (job.state === FleetJobState.FAILED || job.state === FleetJobState.CRASHED ||
            job.state === FleetJobState.ESCALATED || job.state === FleetJobState.CANCELLED),
          requester: { type: requestedByType, id: job.requestedById },
        },
        metadata: { projectId: job.projectId, eventId: `${job.id}:${job.leaseEpoch}:thread` },
      });
    }
    if (job.command === 'FIX' && job.state === FleetJobState.COMPLETED && job.fixOutcome === 'pushed' && job.resultSha !== null) {
      const prNumber = prNumberOfReviewFeature(job.feature);
      if (prNumber !== null) {
        await this.outbox.record({
          type: FIX_FOLLOW_UP,
          payload: buildFixFollowUpPayload(job, prNumber, job.resultSha),
          metadata: { projectId: job.projectId, eventId: fixFollowUpEventId(job.id, job.leaseEpoch) },
        });
      }
    }
    if (isAgentRequested(job) || isThreadKind(job.command) || isMissionPhase(job)) return;
    const outcome = jobOutcomeOf(job.state, job.resultPrUrl);
    if (outcome) await this.enqueue(job, outcome);
  }

  async onIngestCorrection(job: FleetJobRecord, change: { escalated: boolean; prFilled: boolean }): Promise<void> {
    if (isAgentRequested(job) || isMissionPhase(job)) return;
    if (change.escalated) {
      await this.enqueue(job, 'escalated');
      return;
    }
    if (change.prFilled && job.state === FleetJobState.COMPLETED && job.resultPrUrl) await this.enqueue(job, 'pr_opened');
  }

  private async enqueue(job: FleetJobRecord, outcome: JobOutcome): Promise<void> {
    const repo = await this.repo.findRepo(job.repoId);
    await this.outbox.record({
      type: FLEET_JOB_OUTCOME,
      payload: buildJobOutcomePayload(job, repo ? `${repo.owner}/${repo.name}` : job.repoId, outcome),
      metadata: { projectId: job.projectId, eventId: `${job.id}:${job.leaseEpoch}` },
    });
  }
}
