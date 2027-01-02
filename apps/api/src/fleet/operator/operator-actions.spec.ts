/**
 * `reflect-metadata` is loaded first: `@SystemWriter` writes the run's key through
 * `Reflect.defineMetadata` and `runAsSystemWriter` reads it back.
 */
import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import type { OutboxEventInput, OutboxService } from '@nathapp/nestjs-outbox';
import { currentContext } from '../../action-context/action-context';
import type { AuditRecordInput } from '../../audit/audit-recorder.service';
import { testFleetConfig } from '../../common/test-helpers/fleet-config';
import type { IFleetConfig } from '../../config/fleet.config';
import type { CiRerunService, PreparedCiRerun } from '../ci-runs/ci-rerun.service';
import type { AttentionCheck } from '../dashboard/dashboard.service';
import type { AttentionItem, AttentionKind } from '../dashboard/dashboard.types';
import type { FleetJobRecord, IFleetJobRepository } from '../jobs/domain/fleet-job.domain';
import type { BudgetCancelResult, FleetJobsService } from '../jobs/fleet-jobs.service';
import { FLEET_OPERATOR_ACTION } from '../../notifications/fleet/fleet-notification-events';
import type { RunnersService } from '../runners/runners.service';
import type { IOperatorActionRepository, OperatorActionRecord } from './domain/operator-action.domain';
import { GithubRateLimitedException } from '../git-broker/github-rate-limit';
import { OperatorActions } from './operator-actions';

const NOW = new Date('2027-05-01T12:00:00.000Z');
/** The oldest cancel the restart tests are asked for: a minute and a half before `NOW`. */
const IGNORED_CANCEL = new Date('2027-05-01T11:58:30.000Z');

const ON: ReadonlySet<AttentionKind> = new Set<AttentionKind>(['job_silent']);
const RESTART_ON: ReadonlySet<AttentionKind> = new Set<AttentionKind>(['runner_unhealthy']);
const RERUN_ON: ReadonlySet<AttentionKind> = new Set<AttentionKind>(['ci_timed_out']);
/** operator-leftovers US-013: the check a leftover stop is started for. */
const LEFTOVER_ON: ReadonlySet<AttentionKind> = new Set<AttentionKind>(['job_leftover']);

const check = (items: AttentionItem[] = []): AttentionCheck => ({
  items,
  partialKinds: new Set<AttentionKind>(),
});

const silentItem = (jobId: string, silentSec: number): AttentionItem => ({
  key: `job_silent:${jobId}`,
  kind: 'job_silent',
  severity: 'error',
  subjectType: 'job',
  subjectId: jobId,
  subjectName: `feature-${jobId}`,
  projectSlug: 'web',
  since: '2027-05-01T11:30:00.000Z',
  stage: 'running',
  silentSec,
});

const jobRecord = (over: Partial<FleetJobRecord> = {}): FleetJobRecord => ({
  id: 'job-1',
  projectId: 'p1',
  repoId: 'repo-1',
  feature: 'feature-job-1',
  command: 'RUN',
  state: 'RUNNING',
  leaseEpoch: 1,
  cancelReason: null,
  requestedById: 'user-1',
  requestedByType: 'USER',
  finishedAt: null,
  ...over,
} as unknown as FleetJobRecord);

const pendingStop = (id: string, jobId: string, over: Partial<OperatorActionRecord> = {}): OperatorActionRecord => ({
  id,
  kind: 'stop_job',
  key: `stop_job:${jobId}:1`,
  subjectId: jobId,
  subjectName: `feature-${jobId}`,
  projectId: 'p1',
  projectSlug: 'web',
  evidence: { silentSec: 1801, leaseEpoch: 1, repo: 'acme/app', requestedById: 'user-1', requestedByType: 'USER' },
  outcome: 'pending',
  startedAt: NOW,
  finishedAt: null,
  ...over,
});

const pendingLeftover = (id: string, jobId: string, over: Partial<OperatorActionRecord> = {}): OperatorActionRecord => ({
  id,
  kind: 'stop_leftovers',
  key: `stop_leftovers:runner-1:${jobId}:3`,
  subjectId: jobId,
  subjectName: `feature-${jobId}`,
  projectId: 'p1',
  projectSlug: 'web',
  evidence: { runnerId: 'runner-1', runnerName: 'box-1', leaseEpoch: 3, repo: 'acme/app', processes: 2, programs: ['bun'] },
  outcome: 'pending',
  startedAt: NOW,
  finishedAt: null,
  ...over,
});

const pendingRestart = (id: string, runnerId: string, over: Partial<OperatorActionRecord> = {}): OperatorActionRecord => ({
  id,
  kind: 'restart_runner',
  key: `restart_runner:${runnerId}:${IGNORED_CANCEL.toISOString()}`,
  subjectId: runnerId,
  subjectName: `runner-${runnerId}`,
  projectId: null,
  projectSlug: null,
  evidence: { ignoredCancels: 1, bootId: 'boot-1' },
  outcome: 'pending',
  startedAt: NOW,
  finishedAt: null,
  ...over,
});

/** US-009: a pending rerun_ci as `findPending` answers it — its subject is the stored run's row id. */
const pendingRerun = (id: string, rowId: string, over: Partial<OperatorActionRecord> = {}): OperatorActionRecord => ({
  id,
  kind: 'rerun_ci',
  key: `rerun_ci:${rowId}`,
  subjectId: rowId,
  subjectName: 'CI on #12',
  projectId: 'p1',
  projectSlug: 'web',
  evidence: { repo: 'acme/web', prNumber: 12, url: 'https://github.com/acme/web/actions/runs/1001', jobs: ['test'] },
  outcome: 'pending',
  startedAt: NOW,
  finishedAt: null,
  ...over,
});

/** A runner item of the condition a restart is started for (US-002). */
const unresponsiveItem = (runnerId: string): AttentionItem => ({
  key: `runner_unhealthy:${runnerId}`,
  kind: 'runner_unhealthy',
  severity: 'error',
  subjectType: 'runner',
  subjectId: runnerId,
  subjectName: `runner-${runnerId}`,
  projectSlug: null,
  since: IGNORED_CANCEL.toISOString(),
  conditions: [{ type: 'unresponsive', ignoredCancels: 1 }],
});

const CANCELLATION: BudgetCancelResult = { cancelled: [], requested: ['job-1'], live: [], wake: ['runner-1'] };

/** US-008: a stored CI run that ran out of time, as the dashboard's check reports it. */
const timedOutRunItem = (rowId: string, over: Partial<AttentionItem> = {}): AttentionItem => ({
  key: `ci_timed_out:${rowId}`,
  kind: 'ci_timed_out',
  severity: 'warning',
  subjectType: 'ci_run',
  subjectId: rowId,
  subjectName: 'CI on #12',
  projectSlug: 'web',
  since: '2027-05-01T11:30:00.000Z',
  ciRun: {
    repo: 'acme/web', prNumber: 12, url: 'https://github.com/acme/web/actions/runs/1001',
    jobs: ['test'], blockedBy: null, state: 'timed_out',
  },
  ...over,
});

/**
 * operator-leftovers US-010: a job_leftover item whose job ended eleven minutes before `NOW` — past the
 * default leftover limit of ten minutes. `since` is the job's `finishedAt`.
 */
const leftoverItem = (jobId: string, over: Partial<AttentionItem> = {}): AttentionItem => ({
  key: `job_leftover:runner-1:${jobId}`,
  kind: 'job_leftover',
  severity: 'warning',
  subjectType: 'job',
  subjectId: jobId,
  subjectName: `feature-${jobId}`,
  projectSlug: 'web',
  since: new Date(NOW.getTime() - 11 * 60_000).toISOString(),
  runnerId: 'runner-1',
  runnerName: 'box-1',
  leftover: { processes: 2, programs: ['bun', 'node'] },
  ...over,
});

/** A terminal job of the leftover tests: the one a pending stop of it is decided against. It ended eleven minutes
 * before `NOW`, so it is past the default ten-minute limit, as the `job_leftover` item that names it says. */
const finishedJob = (over: Partial<FleetJobRecord> = {}): FleetJobRecord =>
  jobRecord({
    id: 'job-1', state: 'COMPLETED', leaseEpoch: 3, feature: 'feature-job-1',
    finishedAt: new Date(NOW.getTime() - 11 * 60_000), ...over,
  });

/** What `requestLeftoverStop` answers for a runner that reported the job: its name and the report. */
const LEFTOVER_REPORT = { name: 'box-1', processes: 2, programs: ['bun', 'node'] };

/** What `CiRerunService.prepare` answers for such a row: the subject, the evidence and the token. */
const preparedRerun = (rowId: string, over: Partial<PreparedCiRerun> = {}): PreparedCiRerun => ({
  id: rowId,
  projectId: 'p1',
  subjectName: 'CI on #12',
  owner: 'acme',
  name: 'web',
  runId: '1001',
  prNumber: 12,
  repo: 'acme/web',
  url: 'https://github.com/acme/web/actions/runs/1001',
  jobs: ['test'],
  token: 'sentinel-rerun-token',
  ...over,
});

/** Nothing is stored and no read fails: every test overrides what it is about. */
function harness(over: {
  config?: Partial<IFleetConfig>;
  pending?: OperatorActionRecord[];
  /** The jobs as the settler reads them, by id; an id that is absent does not exist. */
  jobs?: Record<string, FleetJobRecord | null>;
} = {}) {
  const repo = {
    listSwitches: vi.fn<IOperatorActionRepository['listSwitches']>(async () => []),
    lockSwitch: vi.fn<IOperatorActionRepository['lockSwitch']>(async () => true),
    setSwitch: vi.fn<IOperatorActionRepository['setSwitch']>(async () => undefined),
    create: vi.fn<IOperatorActionRepository['create']>(async () => 'act-1'),
    findPending: vi.fn<IOperatorActionRepository['findPending']>(async () => over.pending ?? []),
    finish: vi.fn<IOperatorActionRepository['finish']>(async () => true),
    discard: vi.fn<IOperatorActionRepository['discard']>(async () => true),
    lastRestartAt: vi.fn<IOperatorActionRepository['lastRestartAt']>(async () => null),
    purgeFinished: vi.fn<IOperatorActionRepository['purgeFinished']>(async () => 0),
  };
  const jobs = {
    cancelForOperator: vi.fn<FleetJobsService['cancelForOperator']>(async (jobId) => ({
      job: jobRecord({ id: jobId, feature: `feature-${jobId}` }),
      cancellation: { ...CANCELLATION, requested: [jobId] },
    })),
    publishCancellation: vi.fn<FleetJobsService['publishCancellation']>(() => undefined),
  };
  const jobRepo = {
    // Review B5: the settlement reads the job (or the runner) under its row lock, inside its transaction.
    lockById: vi.fn<IFleetJobRepository['lockById']>(async (id) => over.jobs?.[id] ?? null),
    // US-013: the leftover stop reads the job without a lock, after the runner's row is locked.
    findById: vi.fn<IFleetJobRepository['findById']>(async (id) => over.jobs?.[id] ?? null),
    findRepo: vi.fn<IFleetJobRepository['findRepo']>(
      async () => ({ owner: 'acme', name: 'app' }) as unknown as Awaited<ReturnType<IFleetJobRepository['findRepo']>>,
    ),
  };
  const audit = { record: vi.fn<(entry: AuditRecordInput) => Promise<void>>(async () => undefined) };
  const outbox = { record: vi.fn<(event: OutboxEventInput) => Promise<void>>(async () => undefined) };
  const runners = {
    requestOperatorRestart: vi.fn<RunnersService['requestOperatorRestart']>(async () => null),
    // operator-leftovers US-013: nothing is queued on a runner until a test says what the report holds.
    requestLeftoverStop: vi.fn<RunnersService['requestLeftoverStop']>(async () => null),
    wakeRunner: vi.fn<RunnersService['wakeRunner']>(() => undefined),
    recordRestartStarted: vi.fn<RunnersService['recordRestartStarted']>(async () => undefined),
    restartState: vi.fn<RunnersService['restartState']>(async () => null),
    clearRestartRequest: vi.fn<RunnersService['clearRestartRequest']>(async () => undefined),
    leftoverState: vi.fn<RunnersService['leftoverState']>(async () => ({ reportedAt: NOW, present: true })),
    clearLeftoverStop: vi.fn<RunnersService['clearLeftoverStop']>(async () => undefined),
  };
  const txManager = {
    // Every transaction is the caller's: the callback's own rejections roll the work back.
    run: <T>(fn: () => Promise<T>): Promise<T> => fn(),
    getClient: () => undefined,
    isInTransaction: () => true,
  };
  /** Nothing to rerun until a test says so: no other case of this file starts a CI rerun. */
  const ciReruns = {
    prepare: vi.fn<CiRerunService['prepare']>(async () => null),
    claim: vi.fn<CiRerunService['claim']>(async () => true),
    send: vi.fn<CiRerunService['send']>(async () => 'sent' as const),
    release: vi.fn<CiRerunService['release']>(async () => undefined),
    // US-009: nothing is settled until a test says what the poller stored.
    outcome: vi.fn<CiRerunService['outcome']>(async () => null),
  };
  const config = testFleetConfig(over.config);
  const actions = new OperatorActions(
    repo as unknown as IOperatorActionRepository,
    txManager as never,
    jobs as unknown as FleetJobsService,
    jobRepo as unknown as IFleetJobRepository,
    audit as never,
    config,
    runners as unknown as RunnersService,
    outbox as unknown as OutboxService,
    ciReruns as unknown as CiRerunService,
  );
  return { actions, repo, jobs, jobRepo, audit, outbox, runners, ciReruns };
}

describe('OperatorActions', () => {
  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('runs as the operator system component the catalog key names', async () => {
    const h = harness();
    let seen: ReturnType<typeof currentContext>;
    h.jobs.cancelForOperator.mockImplementation(async (jobId) => {
      seen = currentContext();
      return { job: jobRecord({ id: jobId }), cancellation: { ...CANCELLATION, requested: [jobId] } };
    });

    await h.actions.run(check([silentItem('job-1', 1801)]), ON, NOW);

    expect(seen).toMatchObject({ actor: { type: 'SYSTEM', id: 'operator' }, origin: 'system' });
  });

  it('AC-7: starts no stop for an item of 599 seconds when the limits are 60 and 600', async () => {
    const h = harness({ config: { jobStopSilentSec: 60, jobSilentErrorSec: 600 } });

    await h.actions.run(check([silentItem('job-1', 599)]), ON, NOW);

    expect(h.jobs.cancelForOperator).not.toHaveBeenCalled();
    expect(h.repo.create).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('AC-7: starts a stop once the silence passes that larger limit, with the limit as silentBefore', async () => {
    const h = harness({ config: { jobStopSilentSec: 60, jobSilentErrorSec: 600 } });

    await h.actions.run(check([silentItem('job-1', 601)]), ON, NOW);

    expect(h.jobs.cancelForOperator).toHaveBeenCalledWith(
      'job-1',
      new Date(NOW.getTime() - 600_000),
      NOW,
    );
  });

  it('starts one pending stop with the job evidence and one audit entry', async () => {
    const h = harness();
    h.jobs.cancelForOperator.mockResolvedValue({
      job: jobRecord({ id: 'job-1', feature: 'feature-job-1', leaseEpoch: 3, projectId: 'p1' }),
      cancellation: CANCELLATION,
    });

    await h.actions.run(check([silentItem('job-1', 1801)]), ON, NOW);

    expect(h.repo.create).toHaveBeenCalledWith({
      kind: 'stop_job',
      key: 'stop_job:job-1:3',
      subjectId: 'job-1',
      subjectName: 'feature-job-1',
      projectId: 'p1',
      evidence: {
        silentSec: 1801,
        leaseEpoch: 3,
        repo: 'acme/app',
        requestedById: 'user-1',
        requestedByType: 'USER',
      },
      startedAt: NOW,
    });
    expect(h.audit.record).toHaveBeenCalledWith(expect.objectContaining({
      key: 'system.operator.act',
      resourceType: 'fleet-job',
      resourceId: 'job-1',
      projectId: 'p1',
      summary: 'stop requested',
    }));
    expect(h.jobs.publishCancellation).toHaveBeenCalledWith(CANCELLATION);
  });

  it('does nothing for a stop item of another stage, of another kind, or of another check that is on', async () => {
    const h = harness();
    const starting: AttentionItem = { ...silentItem('job-1', 4000), stage: 'starting' };

    await h.actions.run(check([starting, { ...silentItem('job-2', 4000), kind: 'job_long' }]), ON, NOW);
    await h.actions.run(check([silentItem('job-3', 4000)]), new Set<AttentionKind>(['job_long']), NOW);

    expect(h.jobs.cancelForOperator).not.toHaveBeenCalled();
  });

  it('starts nothing while the switch stop_job is off', async () => {
    const h = harness();
    h.repo.lockSwitch.mockResolvedValue(false);

    await h.actions.run(check([silentItem('job-1', 1801)]), ON, NOW);

    expect(h.repo.lockSwitch).toHaveBeenCalledWith('stop_job');
    expect(h.jobs.cancelForOperator).not.toHaveBeenCalled();
    expect(h.repo.create).not.toHaveBeenCalled();
  });

  it('writes nothing and publishes nothing when the action key exists already', async () => {
    const h = harness();
    h.repo.create.mockResolvedValue(null);

    await h.actions.run(check([silentItem('job-1', 1801)]), ON, NOW);

    expect(h.repo.create).toHaveBeenCalledTimes(1);
    expect(h.audit.record).not.toHaveBeenCalled();
    expect(h.jobs.publishCancellation).not.toHaveBeenCalled();
  });

  it('starts nothing when the job does not qualify for a cancel', async () => {
    const h = harness();
    h.jobs.cancelForOperator.mockResolvedValue(null);

    await h.actions.run(check([silentItem('job-1', 1801)]), ON, NOW);

    expect(h.repo.create).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('AC-10: a pending stop whose job is COMPLETED becomes ended', async () => {
    const h = harness({
      pending: [pendingStop('act-1', 'job-1')],
      jobs: { 'job-1': jobRecord({ state: 'COMPLETED' }) },
    });

    await h.actions.run(check(), ON, NOW);

    expect(h.repo.finish).toHaveBeenCalledWith('act-1', 'ended', NOW);
    expect(h.audit.record).toHaveBeenCalledWith(expect.objectContaining({
      key: 'system.operator.act',
      resourceType: 'fleet-job',
      resourceId: 'job-1',
      projectId: 'p1',
      summary: 'stop: ended',
    }));
  });

  it('AC-10: a pending stop whose job does not exist becomes ended', async () => {
    const h = harness({ pending: [pendingStop('act-1', 'job-gone')], jobs: {} });

    await h.actions.run(check(), ON, NOW);

    expect(h.repo.finish).toHaveBeenCalledWith('act-1', 'ended', NOW);
    expect(h.audit.record).toHaveBeenCalledWith(expect.objectContaining({ summary: 'stop: ended' }));
  });

  it('settles a stop as stopped for a CANCELLED job and for a CRASHED one the operator ended', async () => {
    const h = harness({
      pending: [pendingStop('act-1', 'job-1'), pendingStop('act-2', 'job-2')],
      jobs: {
        'job-1': jobRecord({ id: 'job-1', state: 'CANCELLED' }),
        'job-2': jobRecord({ id: 'job-2', state: 'CRASHED', cancelReason: 'stopped by operator' }),
      },
    });

    await h.actions.run(check(), ON, NOW);

    expect(h.repo.finish.mock.calls).toEqual([['act-1', 'stopped', NOW], ['act-2', 'stopped', NOW]]);
  });

  it('leaves a pending stop pending while the job runs and the limit has not passed', async () => {
    const h = harness({ pending: [pendingStop('act-1', 'job-1', { startedAt: NOW })], jobs: { 'job-1': jobRecord() } });

    // 2 x runnerCancelSec (600 s under test) to the second.
    await h.actions.run(check(), ON, new Date(NOW.getTime() + 1_200_000));

    expect(h.repo.finish).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('settles a stop as not_stopped one second past twice the runner cancel limit', async () => {
    const h = harness({ pending: [pendingStop('act-1', 'job-1', { startedAt: NOW })], jobs: { 'job-1': jobRecord() } });
    const later = new Date(NOW.getTime() + 1_201_000);

    await h.actions.run(check(), ON, later);

    expect(h.repo.finish).toHaveBeenCalledWith('act-1', 'not_stopped', later);
  });

  it('settles a pending restart with the runner, never with the job a stop reads', async () => {
    const h = harness({ pending: [pendingRestart('act-1', 'runner-1')] });
    h.runners.restartState.mockResolvedValue({ bootId: 'boot-2' });

    await h.actions.run(check(), ON, NOW);

    expect(h.jobRepo.lockById).not.toHaveBeenCalled();
    expect(h.runners.restartState).toHaveBeenCalledWith('runner-1');
    expect(h.repo.finish).toHaveBeenCalledWith('act-1', 'restarted', NOW);
    expect(h.audit.record).toHaveBeenCalledWith(expect.objectContaining({
      key: 'system.operator.act', resourceType: 'fleet-runner', resourceId: 'runner-1', projectId: null,
      summary: 'restart: restarted',
    }));
  });

  it('a pending restart of a runner that kept its boot id stays pending until the limit passes', async () => {
    const h = harness({ pending: [pendingRestart('act-1', 'runner-1')] });
    h.runners.restartState.mockResolvedValue({ bootId: 'boot-1' });

    await h.actions.run(check(), ON, new Date(NOW.getTime() + 300_000));

    expect(h.runners.restartState).toHaveBeenCalledWith('runner-1');
    expect(h.repo.finish).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('settles a restart as not_restarted one second past five minutes and clears the request', async () => {
    const h = harness({ pending: [pendingRestart('act-1', 'runner-1')] });
    h.runners.restartState.mockResolvedValue({ bootId: 'boot-1' });
    const later = new Date(NOW.getTime() + 301_000);

    await h.actions.run(check(), ON, later);

    expect(h.repo.finish).toHaveBeenCalledWith('act-1', 'not_restarted', later);
    // Review B3: only the request this action stamped is cleared — a request another cancel episode stamped
    // meanwhile stays on the runner for its next sync.
    expect(h.runners.clearRestartRequest).toHaveBeenCalledWith('runner-1', NOW);
    expect(h.audit.record).toHaveBeenCalledWith(expect.objectContaining({ summary: 'restart: not_restarted' }));
  });

  it('review B5: decides both outcomes from the row the settlement transaction locked', async () => {
    const h = harness({
      pending: [pendingStop('act-1', 'job-1'), pendingRestart('act-2', 'runner-1')],
      jobs: { 'job-1': jobRecord({ state: 'CANCELLED' }) },
    });
    let inTx = false;
    const actions = new OperatorActions(
      h.repo as unknown as IOperatorActionRepository,
      { run: async <T>(fn: () => Promise<T>): Promise<T> => { inTx = true; try { return await fn(); } finally { inTx = false; } }, getClient: () => undefined, isInTransaction: () => inTx } as never,
      h.jobs as unknown as FleetJobsService,
      h.jobRepo as unknown as IFleetJobRepository, h.audit as never, testFleetConfig(),
      h.runners as unknown as RunnersService, h.outbox as unknown as OutboxService,
      h.ciReruns as unknown as CiRerunService,
    );
    const lockedInsideTx: boolean[] = [];
    h.jobRepo.lockById.mockImplementation(async () => {
      lockedInsideTx.push(inTx);
      return jobRecord({ state: 'CANCELLED' });
    });
    h.runners.restartState.mockImplementation(async () => {
      lockedInsideTx.push(inTx);
      return { bootId: 'boot-2' };
    });

    await actions.run(check(), ON, NOW);

    // Neither read happens before the transaction the outcome is persisted in.
    expect(lockedInsideTx).toEqual([true, true]);
    expect(h.repo.finish.mock.calls).toEqual([['act-1', 'stopped', NOW], ['act-2', 'restarted', NOW]]);
  });

  it('AC-13: a stop that fails to settle is logged and the next pending action still settles', async () => {
    const h = harness({
      pending: [pendingStop('act-1', 'job-1'), pendingStop('act-2', 'job-2')],
      jobs: {
        'job-1': jobRecord({ id: 'job-1', state: 'CANCELLED' }),
        'job-2': jobRecord({ id: 'job-2', state: 'CANCELLED' }),
      },
    });
    h.repo.finish.mockImplementation(async (id) => {
      if (id === 'act-1') throw new Error('deadlock detected');
      return true;
    });
    const logged = vi.mocked(Logger.prototype.error);

    await expect(h.actions.run(check(), ON, NOW)).resolves.toBeUndefined();

    expect(logged).toHaveBeenCalledWith(expect.stringContaining('deadlock detected'));
    expect(h.repo.finish).toHaveBeenCalledWith('act-2', 'stopped', NOW);
    expect(h.audit.record).toHaveBeenCalledWith(expect.objectContaining({ resourceId: 'job-2', summary: 'stop: stopped' }));
  });

  it('AC-12: a stop that fails to start is logged and the next item still starts', async () => {
    const h = harness();
    h.jobs.cancelForOperator.mockImplementation(async (jobId) => {
      if (jobId === 'job-1') throw new Error('job row unavailable');
      return { job: jobRecord({ id: jobId, feature: `feature-${jobId}` }), cancellation: { ...CANCELLATION, requested: [jobId] } };
    });
    const logged = vi.mocked(Logger.prototype.error);

    await expect(
      h.actions.run(check([silentItem('job-1', 1801), silentItem('job-2', 1801)]), ON, NOW),
    ).resolves.toBeUndefined();

    expect(logged).toHaveBeenCalledWith(expect.stringContaining('job row unavailable'));
    expect(h.repo.create).toHaveBeenCalledTimes(1);
    expect(h.repo.create).toHaveBeenCalledWith(expect.objectContaining({ subjectId: 'job-2' }));
    expect(h.jobs.publishCancellation).toHaveBeenCalledTimes(1);
  });

  it('US-014: cleans a terminal attempt when a newer runner report omits the job', async () => {
    const h = harness({ pending: [pendingLeftover('act-1', 'job-1')], jobs: { 'job-1': finishedJob() } });
    h.runners.leftoverState.mockResolvedValue({ reportedAt: new Date(NOW.getTime() + 1), present: false });

    await h.actions.run(check(), ON, NOW);

    expect(h.runners.leftoverState).toHaveBeenCalledWith('runner-1', 'job-1');
    expect(h.jobRepo.findById).toHaveBeenCalledWith('job-1');
    expect(h.repo.finish).toHaveBeenCalledWith('act-1', 'cleaned', NOW);
    expect(h.runners.clearLeftoverStop).not.toHaveBeenCalled();
    expect(h.audit.record).toHaveBeenCalledWith(expect.objectContaining({ summary: 'leftover stop: cleaned' }));
    expect(h.outbox.record).not.toHaveBeenCalled();
  });

  it('US-014: leaves an old report pending before timeout and clears an expired still-reported stop', async () => {
    const h = harness({
      pending: [pendingLeftover('act-1', 'job-1', { startedAt: new Date(NOW.getTime() + 1_000) }), pendingLeftover('act-2', 'job-2')],
      jobs: { 'job-1': finishedJob(), 'job-2': finishedJob({ id: 'job-2' }) },
    });
    h.runners.leftoverState
      .mockResolvedValueOnce({ reportedAt: NOW, present: false })
      .mockResolvedValueOnce({ reportedAt: NOW, present: true });
    const later = new Date(NOW.getTime() + 300_001);

    await h.actions.run(check(), ON, later);

    expect(h.repo.finish).toHaveBeenCalledTimes(1);
    expect(h.repo.finish).toHaveBeenCalledWith('act-2', 'not_cleaned', later);
    expect(h.runners.clearLeftoverStop).toHaveBeenCalledWith('runner-1', 'job-2');
    expect(h.audit.record).toHaveBeenCalledWith(expect.objectContaining({ summary: 'leftover stop: not_cleaned' }));
  });

  it('AC-1: ends a pending stop when the job is running, regardless of a newer report omitting it', async () => {
    const h = harness({ pending: [pendingLeftover('act-1', 'job-1')], jobs: { 'job-1': jobRecord({ leaseEpoch: 3 }) } });
    h.runners.leftoverState.mockResolvedValue({ reportedAt: new Date(NOW.getTime() + 1), present: false });

    await h.actions.run(check(), ON, NOW);

    expect(h.repo.finish).toHaveBeenCalledWith('act-1', 'ended', NOW);
    expect(h.runners.clearLeftoverStop).toHaveBeenCalledWith('runner-1', 'job-1');
  });

  it('AC-6: marks a terminal same-attempt stop not_cleaned when its runner is gone', async () => {
    const h = harness({ pending: [pendingLeftover('act-1', 'job-1')], jobs: { 'job-1': finishedJob() } });
    h.runners.leftoverState.mockResolvedValue(null);

    await h.actions.run(check(), ON, new Date(NOW.getTime() + 300_001));

    expect(h.repo.finish).toHaveBeenCalledWith('act-1', 'not_cleaned', new Date(NOW.getTime() + 300_001));
    expect(h.runners.clearLeftoverStop).toHaveBeenCalledWith('runner-1', 'job-1');
    expect(h.audit.record).toHaveBeenCalledWith(expect.objectContaining({ summary: 'leftover stop: not_cleaned' }));
  });

  it('US-014: ends a changed job attempt before considering report freshness and clears its queued id', async () => {
    const h = harness({
      pending: [pendingLeftover('act-1', 'job-1')],
      jobs: { 'job-1': finishedJob({ leaseEpoch: 4 }) },
    });
    h.runners.leftoverState.mockResolvedValue({ reportedAt: new Date(NOW.getTime() + 1), present: false });

    await h.actions.run(check(), ON, NOW);

    expect(h.repo.finish).toHaveBeenCalledWith('act-1', 'ended', NOW);
    expect(h.runners.clearLeftoverStop).toHaveBeenCalledWith('runner-1', 'job-1');
    expect(h.audit.record).toHaveBeenCalledWith(expect.objectContaining({ summary: 'leftover stop: ended' }));
  });

  it('AC-11: processes a pending stop_leftovers alongside a restart whose boot id has changed', async () => {
    const h = harness({
      pending: [pendingRestart('act-1', 'runner-1'), pendingLeftover('act-2', 'job-1')],
      jobs: { 'job-1': finishedJob() },
    });
    h.runners.restartState.mockResolvedValue({ bootId: 'boot-2' });
    h.runners.leftoverState.mockResolvedValue({ reportedAt: new Date(NOW.getTime() + 1), present: false });

    await h.actions.run(check(), ON, NOW);

    expect(h.repo.finish.mock.calls).toEqual([['act-1', 'restarted', NOW], ['act-2', 'cleaned', NOW]]);
  });

  it('AC-8: logs one failed leftover settlement and continues to settle the next action', async () => {
    const h = harness({
      pending: [pendingLeftover('act-1', 'job-1'), pendingLeftover('act-2', 'job-2')],
      jobs: { 'job-1': finishedJob(), 'job-2': finishedJob({ id: 'job-2' }) },
    });
    h.runners.leftoverState.mockRejectedValueOnce(new Error('runner row unavailable'));
    h.runners.leftoverState.mockResolvedValueOnce({ reportedAt: new Date(NOW.getTime() + 1), present: false });
    const logged = vi.mocked(Logger.prototype.error);

    await expect(h.actions.run(check(), ON, NOW)).resolves.toBeUndefined();

    expect(logged).toHaveBeenCalledWith(expect.stringContaining('runner row unavailable'));
    expect(h.repo.finish).toHaveBeenCalledTimes(1);
    expect(h.repo.finish).toHaveBeenCalledWith('act-2', 'cleaned', NOW);
  });

  it('settles the pending actions before it starts a new stop', async () => {
    const h = harness({
      pending: [pendingStop('act-1', 'job-old', { startedAt: new Date(NOW.getTime() - 60_000) })],
      jobs: { 'job-old': jobRecord({ id: 'job-old', state: 'CANCELLED' }) },
    });

    await h.actions.run(check([silentItem('job-1', 1801)]), ON, NOW);

    const order = [...h.audit.record.mock.calls.map(([entry]) => entry.summary)];
    expect(order).toEqual(['stop: stopped', 'stop requested']);
  });

  it('starts one pending restart with the runner evidence, one audit entry, and wakes the runner after the commit', async () => {
    const h = harness();
    let committed = false;
    const runner = 'runner-1';
    const txManager = {
      run: async <T>(fn: () => Promise<T>): Promise<T> => {
        const value = await fn();
        committed = true;
        return value;
      },
      getClient: () => undefined,
      isInTransaction: () => true,
    };
    const actions = new OperatorActions(
      h.repo as unknown as IOperatorActionRepository, txManager as never, h.jobs as unknown as FleetJobsService,
      h.jobRepo as unknown as IFleetJobRepository, h.audit as never, testFleetConfig(),
      h.runners as unknown as RunnersService, h.outbox as unknown as OutboxService,
      h.ciReruns as unknown as CiRerunService,
    );
    h.runners.requestOperatorRestart.mockResolvedValue({
      name: 'box-1', bootId: 'boot-1', ignoredCancels: 2, oldestCancelAt: IGNORED_CANCEL,
    });
    h.runners.wakeRunner.mockImplementation(() => expect(committed).toBe(true));

    await actions.run(check([unresponsiveItem(runner)]), RESTART_ON, NOW);

    expect(h.runners.requestOperatorRestart).toHaveBeenCalledWith(runner, new Date(NOW.getTime() - 600_000), NOW);
    expect(h.repo.create).toHaveBeenCalledWith({
      kind: 'restart_runner',
      key: `restart_runner:${runner}:${IGNORED_CANCEL.toISOString()}`,
      subjectId: runner,
      subjectName: 'box-1',
      projectId: null,
      evidence: { ignoredCancels: 2, bootId: 'boot-1' },
      startedAt: NOW,
    });
    expect(h.audit.record).toHaveBeenCalledWith({
      key: 'system.operator.act', resourceType: 'fleet-runner', resourceId: runner, projectId: null, summary: 'restart requested',
    });
    // Review B4: the restart watermark outlives the action log's retention.
    expect(h.runners.recordRestartStarted).toHaveBeenCalledWith(runner, NOW);
    expect(h.runners.wakeRunner).toHaveBeenCalledWith(runner);
  });

  it('starts no restart while the switch restart_runner is off', async () => {
    const h = harness();
    h.repo.lockSwitch.mockResolvedValue(false);

    await h.actions.run(check([unresponsiveItem('runner-1')]), RESTART_ON, NOW);

    expect(h.repo.lockSwitch).toHaveBeenCalledWith('restart_runner');
    expect(h.runners.requestOperatorRestart).not.toHaveBeenCalled();
    expect(h.repo.create).not.toHaveBeenCalled();
  });

  it('starts no restart for a runner item of another condition, kind, or check that is on', async () => {
    const h = harness();

    await h.actions.run(check([{ ...unresponsiveItem('runner-1'), conditions: [{ type: 'offline' }] }]), RESTART_ON, NOW);
    await h.actions.run(check([{ ...unresponsiveItem('runner-2'), kind: 'job_silent' }]), RESTART_ON, NOW);
    await h.actions.run(check([unresponsiveItem('runner-3')]), ON, NOW);

    expect(h.runners.requestOperatorRestart).not.toHaveBeenCalled();
  });

  it('starts no restart for a cancel that was already ignored at the last restart', async () => {
    const h = harness();
    h.runners.requestOperatorRestart.mockResolvedValue({
      name: 'box-1', bootId: 'boot-1', ignoredCancels: 1, oldestCancelAt: IGNORED_CANCEL,
    });
    h.repo.lastRestartAt.mockResolvedValue(new Date(IGNORED_CANCEL.getTime() + 1_000));

    await h.actions.run(check([unresponsiveItem('runner-1')]), RESTART_ON, NOW);

    expect(h.repo.create).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
    expect(h.runners.wakeRunner).not.toHaveBeenCalled();
  });

  it('AC-12: a restart that fails to start is logged and the next one still starts', async () => {
    const h = harness();
    h.runners.requestOperatorRestart.mockImplementation(async (runnerId) => {
      if (runnerId === 'runner-1') throw new Error('runner row unavailable');
      return { name: `name-${runnerId}`, bootId: 'boot-1', ignoredCancels: 1, oldestCancelAt: IGNORED_CANCEL };
    });
    const logged = vi.mocked(Logger.prototype.error);

    await expect(
      h.actions.run(check([unresponsiveItem('runner-1'), unresponsiveItem('runner-2')]), RESTART_ON, NOW),
    ).resolves.toBeUndefined();

    expect(logged).toHaveBeenCalledWith(expect.stringContaining('runner row unavailable'));
    expect(h.repo.create).toHaveBeenCalledTimes(1);
    expect(h.repo.create).toHaveBeenCalledWith(expect.objectContaining({ subjectId: 'runner-2' }));
    expect(h.runners.wakeRunner).toHaveBeenCalledTimes(1);
    expect(h.runners.wakeRunner).toHaveBeenCalledWith('runner-2');
  });

  it('records a fleet_operator_action for a stopped job, naming the person who asked and its repo', async () => {
    const h = harness({
      pending: [pendingStop('act-1', 'job-1')],
      jobs: { 'job-1': jobRecord({ state: 'CANCELLED' }) },
    });

    await h.actions.run(check(), ON, NOW);

    expect(h.outbox.record).toHaveBeenCalledTimes(1);
    expect(h.outbox.record).toHaveBeenCalledWith({
      type: FLEET_OPERATOR_ACTION,
      payload: {
        actionId: 'act-1', kind: 'stop_job', outcome: 'stopped', subjectId: 'job-1', subjectName: 'feature-job-1',
        projectId: 'p1', repo: 'acme/app', requestedById: 'user-1', requestedByType: 'USER', runner: null,
      },
      metadata: { projectId: 'p1', eventId: 'act-1' },
    });
  });

  it('records fleet_operator_action for a stop that failed, and for a restart that never came', async () => {
    const h = harness({
      pending: [pendingStop('act-1', 'job-1', { startedAt: NOW }), pendingRestart('act-2', 'runner-1', { subjectName: 'box-1' })],
      jobs: { 'job-1': jobRecord() },
    });
    h.runners.restartState.mockResolvedValue({ bootId: 'boot-1' });
    const later = new Date(NOW.getTime() + 1_201_000);

    await h.actions.run(check(), ON, later);

    expect(h.outbox.record.mock.calls.map(([event]) => event)).toEqual([
      {
        type: FLEET_OPERATOR_ACTION,
        payload: {
          actionId: 'act-1', kind: 'stop_job', outcome: 'not_stopped', subjectId: 'job-1', subjectName: 'feature-job-1',
          projectId: 'p1', repo: 'acme/app', requestedById: 'user-1', requestedByType: 'USER', runner: null,
        },
        metadata: { projectId: 'p1', eventId: 'act-1' },
      },
      {
        type: FLEET_OPERATOR_ACTION,
        payload: {
          actionId: 'act-2', kind: 'restart_runner', outcome: 'not_restarted', subjectId: 'runner-1', subjectName: 'box-1',
          projectId: null, repo: null, requestedById: null, requestedByType: null, runner: null,
        },
        metadata: { projectId: null, eventId: 'act-2' },
      },
    ]);
  });

  it('AC-5: records no fleet_operator_action event for an ended stop or a restarted runner', async () => {
    const h = harness({
      pending: [
        pendingStop('act-1', 'job-1'),
        pendingStop('act-2', 'job-2'),
        pendingRestart('act-3', 'runner-1'),
      ],
      jobs: { 'job-1': jobRecord({ state: 'COMPLETED' }), 'job-2': jobRecord({ id: 'job-2', state: 'CANCELLED' }) },
    });
    h.runners.restartState.mockResolvedValue({ bootId: 'boot-2' });

    await h.actions.run(check(), ON, NOW);

    expect(h.repo.finish.mock.calls).toEqual([
      ['act-1', 'ended', NOW], ['act-2', 'stopped', NOW], ['act-3', 'restarted', NOW],
    ]);
    // Only the stop that tells a person: nothing for the ended one and nothing for the restart.
    expect(h.outbox.record).toHaveBeenCalledTimes(1);
    expect(h.outbox.record).toHaveBeenCalledWith(expect.objectContaining({
      payload: expect.objectContaining({ actionId: 'act-2', outcome: 'stopped' }),
    }));
  });

  it('records no event while an action runs and none when one is started', async () => {
    const pending = harness({
      pending: [pendingStop('act-1', 'job-1', { startedAt: NOW })],
      jobs: { 'job-1': jobRecord() },
    });

    await pending.actions.run(check(), ON, new Date(NOW.getTime() + 60_000));
    const starting = harness();
    await starting.actions.run(check([silentItem('job-1', 1801), unresponsiveItem('runner-1')]), ON, NOW);

    expect(pending.outbox.record).not.toHaveBeenCalled();
    expect(starting.outbox.record).not.toHaveBeenCalled();
  });

  it('starts one pending rerun_ci with the run evidence and one audit entry of the ci-run', async () => {
    const h = harness();
    h.ciReruns.prepare.mockResolvedValue(preparedRerun('row-1'));

    await h.actions.run(check([timedOutRunItem('row-1')]), RERUN_ON, NOW);

    expect(h.repo.create).toHaveBeenCalledWith({
      kind: 'rerun_ci',
      key: 'rerun_ci:row-1',
      subjectId: 'row-1',
      subjectName: 'CI on #12',
      projectId: 'p1',
      evidence: {
        repo: 'acme/web',
        prNumber: 12,
        url: 'https://github.com/acme/web/actions/runs/1001',
        jobs: ['test'],
      },
      startedAt: NOW,
    });
    expect(h.audit.record).toHaveBeenCalledWith({
      key: 'system.operator.act', resourceType: 'ci-run', resourceId: 'row-1', projectId: 'p1',
      summary: 'rerun requested',
    });
    expect(h.ciReruns.claim).toHaveBeenCalledWith('row-1', NOW);
    expect(h.ciReruns.send).toHaveBeenCalledWith(preparedRerun('row-1'));
  });

  it('AC-9: calls send only after the transaction that stored the action has ended', async () => {
    const h = harness();
    h.ciReruns.prepare.mockResolvedValue(preparedRerun('row-1'));
    const trace: string[] = [];
    const txManager = {
      run: async <T>(fn: () => Promise<T>): Promise<T> => {
        trace.push('tx:begin');
        const value = await fn();
        trace.push('tx:commit');
        return value;
      },
      getClient: () => undefined,
      isInTransaction: () => true,
    };
    const actions = new OperatorActions(
      h.repo as unknown as IOperatorActionRepository, txManager as never, h.jobs as unknown as FleetJobsService,
      h.jobRepo as unknown as IFleetJobRepository, h.audit as never, testFleetConfig(),
      h.runners as unknown as RunnersService, h.outbox as unknown as OutboxService,
      h.ciReruns as unknown as CiRerunService,
    );
    h.ciReruns.claim.mockImplementation(async () => { trace.push('claim'); return true; });
    h.repo.create.mockImplementation(async () => { trace.push('create'); return 'act-1'; });
    h.ciReruns.send.mockImplementation(async () => { trace.push('send'); return 'sent'; });

    await actions.run(check([timedOutRunItem('row-1')]), RERUN_ON, NOW);

    expect(trace).toEqual(['tx:begin', 'claim', 'create', 'tx:commit', 'send']);
  });

  it('AC-13: when starting the rerun of the first of two items rejects, the run resolves, logs an error and starts the second', async () => {
    const h = harness();
    h.ciReruns.prepare.mockImplementation(async (id) => {
      if (id === 'row-1') throw new Error('github said nothing');
      return preparedRerun(id, { subjectName: 'CI on #13', prNumber: 13 });
    });
    const logged = vi.mocked(Logger.prototype.error);

    await expect(
      h.actions.run(check([timedOutRunItem('row-1'), timedOutRunItem('row-2')]), RERUN_ON, NOW),
    ).resolves.toBeUndefined();

    expect(logged).toHaveBeenCalledWith(expect.stringContaining('github said nothing'));
    expect(h.repo.create).toHaveBeenCalledTimes(1);
    expect(h.repo.create).toHaveBeenCalledWith(expect.objectContaining({ kind: 'rerun_ci', subjectId: 'row-2' }));
    expect(h.ciReruns.send).toHaveBeenCalledTimes(1);
    expect(h.ciReruns.send).toHaveBeenCalledWith(preparedRerun('row-2', { subjectName: 'CI on #13', prNumber: 13 }));
  });

  it('calls nothing of CiRerunService while the switch rerun_ci is off', async () => {
    const h = harness();
    h.repo.listSwitches.mockResolvedValue([
      { id: 'stop_job', enabled: true },
      { id: 'restart_runner', enabled: true },
      { id: 'rerun_ci', enabled: false },
    ]);
    h.ciReruns.prepare.mockResolvedValue(preparedRerun('row-1'));

    await h.actions.run(check([timedOutRunItem('row-1')]), RERUN_ON, NOW);

    expect(h.ciReruns.prepare).not.toHaveBeenCalled();
    expect(h.ciReruns.claim).not.toHaveBeenCalled();
    expect(h.repo.create).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();

    // Switched on again, the same run is rerun by the next run.
    h.repo.listSwitches.mockResolvedValue([
      { id: 'stop_job', enabled: true },
      { id: 'restart_runner', enabled: true },
      { id: 'rerun_ci', enabled: true },
    ]);
    await h.actions.run(check([timedOutRunItem('row-1')]), RERUN_ON, NOW);

    expect(h.ciReruns.prepare).toHaveBeenCalledWith('row-1');
    expect(h.repo.create).toHaveBeenCalledTimes(1);
  });

  it('starts no rerun while the switch rerun_ci is off under its lock', async () => {
    const h = harness();
    h.ciReruns.prepare.mockResolvedValue(preparedRerun('row-1'));
    h.repo.lockSwitch.mockResolvedValue(false);

    await h.actions.run(check([timedOutRunItem('row-1')]), RERUN_ON, NOW);

    expect(h.repo.lockSwitch).toHaveBeenCalledWith('rerun_ci');
    expect(h.ciReruns.claim).not.toHaveBeenCalled();
    expect(h.repo.create).not.toHaveBeenCalled();
    expect(h.ciReruns.send).not.toHaveBeenCalled();
  });

  it('starts nothing for a timeout item of another kind, another check that is on, or no ciRun at all', async () => {
    const h = harness();
    h.ciReruns.prepare.mockResolvedValue(preparedRerun('row-1'));

    const bare: AttentionItem = { ...timedOutRunItem('row-1') };
    delete bare.ciRun;
    await h.actions.run(check([bare]), RERUN_ON, NOW);
    await h.actions.run(check([{ ...timedOutRunItem('row-2'), kind: 'job_silent' }]), RERUN_ON, NOW);
    await h.actions.run(check([timedOutRunItem('row-3')]), ON, NOW);
    // The control: the one item this run does start, so nothing of the above was started by accident.
    await h.actions.run(check([timedOutRunItem('row-9')]), RERUN_ON, NOW);

    expect(h.ciReruns.prepare.mock.calls).toEqual([['row-9']]);
  });

  it('starts nothing for a run that is being rerun already, that failed again, or that carries a blockedBy', async () => {
    const h = harness();
    h.ciReruns.prepare.mockResolvedValue(preparedRerun('row-1'));
    const withState = (rowId: string, state: 'timed_out' | 'rerunning' | 'failed_again', blockedBy: 'failure' | 'cancelled' | null) =>
      timedOutRunItem(rowId, {
        ciRun: {
          repo: 'acme/web', prNumber: 12, url: 'https://github.com/acme/web/actions/runs/1001',
          jobs: ['test'], blockedBy, state,
        },
      });

    await h.actions.run(check([
      withState('row-1', 'rerunning', null),
      withState('row-2', 'failed_again', null),
      withState('row-3', 'timed_out', 'failure'),
      withState('row-4', 'timed_out', 'cancelled'),
      // The control: a run nobody acted on yet, which the same pass does start.
      withState('row-5', 'timed_out', null),
    ]), RERUN_ON, NOW);

    expect(h.ciReruns.prepare.mock.calls).toEqual([['row-5']]);
  });

  it('stores nothing and sends nothing when prepare answers null or claim answers false', async () => {
    const nothing = harness();
    await nothing.actions.run(check([timedOutRunItem('row-1')]), RERUN_ON, NOW);
    expect(nothing.ciReruns.prepare).toHaveBeenCalledWith('row-1');
    expect(nothing.ciReruns.claim).not.toHaveBeenCalled();
    expect(nothing.repo.create).not.toHaveBeenCalled();

    const unclaimed = harness();
    unclaimed.ciReruns.prepare.mockResolvedValue(preparedRerun('row-1'));
    unclaimed.ciReruns.claim.mockResolvedValue(false);
    await unclaimed.actions.run(check([timedOutRunItem('row-1')]), RERUN_ON, NOW);
    expect(unclaimed.ciReruns.claim).toHaveBeenCalledWith('row-1', NOW);
    expect(unclaimed.repo.create).not.toHaveBeenCalled();
    expect(unclaimed.audit.record).not.toHaveBeenCalled();
    expect(unclaimed.ciReruns.send).not.toHaveBeenCalled();
  });

  it('writes nothing and sends nothing when an action with the key of the rerun exists already', async () => {
    const h = harness();
    h.ciReruns.prepare.mockResolvedValue(preparedRerun('row-1'));
    h.repo.create.mockResolvedValue(null);

    await h.actions.run(check([timedOutRunItem('row-1')]), RERUN_ON, NOW);

    expect(h.repo.create).toHaveBeenCalledTimes(1);
    expect(h.audit.record).not.toHaveBeenCalled();
    expect(h.ciReruns.send).not.toHaveBeenCalled();
  });

  it('logs a rejected send and leaves the action pending', async () => {
    const h = harness();
    h.ciReruns.prepare.mockResolvedValue(preparedRerun('row-1'));
    h.ciReruns.send.mockRejectedValue(new Error('github did not answer'));
    const logged = vi.mocked(Logger.prototype.error);

    await expect(h.actions.run(check([timedOutRunItem('row-1')]), RERUN_ON, NOW)).resolves.toBeUndefined();

    expect(logged).toHaveBeenCalledWith(expect.stringContaining('github did not answer'));
    // The action the commit stored is left pending: GitHub may have taken the request.
    expect(h.repo.create).toHaveBeenCalledTimes(1);
    expect(h.repo.finish).not.toHaveBeenCalled();
  });

  it('withdraws a rerun GitHub put off with a rate limit, so a later run asks again', async () => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const h = harness();
    h.ciReruns.prepare.mockResolvedValue(preparedRerun('row-1'));
    h.ciReruns.send.mockResolvedValue('rate_limited');
    h.repo.create.mockResolvedValue('act-1');

    await h.actions.run(check([timedOutRunItem('row-1')]), new Set<AttentionKind>(['ci_timed_out']), NOW);

    expect(h.repo.discard).toHaveBeenCalledWith('act-1');
    expect(h.ciReruns.release).toHaveBeenCalledWith('row-1', NOW);
    expect(h.repo.finish).not.toHaveBeenCalled();
    expect(h.audit.record).toHaveBeenLastCalledWith(expect.objectContaining({ summary: 'rerun withdrawn: rate limited' }));
  });

  it.each(['prepare', 'send'] as const)('a rate limit at %s holds every rerun for fifteen minutes', async (step) => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const h = harness();
    h.ciReruns.prepare.mockImplementation(async (id) => {
      if (step === 'prepare') throw new GithubRateLimitedException();
      return preparedRerun(id);
    });
    h.ciReruns.send.mockResolvedValue('rate_limited');
    const items = check([timedOutRunItem('row-1'), timedOutRunItem('row-2')]);
    const on = new Set<AttentionKind>(['ci_timed_out']);

    await h.actions.run(items, on, NOW);
    await h.actions.run(items, on, new Date(NOW.getTime() + 14 * 60_000));
    expect(h.ciReruns.prepare.mock.calls).toEqual([['row-1']]);

    await h.actions.run(items, on, new Date(NOW.getTime() + 15 * 60_000));
    expect(h.ciReruns.prepare).toHaveBeenCalledTimes(2);
  });

  it('keeps the claim of a rate-limited rerun whose action was settled meanwhile', async () => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const h = harness();
    h.ciReruns.prepare.mockResolvedValue(preparedRerun('row-1'));
    h.ciReruns.send.mockResolvedValue('rate_limited');
    h.repo.discard.mockResolvedValue(false);

    await h.actions.run(check([timedOutRunItem('row-1')]), new Set<AttentionKind>(['ci_timed_out']), NOW);

    expect(h.ciReruns.release).not.toHaveBeenCalled();
  });

  it('AC-11: settles the pending reruns from what the poller stored, each in a transaction of its own', async () => {
    const h = harness({ pending: [pendingRerun('act-1', 'row-1'), pendingRerun('act-2', 'row-2')] });
    h.ciReruns.outcome.mockImplementation(async (id) => (id === 'row-1' ? 'passed' : 'not_rerun'));

    await h.actions.run(check(), ON, NOW);

    expect(h.ciReruns.outcome.mock.calls).toEqual([['row-1', NOW, NOW], ['row-2', NOW, NOW]]);
    expect(h.repo.finish.mock.calls).toEqual([['act-1', 'passed', NOW], ['act-2', 'not_rerun', NOW]]);
    expect(h.audit.record.mock.calls.map(([entry]) => entry)).toEqual([
      {
        key: 'system.operator.act', resourceType: 'ci-run', resourceId: 'row-1', projectId: 'p1',
        summary: 'rerun: passed',
      },
      {
        key: 'system.operator.act', resourceType: 'ci-run', resourceId: 'row-2', projectId: 'p1',
        summary: 'rerun: not_rerun',
      },
    ]);
  });

  it('AC-11: when settling the first of two pending reruns rejects, the run resolves, logs an error and settles the second', async () => {
    const h = harness({ pending: [pendingRerun('act-1', 'row-1'), pendingRerun('act-2', 'row-2')] });
    h.ciReruns.outcome.mockImplementation(async (id) => {
      if (id === 'row-1') throw new Error('rerun row unavailable');
      return 'failed_again';
    });
    const logged = vi.mocked(Logger.prototype.error);

    await expect(h.actions.run(check(), ON, NOW)).resolves.toBeUndefined();

    expect(logged).toHaveBeenCalledWith(expect.stringContaining('rerun row unavailable'));
    expect(h.repo.finish).toHaveBeenCalledTimes(1);
    expect(h.repo.finish).toHaveBeenCalledWith('act-2', 'failed_again', NOW);
    expect(h.audit.record).toHaveBeenCalledWith(expect.objectContaining({
      key: 'system.operator.act', resourceType: 'ci-run', resourceId: 'row-2', projectId: 'p1',
      summary: 'rerun: failed_again',
    }));
  });

  it('leaves a pending rerun pending and records no entry while the stored row decides nothing', async () => {
    const h = harness({ pending: [pendingRerun('act-1', 'row-1')] });

    await h.actions.run(check(), ON, NOW);

    expect(h.ciReruns.outcome).toHaveBeenCalledWith('row-1', NOW, NOW);
    expect(h.repo.finish).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
    expect(h.outbox.record).not.toHaveBeenCalled();
  });

  it('records neither an entry nor an event for a rerun another run settled meanwhile', async () => {
    const h = harness({ pending: [pendingRerun('act-1', 'row-1')] });
    h.ciReruns.outcome.mockResolvedValue('passed');
    h.repo.finish.mockResolvedValue(false);

    await h.actions.run(check(), ON, NOW);

    expect(h.repo.finish).toHaveBeenCalledWith('act-1', 'passed', NOW);
    expect(h.audit.record).not.toHaveBeenCalled();
    expect(h.outbox.record).not.toHaveBeenCalled();
  });

  it('AC-13: finishes the rerun of the item at once as not_rerun when send answered refused', async () => {
    const h = harness();
    h.ciReruns.prepare.mockResolvedValue(preparedRerun('row-1'));
    h.ciReruns.send.mockResolvedValue('refused');

    await h.actions.run(check([timedOutRunItem('row-1')]), RERUN_ON, NOW);

    expect(h.repo.finish).toHaveBeenCalledWith('act-1', 'not_rerun', NOW);
    expect(h.audit.record).toHaveBeenCalledWith({
      key: 'system.operator.act', resourceType: 'ci-run', resourceId: 'row-1', projectId: 'p1',
      summary: 'rerun: not_rerun',
    });
    // Nothing is left pending: the outcome is not read back from the store the claim stored.
    expect(h.ciReruns.outcome).not.toHaveBeenCalled();
  });

  it('logs a refused rerun whose settlement fails and starts the next item of the run', async () => {
    const h = harness();
    h.ciReruns.prepare.mockImplementation(async (id) => preparedRerun(id, { subjectName: `CI on #${id}` }));
    h.ciReruns.send.mockResolvedValueOnce('refused').mockResolvedValueOnce('sent');
    h.repo.finish.mockImplementation(async (id) => {
      if (id === 'act-1') throw new Error('settle transaction aborted');
      return true;
    });
    const logged = vi.mocked(Logger.prototype.error);

    await expect(
      h.actions.run(check([timedOutRunItem('row-1'), timedOutRunItem('row-2')]), RERUN_ON, NOW),
    ).resolves.toBeUndefined();

    expect(logged).toHaveBeenCalledWith(expect.stringContaining('settle transaction aborted'));
    expect(h.ciReruns.send).toHaveBeenCalledTimes(2);
    expect(h.ciReruns.send).toHaveBeenCalledWith(preparedRerun('row-2', { subjectName: 'CI on #row-2' }));
  });

  it('US-013: starts one pending stop_leftovers with the report evidence and one audit entry of the fleet-job', async () => {
    const h = harness({ jobs: { 'job-1': finishedJob() } });
    h.runners.requestLeftoverStop.mockResolvedValue(LEFTOVER_REPORT);

    await h.actions.run(check([leftoverItem('job-1')]), LEFTOVER_ON, NOW);

    expect(h.repo.lockSwitch).toHaveBeenCalledWith('stop_leftovers');
    expect(h.runners.requestLeftoverStop).toHaveBeenCalledWith('runner-1', 'job-1', NOW);
    // The job is read without a lock, after the runner's row the request locked.
    expect(h.jobRepo.findById).toHaveBeenCalledWith('job-1');
    expect(h.repo.create).toHaveBeenCalledWith({
      kind: 'stop_leftovers',
      key: 'stop_leftovers:runner-1:job-1:3',
      subjectId: 'job-1',
      subjectName: 'feature-job-1',
      projectId: 'p1',
      evidence: {
        runnerId: 'runner-1', runnerName: 'box-1', leaseEpoch: 3, repo: 'acme/app',
        processes: 2, programs: ['bun', 'node'],
      },
      startedAt: NOW,
    });
    expect(h.audit.record).toHaveBeenCalledWith({
      key: 'system.operator.act', resourceType: 'fleet-job', resourceId: 'job-1', projectId: 'p1',
      summary: 'leftover stop requested',
    });
    expect(h.runners.wakeRunner).toHaveBeenCalledWith('runner-1');
  });

  it('AC-5: stores no stop_leftovers action and no request while the check job_leftover is off', async () => {
    const h = harness({ jobs: { 'job-1': finishedJob(), 'job-2': finishedJob({ id: 'job-2' }) } });
    h.runners.requestLeftoverStop.mockResolvedValue(LEFTOVER_REPORT);

    // `ON` is the check job_silent alone: the leftover check is off.
    await h.actions.run(check([leftoverItem('job-1')]), ON, NOW);
    // The control: the same item starts a stop as soon as the check is on.
    await h.actions.run(check([leftoverItem('job-2')]), LEFTOVER_ON, NOW);

    expect(h.runners.requestLeftoverStop.mock.calls).toEqual([['runner-1', 'job-2', NOW]]);
    expect(h.repo.create).toHaveBeenCalledTimes(1);
    expect(h.repo.create).toHaveBeenCalledWith(expect.objectContaining({ kind: 'stop_leftovers', subjectId: 'job-2' }));
  });

  it('starts no stop for a job that ended less than leftoverStopSec ago, nor for another kind or no runner', async () => {
    const h = harness({
      jobs: {
        'job-1': finishedJob({ id: 'job-1' }), 'job-2': finishedJob({ id: 'job-2' }),
        'job-3': finishedJob({ id: 'job-3' }), 'job-4': finishedJob({ id: 'job-4' }),
        'job-5': finishedJob({ id: 'job-5' }),
      },
    });
    h.runners.requestLeftoverStop.mockResolvedValue(LEFTOVER_REPORT);

    await h.actions.run(check([
      // 599 seconds: one short of the default ten minutes.
      leftoverItem('job-1', { since: new Date(NOW.getTime() - 599_000).toISOString() }),
      leftoverItem('job-2', { kind: 'job_silent' }),
      leftoverItem('job-3', { runnerId: undefined }),
      // The controls: exactly ten minutes is enough, and so is eleven.
      leftoverItem('job-4', { since: new Date(NOW.getTime() - 600_000).toISOString() }),
      leftoverItem('job-5'),
    ]), LEFTOVER_ON, NOW);

    expect(h.runners.requestLeftoverStop.mock.calls).toEqual([
      ['runner-1', 'job-4', NOW], ['runner-1', 'job-5', NOW],
    ]);
    expect(h.repo.create.mock.calls.map(([data]) => data.subjectId)).toEqual(['job-4', 'job-5']);
  });

  it('starts nothing while the switch stop_leftovers is off under its lock', async () => {
    const h = harness({ jobs: { 'job-1': finishedJob() } });
    h.runners.requestLeftoverStop.mockResolvedValue(LEFTOVER_REPORT);
    h.repo.lockSwitch.mockResolvedValue(false);

    await h.actions.run(check([leftoverItem('job-1')]), LEFTOVER_ON, NOW);

    expect(h.repo.lockSwitch).toHaveBeenCalledWith('stop_leftovers');
    expect(h.runners.requestLeftoverStop).not.toHaveBeenCalled();
    expect(h.repo.create).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
    expect(h.runners.wakeRunner).not.toHaveBeenCalled();
  });

  it('stores nothing and wakes nobody when the runner has no fresh report, or the job is not terminal', async () => {
    const noReport = harness({ jobs: { 'job-1': finishedJob() } });
    await noReport.actions.run(check([leftoverItem('job-1')]), LEFTOVER_ON, NOW);
    expect(noReport.runners.requestLeftoverStop).toHaveBeenCalledWith('runner-1', 'job-1', NOW);
    expect(noReport.repo.create).not.toHaveBeenCalled();
    expect(noReport.runners.wakeRunner).not.toHaveBeenCalled();

    const running = harness({ jobs: { 'job-1': jobRecord({ id: 'job-1', state: 'RUNNING', leaseEpoch: 3 }) } });
    running.runners.requestLeftoverStop.mockResolvedValue(LEFTOVER_REPORT);
    await running.actions.run(check([leftoverItem('job-1')]), LEFTOVER_ON, NOW);
    expect(running.repo.create).not.toHaveBeenCalled();
    expect(running.audit.record).not.toHaveBeenCalled();
    expect(running.runners.wakeRunner).not.toHaveBeenCalled();
    // A job that runs again is no failure: nothing is logged.
    expect(vi.mocked(Logger.prototype.error)).not.toHaveBeenCalled();

    const gone = harness({ jobs: {} });
    gone.runners.requestLeftoverStop.mockResolvedValue(LEFTOVER_REPORT);
    await gone.actions.run(check([leftoverItem('job-gone')]), LEFTOVER_ON, NOW);
    expect(gone.repo.create).not.toHaveBeenCalled();
    expect(gone.runners.wakeRunner).not.toHaveBeenCalled();
  });

  /**
   * Review B5: a retry that started and finished between the dashboard read and the transaction is an attempt of
   * its own, so the stale item of the old attempt stores nothing and its queued request is rolled back.
   */
  it('stores nothing when the job ended again with a fresh finishedAt after the item was read', async () => {
    const h = harness({
      jobs: { 'job-1': finishedJob({ leaseEpoch: 4, finishedAt: new Date(NOW.getTime() - 60_000) }) },
    });
    h.runners.requestLeftoverStop.mockResolvedValue(LEFTOVER_REPORT);
    const logged = vi.mocked(Logger.prototype.error);

    await h.actions.run(check([leftoverItem('job-1')]), LEFTOVER_ON, NOW);

    expect(h.runners.requestLeftoverStop).toHaveBeenCalledWith('runner-1', 'job-1', NOW);
    expect(h.repo.create).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
    expect(h.runners.wakeRunner).not.toHaveBeenCalled();
    // Too recent is no failure: nothing is logged.
    expect(logged).not.toHaveBeenCalled();

    // The control: the same item with the job still carrying the end it ended at is stopped.
    const current = harness({ jobs: { 'job-1': finishedJob() } });
    current.runners.requestLeftoverStop.mockResolvedValue(LEFTOVER_REPORT);
    await current.actions.run(check([leftoverItem('job-1')]), LEFTOVER_ON, NOW);
    expect(current.repo.create).toHaveBeenCalledTimes(1);
  });

  it('AC-8: a leftover stop that fails to start is logged and the next item still starts', async () => {
    const h = harness({ jobs: { 'job-1': finishedJob({ id: 'job-1' }), 'job-2': finishedJob({ id: 'job-2' }) } });
    h.runners.requestLeftoverStop.mockImplementation(async (_runnerId, jobId) => {
      if (jobId === 'job-1') throw new Error('runner row unavailable');
      return LEFTOVER_REPORT;
    });
    const logged = vi.mocked(Logger.prototype.error);

    await expect(
      h.actions.run(check([leftoverItem('job-1'), leftoverItem('job-2')]), LEFTOVER_ON, NOW),
    ).resolves.toBeUndefined();

    expect(logged).toHaveBeenCalledWith(expect.stringContaining('runner row unavailable'));
    expect(h.repo.create).toHaveBeenCalledTimes(1);
    expect(h.repo.create).toHaveBeenCalledWith(expect.objectContaining({ kind: 'stop_leftovers', subjectId: 'job-2' }));
    expect(h.audit.record).toHaveBeenCalledTimes(1);
    expect(h.runners.wakeRunner).toHaveBeenCalledTimes(1);
    expect(h.runners.wakeRunner).toHaveBeenCalledWith('runner-1');
  });

  it('AC-12: wakes the runner of a stored stop once, and not the runner of one that was rolled back', async () => {
    const h = harness({ jobs: { 'job-1': finishedJob({ id: 'job-1' }), 'job-2': finishedJob({ id: 'job-2' }) } });
    h.runners.requestLeftoverStop.mockResolvedValue(LEFTOVER_REPORT);
    // The second action's key exists already: its transaction is rolled back, so it wakes nobody.
    h.repo.create.mockResolvedValueOnce('act-1').mockResolvedValueOnce(null);

    await h.actions.run(check([
      leftoverItem('job-1'),
      leftoverItem('job-2', { runnerId: 'runner-2' }),
    ]), LEFTOVER_ON, NOW);

    expect(h.repo.create).toHaveBeenCalledTimes(2);
    expect(h.runners.wakeRunner.mock.calls).toEqual([['runner-1']]);
    expect(h.audit.record).toHaveBeenCalledTimes(1);
    expect(h.audit.record).toHaveBeenCalledWith(expect.objectContaining({ resourceId: 'job-1', summary: 'leftover stop requested' }));
  });

  it('starts the leftover stops after the CI reruns of the same run', async () => {
    const h = harness({ jobs: { 'job-1': finishedJob() } });
    h.ciReruns.prepare.mockResolvedValue(preparedRerun('row-1'));
    h.runners.requestLeftoverStop.mockResolvedValue(LEFTOVER_REPORT);

    await h.actions.run(
      check([timedOutRunItem('row-1'), leftoverItem('job-1')]),
      new Set<AttentionKind>(['ci_timed_out', 'job_leftover']),
      NOW,
    );

    expect(h.ciReruns.prepare).toHaveBeenCalledWith('row-1');
    expect(h.runners.requestLeftoverStop).toHaveBeenCalledWith('runner-1', 'job-1', NOW);
    expect(h.ciReruns.prepare.mock.invocationCallOrder[0])
      .toBeLessThan(h.runners.requestLeftoverStop.mock.invocationCallOrder[0]);
  });
});
