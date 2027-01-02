import type { TicketWork } from './domain/ticket.domain';

/** The newest job linked to a ticket; an active one wins over a newer finished one. */
export interface WorkJob {
  id: string;
  command: string;
  state: string;
  active: boolean;
  /** When it reached its state, or was queued when it still runs. */
  at: Date;
  /** When somebody dismissed its failure. */
  dismissedAt: Date | null;
}

/** The newest flow that delivers a ticket; a live one wins over a newer ended one. */
export interface WorkFlow {
  id: string;
  state: string;
  /** The state of the feature that delivers the ticket. A flow with several features has one that is active. */
  featureState: string;
  live: boolean;
  stopReason: string | null;
  step: string | null;
  questions: number;
  at: Date;
}

export interface WorkFacts {
  job: WorkJob | null;
  flow: WorkFlow | null;
  /** When somebody last stopped the work on the ticket. */
  stoppedAt: Date | null;
  /** When a PR of the ticket last merged. */
  mergedAt: Date | null;
}

const FAILED_JOB: ReadonlySet<string> = new Set(['FAILED', 'CRASHED', 'ESCALATED']);
/** A flow that somebody ended on purpose did not fail. */
const ENDED_ON_PURPOSE: ReadonlySet<string> = new Set(['human_stop', 'approval_rejected']);

const workOf = (kind: TicketWork['kind'], at: Date, over: Partial<TicketWork>): TicketWork =>
  ({ kind, step: null, count: null, jobId: null, flowId: null, at, ...over });

/** What the work on an open ticket does now. The first rule that matches wins; null says that there is nothing to tell. */
export function summarizeWork({ job, flow, stoppedAt, mergedAt }: WorkFacts): TicketWork | null {
  if (flow?.live) {
    const over = { flowId: flow.id, step: flow.step };
    if (flow.featureState === 'WAITING_ANSWER') return workOf('questions', flow.at, { ...over, count: flow.questions });
    if (!job?.active && flow.state !== 'PENDING') {
      // This feature is done or has not begun: what the flow does now, it does for another ticket.
      if (flow.featureState === 'MERGED') return null;
      if (flow.featureState === 'READY') return workOf('waiting', flow.at, { ...over, step: 'WAITING_MERGE' });
      if (flow.featureState === 'PENDING' && flow.step === null && flow.state !== 'APPROVED') {
        return workOf('waiting', flow.at, { ...over, step: 'WAITING_TURN' });
      }
    }
    if (flow.state === 'APPROVED' || flow.state === 'RUNNING' || flow.state === 'WAITING_ANSWER') {
      return workOf('running', job?.active ? job.at : flow.at, { ...over, jobId: job?.active ? job.id : null });
    }
    if (!job?.active) return workOf('waiting', flow.at, { ...over, step: flow.state });
  }
  if (job?.active) return workOf('running', job.at, { jobId: job.id, step: job.command });

  // The newest of the two tells how the work ended: a flow can repair what its own run left broken.
  const last = flow && !flow.live && (!job || flow.at >= job.at) ? flow : job;
  if (last === null) return null;
  const failed = last === flow
    ? flow.state === 'STOPPED' && !ENDED_ON_PURPOSE.has(flow.stopReason ?? '')
    : FAILED_JOB.has(last.state);
  const settled = [mergedAt, stoppedAt, job?.dismissedAt ?? null].some((at) => at !== null && at >= last.at);
  if (!failed || settled) return null;
  return workOf('failed', last.at, last === flow ? { flowId: flow.id } : { jobId: last.id, step: (last as WorkJob).command });
}
