import { Logger } from '@nestjs/common';
import { createMock } from '@golevelup/ts-vitest';
import type { ITransactionManager } from '@nathapp/nestjs-data';
import { currentBookkeepingReason } from '../../action-context/audit-coverage';
import { FleetJobKind, FleetJobState } from '../../common/enums';
import type { FleetActivityService } from '../activity/fleet-activity.service';
import type { FleetJobRecord, IFleetJobRepository } from '../jobs/domain/fleet-job.domain';
import type { JobVariableReader, JobVariableResolution, ResolvedJobVariable } from '../secrets/job-variable.reader';
import type { SecretIssueRecorder } from '../secrets/secret-issue.recorder';
import type { FenceService } from './fence.service';
import { JobVariableGranter } from './job-variable.granter';

const lease = 3;
const now = new Date('2026-01-01T00:00:00.000Z');

const variable = (name: string, over: Partial<ResolvedJobVariable> = {}): ResolvedJobVariable => ({
  secretId: `secret-${name}`, name, version: 2, scope: 'PROJECT', value: `value-of-${name}`, ...over,
});

const record = (over: Partial<FleetJobRecord> = {}) => ({
  id: 'j1', projectId: 'p1', repoId: 'r1', runnerId: 'runner1', leaseEpoch: lease,
  command: FleetJobKind.RUN, state: FleetJobState.RUNNING, requestedById: 'u1', requestedByType: 'USER', ...over,
} as FleetJobRecord);

function harness(jobs: FleetJobRecord[] = [record()]) {
  const calls: string[] = [];
  let openTransactions = 0;
  const repo = createMock<IFleetJobRepository>();
  repo.lockById.mockImplementation(async (id: string) => {
    calls.push(`lock:${id}`);
    return jobs.find((job) => job.id === id) ?? null;
  });
  const runner = { id: 'runner1', enabled: true };
  const runners = [runner];
  repo.findPlacementRunners.mockImplementation(async () => {
    calls.push('runner');
    return runners.map((row) => ({ ...row })) as Awaited<ReturnType<IFleetJobRepository['findPlacementRunners']>>;
  });
  const fence = createMock<FenceService>();
  fence.holds.mockImplementation((job, runnerId, epoch) => job.runnerId === runnerId && job.leaseEpoch === epoch);
  const reader = createMock<JobVariableReader>();
  reader.resolve.mockImplementation(async (scope) => {
    calls.push(`resolve:${scope.projectId}:${openTransactions}`);
    return { ok: true, variables: [variable('B_TWO'), variable('A_ONE')], masked: [] } as JobVariableResolution;
  });
  const recorder = createMock<SecretIssueRecorder>();
  recorder.record.mockImplementation(async () => {
    calls.push(`record:${currentBookkeepingReason()}:${openTransactions}`);
    return true;
  });
  const activity = createMock<FleetActivityService>();
  const tx = createMock<ITransactionManager>({
    run: async (fn) => {
      openTransactions += 1;
      try {
        return await fn();
      } finally {
        openTransactions -= 1;
      }
    },
  });
  const granter = new JobVariableGranter(repo, fence, tx, reader, recorder, activity);
  const ask = (requests = [{ jobId: 'j1', leaseEpoch: lease }], enabled = true) =>
    granter.grant('runner1', requests, enabled);
  return { calls, repo, runner, runners, fence, reader, recorder, activity, ask };
}

const nothing = { jobVariables: [], jobVariableErrors: [], unknownJobIds: [] };

describe('JobVariableGranter', () => {
  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it('answers nothing and opens no work for no requests', async () => {
    const h = harness();

    expect(await h.ask([])).toEqual(nothing);
    expect(h.repo.lockById).not.toHaveBeenCalled();
  });

  it('grants names and values only, in name order', async () => {
    const h = harness();

    const result = await h.ask();

    expect(result).toEqual({
      ...nothing,
      jobVariables: [{ jobId: 'j1', variables: [{ name: 'A_ONE', value: 'value-of-A_ONE' }, { name: 'B_TWO', value: 'value-of-B_TWO' }] }],
    });
    expect(h.reader.resolve).toHaveBeenCalledExactlyOnceWith({ projectId: 'p1', repoId: 'r1' });
  });

  it('grants an empty list for a scope with no variable, and records nothing', async () => {
    const h = harness();
    h.reader.resolve.mockResolvedValue({ ok: true, variables: [], masked: [] });

    expect((await h.ask()).jobVariables).toEqual([{ jobId: 'j1', variables: [] }]);
    expect(h.recorder.record).not.toHaveBeenCalled();
  });

  it('puts an unknown job in unknownJobIds only', async () => {
    const h = harness([]);

    expect(await h.ask()).toEqual({ ...nothing, unknownJobIds: ['j1'] });
    expect(h.reader.resolve).not.toHaveBeenCalled();
  });

  it('abandons a stale lease and gives no entry at all', async () => {
    const h = harness();

    const result = await h.ask([{ jobId: 'j1', leaseEpoch: lease + 1 }]);

    expect(result).toEqual(nothing);
    expect(h.fence.abandon).toHaveBeenCalledExactlyOnceWith('runner1', expect.objectContaining({ id: 'j1' }), lease + 1);
    expect(h.reader.resolve).not.toHaveBeenCalled();
    expect(h.recorder.record).not.toHaveBeenCalled();
  });

  it('gives no value to a job another runner holds', async () => {
    const h = harness([record({ runnerId: 'runner2' })]);

    expect(await h.ask()).toEqual(nothing);
    expect(h.reader.resolve).not.toHaveBeenCalled();
  });

  it('answers job_not_active for a job that is not held', async () => {
    const h = harness([record({ state: FleetJobState.COMPLETED })]);

    expect((await h.ask()).jobVariableErrors).toEqual([{ jobId: 'j1', reason: 'job_not_active' }]);
    expect(h.reader.resolve).not.toHaveBeenCalled();
  });

  it('answers job_not_active for a disabled runner', async () => {
    const h = harness();

    expect((await h.ask(undefined, false)).jobVariableErrors).toEqual([{ jobId: 'j1', reason: 'job_not_active' }]);
    expect(h.reader.resolve).not.toHaveBeenCalled();
  });

  it('answers job_not_active for a job whose cancel was requested, without reading the store', async () => {
    const h = harness([record({ cancelRequestedAt: now })]);

    expect((await h.ask()).jobVariableErrors).toEqual([{ jobId: 'j1', reason: 'job_not_active' }]);
    expect(h.reader.resolve).not.toHaveBeenCalled();
  });

  it.each([FleetJobKind.PLAN, FleetJobKind.REVIEW, FleetJobKind.CONFIG_EDIT, FleetJobKind.CONFIG_DRIFT, FleetJobKind.THREAD])(
    'answers not_eligible for %s',
    async (command) => {
      const h = harness([record({ command })]);

      expect((await h.ask()).jobVariableErrors).toEqual([{ jobId: 'j1', reason: 'not_eligible' }]);
      expect(h.reader.resolve).not.toHaveBeenCalled();
    },
  );

  it.each([FleetJobKind.RUN, FleetJobKind.FIX, FleetJobKind.AGENT])('grants %s', async (command) => {
    const h = harness([record({ command })]);

    expect((await h.ask()).jobVariables).toHaveLength(1);
  });

  describe('a thread job', () => {
    const threadScope = { active: true, action: 'SESSION', kind: 'REPO', mode: 'ask', backendKind: 'native', projectId: 'p1', repoId: 'r1' } as const;
    const threadJob = record({ command: FleetJobKind.THREAD, repoId: 'job-row-repo' });
    const threadHarness = (...answers: unknown[]) => {
      const h = harness([threadJob]);
      for (const answer of answers) h.repo.findThreadVariableScope.mockResolvedValueOnce(answer as never);
      return h;
    };
    const refused = { ...nothing, jobVariableErrors: [{ jobId: 'j1', reason: 'not_eligible' }] };

    it('resolves a repository thread in the scope of the thread, not of the job row', async () => {
      const h = threadHarness(threadScope, threadScope);

      expect((await h.ask()).jobVariables).toHaveLength(1);
      expect(h.reader.resolve).toHaveBeenCalledExactlyOnceWith({ projectId: 'p1', repoId: 'r1' });
    });

    it('resolves a project thread without a repository', async () => {
      const project = { ...threadScope, kind: 'PROJECT', repoId: null };
      const h = threadHarness(project, project);

      await h.ask();

      expect(h.reader.resolve).toHaveBeenCalledExactlyOnceWith({ projectId: 'p1', repoId: null });
    });

    // Not `not_eligible`: a runner reads that as "no variables" and would open the session.
    it('refuses an archived thread as not active, before any value is read', async () => {
      const h = threadHarness({ ...threadScope, active: false });
      expect(await h.ask()).toEqual({ ...nothing, jobVariableErrors: [{ jobId: 'j1', reason: 'job_not_active' }] });
      expect(h.reader.resolve).not.toHaveBeenCalled();
    });

    it('gives nothing to a thread archived while its values were read', async () => {
      const h = threadHarness(threadScope, { ...threadScope, active: false });
      expect(await h.ask()).toEqual({ ...nothing, jobVariableErrors: [{ jobId: 'j1', reason: 'job_not_active' }] });
      expect(h.recorder.record).not.toHaveBeenCalled();
    });

    it.each([[{ ...threadScope, mode: 'read' }], [{ ...threadScope, backendKind: 'acp' }], [null]])(
      'refuses %o before any value is read', async (scope) => {
        const h = threadHarness(scope);

        expect(await h.ask()).toEqual(refused);
        expect(h.reader.resolve).not.toHaveBeenCalled();
      },
    );

    it('gives nothing to a thread moved to read while its values were read', async () => {
      const h = threadHarness(threadScope, { ...threadScope, mode: 'read' });

      expect(await h.ask()).toEqual(refused);
      expect(h.recorder.record).not.toHaveBeenCalled();
    });
  });

  it.each(['store_unavailable', 'limit_exceeded'] as const)('answers the reader reason %s', async (reason) => {
    const h = harness();
    h.reader.resolve.mockResolvedValue({ ok: false, reason });

    expect(await h.ask()).toEqual({ ...nothing, jobVariableErrors: [{ jobId: 'j1', reason }] });
    expect(h.recorder.record).not.toHaveBeenCalled();
  });

  it('answers store_unavailable when the reader throws, and logs the job and error name only', async () => {
    const h = harness();
    h.reader.resolve.mockRejectedValue(new TypeError('value-of-A_ONE'));

    expect((await h.ask()).jobVariableErrors).toEqual([{ jobId: 'j1', reason: 'store_unavailable' }]);
    expect(Logger.prototype.warn).toHaveBeenCalledExactlyOnceWith('job variables not resolved for job j1: TypeError');
  });

  it('records each hand-out in bookkeeping with one secret.issued row', async () => {
    const h = harness();
    h.reader.resolve.mockResolvedValue({ ok: true, variables: [variable('A_ONE')], masked: [] });

    await h.ask();

    expect(h.recorder.record).toHaveBeenCalledExactlyOnceWith({ jobId: 'j1', secretId: 'secret-A_ONE', version: 2 });
    expect(h.calls).toContain('record:runner.job-variable-issue:1');
    expect(h.activity.record).toHaveBeenCalledExactlyOnceWith({
      actorType: 'RUNNER', actorId: 'runner1', action: 'secret.issued', entityType: 'secret',
      entityId: 'secret-A_ONE', jobId: 'j1', projectId: 'p1', responsibleUserId: 'u1',
      payload: { name: 'A_ONE', level: 'LOW', scope: 'PROJECT', version: 2 },
    });
  });

  it('records no activity row when the issue row already exists', async () => {
    const h = harness();
    h.recorder.record.mockResolvedValue(false);

    expect((await h.ask()).jobVariables).toHaveLength(1);
    expect(h.activity.record).not.toHaveBeenCalled();
  });

  it('withholds only the job whose hand-out could not be recorded', async () => {
    const h = harness([record(), record({ id: 'j2', projectId: 'p2' })]);
    h.recorder.record.mockImplementation(async ({ jobId }) => {
      if (jobId === 'j1') throw new RangeError('value-of-A_ONE');
      return true;
    });

    const result = await h.ask([{ jobId: 'j1', leaseEpoch: lease }, { jobId: 'j2', leaseEpoch: lease }]);

    expect(result.jobVariables.map((grant) => grant.jobId)).toEqual(['j2']);
    expect(result.jobVariableErrors).toEqual([{ jobId: 'j1', reason: 'store_unavailable' }]);
    expect(Logger.prototype.error).toHaveBeenCalledExactlyOnceWith('job variable hand-out not recorded for job j1: RangeError');
  });

  it('locks in jobId order and never reads the store while a transaction is open', async () => {
    const h = harness([record(), record({ id: 'j2', projectId: 'p2' })]);

    await h.ask([{ jobId: 'j2', leaseEpoch: lease }, { jobId: 'j1', leaseEpoch: lease }]);

    expect(h.calls.slice(0, 4)).toEqual(['lock:j1', 'lock:j2', 'resolve:p1:0', 'resolve:p2:0']);
  });

  describe('a job that changed while its values were read', () => {
    /** The store read is where time passes: what `change` does there is seen by the hand-out, not by the admission. */
    function changing(change: (jobs: FleetJobRecord[]) => void, variables = [variable('A_ONE')]) {
      const jobs = [record()];
      const h = harness(jobs);
      h.reader.resolve.mockImplementation(async () => {
        change(jobs);
        return { ok: true, variables, masked: [] };
      });
      return h;
    }
    const expectNothingRecorded = (h: ReturnType<typeof harness>) => {
      expect(h.recorder.record).not.toHaveBeenCalled();
      expect(h.activity.record).not.toHaveBeenCalled();
    };
    const newLease = (jobs: FleetJobRecord[]) => jobs.splice(0, 1, record({ leaseEpoch: lease + 1 }));

    it.each([
      ['variables', [variable('A_ONE')]],
      ['an empty list', []],
    ])('abandons a lease that no longer holds and gives no entry, with %s', async (_label, variables) => {
      const h = changing(newLease, variables);

      expect(await h.ask()).toEqual(nothing);
      expect(h.fence.abandon).toHaveBeenCalledExactlyOnceWith('runner1', expect.objectContaining({ leaseEpoch: lease + 1 }), lease);
      expectNothingRecorded(h);
    });

    it('answers job_not_active for a job that left the held states', async () => {
      const h = changing((jobs) => jobs.splice(0, 1, record({ state: FleetJobState.COMPLETED })));

      expect(await h.ask()).toEqual({ ...nothing, jobVariableErrors: [{ jobId: 'j1', reason: 'job_not_active' }] });
      expectNothingRecorded(h);
    });

    it.each([
      ['was disabled', (h: ReturnType<typeof harness>) => { h.runner.enabled = false; }],
      ['is gone', (h: ReturnType<typeof harness>) => { h.runners.splice(0); }],
    ])('answers job_not_active for a runner that %s', async (_label, change) => {
      const h = harness();
      h.reader.resolve.mockImplementation(async () => {
        change(h);
        return { ok: true, variables: [variable('A_ONE')], masked: [] };
      });

      expect(await h.ask()).toEqual({ ...nothing, jobVariableErrors: [{ jobId: 'j1', reason: 'job_not_active' }] });
      expect(h.repo.findPlacementRunners).toHaveBeenCalledExactlyOnceWith(['runner1']);
      expect(h.repo.lockRunners).not.toHaveBeenCalled();
      expectNothingRecorded(h);
    });

    it('answers job_not_active for a job whose cancel was requested', async () => {
      const h = changing((jobs) => jobs.splice(0, 1, record({ cancelRequestedAt: now })));

      expect(await h.ask()).toEqual({ ...nothing, jobVariableErrors: [{ jobId: 'j1', reason: 'job_not_active' }] });
      expectNothingRecorded(h);
    });

    it('answers not_eligible for a job whose command changed', async () => {
      const h = changing((jobs) => jobs.splice(0, 1, record({ command: FleetJobKind.PLAN })));

      expect(await h.ask()).toEqual({ ...nothing, jobVariableErrors: [{ jobId: 'j1', reason: 'not_eligible' }] });
      expectNothingRecorded(h);
    });

    it('puts a job that disappeared in unknownJobIds', async () => {
      const h = changing((jobs) => jobs.splice(0, 1));

      expect(await h.ask()).toEqual({ ...nothing, unknownJobIds: ['j1'] });
      expectNothingRecorded(h);
    });

    it('locks the job again before recording it', async () => {
      const h = harness();

      await h.ask();

      expect(h.calls.slice(0, 5)).toEqual(['lock:j1', 'resolve:p1:0', 'lock:j1', 'runner', 'record:runner.job-variable-issue:1']);
    });
  });

  describe('masked names', () => {
    const hosts = ['api.example.com'];
    const asking = [{ jobId: 'j1', leaseEpoch: lease, masked: true as const }];
    const withMasked = (jobs?: FleetJobRecord[]) => {
      const h = harness(jobs);
      h.reader.resolve.mockResolvedValue({
        ok: true,
        variables: [variable('A_ONE')],
        masked: [{ name: 'Z_KEY', hosts }, { name: 'M_KEY', hosts }],
      });
      return h;
    };
    const variables = [{ name: 'A_ONE', value: 'value-of-A_ONE' }];

    it('lists them in name order in the grant of a request that asked', async () => {
      const h = withMasked();

      expect((await h.ask(asking)).jobVariables).toEqual([
        { jobId: 'j1', variables, masked: [{ name: 'M_KEY', hosts }, { name: 'Z_KEY', hosts }] },
      ]);
    });

    it('answers an empty list when the job has none', async () => {
      const h = harness();

      expect((await h.ask(asking)).jobVariables[0]?.masked).toEqual([]);
    });

    it('leaves the key out for a request that did not ask', async () => {
      const h = withMasked();

      expect((await h.ask()).jobVariables).toStrictEqual([{ jobId: 'j1', variables }]);
    });

    it('leaves the key out for a thread', async () => {
      const h = withMasked([record({ command: FleetJobKind.THREAD })]);
      h.repo.findThreadVariableScope.mockResolvedValue(
        { active: true, action: 'SESSION', kind: 'REPO', mode: 'ask', backendKind: 'native', projectId: 'p1', repoId: 'r1' } as never,
      );

      expect((await h.ask(asking)).jobVariables).toStrictEqual([{ jobId: 'j1', variables }]);
    });

    it.each([
      ['first', [...asking, { jobId: 'j1', leaseEpoch: lease }]],
      ['last', [{ jobId: 'j1', leaseEpoch: lease }, ...asking]],
    ])('lists them for a repeated job when the request that asked is %s', async (_position, requests) => {
      const h = withMasked();

      const { jobVariables } = await h.ask(requests);

      expect(jobVariables).toHaveLength(1);
      expect(jobVariables[0]?.masked).toHaveLength(2);
    });

    it.each([
      ['first', [{ jobId: 'j1', leaseEpoch: lease - 1, masked: true as const }, { jobId: 'j1', leaseEpoch: lease }]],
      ['last', [{ jobId: 'j1', leaseEpoch: lease }, { jobId: 'j1', leaseEpoch: lease - 1, masked: true as const }]],
    ])('leaves the key out when only a stale lease asked, %s', async (_position, requests) => {
      const h = withMasked();

      expect((await h.ask(requests)).jobVariables).toStrictEqual([{ jobId: 'j1', variables }]);
      expect(h.fence.abandon).toHaveBeenCalledExactlyOnceWith('runner1', expect.objectContaining({ id: 'j1' }), lease - 1);
    });

    it('records no hand-out for a masked name', async () => {
      const h = withMasked();

      await h.ask(asking);

      expect(h.recorder.record).toHaveBeenCalledExactlyOnceWith({ jobId: 'j1', secretId: 'secret-A_ONE', version: 2 });
      expect(h.activity.record).toHaveBeenCalledTimes(1);
    });
  });

  it('answers a repeated job once', async () => {
    const h = harness();

    const result = await h.ask([{ jobId: 'j1', leaseEpoch: lease }, { jobId: 'j1', leaseEpoch: lease }]);

    expect(result.jobVariables).toHaveLength(1);
    expect(h.reader.resolve).toHaveBeenCalledTimes(1);
  });
});
