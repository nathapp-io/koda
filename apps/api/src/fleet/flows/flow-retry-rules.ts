/**
 * flow-retry-step: whether a stopped flow's failed step can run again. Pure (no I/O): the retry reads it under its
 * locks, and the flow overview reads it to offer the button.
 */
import { FleetJobState } from '../../common/enums';
import type { FleetFlowRecord } from './domain/fleet-flow.domain';
import { FleetFlowState } from './flow-states';

/** Why a flow that stopped on a failed step has no retry. */
export type FlowRetryBlock = 'several_features' | 'job_gone';

/** Null when the flow did not stop on a failed step: a retry is not a way on from there. */
export type FlowRetryOffer = { jobId: string } | { blocked: FlowRetryBlock } | null;

const RETRYABLE_JOB_STATES: ReadonlySet<string> = new Set([FleetJobState.FAILED, FleetJobState.CRASHED, FleetJobState.CANCELLED]);

/** `newest` is the flow's newest job. A job someone requeued on its own has left the flow (#730). */
export function flowRetryOffer(
  flow: Pick<FleetFlowRecord, 'state' | 'stopReason' | 'features'>,
  newest: { id: string; state: string } | null,
): FlowRetryOffer {
  if (flow.state !== FleetFlowState.STOPPED || flow.stopReason !== 'step_failed') return null;
  // A stop marks every feature STOPPED, so which of several were ready or merged is no longer known.
  if (flow.features.length !== 1) return { blocked: 'several_features' };
  if (newest === null || !RETRYABLE_JOB_STATES.has(newest.state)) return { blocked: 'job_gone' };
  return { jobId: newest.id };
}
