import { noteData } from '../common/thread-outcome-events';
import type { FlowStopReason } from './flow-step-decision';
import type { FlowStep } from './flow-steps';

/**
 * US-006: the English, agent-facing note text a flow writes into the thread that started it. Pure
 * builders with no Nest or database imports, like `thread-outcome-events.ts`, so the advance service
 * builds the text at enqueue time and the subscriber only stores it.
 */
export const FLOW_NOTE_DETAIL_MAX = 300;

/**
 * The delivery id of a flow's stop. Each id is delivered once, and a flow can stop again after a retry, so it names
 * the attempt that ended the flow; a stop no job caused has the flow alone.
 */
export function flowStopId(flowId: string, job: { id: string; leaseEpoch: number } | null): string {
  return job === null ? `${flowId}:stopped` : `${flowId}:stopped:${job.id}:${job.leaseEpoch}`;
}

/** `Flow <flowId> (<feature>) started.` — `<feature>` is the flow's first feature by position. */
export function flowStartedNote(flowId: string, feature: string): string {
  return `Flow ${flowId} (${feature}) started.`;
}

/** `Flow <flowId> (<feature>): step <STEP> started, job <jobId>.` — the feature is the step's own. */
export function flowStepNote(flowId: string, feature: string, step: FlowStep, jobId: string): string {
  return `Flow ${flowId} (${feature}): step ${step} started, job ${jobId}.`;
}

/** `Flow <flowId> (<feature>): step <STEP> is being tried again, job <jobId>.` */
export function flowRetriedNote(flowId: string, feature: string, step: FlowStep, jobId: string): string {
  return `Flow ${flowId} (${feature}): step ${step} is being tried again, job ${jobId}.`;
}

/** `Flow <flowId>: feature <feature> is ready[ (PR #<n>)].` */
export function flowFeatureReadyNote(flowId: string, feature: string, prNumber: number | null): string {
  const pr = prNumber === null ? '' : ` (PR #${prNumber})`;
  return `Flow ${flowId}: feature ${feature} is ready${pr}.`;
}

/** `Flow <flowId> is waiting for its pull requests to be merged.` */
export function flowWaitingMergeNote(flowId: string): string {
  return `Flow ${flowId} is waiting for its pull requests to be merged.`;
}

/** `Flow <flowId> (<feature>) is waiting for an answer at <STEP>: <count> question(s). ...` */
export function flowQuestionsNote(flowId: string, feature: string, step: FlowStep, count: number): string {
  return `Flow ${flowId} (${feature}) is waiting for an answer at ${step}: ${count} question(s). Answer them on the flow page.`;
}

/** `Flow <flowId> (<feature>) stopped: <stopReason>[, detail "<quoted>"]` — detail cut at 300 characters. */
export function flowStoppedNote(
  flowId: string, feature: string, reason: FlowStopReason, detail: string,
): string {
  const suffix = detail.length === 0 ? '' : `, detail ${noteData(cutFlowNoteDetail(detail))}`;
  return `Flow ${flowId} (${feature}) stopped: ${reason}${suffix}`;
}

/** `Flow <flowId> (<feature>) completed.[ PR #<n>.]` */
export function flowCompletedNote(flowId: string, feature: string, prNumber: number | null): string {
  const pr = prNumber === null ? '' : ` PR #${prNumber}.`;
  return `Flow ${flowId} (${feature}) completed.${pr}`;
}

/** The stop detail a note carries: the first 300 characters and `…` when it does not fit. */
function cutFlowNoteDetail(detail: string): string {
  return detail.length > FLOW_NOTE_DETAIL_MAX ? `${detail.slice(0, FLOW_NOTE_DETAIL_MAX)}…` : detail;
}
