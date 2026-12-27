import { Logger } from '@nestjs/common';
import { createMock } from '@golevelup/ts-vitest';
import type { ITransactionManager } from '@nathapp/nestjs-data';
import { currentBookkeepingReason } from '../../action-context/audit-coverage';
import { FleetJobKind, FleetJobState } from '../../common/enums';
import type { FleetActivityService } from '../activity/fleet-activity.service';
import type { FleetJobRecord, IFleetJobRepository } from '../jobs/domain/fleet-job.domain';
import type { JobVariableReader, ValueRead } from '../secrets/job-variable.reader';
import type { Secret } from '../secrets/secret.domain';
import type { SecretIssueRecorder } from '../secrets/secret-issue.recorder';
import type { FenceService } from './fence.service';
import { MaskedValueGranter } from './masked-value.granter';

const lease = 3;
const now = new Date('2026-01-01T00:00:00.000Z');
const VALUE = 'sentinel-masked-value';

const record = (over: Partial<FleetJobRecord> = {}) => ({
  id: 'j1', projectId: 'p1', repoId: 'r1', runnerId: 'runner1', leaseEpoch: lease,
  command: FleetJobKind.RUN, state: FleetJobState.RUNNING, requestedById: 'u1', requestedByType: 'USER', ...over,
} as FleetJobRecord);

const secret = (name: string, over: Partial<Secret> = {}) =>
  ({ id: `secret-${name}`, name, version: 2, scope: 'PROJECT', storeId: 'bao', ...over }) as Secret;

const valueOf = (row: Secret, value = `${VALUE}-${row.name}`): ValueRead => ({
  kind: 'value',
  variable: { secretId: row.id, name: row.name, version: row.version, scope: row.scope, value },
});

const ask = (name = 'API_KEY', jobId = 'j1', leaseEpoch = lease) => ({ jobId, leaseEpoch, name });

function harness(jobs: FleetJobRecord[] = [record()]) {
  const calls: string[] = [];
  let openTransactions = 0;
  const repo = createMock<IFleetJobRepository>();
  repo.lockById.mockImplementation(async (id: string) => {
    calls.push(`lock:${id}`);
    return jobs.find((job) => job.id === id) ?? null;
  });
  const runner = { id: 'runner1', enabled: true };
  repo.findPlacementRunners.mockImplementation(async () =>
    [{ ...runner }] as Awaited<ReturnType<IFleetJobRepository['findPlacementRunners']>>);
  const fence = createMock<FenceService>();
  fence.holds.mockImplementation((job, runnerId, epoch) => job.runnerId === runnerId && job.leaseEpoch === epoch);
  const rows = new Map([['API_KEY', secret('API_KEY')], ['OTHER_KEY', secret('OTHER_KEY')]]);
  const reader = createMock<JobVariableReader>();
  reader.maskedRows.mockImplementation(async (_scope, names) =>
    new Map([...rows].filter(([name]) => names.includes(name))));
  reader.readMasked.mockImplementation(async (targets) => {
    calls.push(`read:${targets.length}:${openTransactions}`);
    return targets.map(({ row }) => valueOf(row));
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
  const granter = new MaskedValueGranter(repo, fence, tx, reader, recorder, activity);
  const grant = (requests = [ask()], enabled = true) => granter.grant('runner1', requests, enabled);
  return { calls, repo, runner, rows, fence, reader, recorder, activity, grant };
}

const nothing = { maskedValues: [], maskedValueErrors: [], unknownJobIds: [] };
const refused = (reason: string, name = 'API_KEY', jobId = 'j1') => ({
  ...nothing, maskedValueErrors: [{ jobId, name, reason }],
});

describe('MaskedValueGranter', () => {
  let logged: string[];

  beforeEach(() => {
    logged = [];
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation((message: unknown) => {
        logged.push(String(message));
      });
    }
  });
  afterEach(() => vi.restoreAllMocks());

  it('answers nothing and opens no work for no requests', async () => {
    const h = harness();

    expect(await h.grant([])).toEqual(nothing);
    expect(h.repo.lockById).not.toHaveBeenCalled();
  });

  it('hands out the value of the row that applies', async () => {
    const h = harness();

    expect(await h.grant()).toStrictEqual({
      ...nothing, maskedValues: [{ jobId: 'j1', name: 'API_KEY', value: `${VALUE}-API_KEY` }],
    });
    expect(h.reader.maskedRows).toHaveBeenCalledWith({ projectId: 'p1', repoId: 'r1' }, ['API_KEY']);
    expect(h.recorder.record).toHaveBeenCalledExactlyOnceWith({ jobId: 'j1', secretId: 'secret-API_KEY', version: 2 });
    expect(h.calls).toEqual(['lock:j1', 'read:1:0', 'lock:j1', 'record:runner.job-variable-issue:1']);
    expect(logged).toEqual([]);
  });

  it('records a second request of a version once', async () => {
    const h = harness();
    h.recorder.record.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    await h.grant();
    const second = await h.grant();

    expect(second.maskedValues).toHaveLength(1);
    expect(h.activity.record).toHaveBeenCalledExactlyOnceWith({
      actorType: 'RUNNER', actorId: 'runner1', action: 'secret.issued', entityType: 'secret',
      entityId: 'secret-API_KEY', jobId: 'j1', projectId: 'p1', responsibleUserId: 'u1',
      payload: { name: 'API_KEY', level: 'STANDARD', scope: 'PROJECT', version: 2 },
    });
  });

  it('refuses a name no masked row applies to', async () => {
    const h = harness();

    expect(await h.grant([ask('LOW_NAME')])).toEqual(refused('not_eligible', 'LOW_NAME'));
    expect(h.reader.readMasked).not.toHaveBeenCalled();
    expect(h.recorder.record).not.toHaveBeenCalled();
  });

  it.each([
    ['a thread', { command: FleetJobKind.THREAD }, 'not_eligible'],
    ['a review job', { command: FleetJobKind.REVIEW }, 'not_eligible'],
    ['a plan job', { command: FleetJobKind.PLAN }, 'not_eligible'],
    ['a config job', { command: FleetJobKind.CONFIG_EDIT }, 'not_eligible'],
    ['a cancelled job', { cancelRequestedAt: now }, 'job_not_active'],
    ['an ended job', { state: FleetJobState.COMPLETED }, 'job_not_active'],
  ])('refuses %s', async (_label, over, reason) => {
    const h = harness([record(over)]);

    expect(await h.grant()).toEqual(refused(reason));
    expect(h.reader.maskedRows).not.toHaveBeenCalled();
    expect(h.reader.readMasked).not.toHaveBeenCalled();
  });

  it.each([FleetJobKind.RUN, FleetJobKind.FIX, FleetJobKind.AGENT])('grants %s', async (command) => {
    const h = harness([record({ command })]);

    expect((await h.grant()).maskedValues).toHaveLength(1);
  });

  it('refuses a disabled runner', async () => {
    const h = harness();

    expect(await h.grant([ask()], false)).toEqual(refused('job_not_active'));
    expect(h.reader.readMasked).not.toHaveBeenCalled();
  });

  it('puts an unknown job in unknownJobIds only', async () => {
    const h = harness([]);

    expect(await h.grant()).toEqual({ ...nothing, unknownJobIds: ['j1'] });
    expect(h.reader.readMasked).not.toHaveBeenCalled();
  });

  it('gives nothing to a stale lease', async () => {
    const h = harness();

    expect(await h.grant([ask('API_KEY', 'j1', lease + 1)])).toEqual(nothing);
    expect(h.fence.abandon).toHaveBeenCalledExactlyOnceWith('runner1', expect.objectContaining({ id: 'j1' }), lease + 1);
    expect(h.reader.readMasked).not.toHaveBeenCalled();
    expect(h.recorder.record).not.toHaveBeenCalled();
  });

  it('gives nothing when the lease changes while the value is read', async () => {
    const jobs = [record()];
    const h = harness(jobs);
    h.reader.readMasked.mockImplementation(async (targets) => {
      jobs.splice(0, 1, record({ leaseEpoch: lease + 1 }));
      return targets.map(({ row }) => valueOf(row));
    });

    expect(await h.grant()).toEqual(nothing);
    expect(h.fence.abandon).toHaveBeenCalledTimes(1);
    expect(h.recorder.record).not.toHaveBeenCalled();
  });

  it.each([
    ['the job ends', 'job_not_active', (jobs: FleetJobRecord[]) => jobs.splice(0, 1, record({ state: FleetJobState.COMPLETED }))],
    ['a cancel is requested', 'job_not_active', (jobs: FleetJobRecord[]) => jobs.splice(0, 1, record({ cancelRequestedAt: now }))],
  ])('gives nothing when %s while the value is read', async (_label, reason, change) => {
    const jobs = [record()];
    const h = harness(jobs);
    h.reader.readMasked.mockImplementation(async (targets) => {
      change(jobs);
      return targets.map(({ row }) => valueOf(row));
    });

    expect(await h.grant()).toEqual(refused(reason));
    expect(h.recorder.record).not.toHaveBeenCalled();
  });

  it('gives nothing when the secret was disabled while its value was read', async () => {
    const h = harness();
    h.reader.readMasked.mockImplementation(async (targets) => {
      h.rows.delete('API_KEY');
      return targets.map(({ row }) => valueOf(row));
    });

    expect(await h.grant()).toEqual(refused('not_eligible'));
    expect(h.recorder.record).not.toHaveBeenCalled();
    expect(h.activity.record).not.toHaveBeenCalled();
  });

  it.each([
    ['another row', { id: 'secret-nearer' }],
    ['another version', { version: 3 }],
  ])('answers store_unavailable when %s applies after the read', async (_label, over) => {
    const h = harness();
    h.reader.readMasked.mockImplementation(async (targets) => {
      h.rows.set('API_KEY', secret('API_KEY', over));
      return targets.map(({ row }) => valueOf(row));
    });

    expect(await h.grant()).toEqual(refused('store_unavailable'));
    expect(h.recorder.record).not.toHaveBeenCalled();
  });

  it('answers a store failure without its text', async () => {
    const h = harness();
    h.reader.readMasked.mockResolvedValue([
      { kind: 'failed', secretId: 'secret-API_KEY', storeId: 'bao', detail: 'status 503' },
    ]);

    expect(await h.grant()).toStrictEqual(refused('store_unavailable'));
    expect(logged).toEqual(['masked value not read: secret secret-API_KEY on store bao: status 503']);
    expect(h.recorder.record).not.toHaveBeenCalled();
  });

  it('answers store_unavailable for a row dropped during the read', async () => {
    const h = harness();
    h.reader.readMasked.mockResolvedValue([{ kind: 'dropped' }]);

    expect(await h.grant()).toEqual(refused('store_unavailable'));
  });

  it('answers store_unavailable when the read throws, and logs the error name only', async () => {
    const h = harness();
    h.reader.readMasked.mockRejectedValue(new TypeError(VALUE));

    expect(await h.grant()).toEqual(refused('store_unavailable'));
    expect(logged).toEqual(['masked values not read: TypeError']);
  });

  it.each([['a line break', 'two\nlines'], ['an empty value', ''], ['a value too long', 'a'.repeat(8193)]])(
    'refuses a stored value that does not fit: %s', async (_label, value) => {
      const h = harness();
      h.reader.readMasked.mockImplementation(async (targets) => targets.map(({ row }) => valueOf(row, value)));

      expect(await h.grant()).toStrictEqual(refused('not_usable'));
      expect(h.recorder.record).not.toHaveBeenCalled();
    },
  );

  it('locks each job once per phase, in jobId order, for several names', async () => {
    const h = harness([record(), record({ id: 'j2' })]);

    const result = await h.grant([ask('OTHER_KEY', 'j2'), ask('OTHER_KEY'), ask('API_KEY')]);

    expect(result.maskedValues.map(({ jobId, name }) => `${jobId}:${name}`)).toEqual([
      'j1:API_KEY', 'j1:OTHER_KEY', 'j2:OTHER_KEY',
    ]);
    expect(h.calls.filter((call) => !call.startsWith('record'))).toEqual([
      'lock:j1', 'lock:j2', 'read:3:0', 'lock:j1', 'lock:j2',
    ]);
  });

  it('lists the rows of a job once per phase, however many names it asks for', async () => {
    const h = harness([record(), record({ id: 'j2' })]);

    await h.grant([ask('API_KEY'), ask('OTHER_KEY'), ask('API_KEY', 'j2'), ask('OTHER_KEY', 'j2')]);

    expect(h.reader.maskedRows.mock.calls.map(([, names]) => names)).toEqual(
      Array.from({ length: 4 }, () => ['API_KEY', 'OTHER_KEY']),
    );
  });

  it('answers a repeated request once', async () => {
    const h = harness();

    const result = await h.grant([ask(), ask()]);

    expect(result.maskedValues).toHaveLength(1);
    expect(h.recorder.record).toHaveBeenCalledTimes(1);
  });

  it('withholds only the job whose hand-out could not be recorded', async () => {
    const h = harness([record(), record({ id: 'j2' })]);
    h.recorder.record.mockImplementation(async ({ jobId }) => {
      if (jobId === 'j1') throw new RangeError(VALUE);
      return true;
    });

    const result = await h.grant([ask(), ask('API_KEY', 'j2')]);

    expect(result.maskedValues.map((entry) => entry.jobId)).toEqual(['j2']);
    expect(result.maskedValueErrors).toEqual([{ jobId: 'j1', name: 'API_KEY', reason: 'store_unavailable' }]);
    expect(logged).toEqual(['masked value hand-out not recorded for job j1: RangeError']);
  });
});
