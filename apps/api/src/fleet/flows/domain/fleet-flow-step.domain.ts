import type { FleetJobRecord } from '../../jobs/domain/fleet-job.domain';
import type { PrincipalRef } from '../../../permissions/permissions.types';
import type { FlowStep } from '../flow-steps';
import type { FlowQuestion } from '../flow-calls';

export const FLEET_FLOW_STEP_REPOSITORY = Symbol('FLEET_FLOW_STEP_REPOSITORY');

export interface AdvanceableFlow {
  id: string;
  createdByType: 'USER' | 'AGENT';
  createdById: string;
}

/** Persistence reads used by the single-feature flow advancement engine. */
export interface CreatorAccess {
  exists: boolean;
  disabled: boolean;
}

/**
 * A flow's latest job together with the ingest status of that job's own lease, read in one statement.
 * A RUN's `resultPrUrl` and the settled mark of its attempt commit in the same transaction
 * (`BundleIngestService.write`), so the two facts have to come from one snapshot: read separately, the
 * decision can pair an old row with a new status and stop a flow whose PR was just recorded.
 */
export interface LatestFlowJob {
  job: FleetJobRecord;
  ingestSettled: boolean;
}

export interface FlowJobRow {
  id: string;
  flowFeatureId: string | null;
  flowStep: string | null;
  command: string;
  state: string;
  costSpentUsd: string;
  costCarriedUsd: string;
  queuedAt: Date;
  finishedAt: Date | null;
}

export interface MarkFlowStepData {
  flowState: string;
  prNumber?: number;
}

/** #730: a live step job whose flow has already stopped. */
export interface OrphanedFlowJob {
  id: string;
  flowId: string;
  projectId: string;
}

export interface IFleetFlowStepRepository {
  setSpent(flowId: string, spentUsd: string): Promise<void>;
  creatorAccess(ref: PrincipalRef): Promise<CreatorAccess>;
  markStep(flowId: string, featureId: string, step: FlowStep, data: MarkFlowStepData): Promise<void>;
  complete(flowId: string, now: Date): Promise<void>;
  setFeatureBranch(featureId: string, branch: string): Promise<void>;
  markFeatureState(featureId: string, state: string): Promise<void>;
  setFlowState(flowId: string, state: string): Promise<void>;
  listAdvanceable(limit: number, afterId: string | null): Promise<AdvanceableFlow[]>;
  /** #730: live jobs of stopped flows that nobody asked to cancel yet. UPLOADING is left alone, as a flow stop does. */
  listOrphanedJobs(limit: number): Promise<OrphanedFlowJob[]>;
  latestJob(flowId: string): Promise<FleetJobRecord | null>;
  listFlowJobs(flowId: string, limit: number): Promise<{ jobs: FlowJobRow[]; truncated: boolean }>;
  /**
   * The flow's latest job of one feature and the ingest status of its own lease, from one statement
   * (see `LatestFlowJob`). US-001: a job of another feature never answers for this one.
   */
  latestJobWithIngest(flowId: string, featureId: string): Promise<LatestFlowJob | null>;
  latestJobForStep(flowId: string, featureId: string, step: FlowStep): Promise<FleetJobRecord | null>;
  countJobsForStepSince(flowId: string, featureId: string, step: FlowStep, since: Date): Promise<number>;
  projectSlug(projectId: string): Promise<string | null>;
  /** Adopt the PLAN output branch before applying PRD calls or re-asking that branch's head. */
  setBranch(flowId: string, branch: string): Promise<void>;
  recordCalls(flowId: string, featureId: string, jobId: string, specSha: string | null, options?: { setSha?: boolean }): Promise<void>;
  recordRulings(flowId: string, featureId: string, jobId: string): Promise<void>;
  recordPrdEdits(flowId: string, featureId: string, jobId: string): Promise<void>;
  /**
   * Puts the feature and its flow into `WAITING_ANSWER` for the review job `jobId`: the questions are
   * stored and the answers of an earlier review are cleared, so a wait never answers a later review.
   */
  setWaiting(flowId: string, featureId: string, input: { jobId: string; questions: FlowQuestion[] }): Promise<void>;
  setTicket(flowId: string, ticketId: string): Promise<boolean>;
  /** #849: the feature delivers this ticket too, so its next PLAN and RUN carry it. */
  addFeatureTicket(featureId: string, ticketId: string): Promise<void>;
  /** #849: the feature's newest RUN, or null before there is one. */
  latestRunJobId(flowId: string, featureId: string): Promise<string | null>;
  sumCost(flowId: string): Promise<string>;
  ingestSettled(jobId: string, leaseEpoch: number): Promise<boolean>;
}
