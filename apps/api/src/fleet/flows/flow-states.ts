export const FleetFlowState = {
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  RUNNING: 'RUNNING',
  WAITING_MERGE: 'WAITING_MERGE',
  WAITING_ANSWER: 'WAITING_ANSWER',
  COMPLETED: 'COMPLETED',
  STOPPED: 'STOPPED',
} as const;

export type FleetFlowState = (typeof FleetFlowState)[keyof typeof FleetFlowState];

const transitions: Readonly<Record<FleetFlowState, readonly FleetFlowState[]>> = {
  PENDING: ['APPROVED', 'STOPPED', 'PENDING'],
  APPROVED: ['RUNNING', 'PENDING', 'STOPPED'],
  RUNNING: ['WAITING_MERGE', 'WAITING_ANSWER', 'COMPLETED', 'STOPPED', 'PENDING'],
  WAITING_MERGE: ['RUNNING', 'STOPPED'],
  WAITING_ANSWER: ['RUNNING', 'PENDING', 'STOPPED'],
  COMPLETED: [],
  // flow-retry-step: a retry of the failed step. A stopped flow is not live until then.
  STOPPED: ['RUNNING'],
};
const states = new Set<string>(Object.values(FleetFlowState));

export function canTransitionFlow(from: string, to: string): boolean {
  return states.has(from) && states.has(to) && transitions[from as FleetFlowState].includes(to as FleetFlowState);
}

export function isLiveFlowState(state: string): boolean {
  return states.has(state) && state !== FleetFlowState.COMPLETED && state !== FleetFlowState.STOPPED;
}

/**
 * worktree-cleanup US-003: every state `isLiveFlowState` admits, derived from it so a query's `state: { in: ... }`
 * never restates the rule. A worktree whose `(threadId, repoId)` holds one of these flows is not offered as done.
 */
export const LIVE_FLOW_STATES: readonly FleetFlowState[] = Object.values(FleetFlowState).filter(isLiveFlowState);
