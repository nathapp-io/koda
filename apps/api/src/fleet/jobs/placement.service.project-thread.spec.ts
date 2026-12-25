import { FleetCommandType, FleetJobState } from '../../common/enums';
import type { PlacementRunnerRow } from './domain/fleet-job.domain';
import { QUEUED_SCAN_LIMIT } from './placement-rules';
import { PlacementService } from './placement.service';

/**
 * US-005: both placement entry points carry the normalized thread kind, so a PROJECT thread is hosted only by a runner
 * that advertises `projectThreads` (S5b-R9). `placeJob` runs right after a send commits; `fillRunnerThreads` runs from
 * a runner sync. Drives the real service with fake collaborators, no database.
 */
const NOW = new Date('2026-10-16T12:00:00.000Z');

const runnerRow = (over: Partial<PlacementRunnerRow> = {}): PlacementRunnerRow => ({
  id: 'r1', name: 'box-1', enabled: true, lastSeenAt: new Date(NOW.getTime() - 1_000), bootedAt: NOW, labels: [],
  capacity: 1, bootId: 'boot-1', protocolVersion: 4, threadCapacity: 2,
  capabilities: {
    nax: { version: '0.83.0', protocols: ['native'] },
    sandbox: { available: true, probedAt: NOW.toISOString() },
    profiles: {}, credentials: [], tools: { git: true, gh: true, glab: true }, executors: ['host'],
    threadBackends: { native: ['m1'], acp: [] },
  },
  ...over,
} as PlacementRunnerRow);

const withProjectThreads = (runner: PlacementRunnerRow): PlacementRunnerRow =>
  ({ ...runner, capabilities: { ...runner.capabilities, projectThreads: true } });

/** Fake collaborators for one QUEUED THREAD job whose turn names `kind`. */
function fixture(kind: 'REPO' | 'PROJECT', mode: 'read' | 'ask' | 'full' = 'read', backendKind: 'native' | 'acp' = 'native') {
  const job = {
    id: 'j1', projectId: 'p1', repoId: 'repo1', command: 'THREAD', state: FleetJobState.QUEUED, pinnedRunnerId: null,
    selectorLabels: [], profiles: [], bashMode: 'raw', threadId: 't1', feature: `thread-t1`, ref: 'trunk', maxCostUsd: '5',
    planFrom: null, approvalTimeoutSec: 600, leaseEpoch: 0,
  };
  const threadAssign = {
    threadId: 't1', action: 'SESSION', kind, mode, feature: kind === 'PROJECT' ? 'thread-t1' : 'auth', resume: false,
    instructions: 'go', backend: backendKind === 'native' ? { kind: 'native', model: 'm1' } : { kind: 'acp', agent: 'claude' }, skills: [], initialMessage: null,
  };
  const repo = {
    findRepo: vi.fn(async () => ({ id: 'repo1', projectId: 'p1', provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'trunk', githubInstallationId: null })),
    lockById: vi.fn(async () => job),
    findPlacementRunners: vi.fn(async () => runners),
    lockRunners: vi.fn(async () => runners.map((r) => r.id)),
    findActiveLoads: vi.fn(async (): Promise<Array<{ runnerId: string; repoId: string; projectId: string; command: string; bashMode: string }>> => []),
    findQueuedPage: vi.fn(async () => [{ id: 'j1', queuedAt: NOW }]),
    findThreadAssign: vi.fn(async () => threadAssign),
    findProjectWeb: vi.fn(async () => ({ webEnabled: true, webSearchBackend: 'tavily', webSearchBaseUrl: null })),
    createCommand: vi.fn(async (c: { type: FleetCommandType; payload: unknown }) => c),
    casAssign: vi.fn(async () => 1),
    findById: vi.fn(async () => job),
    pinThreadRunner: vi.fn(async () => undefined),
  };
  const transitions = { record: vi.fn(async () => ({ live: {} })) };
  const txManager = { run: vi.fn(async (fn: () => Promise<unknown>) => fn()) };
  const budgets = { snapshot: vi.fn(async () => ({ runnerPaused: () => false, match: () => null })) };
  const notify = vi.fn();
  const service = new PlacementService(
    repo as never,
    transitions as never,
    { publish: vi.fn() } as never,
    { notify } as never,
    budgets as never,
    txManager as never,
    { threadsEnabled: true, runnerOfflineSec: 90 } as never,
    { githubApiUrl: 'https://api.github.com', gitlabApiUrl: 'https://gitlab.com/api/v4' } as never, {} as never, {} as never,
    { hasAny: vi.fn(async () => new Set<string>()) } as never,
  );
  let runners: PlacementRunnerRow[] = [runnerRow()];
  return { service, repo, notify, setRunners: (rows: PlacementRunnerRow[]) => { runners = rows; } };
}

describe('US-005: placeJob carries the thread kind into placement', () => {
  it('AC-6: leaves a PROJECT THREAD job QUEUED on a runner without projectThreads', async () => {
    const { service, repo } = fixture('PROJECT');
    const outcome = await service.placeJob('j1', NOW);
    expect(outcome.assigned).toBe(false);
    expect(outcome.misfits).toEqual([{ runnerId: 'r1', name: 'box-1', reason: 'project_threads' }]);
    expect(repo.casAssign).not.toHaveBeenCalled();
    expect(repo.createCommand).not.toHaveBeenCalled();
  });

  it('assigns a PROJECT THREAD job to a runner advertising projectThreads', async () => {
    const { service, repo, setRunners } = fixture('PROJECT');
    setRunners([withProjectThreads(runnerRow())]);
    const outcome = await service.placeJob('j1', NOW);
    expect(outcome).toMatchObject({ assigned: true, runnerId: 'r1' });
    expect(repo.createCommand).toHaveBeenCalledWith(expect.objectContaining({
      runnerId: 'r1', type: FleetCommandType.ASSIGN, payload: expect.objectContaining({ thread: expect.objectContaining({ kind: 'PROJECT' }) }),
    }));
  });

  it('AC-15: does not read project web settings for an ACP SESSION', async () => {
    const { service, repo, setRunners } = fixture('REPO', 'read', 'acp');
    const runner = runnerRow();
    setRunners([{
      ...runner,
      capabilities: { ...runner.capabilities, threadWeb: true, threadBackends: { native: [], acp: ['claude'] } },
    }]);

    expect(await service.placeJob('j1', NOW)).toMatchObject({ assigned: true });
    expect(repo.findProjectWeb).not.toHaveBeenCalled();
  });

  it('AC-10: still places a REPO THREAD job on a runner without projectThreads', async () => {
    const { service, repo } = fixture('REPO');
    const outcome = await service.placeJob('j1', NOW);
    expect(outcome.assigned).toBe(true);
    expect(repo.createCommand).toHaveBeenCalledWith(expect.objectContaining({
      type: FleetCommandType.ASSIGN, payload: expect.objectContaining({ thread: expect.objectContaining({ kind: 'REPO' }) }),
    }));
  });
});

describe('US-005: fillRunnerThreads (a runner sync) carries the thread kind into placement', () => {
  it.each(['REPO', 'PROJECT'] as const)('only requests idle release for a compatible %s turn at capacity', async (kind) => {
    const { service, repo, notify } = fixture(kind);
    repo.findActiveLoads.mockResolvedValue(Array.from({ length: 2 }, () => ({
      runnerId: 'r1', repoId: 'repo1', projectId: 'p1', command: 'THREAD', bashMode: 'raw',
    })));
    await service.placeJob('j1', NOW);
    expect(notify).toHaveBeenCalledTimes(kind === 'REPO' ? 1 : 0);
    expect(await service.fillRunnerThreads('r1', NOW, 1)).toEqual(kind === 'REPO' ? { jobId: 'j1', capacity: 2 } : undefined);
    expect(repo.casAssign).not.toHaveBeenCalled();
  });

  it('never requests idle release when thread hosting is disabled', async () => {
    const { service, setRunners } = fixture('REPO');
    setRunners([runnerRow({ threadCapacity: 0 })]);
    expect(await service.fillRunnerThreads('r1', NOW)).toBeUndefined();
  });

  it('AC-7: queues no ASSIGN for a PROJECT THREAD job on a runner without projectThreads', async () => {
    const { service, repo } = fixture('PROJECT');
    await service.fillRunnerThreads('r1', NOW);
    expect(repo.findQueuedPage).toHaveBeenCalledWith({ runnerId: 'r1', threads: true }, QUEUED_SCAN_LIMIT, null);
    expect(repo.casAssign).not.toHaveBeenCalled();
    expect(repo.createCommand).not.toHaveBeenCalled();
  });

  it('assigns a PROJECT THREAD job to a syncing runner advertising projectThreads', async () => {
    const { service, repo, setRunners } = fixture('PROJECT');
    setRunners([withProjectThreads(runnerRow())]);
    await service.fillRunnerThreads('r1', NOW);
    expect(repo.createCommand).toHaveBeenCalledWith(expect.objectContaining({
      runnerId: 'r1', type: FleetCommandType.ASSIGN, payload: expect.objectContaining({ thread: expect.objectContaining({ kind: 'PROJECT' }) }),
    }));
  });

  it('AC-10: still assigns a REPO THREAD job to a syncing runner without projectThreads', async () => {
    const { service, repo } = fixture('REPO');
    await service.fillRunnerThreads('r1', NOW);
    expect(repo.createCommand).toHaveBeenCalledWith(expect.objectContaining({
      type: FleetCommandType.ASSIGN, payload: expect.objectContaining({ thread: expect.objectContaining({ kind: 'REPO' }) }),
    }));
  });
});

describe('both placement builders carry the turn mode', () => {
  it.each(['ask', 'full'] as const)('placeJob leaves %s queued on an old runner', async (mode) => {
    const { service, repo } = fixture('REPO', mode);
    expect(await service.placeJob('j1', NOW)).toMatchObject({ assigned: false, misfits: [{ reason: 'thread_modes' }] });
    expect(repo.casAssign).not.toHaveBeenCalled();
  });
  it.each(['ask', 'full'] as const)('fillRunnerThreads leaves %s queued on an old runner', async (mode) => {
    const { service, repo } = fixture('REPO', mode);
    await service.fillRunnerThreads('r1', NOW);
    expect(repo.casAssign).not.toHaveBeenCalled();
  });
  it('both entry points assign the snapshotted mode to a capable runner', async () => {
    for (const entry of ['placeJob', 'fillRunnerThreads'] as const) {
      const { service, repo, setRunners } = fixture('REPO', 'full');
      const runner = runnerRow();
      setRunners([{ ...runner, capabilities: { ...runner.capabilities, threadModes: true } }]);
      if (entry === 'placeJob') await service.placeJob('j1', NOW);
      else await service.fillRunnerThreads('r1', NOW);
      expect(repo.createCommand).toHaveBeenCalledWith(expect.objectContaining({ type: FleetCommandType.ASSIGN, payload: expect.objectContaining({ thread: expect.objectContaining({ mode: 'full' }) }) }));
    }
  });
});
