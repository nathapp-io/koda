import { flowRetryOffer } from './flow-retry-rules';

const feature = { id: 'f1' };
const stopped = (over: object = {}) => ({ state: 'STOPPED', stopReason: 'step_failed', features: [feature], ...over }) as never;
const job = (state: string) => ({ id: 'j1', state });

describe('flowRetryOffer', () => {
  it.each(['FAILED', 'CRASHED', 'CANCELLED'])('offers the newest job when it is %s', (state) => {
    expect(flowRetryOffer(stopped(), job(state))).toEqual({ jobId: 'j1' });
  });

  it.each(['ESCALATED', 'COMPLETED', 'QUEUED', 'RUNNING'])('a newest job that is %s is not the failed one', (state) => {
    expect(flowRetryOffer(stopped(), job(state))).toEqual({ blocked: 'job_gone' });
  });

  it('a flow whose failed job left it has nothing to retry', () => {
    expect(flowRetryOffer(stopped(), null)).toEqual({ blocked: 'job_gone' });
  });

  it('a flow with several features is blocked', () => {
    expect(flowRetryOffer(stopped({ features: [feature, { id: 'f2' }] }), job('FAILED'))).toEqual({ blocked: 'several_features' });
  });

  it.each(['human_stop', 'review_findings', 'review_ambiguous', 'cost_cap', 'pr_not_ready', 'dispatch_refused', null])(
    'a flow stopped for %s is not offered a retry', (stopReason) => {
      expect(flowRetryOffer(stopped({ stopReason }), job('FAILED'))).toBeNull();
    });

  it.each(['PENDING', 'APPROVED', 'RUNNING', 'WAITING_MERGE', 'WAITING_ANSWER', 'COMPLETED'])('a %s flow is not offered a retry', (state) => {
    expect(flowRetryOffer(stopped({ state }), job('FAILED'))).toBeNull();
  });
});
