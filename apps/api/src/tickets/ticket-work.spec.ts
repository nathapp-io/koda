import { summarizeWork, type WorkFlow, type WorkJob } from './ticket-work';

const t = (minute: number) => new Date(Date.UTC(2027, 0, 2, 10, minute));
const job = (over: Partial<WorkJob> = {}): WorkJob => ({ id: 'j1', command: 'RUN', state: 'RUNNING', active: true, at: t(10), dismissedAt: null, ...over });
const ended = (state: string, at = t(10)) => job({ state, active: false, at });
const flow = (over: Partial<WorkFlow> = {}): WorkFlow => ({ id: 'f1', state: 'RUNNING', featureState: 'RUNNING', live: true, stopReason: null, step: 'PLAN', questions: 0, at: t(5), ...over });
const stopped = (stopReason: string, at = t(20)) => flow({ state: 'STOPPED', live: false, stopReason, at });
const of = (j: WorkJob | null, f: WorkFlow | null, mergedAt: Date | null = null, stoppedAt: Date | null = null) => summarizeWork({ job: j, flow: f, mergedAt, stoppedAt, openPr: false });
const withPr = (j: WorkJob | null, f: WorkFlow | null, over: { mergedAt?: Date; stoppedAt?: Date } = {}) =>
  summarizeWork({ job: j, flow: f, mergedAt: null, stoppedAt: null, openPr: true, ...over });

describe('summarizeWork', () => {
  it('has nothing to tell without work', () => expect(of(null, null)).toBeNull());

  it('questions win over everything', () => {
    expect(of(ended('FAILED'), flow({ state: 'WAITING_ANSWER', featureState: 'WAITING_ANSWER', questions: 2 }))).toMatchObject({ kind: 'questions', count: 2, flowId: 'f1' });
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

  it('work that was stopped, or a failure that was dismissed, no longer failed', () => {
    expect(of(ended('FAILED'), null, null, t(11))).toBeNull();
    expect(of(ended('FAILED'), null, null, t(9))).toMatchObject({ kind: 'failed' });
    expect(of(job({ state: 'FAILED', active: false, dismissedAt: t(12) }), null)).toBeNull();
    expect(of(job({ state: 'FAILED', active: false, at: t(19), dismissedAt: t(25) }), stopped('step_failed'))).toBeNull();
  });

  describe('a PR that is ready waits for a person', () => {
    const completed = flow({ state: 'COMPLETED', live: false, at: t(20) });

    it('after a flow, a RUN or a FIX that ended well', () => {
      expect(withPr(ended('COMPLETED'), completed)).toMatchObject({ kind: 'merge', flowId: 'f1', jobId: null, at: t(20) });
      for (const command of ['RUN', 'FIX']) expect(withPr(job({ command, state: 'COMPLETED', active: false }), null)).toMatchObject({ kind: 'merge', jobId: 'j1' });
      expect(withPr(null, flow({ state: 'WAITING_MERGE', featureState: 'READY' }))).toMatchObject({ kind: 'merge', flowId: 'f1' });
    });

    it('not without an open PR, and not when only a plan ended or no agent worked', () => {
      expect(of(ended('COMPLETED'), completed)).toBeNull();
      expect(withPr(job({ command: 'PLAN', state: 'COMPLETED', active: false }), null)).toBeNull();
      expect(withPr(null, null)).toBeNull();
    });

    it('not while something works, not after a failure, and not once somebody stopped it or sent it back', () => {
      expect(withPr(job(), completed)).toMatchObject({ kind: 'running' });
      expect(withPr(ended('FAILED', t(30)), completed)).toMatchObject({ kind: 'failed' });
      expect(withPr(ended('COMPLETED'), completed, { stoppedAt: t(21) })).toBeNull();
      expect(withPr(ended('COMPLETED'), completed, { mergedAt: t(21) })).toBeNull();
    });
  });

  describe('a flow with several features tells each ticket about its own', () => {
    it('only the feature that asks has questions', () => {
      expect(of(null, flow({ state: 'WAITING_ANSWER', featureState: 'READY', questions: 3 }))).toMatchObject({ kind: 'waiting', step: 'WAITING_MERGE' });
      expect(of(null, flow({ state: 'WAITING_ANSWER', featureState: 'PENDING', step: null }))).toMatchObject({ kind: 'waiting', step: 'WAITING_TURN' });
    });

    it('a feature that is done or not begun does not run', () => {
      expect(of(ended('COMPLETED'), flow({ featureState: 'READY' }))).toMatchObject({ kind: 'waiting', step: 'WAITING_MERGE' });
      expect(of(ended('COMPLETED'), flow({ featureState: 'MERGED' }))).toBeNull();
      expect(of(null, flow({ featureState: 'PENDING', step: null }))).toMatchObject({ kind: 'waiting', step: 'WAITING_TURN' });
      expect(of(null, flow({ state: 'PENDING', featureState: 'PENDING', step: null }))).toMatchObject({ kind: 'waiting', step: 'PENDING' });
    });
  });
});
