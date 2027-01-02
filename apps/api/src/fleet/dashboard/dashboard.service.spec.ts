import type { Mocked } from 'vitest';
import { testFleetConfig } from '../../common/test-helpers/fleet-config';
import { DASH_NOW, dashCaps, dashJob, secAgo } from '../../common/test-helpers/fleet-dashboard';
import { PauseSnapshot } from '../budgets/budget-rules';
import type { BudgetGate } from '../budgets/budget-gate';
import { providerScopeLookupKey, type ProviderLookupScope } from '../provider-credentials/provider-credential.domain';
import type { ProviderCredentialsService } from '../provider-credentials/provider-credentials.service';
import type { JobVariableReader } from '../secrets/job-variable.reader';
import type { SecretStoreRegistry } from '../secrets/store/secret-store-registry';
import { Logger } from '@nestjs/common';
import type { CiSyncFailureReader } from '../ci-sync/ci-sync-failure.reader';
import type { CiTimeout } from '../ci-runs/ci-run.domain';
import type { CiTimeoutReader } from '../ci-runs/ci-timeout.reader';
import type { HeartbeatReader } from '../heartbeats/heartbeat.reader';
import type { UndeployedRelease, UnreleasedWork } from '../release-watch/release-watch.domain';
import type { ReleaseWatchReader } from '../release-watch/release-watch.reader';
import { FleetDashboardService } from './dashboard.service';
import type { JobLeftover } from './dashboard.types';
import type { IDashboardRepository, RawRunnerRow } from './domain/dashboard.domain';

const rawRunner = (over: Partial<RawRunnerRow> = {}): RawRunnerRow => ({
  id: 'r1', name: 'wk-mac', os: 'darwin', arch: 'arm64', labels: ['mac'], enabled: true, lastSeenAt: secAgo(10), capacity: 1,
  daemonVersion: '0.4.0', capabilities: dashCaps(), protocolVersion: 1, threadCapacity: 2, ...over,
});

function fakeRepo(over: Partial<IDashboardRepository> = {}): Mocked<IDashboardRepository> {
  return {
    findRunners: vi.fn().mockResolvedValue([rawRunner(), rawRunner({ id: 'r2', name: 'corrupt', capabilities: { broken: true } })]),
    findHeldRefs: vi.fn().mockResolvedValue([{ runnerId: 'r1', repoId: 'repo1', command: 'RUN', projectId: 'p1', bashMode: 'raw' }]),
    findActiveJobs: vi.fn().mockResolvedValue([dashJob({ lastHeartbeatAt: secAgo(700) })]),
    findQueuedWindow: vi.fn().mockResolvedValue([]),
    findRecentJobs: vi.fn().mockResolvedValue([]),
    countActiveByState: vi.fn().mockResolvedValue(new Map([['RUNNING', 1]])),
    pendingSummaryByJob: vi.fn().mockResolvedValue([]),
    findIgnoredCancels: vi.fn().mockResolvedValue([]),
    findLeftovers: vi.fn().mockResolvedValue([]),
    ...over,
  } as Mocked<IDashboardRepository>;
}

const budgets = { snapshot: vi.fn().mockResolvedValue(PauseSnapshot.of([], DASH_NOW)) } as unknown as BudgetGate;

/** C10 (branch review B3): the vault answers no provider unless a test says otherwise. */
const credentials = { availableProviders: vi.fn(async (scopes: readonly ProviderLookupScope[]) => new Map(scopes.map((s) => [providerScopeLookupKey(s), new Set<string>()] as const))) } as unknown as ProviderCredentialsService;

/** No scope holds a job variable unless a test says otherwise. */
const variables = { hasAny: vi.fn(async () => new Set<string>()) } as unknown as JobVariableReader;

/** No store is bound unless a test says otherwise. */
const stores = { healthSnapshot: vi.fn(async () => []), bindings: () => [] } as unknown as SecretStoreRegistry;

/** No CI copy is failing unless a test says otherwise. */
const ciFailures = { failing: vi.fn(async () => []) } as unknown as CiSyncFailureReader;

/** US-004: no heartbeat exists unless a test says otherwise. */
const heartbeats = { list: vi.fn(async () => []) } as unknown as HeartbeatReader;

/** US-006: no CI run has run out of time unless a test says otherwise. */
const ciTimeouts = { read: vi.fn(async () => ({ timeouts: [], partial: false })) } as unknown as CiTimeoutReader;

/** US-008: no repository waits for a release unless a test says otherwise. */
const releaseWatch = { read: vi.fn(async () => ({ unreleased: [], undeployed: [], partial: false })) } as unknown as ReleaseWatchReader;

describe('FleetDashboardService (S2b (c) §1)', () => {
  it('reads the failed CI copies of its scope once per snapshot and turns them into attention', async () => {
    const failing = vi.fn(async () => [{
      id: 't1', secretId: 's1', targetName: 'A', secretName: 'A', secretProjectId: 'p1', secretProjectSlug: 'web',
      globalSecret: false, repo: 'acme/app', repoProjectId: 'p1', repoProjectSlug: 'web', failure: 'token_invalid',
      failingSince: secAgo(10),
    }]);
    const service = new FleetDashboardService(
      fakeRepo({ findActiveJobs: vi.fn().mockResolvedValue([]) }), budgets, testFleetConfig(), credentials, variables, stores,
      { failing } as unknown as CiSyncFailureReader, heartbeats, ciTimeouts, releaseWatch,
    );

    const view = await service.snapshot({ kind: 'project', projectId: 'p1' }, DASH_NOW, 'u1');

    expect(failing).toHaveBeenCalledExactlyOnceWith('p1', DASH_NOW);
    expect(view.attention.map((item) => item.kind)).toEqual(['ci_sync_failed']);
    await service.snapshot({ kind: 'global' }, DASH_NOW, 'u1');
    expect(failing).toHaveBeenLastCalledWith(null, DASH_NOW);
  });

  it('reads with the caps and windows of the spec and tolerates a corrupt runner', async () => {
    const repo = fakeRepo();
    const service = new FleetDashboardService(repo, budgets, testFleetConfig(), credentials, variables, stores, ciFailures, heartbeats, ciTimeouts, releaseWatch);
    const v = await service.snapshot({ kind: 'project', projectId: 'p1' }, DASH_NOW, 'u1');
    expect(repo.findActiveJobs).toHaveBeenCalledWith({ kind: 'project', projectId: 'p1' }, 201, 'u1');
    expect(repo.findQueuedWindow).toHaveBeenCalledWith(50);
    expect(repo.findRecentJobs).toHaveBeenCalledWith({ kind: 'project', projectId: 'p1' }, new Date(DASH_NOW.getTime() - 86_400_000), 21, 'u1');
    expect(repo.pendingSummaryByJob).toHaveBeenCalledWith(['j1']);
    expect(v.attention.map((a) => [a.kind, a.severity])).toEqual([['job_silent', 'error']]);
    // Global scope shows versions, so a wrong readCapabilities would show here (project scope nulls them anyway).
    const g = await new FleetDashboardService(fakeRepo(), budgets, testFleetConfig(), credentials, variables, stores, ciFailures, heartbeats, ciTimeouts, releaseWatch).snapshot({ kind: 'global' }, DASH_NOW, 'u1');
    expect(g.runners.find((r) => r.id === 'r2')).toEqual(expect.objectContaining({ naxVersion: null, credentials: [], online: true }));
    expect(g.runners.find((r) => r.id === 'r1')?.naxVersion).toBe('0.83.3');
  });

  it('counts held THREAD jobs for runner health but not runner activeJobs or RUN capacity', async () => {
    const offline = rawRunner({ lastSeenAt: secAgo(10_000) });
    const repo = fakeRepo({
      findRunners: vi.fn().mockResolvedValue([offline]),
      findHeldRefs: vi.fn().mockResolvedValue([{ runnerId: 'r1', repoId: 'repo1', command: 'THREAD', projectId: 'p1', bashMode: 'raw' }]),
      findActiveJobs: vi.fn().mockResolvedValue([]),
    });
    const view = await new FleetDashboardService(repo, budgets, testFleetConfig(), credentials, variables, stores, ciFailures, heartbeats, ciTimeouts, releaseWatch).snapshot({ kind: 'global' }, DASH_NOW, 'u1');
    expect(view.attention).toEqual([expect.objectContaining({
      kind: 'runner_unhealthy', severity: 'error', conditions: [{ type: 'offline', jobsHeld: 1 }],
    })]);
    expect(view.runners.find((runner) => runner.id === 'r1')?.activeJobs).toBe(0);
  });

  it('counts only RUN jobs as runner activeJobs when RUN and THREAD are both held', async () => {
    const repo = fakeRepo({
      findHeldRefs: vi.fn().mockResolvedValue([
        { runnerId: 'r1', repoId: 'repo1', command: 'RUN', projectId: 'p1', bashMode: 'raw' },
        { runnerId: 'r1', repoId: 'repo1', command: 'THREAD', projectId: 'p1', bashMode: 'raw' },
      ]),
      findActiveJobs: vi.fn().mockResolvedValue([]),
    });
    const view = await new FleetDashboardService(repo, budgets, testFleetConfig(), credentials, variables, stores, ciFailures, heartbeats, ciTimeouts, releaseWatch).snapshot({ kind: 'global' }, DASH_NOW, 'u1');
    expect(view.runners.find((runner) => runner.id === 'r1')?.activeJobs).toBe(1);
  });

  it('passes the credential expiry window to the attention rules (S3 §4.4)', async () => {
    const soon = new Date(DASH_NOW.getTime() + 10 * 86_400_000).toISOString();
    const caps = dashCaps({ credentials: [{ providerId: 'deepseek', available: true, stored: { kind: 'oauth', expires: soon, expired: false }, ambient: false }] });
    const repo = fakeRepo({ findRunners: vi.fn().mockResolvedValue([rawRunner({ capabilities: caps })]), findActiveJobs: vi.fn().mockResolvedValue([]) });
    const v7 = await new FleetDashboardService(repo, budgets, testFleetConfig(), credentials, variables, stores, ciFailures, heartbeats, ciTimeouts, releaseWatch).snapshot({ kind: 'global' }, DASH_NOW, 'u1');
    expect(v7.attention).toEqual([]);
    const v14 = await new FleetDashboardService(repo, budgets, testFleetConfig({ credentialExpiryWarnDays: 14 }), credentials, variables, stores, ciFailures, heartbeats, ciTimeouts, releaseWatch).snapshot({ kind: 'global' }, DASH_NOW, 'u1');
    expect(v14.attention.map((a) => a.conditions)).toEqual([[{ type: 'credential', providerId: 'deepseek', why: 'expiring' }]]);
  });

  it('asks pending approvals only for the listed (capped) jobs', async () => {
    const many = Array.from({ length: 201 }, (_, i) => dashJob({ id: `j${i}` }));
    const repo = fakeRepo({ findActiveJobs: vi.fn().mockResolvedValue(many) });
    await new FleetDashboardService(repo, budgets, testFleetConfig(), credentials, variables, stores, ciFailures, heartbeats, ciTimeouts, releaseWatch).snapshot({ kind: 'global' }, DASH_NOW, 'u1');
    expect(repo.pendingSummaryByJob.mock.calls[0][0]).toHaveLength(200);
  });

  /**
   * C10 (branch review B3): the dry-run resolves the vault answer for the queued window's own scopes, and only
   * when a runner reports the helper, so the attention signal matches what dispatch would decide.
   */
  it('B3: reads the vault for the queued window scopes when a runner reports providerVault', async () => {
    const vaultRunnerCaps = dashCaps({
      providerVault: true, credentials: [], profiles: { fast: { protocol: 'native', providers: ['openrouter'], sandbox: false } },
    });
    const queued = dashJob({ state: 'QUEUED', runnerId: null, lastHeartbeatAt: null, profiles: ['fast'], queuedAt: secAgo(120) });
    const repo = fakeRepo({
      findRunners: vi.fn().mockResolvedValue([rawRunner({ capabilities: vaultRunnerCaps })]),
      findHeldRefs: vi.fn().mockResolvedValue([]),
      findQueuedWindow: vi.fn().mockResolvedValue([queued]),
      findActiveJobs: vi.fn().mockResolvedValue([]),
    });
    const answer = (providers: string[]) => ({
      availableProviders: vi.fn(async (scopes: readonly ProviderLookupScope[]) => new Map(scopes.map((s) => [providerScopeLookupKey(s), new Set(providers)] as const))),
    } as unknown as ProviderCredentialsService);
    const unplaceable = async (service: ProviderCredentialsService) =>
      (await new FleetDashboardService(repo, budgets, testFleetConfig(), service, variables, stores, ciFailures, heartbeats, ciTimeouts, releaseWatch).snapshot({ kind: 'global' }, DASH_NOW, 'u1'))
        .attention.filter((item) => item.kind === 'job_unplaceable');

    expect(await unplaceable(answer(['openrouter']))).toEqual([]);
    // The same job with nothing the vault can serve is unplaceable, which is what placement answers too.
    expect(await unplaceable(answer([]))).toHaveLength(1);
  });

  it('B3: asks the vault about each queued job own scope', async () => {
    const vault = {
      availableProviders: vi.fn(async (scopes: readonly ProviderLookupScope[]) => new Map(scopes.map((s) => [providerScopeLookupKey(s), new Set(['openrouter'])] as const))),
    } as unknown as ProviderCredentialsService;
    const repo = fakeRepo({
      findRunners: vi.fn().mockResolvedValue([rawRunner({ capabilities: dashCaps({ providerVault: true }) })]),
      findQueuedWindow: vi.fn().mockResolvedValue([dashJob({ state: 'QUEUED', runnerId: null, queuedAt: secAgo(120) })]),
      findActiveJobs: vi.fn().mockResolvedValue([]),
    });

    await new FleetDashboardService(repo, budgets, testFleetConfig(), vault, variables, stores, ciFailures, heartbeats, ciTimeouts, releaseWatch).snapshot({ kind: 'global' }, DASH_NOW, 'u1');

    expect(vault.availableProviders).toHaveBeenCalledWith([{ projectId: 'p1', repoId: 'repo1' }]);
  });

  it('B3: pays no vault read when no runner reports the helper', async () => {
    const vault = { availableProviders: vi.fn() } as unknown as ProviderCredentialsService;
    const repo = fakeRepo({
      findQueuedWindow: vi.fn().mockResolvedValue([dashJob({ state: 'QUEUED', runnerId: null, lastHeartbeatAt: null, profiles: ['fast'], queuedAt: secAgo(120) })]),
      findActiveJobs: vi.fn().mockResolvedValue([]),
    });

    await new FleetDashboardService(repo, budgets, testFleetConfig(), vault, variables, stores, ciFailures, heartbeats, ciTimeouts, releaseWatch).snapshot({ kind: 'global' }, DASH_NOW, 'u1');

    expect(vault.availableProviders).not.toHaveBeenCalled();
  });

  /** The job-variable answer is one read for the whole window, from each distinct scope that can receive them. */
  it('reports job_variables for a queued job when no enabled runner can deliver them', async () => {
    const queued = (id: string, over: Partial<ReturnType<typeof dashJob>> = {}) =>
      dashJob({ id, state: 'QUEUED', runnerId: null, lastHeartbeatAt: null, queuedAt: secAgo(120), ...over });
    const repo = fakeRepo({
      findRunners: vi.fn().mockResolvedValue([rawRunner()]),
      findHeldRefs: vi.fn().mockResolvedValue([]),
      findActiveJobs: vi.fn().mockResolvedValue([]),
      findQueuedWindow: vi.fn().mockResolvedValue([queued('a'), queued('b'), queued('c', { command: 'PLAN', repoId: 'repo2' })]),
    });
    const hasAny = vi.fn(async () => new Set([providerScopeLookupKey({ projectId: 'p1', repoId: 'repo1' })]));

    const view = await new FleetDashboardService(repo, budgets, testFleetConfig(), credentials, { hasAny } as unknown as JobVariableReader, stores, ciFailures, heartbeats, ciTimeouts, releaseWatch)
      .snapshot({ kind: 'global' }, DASH_NOW, 'u1');

    expect(hasAny.mock.calls).toEqual([[[{ projectId: 'p1', repoId: 'repo1' }]]]);
    const items = view.attention.filter((item) => item.kind === 'job_unplaceable');
    expect(items.map((item) => item.reasons)).toEqual([
      [{ runnerName: 'wk-mac', reason: 'job_variables' }], [{ runnerName: 'wk-mac', reason: 'job_variables' }],
    ]);
  });

  it('pays no job-variable read when every runner can deliver them', async () => {
    const hasAny = vi.fn();
    const repo = fakeRepo({
      findRunners: vi.fn().mockResolvedValue([rawRunner({ capabilities: dashCaps({ jobVariables: true }) })]),
      findQueuedWindow: vi.fn().mockResolvedValue([dashJob({ state: 'QUEUED', runnerId: null, queuedAt: secAgo(120) })]),
      findActiveJobs: vi.fn().mockResolvedValue([]),
    });

    await new FleetDashboardService(repo, budgets, testFleetConfig(), credentials, { hasAny } as unknown as JobVariableReader, stores, ciFailures, heartbeats, ciTimeouts, releaseWatch)
      .snapshot({ kind: 'global' }, DASH_NOW, 'u1');

    expect(hasAny).not.toHaveBeenCalled();
  });

  const threadCaps: Parameters<typeof dashCaps>[0] = { threadModes: true, threadBackends: { native: ['m1'], acp: [] } };
  const waitingThread = (kind: 'REPO' | 'PROJECT') => dashJob({
    state: 'QUEUED', command: 'THREAD', runnerId: null, lastHeartbeatAt: null, queuedAt: secAgo(120),
    threadTurn: { backend: { kind: 'native', model: 'm1' }, action: 'SESSION', kind, mode: 'ask', images: false, worktreeCount: 0 },
  });
  const threadFleet = (kind: 'REPO' | 'PROJECT', over: Record<string, true>) => fakeRepo({
    findRunners: vi.fn().mockResolvedValue([rawRunner({ protocolVersion: 4, capabilities: dashCaps({ ...threadCaps, projectThreads: true, ...over }) })]),
    findHeldRefs: vi.fn().mockResolvedValue([]),
    findActiveJobs: vi.fn().mockResolvedValue([]),
    findQueuedWindow: vi.fn().mockResolvedValue([waitingThread(kind)]),
  });

  it.each([['REPO', 'repo1'], ['PROJECT', null]] as const)('says why a queued %s ask thread waits for thread variables', async (kind, repoId) => {
    const hasAny = vi.fn(async () => new Set([providerScopeLookupKey({ projectId: 'p1', repoId })]));
    const repo = threadFleet(kind, { jobVariables: true });

    const view = await new FleetDashboardService(repo, budgets, testFleetConfig({ threadsEnabled: true }), credentials, { hasAny } as unknown as JobVariableReader, stores, ciFailures, heartbeats, ciTimeouts, releaseWatch)
      .snapshot({ kind: 'global' }, DASH_NOW, 'u1');

    expect(hasAny.mock.calls).toEqual([[[{ projectId: 'p1', repoId }]]]);
    expect(view.attention.filter((item) => item.kind === 'job_unplaceable').map((item) => item.reasons))
      .toEqual([[{ runnerName: 'wk-mac', reason: 'job_variables' }]]);
  });

  it('pays no job-variable read for a thread when every runner delivers thread variables', async () => {
    const hasAny = vi.fn();
    const repo = threadFleet('REPO', { threadVariables: true });

    await new FleetDashboardService(repo, budgets, testFleetConfig({ threadsEnabled: true }), credentials, { hasAny } as unknown as JobVariableReader, stores, ciFailures, heartbeats, ciTimeouts, releaseWatch)
      .snapshot({ kind: 'global' }, DASH_NOW, 'u1');

    expect(hasAny).not.toHaveBeenCalled();
  });

  const lockedStores = (healthSnapshot: SecretStoreRegistry['healthSnapshot']) =>
    ({ healthSnapshot, bindings: () => [{ level: 'LOW', storeId: 'bao' }] } as unknown as SecretStoreRegistry);
  const quiet = () => fakeRepo({ findActiveJobs: vi.fn().mockResolvedValue([]) });
  const dashboard = (registry: SecretStoreRegistry) =>
    new FleetDashboardService(quiet(), budgets, testFleetConfig(), credentials, variables, registry, ciFailures, heartbeats, ciTimeouts, releaseWatch);

  it('reports a locked secret store on the global dashboard', async () => {
    const healthSnapshot = vi.fn(async () => [{ storeId: 'bao', reachable: true, locked: true, checkedAt: DASH_NOW, since: DASH_NOW }]);
    const view = await dashboard(lockedStores(healthSnapshot)).snapshot({ kind: 'global' }, DASH_NOW, 'u1');
    expect(healthSnapshot).toHaveBeenCalledWith(DASH_NOW);
    expect(view.attention).toEqual([expect.objectContaining({ kind: 'secret_store_unavailable', storeId: 'bao', state: 'locked', levels: ['LOW'] })]);
    expect(view.counts.attention).toBe(1);
  });

  it('never reads store health for a project dashboard', async () => {
    const healthSnapshot = vi.fn();
    const view = await dashboard(lockedStores(healthSnapshot)).snapshot({ kind: 'project', projectId: 'p1' }, DASH_NOW, 'u1');
    expect(healthSnapshot).not.toHaveBeenCalled();
    expect(view.attention.filter((i) => i.kind === 'secret_store_unavailable')).toEqual([]);
  });

  it('still answers, with one warning by error name, when the health read throws', async () => {
    // The global test set-up already spies on the logger: clear it, and leave it installed for other files.
    const warn = vi.mocked(Logger.prototype.warn);
    warn.mockClear();
    const healthSnapshot = vi.fn(async () => { throw new TypeError('https://bao.internal refused'); });
    const view = await dashboard(lockedStores(healthSnapshot)).snapshot({ kind: 'global' }, DASH_NOW, 'u1');
    expect(view.attention).toEqual([]);
    expect(warn.mock.calls).toEqual([['secret store health could not be read: TypeError']]);
  });
});

describe('FleetDashboardService.attentionCheck (US-001)', () => {
  const serviceFor = (repo: Mocked<IDashboardRepository>, registry: SecretStoreRegistry = stores) =>
    new FleetDashboardService(repo, budgets, testFleetConfig(), credentials, variables, registry, ciFailures, heartbeats, ciTimeouts, releaseWatch);

  const ciTarget = (id: string) => ({
    id, secretId: 's1', targetName: `target-${id}`, secretName: 'S', secretProjectId: 'p1', secretProjectSlug: 'web',
    globalSecret: false, repo: 'acme/app', repoProjectId: 'p1', repoProjectSlug: 'web',
    failure: 'token_invalid' as const, failingSince: secAgo(10),
  });

  const kindsOf = (check: { partialKinds: ReadonlySet<string> }): string[] => [...check.partialKinds].sort();

  it('AC-1: answers the same items as the global snapshot for a silent job and an offline runner', async () => {
    const repo = fakeRepo({
      findRunners: vi.fn().mockResolvedValue([rawRunner(), rawRunner({ id: 'r2', name: 'offline', lastSeenAt: secAgo(10_000) })]),
      findHeldRefs: vi.fn().mockResolvedValue([]),
      findActiveJobs: vi.fn().mockResolvedValue([dashJob({ lastHeartbeatAt: secAgo(700) })]),
    });
    const service = serviceFor(repo);

    const view = await service.snapshot({ kind: 'global' }, DASH_NOW, 'u1');
    const check = await service.attentionCheck(DASH_NOW);

    expect(view.attention.map((item) => item.kind).sort()).toEqual(['job_silent', 'runner_unhealthy']);
    expect(check.items).toEqual(view.attention);
  });

  it('AC-2: calls findActiveJobs with the global scope and the empty string as viewer id', async () => {
    const repo = fakeRepo();

    await serviceFor(repo).attentionCheck(DASH_NOW);

    expect(repo.findActiveJobs).toHaveBeenCalledExactlyOnceWith({ kind: 'global' }, 201, '');
  });

  it('AC-3: calls neither findRecentJobs nor countActiveByState', async () => {
    const repo = fakeRepo();

    await serviceFor(repo).attentionCheck(DASH_NOW);

    expect(repo.findRecentJobs).not.toHaveBeenCalled();
    expect(repo.countActiveByState).not.toHaveBeenCalled();
  });

  it('AC-4: with 201 active jobs, partialKinds holds exactly job_silent, job_waiting_approval and job_long', async () => {
    const many = Array.from({ length: 201 }, (_, i) => dashJob({ id: `j${i}` }));
    const repo = fakeRepo({ findActiveJobs: vi.fn().mockResolvedValue(many) });

    const check = await serviceFor(repo).attentionCheck(DASH_NOW);

    expect(kindsOf(check)).toEqual(['job_long', 'job_silent', 'job_waiting_approval']);
  });

  it('AC-5: with 200 active jobs, partialKinds is empty', async () => {
    const many = Array.from({ length: 200 }, (_, i) => dashJob({ id: `j${i}` }));
    const repo = fakeRepo({ findActiveJobs: vi.fn().mockResolvedValue(many) });

    const check = await serviceFor(repo).attentionCheck(DASH_NOW);

    expect(kindsOf(check)).toEqual([]);
  });

  it('AC-6: with 50 queued jobs, partialKinds holds exactly job_unplaceable', async () => {
    const queued = Array.from({ length: 50 }, (_, i) =>
      dashJob({ id: `q${i}`, state: 'QUEUED', runnerId: null, lastHeartbeatAt: null, queuedAt: secAgo(120) }));
    const repo = fakeRepo({ findQueuedWindow: vi.fn().mockResolvedValue(queued) });

    const check = await serviceFor(repo).attentionCheck(DASH_NOW);

    expect(kindsOf(check)).toEqual(['job_unplaceable']);
  });

  it('AC-7: with 200 failing CI targets, partialKinds holds exactly ci_sync_failed', async () => {
    const targets = Array.from({ length: 200 }, (_, i) => ciTarget(`t${i}`));
    const repo = fakeRepo();
    const service = new FleetDashboardService(
      repo, budgets, testFleetConfig(), credentials, variables, stores,
      { failing: vi.fn(async () => targets) } as unknown as CiSyncFailureReader, heartbeats, ciTimeouts, releaseWatch,
    );

    const check = await service.attentionCheck(DASH_NOW);

    expect(kindsOf(check)).toEqual(['ci_sync_failed']);
  });

  it('AC-8: when healthSnapshot rejects, resolves and partialKinds holds exactly secret_store_unavailable', async () => {
    const registry = {
      healthSnapshot: vi.fn(async () => { throw new TypeError('https://bao.internal refused'); }),
      bindings: () => [{ level: 'LOW', storeId: 'bao' }],
    } as unknown as SecretStoreRegistry;

    const check = await serviceFor(fakeRepo(), registry).attentionCheck(DASH_NOW);

    expect(kindsOf(check)).toEqual(['secret_store_unavailable']);
  });

  it('AC-9: when findRunners rejects, rejects with that error', async () => {
    const boom = new Error('runners read failed');
    const repo = fakeRepo({ findRunners: vi.fn().mockRejectedValue(boom) });

    await expect(serviceFor(repo).attentionCheck(DASH_NOW)).rejects.toBe(boom);
  });
});

describe('FleetDashboardService ignored cancels (US-002)', () => {
  it('AC-8: attentionCheck reads ignored cancels runnerCancelSec before now and reports the runner', async () => {
    const older = secAgo(1200);
    const newer = secAgo(700);
    const repo = fakeRepo({
      findActiveJobs: vi.fn().mockResolvedValue([]),
      findIgnoredCancels: vi.fn().mockResolvedValue([
        { jobId: 'j1', runnerId: 'r1', cancelRequestedAt: older },
        { jobId: 'j2', runnerId: 'r1', cancelRequestedAt: newer },
      ]),
    });
    const service = new FleetDashboardService(
      repo, budgets, testFleetConfig({ runnerCancelSec: 300 }), credentials, variables, stores, ciFailures, heartbeats, ciTimeouts, releaseWatch,
    );

    const check = await service.attentionCheck(DASH_NOW);

    expect(repo.findIgnoredCancels).toHaveBeenCalledExactlyOnceWith(new Date(DASH_NOW.getTime() - 300_000));
    expect(check.items).toContainEqual(expect.objectContaining({
      key: 'runner_unhealthy:r1', severity: 'error', since: older.toISOString(),
      conditions: [{ type: 'unresponsive', ignoredCancels: 2 }],
    }));
  });
});

describe('FleetDashboardService heartbeats (US-004)', () => {
  /** A service whose heartbeat read is `list`, over a quiet fleet. */
  const serviceWith = (list: HeartbeatReader['list']) => new FleetDashboardService(
    fakeRepo({ findActiveJobs: vi.fn().mockResolvedValue([]) }), budgets, testFleetConfig(), credentials, variables, stores,
    ciFailures, { list } as unknown as HeartbeatReader, ciTimeouts, releaseWatch,
  );

  it('AC-6: snapshot for a project does not call HeartbeatReader.list, and the global scope does', async () => {
    const list = vi.fn(async () => []);
    const service = serviceWith(list);

    await service.snapshot({ kind: 'project', projectId: 'p1' }, DASH_NOW, 'u1');
    expect(list).not.toHaveBeenCalled();

    await service.snapshot({ kind: 'global' }, DASH_NOW, 'u1');
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('AC-10: when HeartbeatReader.list rejects, attentionCheck rejects with that error', async () => {
    const boom = new Error('heartbeats read failed');

    await expect(serviceWith(vi.fn(async () => { throw boom; })).attentionCheck(DASH_NOW)).rejects.toBe(boom);
  });

  it('turns a late heartbeat into an attention item of the global overview only', async () => {
    const list = vi.fn(async () => [{
      id: 'h1', name: 'nightly-backup', tokenHash: 'stored-hash', intervalSec: 3600, graceSec: 300,
      expectedFrom: secAgo(86_400), lastPingAt: secAgo(7_200), lastPingOk: true,
      createdAt: secAgo(90_000), updatedAt: secAgo(7_200),
    }]);
    const service = serviceWith(list);

    const global = await service.snapshot({ kind: 'global' }, DASH_NOW, 'u1');
    const project = await service.snapshot({ kind: 'project', projectId: 'p1' }, DASH_NOW, 'u1');

    expect(global.attention.map((item) => item.key)).toEqual(['heartbeat_late:h1']);
    expect(project.attention.filter((item) => item.kind === 'heartbeat_late')).toEqual([]);
  });
});

describe('FleetDashboardService CI timeouts (US-006)', () => {
  /** A service over a quiet fleet whose CI timeout read is `read`. */
  const serviceWith = (read: CiTimeoutReader['read']) => new FleetDashboardService(
    fakeRepo({ findActiveJobs: vi.fn().mockResolvedValue([]) }), budgets, testFleetConfig(), credentials, variables, stores,
    ciFailures, heartbeats, { read } as unknown as CiTimeoutReader, releaseWatch,
  );

  const timeout: CiTimeout = {
    id: 'c1', projectId: 'p1', projectSlug: 'web', repo: 'acme/web', workflow: 'CI', prNumber: 12,
    url: 'https://github.com/acme/web/actions/runs/1001', jobs: ['test'], blockedBy: null,
    endedAt: secAgo(600), attempt: 1, status: 'completed', conclusion: 'cancelled',
  };

  it('AC-14: when CiTimeoutReader.read rejects, attentionCheck rejects with that error', async () => {
    const boom = new Error('ci timeouts read failed');

    await expect(serviceWith(vi.fn(async () => { throw boom; })).attentionCheck(DASH_NOW)).rejects.toBe(boom);
  });

  it('reads the timeouts in both scopes: a project sees its own, the global overview sees every one', async () => {
    const read = vi.fn(async () => ({ timeouts: [], partial: false }));
    const service = serviceWith(read);

    await service.snapshot({ kind: 'project', projectId: 'p1' }, DASH_NOW, 'u1');
    expect(read).toHaveBeenLastCalledWith('p1', DASH_NOW);

    await service.snapshot({ kind: 'global' }, DASH_NOW, 'u1');
    expect(read).toHaveBeenLastCalledWith(null, DASH_NOW);
  });

  it('marks ci_timed_out partial when the reader could not check every repository', async () => {
    const check = await serviceWith(vi.fn(async () => ({ timeouts: [timeout], partial: true }))).attentionCheck(DASH_NOW);

    expect([...check.partialKinds]).toEqual(['ci_timed_out']);
  });

  it('turns a stored timeout into the item of the check, complete', async () => {
    const check = await serviceWith(vi.fn(async () => ({ timeouts: [timeout], partial: false }))).attentionCheck(DASH_NOW);

    expect(check.items.map((item) => item.key)).toEqual(['ci_timed_out:c1']);
    expect(check.partialKinds.size).toBe(0);
  });
});

describe('FleetDashboardService leftovers (US-010)', () => {
  /** A service over a quiet fleet whose leftover read is `findLeftovers`. */
  const serviceWith = (findLeftovers: IDashboardRepository['findLeftovers']) => new FleetDashboardService(
    fakeRepo({ findActiveJobs: vi.fn().mockResolvedValue([]), findLeftovers }),
    budgets, testFleetConfig(), credentials, variables, stores, ciFailures, heartbeats, ciTimeouts, releaseWatch,
  );

  const leftover = (over: Partial<JobLeftover> = {}): JobLeftover => ({
    runnerId: 'r1', runnerName: 'wk-mac', jobId: 'j1', feature: 'add-auth', projectId: 'p1', projectSlug: 'web',
    processes: 2, programs: ['bun'], finishedAt: secAgo(600), ...over,
  });

  it('AC-9: attentionCheck asks findLeftovers for the global scope, ending before now minus 120 seconds, at most 200', async () => {
    const findLeftovers = vi.fn<IDashboardRepository['findLeftovers']>(async () => []);

    await serviceWith(findLeftovers).attentionCheck(DASH_NOW);

    expect(findLeftovers).toHaveBeenCalledExactlyOnceWith(
      { kind: 'global' }, new Date(DASH_NOW.getTime() - 120_000), 200,
    );
  });

  it('AC-10: names job_leftover in partialKinds when 200 entries were returned', async () => {
    const many = Array.from({ length: 200 }, (_, i) => leftover({ jobId: `j${i}` }));

    const check = await serviceWith(vi.fn(async () => many)).attentionCheck(DASH_NOW);

    expect([...check.partialKinds]).toEqual(['job_leftover']);
  });

  it('answers one item per entry, in the global and the project scope, and is not partial under 200', async () => {
    const one = leftover();
    const service = serviceWith(vi.fn(async () => [one]));

    const global = await service.attentionCheck(DASH_NOW);
    expect(global.items).toEqual([expect.objectContaining({
      key: 'job_leftover:r1:j1', kind: 'job_leftover', runnerId: 'r1', runnerName: 'wk-mac',
      leftover: { processes: 2, programs: ['bun'] },
    })]);
    expect(global.partialKinds.size).toBe(0);

    const snapshot = await service.snapshot({ kind: 'project', projectId: 'p1' }, DASH_NOW, 'u1');
    expect(snapshot.attention.map((item) => item.key)).toEqual(['job_leftover:r1:j1']);
  });
});

describe('FleetDashboardService release watch (US-008)', () => {
  /** A service whose waiting-work read is `read`, over a quiet fleet. */
  const serviceWith = (read: ReleaseWatchReader['read']) => new FleetDashboardService(
    fakeRepo({ findActiveJobs: vi.fn().mockResolvedValue([]) }), budgets, testFleetConfig(), credentials, variables, stores,
    ciFailures, heartbeats, ciTimeouts, { read } as unknown as ReleaseWatchReader,
  );

  const work: UnreleasedWork = {
    repoId: 'repo1', owner: 'acme', name: 'web', defaultBranch: 'main', projectSlug: 'web',
    tag: 'v1.2.0', commits: 4, oldestUnreleasedAt: secAgo(7 * 86_400),
  };

  const undeployed: UndeployedRelease = {
    environmentId: 'env1', environmentName: 'production', repoId: 'repo1', owner: 'acme', name: 'web',
    projectSlug: 'web', state: 'behind', version: '1.1.0', tag: 'v1.2.0', since: secAgo(8 * 86_400),
  };

  it('reads the waiting work in both scopes: a project sees its own, the global overview sees every one', async () => {
    const read = vi.fn(async () => ({ unreleased: [], undeployed: [], partial: false }));
    const service = serviceWith(read);

    await service.snapshot({ kind: 'project', projectId: 'p1' }, DASH_NOW, 'u1');
    expect(read).toHaveBeenLastCalledWith('p1', DASH_NOW);

    await service.snapshot({ kind: 'global' }, DASH_NOW, 'u1');
    expect(read).toHaveBeenLastCalledWith(null, DASH_NOW);
  });

  it('marks both waiting checks partial when the reader could not check every repository', async () => {
    const check = await serviceWith(vi.fn(async () => ({ unreleased: [], undeployed: [], partial: true }))).attentionCheck(DASH_NOW);

    expect([...check.partialKinds].sort()).toEqual(['release_undeployed', 'work_unreleased']);
  });

  it('turns both lists into the items of their checks', async () => {
    const check = await serviceWith(vi.fn(async () => ({ unreleased: [work], undeployed: [undeployed], partial: false }))).attentionCheck(DASH_NOW);

    expect(check.items.map((item) => item.key)).toEqual(['release_undeployed:env1', 'work_unreleased:repo1']);
    expect(check.partialKinds.size).toBe(0);
  });

  it('when ReleaseWatchReader.read rejects, attentionCheck rejects with that error', async () => {
    const boom = new Error('release watch read failed');

    await expect(serviceWith(vi.fn(async () => { throw boom; })).attentionCheck(DASH_NOW)).rejects.toBe(boom);
  });
});
