import { canTransitionFlow, FleetFlowState, isLiveFlowState, LIVE_FLOW_STATES } from './flow-states';

describe('flow state rules', () => {
  it.each([
    ['PENDING', 'APPROVED'], ['PENDING', 'STOPPED'], ['PENDING', 'PENDING'],
    ['APPROVED', 'RUNNING'], ['APPROVED', 'PENDING'], ['APPROVED', 'STOPPED'],
    ['RUNNING', 'WAITING_MERGE'], ['RUNNING', 'WAITING_ANSWER'], ['RUNNING', 'COMPLETED'], ['RUNNING', 'STOPPED'], ['RUNNING', 'PENDING'],
    ['WAITING_MERGE', 'RUNNING'], ['WAITING_MERGE', 'STOPPED'],
    ['WAITING_ANSWER', 'RUNNING'], ['WAITING_ANSWER', 'PENDING'], ['WAITING_ANSWER', 'STOPPED'],
    ['STOPPED', 'RUNNING'], // a retry of the failed step
  ])('allows %s -> %s', (from, to) => expect(canTransitionFlow(from, to)).toBe(true));

  it.each([
    ['PENDING', 'RUNNING'], ['COMPLETED', 'PENDING'], ['STOPPED', 'APPROVED'],
    ['COMPLETED', 'COMPLETED'], ['STOPPED', 'STOPPED'], ['unknown', 'PENDING'],
  ])('rejects %s -> %s', (from, to) => expect(canTransitionFlow(from, to)).toBe(false));

  it.each(['PENDING', 'APPROVED', 'RUNNING', 'WAITING_MERGE', 'WAITING_ANSWER'])('%s is live', (state) => {
    expect(isLiveFlowState(state)).toBe(true);
  });
  it.each(['COMPLETED', 'STOPPED', 'unknown'])('%s is not live', (state) => {
    expect(isLiveFlowState(state)).toBe(false);
  });

  it('LIVE_FLOW_STATES lists exactly the live states, for a query predicate', () => {
    expect([...LIVE_FLOW_STATES].sort()).toEqual([...Object.values(FleetFlowState)].filter(isLiveFlowState).sort());
    expect([...LIVE_FLOW_STATES].sort()).toEqual(['APPROVED', 'PENDING', 'RUNNING', 'WAITING_ANSWER', 'WAITING_MERGE']);
  });
});
