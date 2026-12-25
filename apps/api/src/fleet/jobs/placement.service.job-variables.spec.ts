import { FleetJobState } from '../../common/enums';
import type { RunnerCapabilities } from '../common/protocol';
import { providerScopeLookupKey } from '../provider-credentials/provider-credential.domain';
import type { JobVariableScope } from '../secrets/secret.domain';
import type { PlacementRunnerRow, QueuedCandidate } from './domain/fleet-job.domain';
import { PlacementService } from './placement.service';

/**
 * A job whose scope holds a job variable goes only to a runner that advertises `jobVariables`. The answer is a
 * metadata read for the scopes of the candidates, asked once per pass and only when a runner lacks the capability.
 */
const NOW = new Date('2026-11-06T12:00:00.000Z');

const caps = (over: Partial<RunnerCapabilities> = {}): RunnerCapabilities => ({
  nax: { version: '0.91.7', protocols: ['native'] },
  sandbox: { available: true, probedAt: NOW.toISOString() },
  profiles: {}, credentials: [], tools: { git: true, gh: true, glab: true }, executors: ['host'],
  ...over,
});

const runnerRow = (over: Partial<RunnerCapabilities> = {}): PlacementRunnerRow => ({
  id: 'r1', name: 'box', enabled: true, lastSeenAt: new Date(NOW.getTime() - 1_000), bootedAt: NOW, labels: [],
  capacity: 8, bootId: 'boot-1', capabilities: caps(over),
});

const record = (id: string, repoId: string, command = 'RUN') => ({
  id, projectId: 'p1', repoId, command, state: FleetJobState.QUEUED, pinnedRunnerId: null, selectorLabels: [],
  profiles: [], bashMode: 'raw', maxCostUsd: '5', leaseEpoch: 0,
});

/** The scope key of a repo of project p1, as `hasAny` answers it. */
const scopeKey = (repoId: string) => providerScopeLookupKey({ projectId: 'p1', repoId });

function fixture(jobs: ReturnType<typeof record>[], holding: string[], runner = runnerRow()) {
  const byId = new Map(jobs.map((job) => [job.id, job]));
  const rows: QueuedCandidate[] = jobs.map(({ id, command, projectId, repoId }, i) =>
    ({ id, command, projectId, repoId, queuedAt: new Date(NOW.getTime() + i) }) as QueuedCandidate);
  const assigned: string[] = [];
  const repo = {
    lockById: vi.fn(async (id: string) => byId.get(id) ?? null),
    findRepo: vi.fn(async (id: string) => ({ id, projectId: 'p1', provider: 'github' as const, owner: 'acme', name: 'app', defaultBranch: 'trunk', githubInstallationId: null })),
    findPlacementRunners: vi.fn(async () => [runner]),
    lockRunners: vi.fn(async () => [runner.id]),
    findActiveLoads: vi.fn(async () => []),
    findQueuedPage: vi.fn(async () => rows),
    findThreadAssign: vi.fn(async () => null),
    findRuleOverride: vi.fn(async () => null),
    setRuleOverrideSummary: vi.fn(async () => undefined),
    createCommand: vi.fn(async (c: unknown) => c),
    casAssign: vi.fn(async (id: string) => { assigned.push(id); return 1; }),
    findById: vi.fn(async (id: string) => byId.get(id) ?? null),
  };
  const hasAny = vi.fn(async (scopes: readonly JobVariableScope[]) => new Set(
    scopes.map(providerScopeLookupKey).filter((key) => holding.includes(key)),
  ));
  const service = new PlacementService(
    repo as never,
    { record: vi.fn(async () => ({ live: {} })) } as never,
    { publish: vi.fn() } as never,
    { notify: vi.fn() } as never,
    { snapshot: vi.fn(async () => ({ runnerPaused: () => false, match: () => null })) } as never,
    { run: vi.fn(async (fn: () => Promise<unknown>) => fn()) } as never,
    { threadsEnabled: true, runnerOfflineSec: 90 } as never,
    { githubApiUrl: 'https://api.github.com', gitlabApiUrl: 'https://gitlab.com/api/v4' } as never,
    { record: vi.fn(async () => undefined) } as never,
    {} as never,
    { hasAny } as never,
  );
  return { service, hasAny, assigned };
}

const jobs = [record('j1', 'held'), record('j2', 'free'), record('j3', 'held'), record('j4', 'planned', 'PLAN')];

describe('fillRunner and job variables', () => {
  it('asks once with the distinct scopes and leaves the jobs that need the capability', async () => {
    const { service, hasAny, assigned } = fixture(jobs, [scopeKey('held')]);

    expect(await service.fillRunner('r1', 8, NOW)).toBe(2);

    expect(assigned).toEqual(['j2', 'j4']);
    expect(hasAny.mock.calls).toEqual([[[{ projectId: 'p1', repoId: 'held' }, { projectId: 'p1', repoId: 'free' }]]]);
  });

  it('asks nothing for a runner that delivers variables', async () => {
    const { service, hasAny, assigned } = fixture(jobs, [scopeKey('held')], runnerRow({ jobVariables: true, agentsRun: true }));

    await service.fillRunner('r1', 8, NOW);

    // j3 waits for j1's repository (busy_repo), not for the capability.
    expect(assigned).toEqual(['j1', 'j2', 'j4']);
    expect(hasAny).not.toHaveBeenCalled();
  });

  it('asks nothing when no candidate can receive variables', async () => {
    const { service, hasAny } = fixture([record('j4', 'planned', 'PLAN')], []);

    await service.fillRunner('r1', 8, NOW);

    expect(hasAny).not.toHaveBeenCalled();
  });
});

describe('single-job placement and job variables', () => {
  it('placeJob reports job_variables', async () => {
    const { service, assigned } = fixture([record('j1', 'held')], [scopeKey('held')]);

    expect(await service.placeJob('j1', NOW)).toMatchObject({ assigned: false, misfits: [{ runnerId: 'r1', reason: 'job_variables' }] });
    expect(assigned).toEqual([]);
  });

  it('evaluatePinned judges the pin the same way', async () => {
    const pin = { command: 'RUN', repoId: 'held', projectId: 'p1', provider: 'github' as const, profiles: [], selectorLabels: [], pinnedRunnerId: 'r1', bashMode: 'raw' as const };

    await expect(fixture([], [scopeKey('held')]).service.evaluatePinned('r1', pin, NOW)).resolves.toBe('job_variables');
    await expect(fixture([], []).service.evaluatePinned('r1', pin, NOW)).resolves.toBeNull();
  });
});
