import { NotFoundAppException } from '@nathapp/nestjs-common';
import type { HandoffRecordFile } from '@nathapp/fleet-protocol';
import { mockAuditRecorder } from '../../common/test-helpers/global-stubs.module';
import type { Mock } from 'vitest';
import { FleetJobsService } from './fleet-jobs.service';
import type { FleetJobRecord, NewFleetJob } from './domain/fleet-job.domain';

describe('cancel jobs held by a disabled runner (US-003)', () => {
  const now = new Date('2026-11-19T12:00:00.000Z');
  const heldJob = (overrides: Record<string, unknown> = {}) => ({
    id: 'j1', projectId: 'p1', repoId: 'repo1', ref: 'main', command: 'RUN', feature: 'f', planFrom: null, profiles: [],
    maxCostUsd: '5', bashMode: 'raw', approvalTimeoutSec: 600, selectorLabels: [], pinnedRunnerId: null,
    runnerId: 'r1', runnerBootId: 'boot1', leaseEpoch: 7, state: 'RUNNING', stateReason: null, requestedById: 'u2',
    queuedAt: now, assignedAt: now, startedAt: now, finishedAt: null, cancelRequestedAt: null, cancelReason: null,
    naxRunId: null, naxLogRunId: null, naxCostRunId: null, progress: null, currentStoryId: null, currentPhase: null,
    costSpentUsd: '0', costCarriedUsd: '0', firstStartedAt: now, scheduleId: null, coalescedCount: 0,
    scheduleCountedAt: null, lastHeartbeatAt: null, finishResult: null, escalationReason: null, exitCode: null,
    resultBranch: null, resultSha: null, resultPrUrl: null, wipPush: null, stories: null, storiesTruncated: false,
    postRun: null, configResult: null, eventSeq: 0, ackedRunnerSeq: 0, attributedAt: null, updatedAt: now,
    ...overrides,
  }) as FleetJobRecord;

  const setup = (jobs: FleetJobRecord[]) => {
    const repo = {
      findRunnerHeld: vi.fn().mockResolvedValue(jobs), lockById: vi.fn(async (id: string) => jobs.find((job) => job.id === id) ?? null),
      findPendingCommand: vi.fn().mockResolvedValue(null), update: vi.fn(async (id: string, patch: Record<string, unknown>) => ({ ...jobs.find((job) => job.id === id), ...patch })),
      createCommand: vi.fn(), appendEvent: vi.fn(),
    };
    const activity = { record: vi.fn() };
    const live = { event: vi.fn((job: FleetJobRecord) => ({ id: job.id })), publish: vi.fn() };
    const transitions = { apply: vi.fn().mockResolvedValue({ job: heldJob({ state: 'CANCELLED' }), live: { id: 'j1' } }) };
    const notifier = { notify: vi.fn() };
    const service = new FleetJobsService(
      repo as never, {} as never, activity as never, live as never, transitions as never, notifier as never,
      {} as never, { run: vi.fn((fn: () => Promise<unknown>) => fn()) } as never, {} as never, {} as never,
      {} as never, {} as never, mockAuditRecorder, {} as never, {} as never,
    );
    return { service, repo, activity, live, transitions, notifier };
  };

  it('AC-1/2: requests cancellation on a held running job with reason', async () => {
    const { service, repo } = setup([heldJob()]);
    await service.cancelForRunnerDisabled('r1', 'u1', now);
    expect(repo.update).toHaveBeenCalledWith('j1', expect.objectContaining({ cancelRequestedAt: now, cancelReason: 'runner_disabled' }));
  });

  it('AC-3: creates a current-epoch CANCEL command for the held runner', async () => {
    const { service, repo } = setup([heldJob()]);
    await service.cancelForRunnerDisabled('r1', 'u1', now);
    expect(repo.createCommand).toHaveBeenCalledWith({ runnerId: 'r1', jobId: 'j1', type: 'CANCEL', leaseEpoch: 7, payload: {} });
  });

  it('AC-4: records SYSTEM cancellation activity with responsible user and reason', async () => {
    const { service, activity } = setup([heldJob()]);
    await service.cancelForRunnerDisabled('r1', 'u1', now);
    expect(activity.record).toHaveBeenCalledWith(expect.objectContaining({
      actorType: 'SYSTEM', action: 'job.cancel_requested', entityId: 'j1', responsibleUserId: 'u1', payload: { state: 'RUNNING', reason: 'runner_disabled' },
    }));
  });

  it('AC-5: returns requested id, live event and runner wake for an active request', async () => {
    const { service } = setup([heldJob()]);
    await expect(service.cancelForRunnerDisabled('r1', 'u1', now)).resolves.toEqual({
      cancelled: [], requested: ['j1'], live: [{ id: 'j1' }], wake: ['r1'],
    });
  });

  it('AC-6: ends an ASSIGNED job whose current ASSIGN is pending on the server', async () => {
    const job = heldJob({ state: 'ASSIGNED' });
    const { service, repo, transitions } = setup([job]);
    repo.findPendingCommand.mockResolvedValue({ id: 'assign' });
    const result = await service.cancelForRunnerDisabled('r1', 'u1', now);
    expect(transitions.apply).toHaveBeenCalledWith(expect.objectContaining({ job, to: 'CANCELLED', by: 'server', reason: 'runner_disabled', extra: { cancelReason: 'runner_disabled' } }));
    expect(result.cancelled).toEqual(['j1']);
  });

  it('AC-7: skips a running job that already has a cancellation request', async () => {
    const { service, repo } = setup([heldJob({ cancelRequestedAt: now })]);
    const result = await service.cancelForRunnerDisabled('r1', 'u1', now);
    expect(repo.update).not.toHaveBeenCalled();
    expect(repo.createCommand).not.toHaveBeenCalled();
    expect(result).toEqual({ cancelled: [], requested: [], live: [], wake: [] });
  });

  it('AC-8: skips UPLOADING jobs', async () => {
    const { service, repo } = setup([heldJob({ state: 'UPLOADING' })]);
    await service.cancelForRunnerDisabled('r1', 'u1', now);
    expect(repo.update).not.toHaveBeenCalled();
    expect(repo.createCommand).not.toHaveBeenCalled();
  });

  it('AC-9: skips CONFIG_EDIT jobs', async () => {
    const { service, repo } = setup([heldJob({ command: 'CONFIG_EDIT' })]);
    await service.cancelForRunnerDisabled('r1', 'u1', now);
    expect(repo.update).not.toHaveBeenCalled();
    expect(repo.createCommand).not.toHaveBeenCalled();
  });

  it('AC-10: requests cancellation for a held THREAD job', async () => {
    const { service, repo } = setup([heldJob({ command: 'THREAD' })]);
    await service.cancelForRunnerDisabled('r1', 'u1', now);
    expect(repo.update).toHaveBeenCalledWith('j1', expect.objectContaining({ cancelRequestedAt: now }));
  });

  it('B3: takes every held job lock in job-id order, whatever order the rows arrive in', async () => {
    const { service, repo } = setup([heldJob({ id: 'j2' }), heldJob({ id: 'j1' })]);
    await service.cancelForRunnerDisabled('r1', 'u1', now);
    expect(repo.lockById.mock.calls.map(([id]) => id)).toEqual(['j1', 'j2']);
  });

  it('B3: takes the budget job locks in job-id order, then applies the policy order', async () => {
    const { service, repo } = setup([heldJob({ id: 'j2' }), heldJob({ id: 'j1' })]);
    const result = await service.cancelForBudget(['j2', 'j1'], { id: 'pol1', responsibleUserId: 'u1' }, now);
    expect(repo.lockById.mock.calls.map(([id]) => id)).toEqual(['j1', 'j2']);
    expect(result.requested).toEqual(['j2', 'j1']);
  });

  it('B5: processes a job named twice once, in first-seen policy order', async () => {
    const { service, repo, activity } = setup([heldJob({ id: 'j2' }), heldJob({ id: 'j1' })]);
    // The evaluator's two queries can both return the same job (it was placed between them). The second pass used to
    // reuse the pre-cancellation snapshot and send a second CANCEL.
    const result = await service.cancelForBudget(['j2', 'j1', 'j2'], { id: 'pol1', responsibleUserId: 'u1' }, now);
    expect(result.requested).toEqual(['j2', 'j1']);
    expect(repo.createCommand).toHaveBeenCalledTimes(2);
    expect(repo.createCommand.mock.calls.map(([command]) => command.jobId)).toEqual(['j2', 'j1']);
    expect(activity.record).toHaveBeenCalledTimes(2);
  });

  it('B5: ends a job named twice once when the first pass cancels it on the server', async () => {
    const { service, transitions } = setup([heldJob({ id: 'j1', state: 'QUEUED', runnerId: null })]);
    const result = await service.cancelForBudget(['j1', 'j1'], { id: 'pol1', responsibleUserId: 'u1' }, now);
    expect(transitions.apply).toHaveBeenCalledTimes(1);
    expect(result.cancelled).toEqual(['j1']);
  });
});

describe('fleet jobs service approvals count (S1.5 2a D272)', () => {
  const now = new Date('2026-10-01T00:00:00.000Z');
  const record = (id: string): FleetJobRecord =>
    ({
      id, projectId: 'p', repoId: 'r', ref: 'main', command: 'RUN', feature: 'f', planFrom: null, profiles: [],
      maxCostUsd: '5', bashMode: 'escalate', approvalTimeoutSec: 600, selectorLabels: [], pinnedRunnerId: null,
      runnerId: null, runnerBootId: null, leaseEpoch: 1, state: 'RUNNING', stateReason: null, requestedById: 'u',
      queuedAt: now, assignedAt: null, startedAt: null, finishedAt: null, cancelRequestedAt: null,
      naxRunId: null, naxLogRunId: null, naxCostRunId: null, progress: null, currentStoryId: null, currentPhase: null,
      costSpentUsd: '0', costCarriedUsd: '0', firstStartedAt: null, cancelReason: null, scheduleId: null,
      coalescedCount: 0, scheduleCountedAt: null, lastHeartbeatAt: null, finishResult: null, escalationReason: null,
      exitCode: null, resultBranch: null, resultSha: null, resultPrUrl: null, wipPush: null,
      stories: null, storiesTruncated: false, postRun: null, configResult: null, eventSeq: 0, ackedRunnerSeq: 0, attributedAt: null, updatedAt: now,
    }) as never;
  const projectId = 'p';
  const jobA = record('ja');
  const jobB = record('jb');
  let repo: { findPage: Mock; findById: Mock; findReviewJobIdBetween: Mock };
  let approvals: { countPendingByJob: Mock };
  let fleetTickets: { forJob: Mock };
  let configEdits: { findByJobId: Mock };
  let service: FleetJobsService;

  beforeEach(() => {
    repo = { findPage: vi.fn(), findById: vi.fn(), findReviewJobIdBetween: vi.fn() };
    approvals = { countPendingByJob: vi.fn() };
    approvals.countPendingByJob.mockResolvedValue(new Map());
    fleetTickets = { forJob: vi.fn().mockResolvedValue([]) };
    configEdits = { findByJobId: vi.fn() };
    service = new FleetJobsService(
      repo as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      approvals as never,
      fleetTickets as never,
      {} as never,
      configEdits as never,
      mockAuditRecorder,
      { selectForReview: vi.fn().mockResolvedValue([]) } as never, { snapshotForFix: vi.fn().mockResolvedValue(undefined) } as never,
    );
  });

  it('US-005 AC-9: findReviewJobIdBetween delegates to the repository', async () => {
    const from = new Date('2026-01-01T00:00:00.000Z');
    const to = new Date('2026-01-01T00:01:00.000Z');
    repo.findReviewJobIdBetween.mockResolvedValue('review-job');
    await expect(service.findReviewJobIdBetween('repo-1', 12, from, to)).resolves.toBe('review-job');
    expect(repo.findReviewJobIdBetween).toHaveBeenCalledWith('repo-1', 12, from, to);
  });

  it('US-003 AC-11: requesterOf scopes the lookup to the project', async () => {
    repo.findById.mockResolvedValue({ ...jobA, id: 'j1', projectId: 'p1', requestedById: 'a1' });
    expect(await service.requesterOf('p1', 'j1')).toBe('a1');
    expect(repo.findById).toHaveBeenCalledWith('j1');
    await expect(service.requesterOf('other', 'j1')).rejects.toThrow(NotFoundAppException);
    await expect(service.requesterOf('other', 'j1')).rejects.toMatchObject({ response: { prefix: 'fleet.jobs' } });
    repo.findById.mockResolvedValue(null);
    await expect(service.requesterOf('p1', 'missing')).rejects.toMatchObject({ response: { prefix: 'fleet.jobs' } });
  });

  it('list counts pending approvals for the whole page in one query (D272)', async () => {
    repo.findPage.mockResolvedValue({ total: 2, current: 1, size: 20, hasNext: false, hasPrev: false, records: [jobA, jobB] });
    approvals.countPendingByJob.mockResolvedValue(new Map([[jobB.id, 3]]));
    const page = await service.list({ projectId }, { current: 1, size: 20 }, 'u1');
    expect(approvals.countPendingByJob).toHaveBeenCalledTimes(1);
    expect(approvals.countPendingByJob).toHaveBeenCalledWith([jobA.id, jobB.id]);
    expect(page.records.map((r) => r.pendingApprovals)).toEqual([0, 3]);
  });

  it('get counts the job pending approvals', async () => {
    repo.findById.mockResolvedValue(jobA);
    approvals.countPendingByJob.mockResolvedValue(new Map([[jobA.id, 1]]));
    expect((await service.get(projectId, jobA.id, 'u1')).pendingApprovals).toBe(1);
  });

  describe('configEdit on the detail (fleet S3 §4.3)', () => {
    const cfg = (state: string, configResult: unknown) => ({ ...record('jc'), command: 'CONFIG_DRIFT', state, configResult }) as never;
    const row = { mode: 'drift', edits: [], prTitle: null, result: { outcome: 'drift', files: ['AGENTS.md'] } };

    it('shows the live result while active and the stored result once terminal; null for a nax job', async () => {
      configEdits.findByJobId.mockResolvedValue(row);
      repo.findById.mockResolvedValueOnce(cfg('RUNNING', { outcome: 'drift', files: [] }));
      expect((await service.get(projectId, 'jc', 'u1')).configEdit).toEqual({ mode: 'drift', files: [], prTitle: null, result: { outcome: 'drift', files: [] } });
      repo.findById.mockResolvedValueOnce(cfg('COMPLETED', null));
      expect((await service.get(projectId, 'jc', 'u1')).configEdit).toEqual({ mode: 'drift', files: [], prTitle: null, result: { outcome: 'drift', files: ['AGENTS.md'] } });
      repo.findById.mockResolvedValueOnce(jobA);
      expect((await service.get(projectId, 'ja', 'u1')).configEdit).toBeNull();
    });
  });
});

describe('fleet jobs service dispatch audit key', () => {
  const queued: FleetJobRecord = {
    id: 'j1', projectId: 'p1', repoId: 'r1', ref: 'main', command: 'RUN', feature: 'f', planFrom: null, profiles: [],
    maxCostUsd: '5', bashMode: 'raw', approvalTimeoutSec: 600, selectorLabels: [], pinnedRunnerId: null,
    runnerId: null, runnerBootId: null, leaseEpoch: 1, state: 'QUEUED', stateReason: null, requestedById: 'u1',
    queuedAt: new Date('2026-10-01T00:00:00.000Z'), assignedAt: null, startedAt: null, finishedAt: null, cancelRequestedAt: null,
    naxRunId: null, naxLogRunId: null, naxCostRunId: null, progress: null, currentStoryId: null, currentPhase: null,
    costSpentUsd: '0', costCarriedUsd: '0', firstStartedAt: null, cancelReason: null, scheduleId: null,
    coalescedCount: 0, scheduleCountedAt: null, lastHeartbeatAt: null, finishResult: null, escalationReason: null,
    exitCode: null, resultBranch: null, resultSha: null, resultPrUrl: null, wipPush: null,
    stories: null, storiesTruncated: false, postRun: null, configResult: null, workflow: null, eventSeq: 0,
    ackedRunnerSeq: 0, attributedAt: null, threadId: null, updatedAt: new Date('2026-10-01T00:00:00.000Z'),
  } as FleetJobRecord;

  const service = (): FleetJobsService => new FleetJobsService(
    {
      findRepo: vi.fn().mockResolvedValue({ id: 'r1', projectId: 'p1', provider: 'github', defaultBranch: 'main' }),
      lockLiveProject: vi.fn().mockResolvedValue(true),
      createJob: vi.fn().mockResolvedValue(queued),
      appendEvent: vi.fn(),
      findById: vi.fn().mockResolvedValue(queued),
    } as never,
    { placeJob: vi.fn().mockResolvedValue({ assigned: false, runnerId: null, misfits: [] }) } as never,
    { record: vi.fn() } as never,
    { publish: vi.fn(), event: vi.fn() } as never,
    {} as never,
    { notify: vi.fn() } as never,
    { assertNotPaused: vi.fn() } as never,
    { run: vi.fn((fn: () => Promise<unknown>) => fn()) } as never,
    { countPendingByJob: vi.fn().mockResolvedValue(new Map()) } as never,
    { resolveForDispatch: vi.fn().mockResolvedValue([]), link: vi.fn(), forJob: vi.fn().mockResolvedValue([]) } as never,
    {} as never,
    {} as never,
    mockAuditRecorder,
    { selectForReview: vi.fn().mockResolvedValue([]) } as never, { snapshotForFix: vi.fn().mockResolvedValue(undefined) } as never,
  );

  const dto = { repoId: 'r1', command: 'RUN' as const, feature: 'f', maxCostUsd: 5 };

  beforeEach(() => {
    (mockAuditRecorder.record as unknown as Mock).mockClear();
  });

  it('AC-15: a dispatch call without opts.auditKey still records fleet.job.dispatch', async () => {
    await service().dispatch('u1', 'p1', dto);

    expect(mockAuditRecorder.record).toHaveBeenCalledTimes(1);
    expect(mockAuditRecorder.record).toHaveBeenCalledWith({
      key: 'fleet.job.dispatch', resourceType: 'fleet-job', resourceId: 'j1', projectId: 'p1', summary: 'RUN on repo r1',
    });
  });
});

describe('fleet jobs service dispatch open-PR guard (#231)', () => {
  const repoRecord = { id: 'r', projectId: 'p', defaultBranch: 'main' };
  const tickets = [{ id: 't1', ref: 'KODA-1', title: 'x', status: 'CREATED' }];
  let repo: { findRepo: Mock };
  let fleetTickets: { resolveForDispatch: Mock; findOpenVcsPrLinks: Mock };
  let budgets: { assertNotPaused: Mock };
  let service: FleetJobsService;

  const build = (): void => {
    repo = { findRepo: vi.fn().mockResolvedValue(repoRecord) };
    fleetTickets = {
      resolveForDispatch: vi.fn((_projectId: string, refs?: readonly string[]) => Promise.resolve(refs && refs.length > 0 ? tickets : [])),
      findOpenVcsPrLinks: vi.fn().mockResolvedValue([{ ticketId: 't1', url: 'https://github.com/acme/widgets/pull/1' }]),
    };
    budgets = { assertNotPaused: vi.fn().mockRejectedValue(new Error('budget-stop-sentinel')) };
    service = new FleetJobsService(
      repo as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      budgets as never,
      {} as never,
      {} as never,
      fleetTickets as never,
      {} as never,
      { findByJobId: vi.fn() } as never,
      mockAuditRecorder,
      { selectForReview: vi.fn().mockResolvedValue([]) } as never, { snapshotForFix: vi.fn().mockResolvedValue(undefined) } as never,
    );
  };

  const runDto = (over: Record<string, unknown> = {}) => ({
    repoId: 'r', command: 'RUN' as const, feature: 'f', maxCostUsd: 5, ticketRefs: ['KODA-1'], ...over,
  });

  it('refuses a RUN when a target ticket already has an open VCS PR', async () => {
    build();
    await expect(service.dispatch('u', 'p', runDto() as never)).rejects.toMatchObject({ code: 409 });
    expect(fleetTickets.findOpenVcsPrLinks).toHaveBeenCalledWith(['t1']);
  });

  it('skips the guard when acknowledgeOpenPr is set, and lets the dispatch continue', async () => {
    build();
    await expect(service.dispatch('u', 'p', runDto({ acknowledgeOpenPr: true }) as never)).rejects.toThrow('budget-stop-sentinel');
    expect(fleetTickets.findOpenVcsPrLinks).not.toHaveBeenCalled();
  });

  it('does not look up PRs when no tickets are targeted', async () => {
    build();
    await expect(service.dispatch('u', 'p', runDto({ ticketRefs: undefined }) as never)).rejects.toThrow('budget-stop-sentinel');
    expect(fleetTickets.findOpenVcsPrLinks).not.toHaveBeenCalled();
  });

  it('does not look up PRs for a PLAN dispatch', async () => {
    build();
    await expect(service.dispatch('u', 'p', runDto({ command: 'PLAN', planFrom: 'spec.md' }) as never)).rejects.toThrow('budget-stop-sentinel');
    expect(fleetTickets.findOpenVcsPrLinks).not.toHaveBeenCalled();
  });
});

describe('review decisions dispatch snapshot', () => {
  const decisions = [{ id: 'm1', statement: 'auth: tokens live in Redis', source: 'koda:memory/m1' }];
  const setup = (runners: unknown[] = [{ id: 'a', enabled: true, labels: [], capabilities: { agentsRun: true } }]) => {
    const repo = {
      findPlacementRunners: vi.fn().mockResolvedValue(runners),
      findRepo: vi.fn().mockResolvedValue({ id: 'r', projectId: 'p', provider: 'github', defaultBranch: 'main' }),
      lockLiveProject: vi.fn().mockResolvedValue(true),
      createJob: vi.fn().mockImplementation(async (input: NewFleetJob) => ({ ...input, id: 'j', state: 'QUEUED', queuedAt: new Date() })),
      appendEvent: vi.fn(), findById: vi.fn().mockResolvedValue(null),
    };
    const selector = { selectForReview: vi.fn().mockResolvedValue(decisions) };
    const rulings = { snapshotForFix: vi.fn().mockResolvedValue({ notSent: 'head-unreadable' }) };
    const tx = { run: vi.fn((fn: () => Promise<unknown>) => fn()) };
    const placement = { placeJob: vi.fn().mockResolvedValue({ assigned: false, runnerId: null, misfits: [] }), evaluatePinned: vi.fn().mockResolvedValue(null) };
    const service = new FleetJobsService(repo as never,
      placement as never,
      { record: vi.fn() } as never, { publish: vi.fn(), event: vi.fn() } as never,
      {} as never, {} as never, { assertNotPaused: vi.fn() } as never, tx as never,
      {} as never, { resolveForDispatch: vi.fn().mockResolvedValue([]), link: vi.fn() } as never,
      {} as never, {} as never, mockAuditRecorder, selector as never, rulings as never);
    return { service, repo, selector, tx, rulings, placement };
  };
  const review = { repoId: 'r', command: 'REVIEW' as const, prNumber: 42, maxCostUsd: 1 };
  it('AC-7 selects once before insertion and stores the exact snapshot', async () => {
    const { service, repo, selector, tx } = setup();
    await service.dispatch('u', 'p', review);
    expect(selector.selectForReview).toHaveBeenCalledExactlyOnceWith('p', 'r');
    expect(selector.selectForReview.mock.invocationCallOrder[0]).toBeLessThan(tx.run.mock.invocationCallOrder[0]);
    expect(repo.createJob).toHaveBeenCalledWith(expect.objectContaining({ reviewDecisions: decisions }));
  });
  it('AC-8 never selects for RUN and omits the snapshot key', async () => {
    const { service, repo, selector } = setup();
    await service.dispatch('u', 'p', { repoId: 'r', command: 'RUN', feature: 'f', maxCostUsd: 1 });
    expect(selector.selectForReview).not.toHaveBeenCalled();
    expect(repo.createJob.mock.calls[0][0]).not.toHaveProperty('reviewDecisions');
  });
  it('US-002 AC-2/3: FIX selects and stores the decision snapshot', async () => {
    const { service, repo, selector, tx, rulings } = setup();
    const fix = { repoId: 'r', command: 'FIX' as const, prNumber: 42, maxCostUsd: 1 };
    await service.dispatch('u', 'p', fix);
    expect(selector.selectForReview).toHaveBeenCalledExactlyOnceWith('p', 'r');
    expect(selector.selectForReview.mock.invocationCallOrder[0]).toBeLessThan(tx.run.mock.invocationCallOrder[0]);
    expect(repo.createJob).toHaveBeenCalledWith(expect.objectContaining({
      command: 'FIX', feature: 'review-pr-42', reviewDecisions: decisions, prRulings: { notSent: 'head-unreadable' },
    }));
    expect(rulings.snapshotForFix).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'r', provider: 'github' }), 42);
    expect(selector.selectForReview.mock.invocationCallOrder[0]).toBeLessThan(rulings.snapshotForFix.mock.invocationCallOrder[0]);
    expect(rulings.snapshotForFix.mock.invocationCallOrder[0]).toBeLessThan(tx.run.mock.invocationCallOrder[0]);
  });

  const exploreDispatch = (name = 'explore', pinnedRunnerId?: string) => ({
    repoId: 'r', command: 'AGENT' as const, feature: 'agent-task', maxCostUsd: 1,
    selectorLabels: ['x'], ...(pinnedRunnerId ? { pinnedRunnerId } : {}), agent: { name, task: 'go' },
  });
  const runnerRow = (id: string, labels: string[], builtinExplore: boolean, enabled = true) => ({
    id, enabled, labels, capabilities: { agentsRun: true, ...(builtinExplore ? { builtinExplore: true } : {}) },
  });

  it('AC-8/9: rejects if only a non-identity candidate supports explore, before insertion', async () => {
    const { service, repo } = setup([runnerRow('a', ['x'], false), runnerRow('b', [], true)]);
    await expect(service.dispatch('u', 'p', exploreDispatch() as never, { flowId: 'flow1' }))
      .rejects.toMatchObject({ args: { reason: expect.stringContaining('runner nax too old for built-in explore') } });
    expect(repo.createJob).not.toHaveBeenCalled();
  });

  it('AC-10: creates when the label-matching enabled runner supports explore', async () => {
    const { service, repo } = setup([runnerRow('a', ['x'], true), runnerRow('b', [], false)]);
    await service.dispatch('u', 'p', exploreDispatch() as never, { flowId: 'flow1' });
    expect(repo.createJob).toHaveBeenCalledTimes(1);
  });

  it('AC-11/12: ignores disabled supporting candidates but checks enabled label matches', async () => {
    const { service, repo } = setup([runnerRow('a', ['x'], true, false), runnerRow('c', ['x'], false)]);
    await expect(service.dispatch('u', 'p', exploreDispatch() as never, { flowId: 'flow1' }))
      .rejects.toMatchObject({ args: { reason: expect.stringContaining('runner nax too old for built-in explore') } });
    expect(repo.createJob).not.toHaveBeenCalled();
  });

  it('AC-13: queues when no enabled runner matches the selector labels, even if the available runner lacks support', async () => {
    const { service, repo } = setup([runnerRow('b', [], false)]);
    await service.dispatch('u', 'p', exploreDispatch() as never, { flowId: 'flow1' });
    expect(repo.createJob).toHaveBeenCalledTimes(1);
  });

  it('identity candidate regression: ignores a disabled label match and an enabled nonmatching runner', async () => {
    const { service, repo } = setup([runnerRow('a', ['x'], true, false), runnerRow('c', [], false)]);
    await service.dispatch('u', 'p', exploreDispatch() as never, { flowId: 'flow1' });
    expect(repo.createJob).toHaveBeenCalledTimes(1);
  });

  it('AC-14/15: pinned explore dispatch judges only its pinned runner after a recoverable pinned verdict', async () => {
    const { service, repo, placement } = setup([runnerRow('a', [], false), runnerRow('b', [], true)]);
    placement.evaluatePinned.mockResolvedValue(null);
    await expect(service.dispatch('u', 'p', exploreDispatch('explore', 'a') as never, { flowId: 'flow1' }))
      .rejects.toMatchObject({ args: { reason: expect.stringContaining('runner nax too old for built-in explore') } });
    expect(repo.findPlacementRunners).toHaveBeenCalledWith(['a']);
    expect(repo.createJob).not.toHaveBeenCalled();
  });

  it('AC-16: custom flow agents bypass the explore-only gate', async () => {
    const { service, repo } = setup([runnerRow('a', ['x'], false)]);
    await service.dispatch('u', 'p', exploreDispatch('plugin:reviewer') as never, { flowId: 'flow1' });
    expect(repo.findPlacementRunners).not.toHaveBeenCalled();
    expect(repo.createJob).toHaveBeenCalledTimes(1);
  });

  it('refuses explore before queuing on old nax but allows a custom flow agent', async () => {
    const { service, repo } = setup();
    const dispatch = (name: string) => service.dispatch('u', 'p', {
      repoId: 'r', command: 'AGENT', feature: 'agent-task', maxCostUsd: 1, agent: { name, task: 'go' },
    } as never, { flowId: 'flow1', flowStep: 'SPEC_REVIEW' });
    await expect(dispatch('explore')).rejects.toMatchObject({ args: { reason: expect.stringContaining('runner nax too old') } });
    expect(repo.createJob).not.toHaveBeenCalled();
    await dispatch('plugin:reviewer');
    expect(repo.createJob).toHaveBeenCalledWith(expect.objectContaining({ agentInput: { name: 'plugin:reviewer', task: 'go' } }));
  });

  it.each(['REVIEW', 'FIX', 'AGENT'] as const)('US-003 dispatches GitLab %s jobs', async (command) => {
    const { service, repo } = setup();
    repo.findRepo.mockResolvedValue({ id: 'r', projectId: 'p', provider: 'gitlab', defaultBranch: 'main' });
    const dto = command === 'AGENT'
      ? { repoId: 'r', command, feature: 'agent-task', maxCostUsd: 1, agent: { name: 'test-agent', task: 'go' } }
      : { repoId: 'r', command, prNumber: 7, maxCostUsd: 1 };
    const result = await service.dispatch('u', 'p', dto as never);
    expect(result.job.state).toBe('QUEUED');
    expect(repo.createJob).toHaveBeenCalledWith(expect.objectContaining({ command }));
  });

  it('AC-9/10 propagates selector failure without opening a transaction or inserting', async () => {
    const { service, repo, selector, tx } = setup();
    const failure = new Error('memory unavailable');
    selector.selectForReview.mockRejectedValue(failure);
    await expect(service.dispatch('u', 'p', review)).rejects.toBe(failure);
    expect(repo.createJob).not.toHaveBeenCalled();
    expect(tx.run).not.toHaveBeenCalled();
  });
});

/**
 * US-006 (#477): the chat run's record travels with a handoff RUN and with nothing else. A REVIEW
 * (or any other command) that is handed a record stores none: only a flow dispatches a handoff RUN.
 */
describe('handoff record on a dispatched job (US-006)', () => {
  const record: HandoffRecordFile[] = [
    { runId: 'run-1', file: 'result.json', mtimeMs: 1_700_000_000_000, content: '{"schemaVersion":1}' },
  ];
  const setup = () => {
    const repo = {
      findRepo: vi.fn().mockResolvedValue({ id: 'r', projectId: 'p', provider: 'github', defaultBranch: 'main' }),
      lockLiveProject: vi.fn().mockResolvedValue(true),
      createJob: vi.fn().mockImplementation(async (input: NewFleetJob) => ({ ...input, id: 'j', state: 'QUEUED', queuedAt: new Date() })),
      appendEvent: vi.fn(), findById: vi.fn().mockResolvedValue(null),
    };
    const tx = { run: vi.fn((fn: () => Promise<unknown>) => fn()) };
    const service = new FleetJobsService(repo as never,
      { placeJob: vi.fn().mockResolvedValue({ assigned: false, runnerId: null, misfits: [] }) } as never,
      { record: vi.fn() } as never, { publish: vi.fn(), event: vi.fn() } as never,
      {} as never, {} as never, { assertNotPaused: vi.fn() } as never, tx as never,
      {} as never, { resolveForDispatch: vi.fn().mockResolvedValue([]), link: vi.fn() } as never,
      {} as never, {} as never, mockAuditRecorder,
      { selectForReview: vi.fn().mockResolvedValue([]) } as never, { snapshotForFix: vi.fn().mockResolvedValue(undefined) } as never);
    return { service, repo };
  };

  it('AC-12: a REVIEW dispatch stores no handoff record', async () => {
    const { service, repo } = setup();
    await service.dispatch('u', 'p', { repoId: 'r', command: 'REVIEW', prNumber: 42, maxCostUsd: 1 }, { handoff: record });
    expect(repo.createJob).toHaveBeenCalledWith(expect.objectContaining({ handoff: null }));
  });

  it('a RUN dispatch stores the handoff record', async () => {
    const { service, repo } = setup();
    await service.dispatch('u', 'p', { repoId: 'r', command: 'RUN', feature: 'f', maxCostUsd: 1 }, { handoff: record });
    expect(repo.createJob).toHaveBeenCalledWith(expect.objectContaining({ handoff: record }));
  });
});

/**
 * US-008 (review finding 4): the insertion transaction decides the project's liveness under its row lock.
 * A tick that was authorized before a soft delete therefore cannot insert into the deleted project.
 */
describe('live-project fence on the insertion transaction (US-008)', () => {
  const dto = { repoId: 'r1', command: 'RUN' as const, feature: 'f', maxCostUsd: 5 };
  const queued: FleetJobRecord = {
    id: 'j1', projectId: 'p1', repoId: 'r1', ref: 'main', command: 'RUN', feature: 'f', planFrom: null, profiles: [],
    maxCostUsd: '5', bashMode: 'raw', approvalTimeoutSec: 600, selectorLabels: [], pinnedRunnerId: null,
    runnerId: null, runnerBootId: null, leaseEpoch: 1, state: 'QUEUED', stateReason: null, requestedById: 'u1',
    queuedAt: new Date('2026-10-01T00:00:00.000Z'), assignedAt: null, startedAt: null, finishedAt: null, cancelRequestedAt: null,
    naxRunId: null, naxLogRunId: null, naxCostRunId: null, progress: null, currentStoryId: null, currentPhase: null,
    costSpentUsd: '0', costCarriedUsd: '0', firstStartedAt: null, cancelReason: null, scheduleId: null,
    coalescedCount: 0, scheduleCountedAt: null, lastHeartbeatAt: null, finishResult: null, escalationReason: null,
    exitCode: null, resultBranch: null, resultSha: null, resultPrUrl: null, wipPush: null,
    stories: null, storiesTruncated: false, postRun: null, configResult: null, workflow: null, eventSeq: 0,
    ackedRunnerSeq: 0, attributedAt: null, threadId: null, updatedAt: new Date('2026-10-01T00:00:00.000Z'),
  } as FleetJobRecord;

  const setup = (liveProject: boolean) => {
    const repo = {
      findRepo: vi.fn().mockResolvedValue({ id: 'r1', projectId: 'p1', provider: 'github', defaultBranch: 'main' }),
      lockLiveProject: vi.fn().mockResolvedValue(liveProject),
      createJob: vi.fn().mockResolvedValue(queued), appendEvent: vi.fn(), findById: vi.fn().mockResolvedValue(queued),
    };
    const tx = { run: vi.fn((fn: () => Promise<unknown>) => fn()) };
    const service = new FleetJobsService(repo as never,
      { placeJob: vi.fn().mockResolvedValue({ assigned: false, runnerId: null, misfits: [] }) } as never,
      { record: vi.fn() } as never, { publish: vi.fn(), event: vi.fn() } as never,
      {} as never, {} as never, { assertNotPaused: vi.fn() } as never, tx as never,
      {} as never, { resolveForDispatch: vi.fn().mockResolvedValue([]), link: vi.fn() } as never,
      {} as never, {} as never, mockAuditRecorder,
      { selectForReview: vi.fn().mockResolvedValue([]) } as never, { snapshotForFix: vi.fn().mockResolvedValue(undefined) } as never);
    return { service, repo, tx };
  };

  it('AC-6: refuses the job when the locked project is missing or deleted, writing nothing', async () => {
    const { service, repo } = setup(false);

    await expect(service.dispatch('u1', 'p1', dto)).rejects.toMatchObject({ code: 404, prefix: 'projects' });

    expect(repo.lockLiveProject).toHaveBeenCalledWith('p1');
    expect(repo.createJob).not.toHaveBeenCalled();
    expect(repo.appendEvent).not.toHaveBeenCalled();
  });
});
