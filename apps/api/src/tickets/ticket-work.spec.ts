import { summarizeWork, type WorkFlow, type WorkJob } from './ticket-work';

const t = (minute: number) => new Date(Date.UTC(2027, 0, 2, 10, minute));
const job = (over: Partial<WorkJob> = {}): WorkJob => ({ id: 'j1', command: 'RUN', state: 'RUNNING', active: true, at: t(10), ...over });
const ended = (state: string, at = t(10)) => job({ state, active: false, at });
const flow = (over: Partial<WorkFlow> = {}): WorkFlow => ({ id: 'f1', state: 'RUNNING', live: true, stopReason: null, step: 'PLAN', questions: 0, at: t(5), ...over });
const stopped = (stopReason: string, at = t(20)) => flow({ state: 'STOPPED', live: false, stopReason, at });
const of = (j: WorkJob | null, f: WorkFlow | null, mergedAt: Date | null = null) => summarizeWork({ job: j, flow: f, mergedAt });

describe('summarizeWork', () => {
  it('has nothing to tell without work', () => expect(of(null, null)).toBeNull());

  it('questions win over everything', () => {
    expect(of(ended('FAILED'), flow({ state: 'WAITING_ANSWER', questions: 2 }))).toMatchObject({ kind: 'questions', count: 2, flowId: 'f1' });
  });

  it.each(['APPROVED', 'RUNNING'])('a flow that is %s runs, between two jobs as well', (state) => {
    expect(of(ended('COMPLETED'), flow({ state }))).toMatchObject({ kind: 'running', step: 'PLAN', jobId: null, flowId: 'f1' });
    expect(of(job(), flow({ state, step: 'RUN' }))).toMatchObject({ kind: 'running', step: 'RUN', jobId: 'j1', at: t(10) });
  });

  it('an active job runs without a flow, and while a flow only waits', () => {
    expect(of(job({ command: 'PLAN' }), null)).toMatchObject({ kind: 'running', step: 'PLAN', jobId: 'j1' });
    expect(of(job(), flow({ state: 'PENDING' }))).toMatchObject({ kind: 'running', jobId: 'j1' });
  });

  it.each(['PENDING', 'WAITING_MERGE'])('a flow in %s waits', (state) => {
    expect(of(ended('FAILED'), flow({ state }))).toMatchObject({ kind: 'waiting', step: state });
  });

  it.each(['FAILED', 'CRASHED', 'ESCALATED'])('a newest job that is %s failed', (state) => {
    expect(of(ended(state), null)).toMatchObject({ kind: 'failed', jobId: 'j1', step: 'RUN' });
  });

  it.each(['COMPLETED', 'CANCELLED'])('a newest job that is %s did not', (state) => expect(of(ended(state), null)).toBeNull());

  it('a stopped flow failed, unless somebody stopped or refused it', () => {
    expect(of(null, stopped('step_failed'))).toMatchObject({ kind: 'failed', flowId: 'f1' });
    for (const reason of ['human_stop', 'approval_rejected']) expect(of(null, stopped(reason))).toBeNull();
  });

  it('the newest end counts: a flow repairs its own run, and a later run repairs a stopped flow', () => {
    expect(of(ended('ESCALATED'), flow({ state: 'COMPLETED', live: false, at: t(30) }))).toBeNull();
    expect(of(ended('COMPLETED', t(30)), stopped('step_failed'))).toBeNull();
    expect(of(ended('FAILED', t(30)), stopped('human_stop'))).toMatchObject({ kind: 'failed', jobId: 'j1' });
  });

  it('a PR that merged later settles a failure, an earlier one does not', () => {
    expect(of(ended('FAILED'), null, t(11))).toBeNull();
    expect(of(ended('FAILED'), null, t(9))).toMatchObject({ kind: 'failed' });
  });
});
