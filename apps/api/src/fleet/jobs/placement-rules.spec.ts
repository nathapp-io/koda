import type { ProfileNeeds, RunnerCapabilities } from '../common/protocol';
import { parseCapabilitiesCore } from '../common/capabilities-core';
import { MISFIT_REASONS } from '../dashboard/dashboard.types';
import {
  EMPTY_LOAD, evaluateRunners, firstMisfit, jobScopePause, MAX_QUEUED_SCAN_PAGES, orderCandidates, PERMANENT_MISFITS, PlacementJob, PlacementRunner, placementThreadOf, PlacementThread, profileMisfit, QUEUED_SCAN_LIMIT, lacksBuiltinExplore,
  THREAD_MISFIT_ORDER,
  toLoads, toPlacementJob, withJobVariables, withVaultProviders,
  servesThreadBackend, threadCapabilityMisfit,
} from './placement-rules';
import type { ThreadAssign, ThreadImageRef } from '../common/thread-jobs';
import type { ThreadBackends } from '../common/thread-jobs';
import { providerScopeLookupKey } from '../provider-credentials/provider-credential.domain';

const NOW = new Date('2026-10-01T12:00:00.000Z');
const cred = (over: Record<string, unknown> = {}) => ({ providerId: 'deepseek', available: true, stored: null, ambient: false, ...over });
const caps = (over: Partial<RunnerCapabilities> = {}): RunnerCapabilities => ({
  nax: { version: '0.83.0', protocols: ['native'] },
  sandbox: { available: true, probedAt: NOW.toISOString() },
  profiles: { fast: { protocol: 'native', providers: ['deepseek'], sandbox: true } },
  credentials: [cred()],
  tools: { git: true, gh: true, glab: false },
  executors: ['host'],
  ...over,
});
const runner = (over: Partial<PlacementRunner> = {}): PlacementRunner => ({
  id: 'r1', name: 'box-1', enabled: true, lastSeenAt: new Date(NOW.getTime() - 10_000),
  labels: ['linux', 'gpu'], capacity: 1, capabilities: caps(), ...over,
});
const job = (over: Partial<PlacementJob> = {}): PlacementJob => ({
  command: 'RUN', repoId: 'repo-1', projectId: 'p1', provider: 'github', profiles: ['fast'], selectorLabels: ['linux'], pinnedRunnerId: null, bashMode: 'raw', ...over,
});
const misfit = (j: PlacementJob, r: PlacementRunner, load = EMPTY_LOAD) => firstMisfit(j, r, load, NOW, 90);
const TG_FAILED = { ok: false, plugin: 'telegram', code: 'TELEGRAM_NOT_CONFIGURED' };
const brokenFast = { fast: { protocol: 'native' as const, providers: ['deepseek'], sandbox: true, interaction: TG_FAILED } };

describe('built-in explore placement misfit (US-001)', () => {
  const exploreJob = job({ command: 'AGENT', profiles: [], selectorLabels: [], needsBuiltinExplore: true });
  const capable = runner({ capabilities: caps({ agentsRun: true, builtinExplore: true, profiles: {} }) });

  it('AC-1: missing builtinExplore is reported as builtin_explore when agentsRun is available', () => {
    expect(misfit(exploreJob, runner({ capabilities: caps({ agentsRun: true, profiles: {} }) }))).toBe('builtin_explore');
  });

  it('AC-2: an otherwise fitting explore runner with builtinExplore has no misfit', () => {
    expect(misfit(exploreJob, capable)).toBeNull();
  });

  it('AC-3: missing agentsRun takes precedence over builtinExplore', () => {
    expect(misfit(exploreJob, runner({ capabilities: caps({ profiles: {} }) }))).toBe('agents_run');
  });

  it('AC-4: an ordinary AGENT job does not require builtinExplore', () => {
    expect(misfit(job({ command: 'AGENT', profiles: [], selectorLabels: [] }), runner({ capabilities: caps({ agentsRun: true, profiles: {} }) }))).toBeNull();
  });

  it('AC-5: builtin_explore is not a permanent misfit', () => {
    expect(PERMANENT_MISFITS.has('builtin_explore')).toBe(false);
  });

  it('AC-6: dashboard misfit reasons include builtin_explore', () => {
    expect(MISFIT_REASONS).toContain('builtin_explore');
  });

  it('identity candidates respect enabled state, labels and pins, and ignore online state', () => {
    const unsupported = runner({ id: 'a', labels: ['x'], capabilities: caps({ agentsRun: true, profiles: {} }) });
    const irrelevantSupport = runner({ id: 'b', labels: [], capabilities: caps({ agentsRun: true, builtinExplore: true, profiles: {} }) });
    const labelled = { ...exploreJob, selectorLabels: ['x'] };
    expect(lacksBuiltinExplore(labelled, [unsupported, irrelevantSupport])).toBe(true);
    expect(lacksBuiltinExplore(labelled, [{ ...unsupported, enabled: false }, irrelevantSupport])).toBe(false);
    expect(lacksBuiltinExplore(labelled, [irrelevantSupport])).toBe(false);
    expect(lacksBuiltinExplore({ ...labelled, pinnedRunnerId: 'b' }, [unsupported, irrelevantSupport])).toBe(false);
    expect(lacksBuiltinExplore({ ...labelled, pinnedRunnerId: 'a' }, [unsupported, irrelevantSupport])).toBe(true);
    expect(lacksBuiltinExplore(labelled, [{ ...unsupported, lastSeenAt: new Date(0) }])).toBe(true);
  });
});

describe('placement rules (spec §4)', () => {
  it('AC-5: mode-capable sessions fail closed on old runners; read stays compatible', () => {
    const r = runner({ protocolVersion: 4, threadCapacity: 2, capabilities: caps({ threadBackends: { native: ['m1'], acp: ['cursor'] }, threadWrite: true }) });
    for (const mode of ['ask', 'full'] as const) {
      for (const backend of [{ kind: 'native' as const }, { kind: 'acp' as const, agent: 'cursor' as const }]) {
        const j = job({ command: 'THREAD', thread: { enabled: true, backend, mode } });
        expect(misfit(j, r)).toBe('thread_modes');
        expect(misfit(j, { ...r, capabilities: { ...r.capabilities, threadModes: true } })).toBeNull();
        expect(misfit({ ...j, thread: { enabled: true, backend, mode, action: 'PUBLISH' } }, r)).toBeNull();
      }
    }
    expect(misfit(job({ command: 'THREAD', thread: { enabled: true, backend: { kind: 'native' }, mode: 'read' } }), r)).toBeNull();
    expect(MISFIT_REASONS).toContain('thread_modes');
  });
  it('requires botReview first for REVIEW jobs, but fits a capable matching runner', () => {
    const review = job({ command: 'REVIEW' });
    expect(misfit(review, runner())).toBe('bot_review');
    expect(misfit(review, runner({ capabilities: caps({ botReview: true, profiles: {} }) }))).toBeNull();
    expect(misfit(review, runner({ capabilities: caps({ profiles: {} }) }))).toBe('bot_review');
    expect(PERMANENT_MISFITS.has('bot_review')).toBe(false);
    expect(MISFIT_REASONS).toContain('bot_review');
  });

  it('US-003 AC-3: FIX without either capability reports bot_review first', () => {
    expect(misfit(job({ command: 'FIX' }), runner())).toBe('bot_review');
  });

  it('US-003 AC-4: FIX with botReview but no botFix reports bot_fix', () => {
    expect(misfit(job({ command: 'FIX' }), runner({ capabilities: caps({ botReview: true }) }))).toBe('bot_fix');
  });

  it('US-003 AC-5: FIX fits a runner with both capabilities and matching profiles', () => {
    expect(misfit(job({ command: 'FIX' }), runner({ capabilities: caps({ botReview: true, botFix: true }) }))).toBeNull();
  });

  it('US-003 AC-6: REVIEW remains compatible with botReview alone', () => {
    expect(misfit(job({ command: 'REVIEW' }), runner({ capabilities: caps({ botReview: true }) }))).toBeNull();
  });

  it('US-003 AC-7: bot_fix is recoverable and does not cancel the queued job', () => {
    expect(PERMANENT_MISFITS.has('bot_fix')).toBe(false);
  });

  it('US-003 AC-8: dashboard misfit reasons include bot_fix', () => {
    expect(MISFIT_REASONS).toContain('bot_fix');
  });

  it('US-004: trust_domain is recoverable and named by the dashboard reason list', () => {
    expect(PERMANENT_MISFITS.has('trust_domain')).toBe(false);
    expect(MISFIT_REASONS).toContain('trust_domain');
  });

  it('fits a matching runner', () => {
    expect(misfit(job(), runner())).toBeNull();
  });

  it.each([
    ['disabled', job(), runner({ enabled: false })],
    ['offline', job(), runner({ lastSeenAt: new Date(NOW.getTime() - 91_000) })],
    ['labels', job({ selectorLabels: ['linux', 'mac'] }), runner()],
    ['executor', job(), runner({ capabilities: caps({ executors: [] }) })],
    ['protocol', job(), runner({ capabilities: caps({ nax: { version: '1', protocols: ['acp'] } }) })],
    ['provider_missing', job(), runner({ capabilities: caps({ credentials: [] }) })],
    ['provider_unavailable', job(), runner({ capabilities: caps({ credentials: [cred({ available: false })] }) })],
    ['sandbox', job(), runner({ capabilities: caps({ sandbox: { available: false, probedAt: 'x' } }) })],
    ['interaction', job(), runner({ capabilities: caps({ profiles: brokenFast }) })],
    ['interaction', job({ profiles: [] }), runner({ capabilities: caps({ interaction: TG_FAILED }) })],
    ['tools', job({ provider: 'gitlab' }), runner()],
    ['tools', job(), runner({ capabilities: caps({ tools: { git: false, gh: true, glab: true } }) })],
  ])('reports %s', (reason, j, r) => {
    expect(misfit(j, r)).toBe(reason);
  });

  it('follows nax: an expired stored oauth token with available=true still fits (nax refreshes it itself)', () => {
    const credentials = [cred({ stored: { kind: 'oauth', expires: '2026-10-01T11:59:59.000Z', expired: true }, available: true })];
    expect(misfit(job(), runner({ capabilities: caps({ credentials }) }))).toBeNull();
  });

  it('treats an unavailable provider as a waiting reason, not a permanent one', () => {
    expect(PERMANENT_MISFITS.has('provider_unavailable')).toBe(false);
    expect(PERMANENT_MISFITS.has('provider_missing')).toBe(true);
    expect((PERMANENT_MISFITS as ReadonlySet<string>).has('provider_expired')).toBe(false);
  });

  it('reports the first failing provider in profile order, missing or unavailable', () => {
    const profile = (providers: string[]) => ({ p: { protocol: 'native' as const, providers, sandbox: false } });
    const credentials = [cred({ available: false })]; // deepseek is present but unavailable, openai is absent
    const missingFirst = runner({ capabilities: caps({ profiles: profile(['openai', 'deepseek']), credentials }) });
    const unavailableFirst = runner({ capabilities: caps({ profiles: profile(['deepseek', 'openai']), credentials }) });
    expect(misfit(job({ profiles: ['p'] }), missingFirst)).toBe('provider_missing');
    expect(misfit(job({ profiles: ['p'] }), unavailableFirst)).toBe('provider_unavailable');
  });

  it('reports busy_repo before capacity, and capacity when full', () => {
    expect(misfit(job(), runner({ capacity: 2 }), { active: 1, repoIds: new Set(['repo-1']), projectIds: new Set(), rawProjectIds: new Set() })).toBe('busy_repo');
    expect(misfit(job(), runner({ capacity: 2 }), { active: 2, repoIds: new Set(['other']), projectIds: new Set<string>(), rawProjectIds: new Set<string>() })).toBe('capacity');
    expect(misfit(job(), runner({ capacity: 2 }), { active: 1, repoIds: new Set(['other']), projectIds: new Set<string>(), rawProjectIds: new Set<string>() })).toBeNull();
  });

  it('skips the needs check for a profile the runner does not know (repo-provided, spec §2.1)', () => {
    expect(misfit(job({ profiles: ['repo-only'] }), runner({ capabilities: caps({ credentials: [] }) }))).toBeNull();
  });

  it('never treats an inherited object key as a machine profile', () => {
    expect(misfit(job({ profiles: ['constructor', 'toString'] }), runner())).toBeNull();
  });

  it('ignores selector labels for a pinned job', () => {
    expect(misfit(job({ pinnedRunnerId: 'r1', selectorLabels: ['mac'] }), runner())).toBeNull();
  });

  it('classifies waiting reasons as not permanent', () => {
    expect(['offline', 'busy_repo', 'capacity', 'labels'].some((r) => PERMANENT_MISFITS.has(r as never))).toBe(false);
    expect(PERMANENT_MISFITS.has('disabled')).toBe(true);
  });

  it('reports budget_paused after offline and before labels, and never as permanent (S1b §2.3)', () => {
    expect(misfit(job(), runner({ budgetPaused: true }))).toBe('budget_paused');
    expect(misfit(job(), runner({ budgetPaused: true, lastSeenAt: new Date(NOW.getTime() - 91_000) }))).toBe('offline');
    expect(misfit(job({ selectorLabels: ['mac'] }), runner({ budgetPaused: true }))).toBe('budget_paused');
    expect(misfit(job(), runner({ budgetPaused: false }))).toBeNull();
    expect(PERMANENT_MISFITS.has('budget_paused')).toBe(false);
  });

  describe('approvals relay (S1.5 §3, plan D270)', () => {
    it.each(['gated', 'escalate'] as const)('a %s job needs a relay runner', (bashMode) => {
      expect(misfit(job({ bashMode }), runner())).toBe('approvals_relay');
      expect(misfit(job({ bashMode }), runner({ capabilities: caps({ approvals: { relay: true } }) }))).toBeNull();
    });
    it('a raw job does not care', () => {
      expect(misfit(job({ bashMode: 'raw' }), runner())).toBeNull();
    });
    it('is checked before tool misfits', () => {
      expect(misfit(job({ bashMode: 'escalate' }), runner({ capabilities: caps({ tools: { git: false, gh: false, glab: false } }) }))).toBe('approvals_relay');
    });
    it('is permanent (a pinned dispatch is refused)', () => {
      expect(PERMANENT_MISFITS.has('approvals_relay')).toBe(true);
    });
  });

  it('orders by fewest active jobs, then oldest lastSeenAt, then id', () => {
    const a = { runner: runner({ id: 'a', lastSeenAt: new Date(3) }), load: { ...EMPTY_LOAD, active: 1 } };
    const b = { runner: runner({ id: 'b', lastSeenAt: new Date(2) }), load: { ...EMPTY_LOAD, active: 0 } };
    const c = { runner: runner({ id: 'c', lastSeenAt: new Date(1) }), load: { ...EMPTY_LOAD, active: 0 } };
    const d = { runner: runner({ id: 'd', lastSeenAt: new Date(1) }), load: { ...EMPTY_LOAD, active: 0 } };
    expect(orderCandidates([a, b, d, c]).map((x) => x.runner.id)).toEqual(['c', 'd', 'b', 'a']);
  });

  describe('config kinds (fleet S3 §3, D470)', () => {
    const cfg = (over: Partial<PlacementJob> = {}) => job({ command: 'CONFIG_EDIT', profiles: [], ...over });
    const s3 = (over: Partial<RunnerCapabilities> = {}) => caps({ configJobs: true, ...over });

    it('fits an S3 runner even when every agent check would fail', () => {
      const broken = s3({
        nax: { version: '1', protocols: ['acp'] }, credentials: [], sandbox: { available: false, probedAt: 'x' },
        interaction: TG_FAILED, approvals: undefined,
      });
      expect(misfit(cfg({ bashMode: 'gated' }), runner({ capabilities: broken }))).toBeNull();
      expect(misfit(cfg({ command: 'CONFIG_DRIFT' }), runner({ capabilities: broken }))).toBeNull();
    });

    it('gives a runner without the configJobs capability the permanent misfit config_jobs', () => {
      expect(misfit(cfg(), runner())).toBe('config_jobs');
      expect(PERMANENT_MISFITS.has('config_jobs')).toBe(true);
    });

    it('keeps the tools check', () => {
      expect(misfit(cfg({ provider: 'gitlab' }), runner({ capabilities: s3() }))).toBe('tools');
      expect(misfit(cfg(), runner({ capabilities: s3({ tools: { git: false, gh: true, glab: true } }) }))).toBe('tools');
    });

    it('skips budget_paused but keeps disabled, offline, labels, busy_repo and capacity', () => {
      const ok = runner({ capabilities: s3() });
      expect(misfit(cfg(), { ...ok, budgetPaused: true })).toBeNull();
      expect(misfit(job(), { ...runner(), budgetPaused: true })).toBe('budget_paused');
      expect(misfit(cfg(), { ...ok, enabled: false })).toBe('disabled');
      expect(misfit(cfg(), { ...ok, lastSeenAt: new Date(NOW.getTime() - 91_000) })).toBe('offline');
      expect(misfit(cfg({ selectorLabels: ['mac'] }), ok)).toBe('labels');
      expect(misfit(cfg(), ok, { active: 0, repoIds: new Set(['repo-1']), projectIds: new Set<string>(), rawProjectIds: new Set<string>() })).toBe('busy_repo');
      expect(misfit(cfg(), ok, { active: 1, repoIds: new Set(['other']), projectIds: new Set<string>(), rawProjectIds: new Set<string>() })).toBe('capacity');
    });

    it('carries the command through toPlacementJob', () => {
      const record = { command: 'CONFIG_DRIFT', repoId: 'repo-1', profiles: [], selectorLabels: [], pinnedRunnerId: null, bashMode: 'raw' as const };
      expect(toPlacementJob(record as never, { provider: 'github', projectId: 'p1' }).command).toBe('CONFIG_DRIFT');
    });

    it('never holds a config job on a job-scope budget pause', () => {
      const match = vi.fn(() => ({ id: 'policy-1' }));
      const scope = { projectId: 'p1', repoId: 'repo-1', pinnedRunnerId: null };
      expect(jobScopePause({ command: 'CONFIG_EDIT', ...scope }, match)).toBeNull();
      expect(match).not.toHaveBeenCalled();
      expect(jobScopePause({ command: 'RUN', ...scope }, match)).toEqual({ id: 'policy-1' });
      expect(match).toHaveBeenCalledWith(['global', 'project:p1', 'repo:repo-1']);
    });
  });
});

describe('THREAD placement (US-006)', () => {
  const threadJob = (over: Partial<PlacementJob> = {}) => job({ command: 'THREAD', profiles: [], thread: { backend: { kind: 'native' }, enabled: true }, ...over });
  const threadRunner = (over: Partial<PlacementRunner> = {}) => runner({ protocolVersion: 4, threadCapacity: 2, capabilities: caps({ threadBackends: { native: ['m1'], acp: [] } }), ...over });

  it('counts THREAD refs in their own load class and preserves their project trust domain', () => {
    expect(toLoads([{ runnerId: 'r1', repoId: 'rA', command: 'THREAD', projectId: 'p1', bashMode: 'raw' }]).get('r1')).toEqual({ active: 0, repoIds: new Set(), projectIds: new Set(['p1']), rawProjectIds: new Set(['p1']), threads: 1 });
  });
  it('does not block a RUN job on a repo held by THREAD', () => {
    const threadLoad = toLoads([{ runnerId: 'r1', repoId: 'rA', command: 'THREAD', projectId: 'p1', bashMode: 'raw' }]).get('r1');
    expect(misfit(job({ repoId: 'rA' }), runner(), threadLoad ?? EMPTY_LOAD)).toBeNull();
  });
  it('fits THREAD despite finite capacity, same-repo load, and broken interaction/sandbox', () => {
    const capsWithIssues = caps({ threadBackends: { native: ['m1'], acp: [] }, interaction: TG_FAILED, sandbox: { available: false, probedAt: 'x' } });
    expect(misfit(threadJob(), threadRunner({ capabilities: capsWithIssues }), { active: 1, repoIds: new Set(['repo-1']), threads: 0, projectIds: new Set<string>(), rawProjectIds: new Set<string>() })).toBeNull();
  });
  it('reports thread capacity after backend fit', () => {
    expect(misfit(threadJob(), threadRunner(), { active: 0, repoIds: new Set(), threads: 2, projectIds: new Set<string>(), rawProjectIds: new Set<string>() })).toBe('thread_capacity');
  });
  it.each([
    [{ kind: 'native', model: 'm2' }, { native: ['m1'], acp: [] }],
    [{ kind: 'acp', agent: 'claude' }, { native: [], acp: [] }],
  ] as const)('reports unsupported thread backend', (backend, threadBackends) => {
    expect(misfit(threadJob({ thread: { backend, enabled: true } }), threadRunner({ capabilities: caps({ threadBackends: { native: [...threadBackends.native], acp: [...threadBackends.acp] } }) }))).toBe('thread_backend');
  });
  it('requires protocol v4 and enabled thread placement', () => {
    expect(misfit(threadJob(), threadRunner({ protocolVersion: 3 }))).toBe('protocol');
    expect(misfit(threadJob({ thread: { backend: { kind: 'native' }, enabled: false } }), threadRunner())).toBe('threads_disabled');
    expect(misfit(threadJob({ thread: undefined }), threadRunner())).toBe('threads_disabled');
  });
});

describe('PROJECT thread placement (US-005)', () => {
  const threadJob = (kind: 'REPO' | 'PROJECT', model?: string) => job({
    command: 'THREAD', profiles: [], selectorLabels: [],
    thread: { backend: { kind: 'native', ...(model ? { model } : {}) }, enabled: true, kind },
  });
  const threadRunner = (over: Partial<RunnerCapabilities> = {}, runnerOver: Partial<PlacementRunner> = {}) => runner({
    protocolVersion: 4, threadCapacity: 2, capabilities: caps({ threadBackends: { native: ['m1'], acp: [] }, ...over }), ...runnerOver,
  });
  const freeCapacity = EMPTY_LOAD;

  it('AC-8: reports project_threads for a PROJECT thread on a runner without projectThreads', () => {
    expect(misfit(threadJob('PROJECT', 'm1'), threadRunner(), freeCapacity)).toBe('project_threads');
  });

  it('AC-9: fits a PROJECT thread on a runner with projectThreads, the named model and free thread capacity', () => {
    expect(misfit(threadJob('PROJECT', 'm1'), threadRunner({ projectThreads: true }), freeCapacity)).toBeNull();
  });

  it('AC-10: fits a REPO thread on a runner without projectThreads', () => {
    expect(misfit(threadJob('REPO', 'm1'), threadRunner(), freeCapacity)).toBeNull();
  });

  it('AC-11: reports protocol before project_threads on a protocol-3 runner', () => {
    expect(misfit(threadJob('PROJECT', 'm1'), threadRunner({}, { protocolVersion: 3 }), freeCapacity)).toBe('protocol');
  });

  it('AC-12: project_threads is a waiting reason, never permanent', () => {
    expect(PERMANENT_MISFITS.has('project_threads')).toBe(false);
  });
});

describe('ACP thread placement on every kind (thread-agents-modes US-001)', () => {
  // The runner's capabilities are built through the real parser, so these cases exercise the admitted agent set and
  // the placement rule together: a runner can only advertise an agent the API accepts.
  const report = (acp: string[]): RunnerCapabilities => parseCapabilitiesCore({
    nax: { version: '0.83.0', protocols: ['native', 'acp'] },
    sandbox: { available: true, probedAt: NOW.toISOString() },
    profiles: {},
    credentials: [cred()],
    tools: { git: true, gh: true, glab: false },
    executors: ['host'],
    projectThreads: true,
    threadBackends: { native: [], acp },
  });
  const acpRunner = (acp: string[]): PlacementRunner => runner({ protocolVersion: 4, threadCapacity: 2, capabilities: report(acp) });
  const session = (agent: 'cursor' | 'claude'): PlacementJob => job({
    command: 'THREAD', profiles: [], selectorLabels: [],
    thread: { kind: 'PROJECT', enabled: true, action: 'SESSION', backend: { kind: 'acp', agent } },
  });

  it('places an explicit ACP combination only on the runner offering both values', () => {
    const target = session('claude');
    if (!target.thread) throw new Error('Missing test session');
    target.thread.backend = { kind: 'acp', agent: 'claude', model: 'a', effort: 'high' };
    const candidate = acpRunner(['claude']);
    const catalog = candidate.capabilities.threadBackends;
    if (!catalog) throw new Error('Missing test catalog');
    expect(misfit(target, candidate)).toBe('thread_backend');
    const offer = { agent: 'claude' as const, launchable: true, loggedIn: true, models: ['a'], efforts: ['high'] };
    for (const mismatch of [{ models: ['b'] }, { efforts: ['low'] }, { loggedIn: null }, { launchable: false }, { agent: 'cursor' as const }]) {
      catalog.acpOffers = [{ ...offer, ...mismatch }];
      expect(misfit(target, candidate)).toBe('thread_backend');
    }
    catalog.acpOffers = [offer];
    expect(misfit(target, candidate)).toBeNull();
    catalog.acp = [];
    expect(misfit(target, candidate)).toBe('thread_backend');
  });

  it('US-002 AC-1..6: admits keyed model efforts only with a confirmed offer, while preserving unkeyed and inherited model rules', () => {
    const offer = { agent: 'cursor' as const, launchable: true, loggedIn: true, models: ['gpt-5.5', 'constructor'], efforts: [] };
    const backends: ThreadBackends = { native: [], acp: ['cursor'], acpOffers: [offer] };
    const efforts = { cursor: { 'gpt-5.5': ['low', 'high'] } };
    expect(servesThreadBackend(backends, { kind: 'acp', agent: 'cursor', model: 'gpt-5.5', effort: 'high' }, undefined, efforts)).toBe(true);
    expect(servesThreadBackend(backends, { kind: 'acp', agent: 'cursor', model: 'gpt-5.5', effort: 'medium' }, undefined, efforts)).toBe(false);
    expect(servesThreadBackend(backends, { kind: 'acp', agent: 'cursor', model: 'gpt-5.5' }, undefined, efforts)).toBe(false);
    expect(servesThreadBackend({ ...backends, acpOffers: [{ ...offer, loggedIn: false }] }, { kind: 'acp', agent: 'cursor', model: 'gpt-5.5', effort: 'high' }, undefined, efforts)).toBe(false);
    expect(servesThreadBackend(backends, { kind: 'acp', agent: 'cursor', model: 'constructor' }, undefined, efforts)).toBe(true);
    expect(servesThreadBackend(backends, { kind: 'acp', agent: 'cursor', model: 'other' }, undefined, efforts)).toBe(false);
    const unkeyedOffer = { ...offer, models: ['other'] };
    expect(servesThreadBackend({ ...backends, acpOffers: [unkeyedOffer] }, { kind: 'acp', agent: 'cursor', model: 'other' }, undefined, efforts)).toBe(true);
  });

  it('US-002 AC-7: threadCapabilityMisfit rejects a keyed model without an effort', () => {
    const capabilities = parseCapabilitiesCore({
      nax: { version: '0.83.0', protocols: ['native', 'acp'] },
      sandbox: { available: true, probedAt: NOW.toISOString() }, profiles: {}, credentials: [cred()],
      tools: { git: true, gh: true, glab: false }, executors: ['host'], projectThreads: true,
      threadBackends: { native: [], acp: ['cursor'], acpOffers: [{ agent: 'cursor', launchable: true, loggedIn: true, models: ['gpt-5.5'], efforts: [] }] },
      threadAcpModelEfforts: { cursor: { 'gpt-5.5': ['low', 'high'] } },
    });
    expect(threadCapabilityMisfit({ kind: 'PROJECT', backend: { kind: 'acp', agent: 'cursor', model: 'gpt-5.5' }, enabled: true }, capabilities)).toBe('thread_backend');
  });

  it('admits Auto on legacy runners, and only matches explicit dimensions on a confirmed offer', () => {
    const backend = { kind: 'acp' as const, agent: 'cursor' as const };
    const catalog = report(['cursor']).threadBackends;
    if (!catalog) throw new Error('Missing test catalog');
    expect(servesThreadBackend(catalog, backend)).toBe(true);
    expect(servesThreadBackend(catalog, { ...backend, effort: 'high' })).toBe(false);
    catalog.acpOffers = [{ agent: 'cursor', launchable: true, loggedIn: true, models: [], efforts: ['high'] }];
    expect(servesThreadBackend(catalog, { ...backend, effort: 'high' })).toBe(true);
    expect(servesThreadBackend(catalog, { ...backend, model: 'a' })).toBe(false);
  });

  it('AC-12: answers no misfit for a PROJECT SESSION on acp cursor when the runner advertises cursor', () => {
    expect(misfit(session('cursor'), acpRunner(['cursor']), EMPTY_LOAD)).toBeNull();
  });

  it('AC-13: answers thread_backend for the same job on a runner advertising claude only', () => {
    expect(misfit(session('cursor'), acpRunner(['claude']), EMPTY_LOAD)).toBe('thread_backend');
  });

  it('AC-13: answers thread_backend when the runner advertises no ACP agent at all', () => {
    expect(misfit(session('cursor'), acpRunner([]), EMPTY_LOAD)).toBe('thread_backend');
  });

  it('AC-12 control: the same runner fits the agent it does advertise', () => {
    // Without this control the two cases above would also pass on a rule that refused every ACP job.
    expect(misfit(session('claude'), acpRunner(['claude']), EMPTY_LOAD)).toBeNull();
  });
});

describe('evaluateRunners (S2b (c) §2.3)', () => {
  it('returns one verdict per runner, applying each runner pause and load', () => {
    const loads = new Map([['r2', { ...EMPTY_LOAD, active: 1, repoIds: new Set(['other-repo']) }]]);
    const out = evaluateRunners(job(), [runner({ id: 'r1' }), runner({ id: 'r2' }), runner({ id: 'r3' })], loads, (id) => id === 'r3', NOW, 90);
    expect(out.map((v) => [v.runner.id, v.reason])).toEqual([['r1', null], ['r2', 'capacity'], ['r3', 'budget_paused']]);
    expect(out[2].runner.budgetPaused).toBe(true);
    expect(out[0].runner.budgetPaused).toBe(false);
    expect(out[0].load).toBe(EMPTY_LOAD);
  });

  it("keeps the caller's runner type (placeJob needs bootId back)", () => {
    const [v] = evaluateRunners(job(), [{ ...runner(), bootId: 'boot-9' }], new Map(), () => false, NOW, 90);
    expect(v.runner.bootId).toBe('boot-9');
  });

  it('agrees with firstMisfit for a pinned job: labels are ignored', () => {
    const pinned = job({ pinnedRunnerId: 'r1', selectorLabels: ['nope'] });
    const [v] = evaluateRunners(pinned, [runner()], new Map(), () => false, NOW, 90);
    expect(v.reason).toBe(misfit(pinned, runner()));
  });
});

describe('placement helpers moved from PlacementService (D413)', () => {
  it('toLoads counts held jobs and their repos per runner', () => {
    const loads = toLoads([
      { runnerId: 'r1', repoId: 'a', projectId: 'p1', bashMode: 'gated' },
      { runnerId: 'r1', repoId: 'b', projectId: 'p2', bashMode: 'raw' },
      { runnerId: 'r2', repoId: 'a', projectId: 'p1', bashMode: 'gated' },
    ]);
    expect(loads.get('r1')).toEqual({ active: 2, repoIds: new Set(['a', 'b']), projectIds: new Set(['p1', 'p2']), rawProjectIds: new Set(['p2']), threads: 0 });
    expect(loads.get('r2')).toEqual({ active: 1, repoIds: new Set(['a']), projectIds: new Set(['p1']), rawProjectIds: new Set(), threads: 0 });
    expect(loads.get('r3')).toBeUndefined();
  });

  it('toPlacementJob copies the placement fields, the repo provider and the project', () => {
    expect(toPlacementJob({ command: 'RUN', repoId: 'x', profiles: ['p'], selectorLabels: ['l'], pinnedRunnerId: null, bashMode: 'gated' }, { provider: 'gitlab', projectId: 'p7' }))
      .toEqual({ command: 'RUN', repoId: 'x', projectId: 'p7', provider: 'gitlab', profiles: ['p'], selectorLabels: ['l'], pinnedRunnerId: null, bashMode: 'gated' });
  });

  it('keeps the placement scan window at 50', () => {
    expect(QUEUED_SCAN_LIMIT).toBe(50);
  });

  it('AC-1 (US-004): bounds a fill scan at 10 pages', () => {
    expect(MAX_QUEUED_SCAN_PAGES).toBe(10);
  });
});

describe('#207: interaction plugin checks', () => {
  it('judges a job that names profiles on those profiles only, not on the base config', () => {
    const r = runner({ capabilities: caps({ interaction: TG_FAILED }) });
    expect(misfit(job(), r)).toBeNull();
  });

  it('treats a profile the runner does not report as unknowable, even when the base config is broken', () => {
    const r = runner({ capabilities: caps({ interaction: TG_FAILED }) });
    expect(misfit(job({ profiles: ['repo-provided'] }), r)).toBeNull();
  });

  it('treats absent results (older nax) and ok results as fits', () => {
    expect(misfit(job({ profiles: [] }), runner())).toBeNull();
    const ok = { ok: true, plugin: null };
    const r = runner({ capabilities: caps({ interaction: ok, profiles: { fast: { ...brokenFast.fast, interaction: ok } } }) });
    expect(misfit(job(), r)).toBeNull();
    expect(misfit(job({ profiles: [] }), r)).toBeNull();
  });

  it('is a waiting reason, not a permanent one: an env fix and a re-probe clear it', () => {
    expect(PERMANENT_MISFITS.has('interaction')).toBe(false);
  });

  it('US-001 AC11: thread_write is a waiting reason (a runner restart or re-probe clears it), not permanent', () => {
    expect(PERMANENT_MISFITS.has('thread_write')).toBe(false);
  });

  it('reports sandbox before interaction on the same profile (placement order)', () => {
    const r = runner({ capabilities: caps({ profiles: brokenFast, sandbox: { available: false, probedAt: 'x' } }) });
    expect(misfit(job(), r)).toBe('sandbox');
  });
});

describe('profileMisfit (S3 §4.4: one profile, the placement rules)', () => {
  const needs = (over: Partial<ProfileNeeds> = {}): ProfileNeeds => ({ protocol: 'native', providers: ['deepseek'], sandbox: true, ...over });

  it('fits when protocol, providers, sandbox and interaction are fine', () => {
    expect(profileMisfit(needs(), caps())).toBeNull();
  });

  it('reports, in placement order, protocol, provider_missing, provider_unavailable, sandbox, interaction', () => {
    expect(profileMisfit(needs({ protocol: 'acp' }), caps())).toBe('protocol');
    expect(profileMisfit(needs({ providers: ['openai'] }), caps())).toBe('provider_missing');
    expect(profileMisfit(needs(), caps({ credentials: [cred({ available: false })] }))).toBe('provider_unavailable');
    expect(profileMisfit(needs(), caps({ sandbox: { available: false, probedAt: NOW.toISOString() } }))).toBe('sandbox');
    expect(profileMisfit(needs({ interaction: TG_FAILED }), caps())).toBe('interaction');
  });

  /**
   * C10 (branch review B1, narrowed by B3): a runner whose nax config carries koda's exec helper is served the key
   * over the job's provider-key socket, so a profile needing a provider the machine has no local `nax auth`
   * credential for is placeable — but only for a provider koda can actually serve for this job (`vaultProviders`,
   * the active keys of the job's scope). Without the helper, or with no applicable key, both refusals stand.
   */
  it('C10: a vault runner fits a profile whose provider koda can serve and it holds no local credential for', () => {
    const vault = new Set(['openrouter', 'deepseek']);
    expect(profileMisfit(needs({ providers: ['openrouter'] }), caps({ credentials: [], providerVault: true }), vault)).toBeNull();
    expect(profileMisfit(needs({ providers: ['openrouter'] }), caps({ providerVault: true }), vault)).toBeNull();
    expect(profileMisfit(needs(), caps({ credentials: [cred({ available: false })], providerVault: true }), vault)).toBeNull();
    // The refusal is about the machine, so it survives where the machine has no helper.
    expect(profileMisfit(needs({ providers: ['openrouter'] }), caps({ credentials: [] }), vault)).toBe('provider_missing');
    expect(profileMisfit(needs(), caps({ credentials: [cred({ available: false })] }), vault)).toBe('provider_unavailable');
  });

  /** Branch review B3: the helper alone is not a credential — a provider koda holds no applicable key for is refused. */
  it('C10 B3: a vault runner keeps both provider refusals when koda holds no key for that provider', () => {
    const vaultOnly = caps({ credentials: [], providerVault: true });
    expect(profileMisfit(needs({ providers: ['openrouter'] }), vaultOnly)).toBe('provider_missing');
    expect(profileMisfit(needs({ providers: ['openrouter'] }), vaultOnly, new Set())).toBe('provider_missing');
    // A key for a different provider does not answer this need.
    expect(profileMisfit(needs({ providers: ['openrouter'] }), vaultOnly, new Set(['deepseek']))).toBe('provider_missing');
    const unavailable = caps({ credentials: [cred({ available: false })], providerVault: true });
    expect(profileMisfit(needs(), unavailable, new Set(['openrouter']))).toBe('provider_unavailable');
    expect(profileMisfit(needs(), unavailable, new Set(['deepseek']))).toBeNull();
  });

  it('C10 B3: a locally available credential still satisfies the need without any vault key', () => {
    expect(profileMisfit(needs({ providers: ['openrouter'] }), caps({ credentials: [cred({ providerId: 'openrouter' })], providerVault: true }))).toBeNull();
  });

  it('C10: a vault runner does not widen the rules the vault cannot answer (protocol, sandbox, interaction)', () => {
    const vault = caps({ providerVault: true, credentials: [] });
    const koda = new Set(['deepseek']);
    expect(profileMisfit(needs({ protocol: 'acp' }), vault, koda)).toBe('protocol');
    expect(profileMisfit(needs({ sandbox: true }), { ...vault, sandbox: { available: false, probedAt: NOW.toISOString() } }, koda)).toBe('sandbox');
    expect(profileMisfit(needs({ interaction: TG_FAILED }), vault, koda)).toBe('interaction');
  });
});

/** C10 (branch review B1/B3): the same widening through the job-level rule, which is what dispatch actually runs. */
describe('firstMisfit with a provider-vault runner (C10)', () => {
  const needsOpenrouter = { fast: { protocol: 'native' as const, providers: ['openrouter'], sandbox: false } };
  const vaultRunner = () => runner({ capabilities: caps({ profiles: needsOpenrouter, credentials: [], providerVault: true }) });

  it('places a vault-only runner for a reported profile needing a provider koda can serve', () => {
    expect(misfit(job({ vaultProviders: new Set(['openrouter']) }), vaultRunner())).toBeNull();
  });

  it('keeps the provider misfit for the same runner with no helper', () => {
    expect(misfit(job({ vaultProviders: new Set(['openrouter']) }), runner({ capabilities: caps({ profiles: needsOpenrouter, credentials: [] }) }))).toBe('provider_missing');
  });

  /** Branch review B3: the reproduced placement bug — a vault runner koda can serve nothing to is not eligible. */
  it('B3: keeps the provider misfit for a vault runner when the job carries no serviceable provider', () => {
    expect(misfit(job(), vaultRunner())).toBe('provider_missing');
    expect(misfit(job({ vaultProviders: new Set(['deepseek']) }), vaultRunner())).toBe('provider_missing');
    expect(PERMANENT_MISFITS.has('provider_missing')).toBe(true);
  });

  it('B3: withVaultProviders leaves a job untouched when the vault can serve nothing', () => {
    const plain = job();
    expect(withVaultProviders(plain, new Set())).toBe(plain);
    expect(withVaultProviders(plain, new Set(['openrouter']))).toEqual({ ...plain, vaultProviders: new Set(['openrouter']) });
    expect(withVaultProviders(plain, new Set(['openrouter'])).vaultProviders?.has('openrouter')).toBe(true);
  });
});


describe('workspace placement AC-2/3/4', () => {
  const workspace = job({ command: 'THREAD', thread: { kind: 'WORKSPACE', enabled: true, backend: { kind: 'native', model: 'm1' } } });
  const host = (workspaceThreads?: true) => runner({ protocolVersion: 4, threadCapacity: 2, capabilities: caps({ projectThreads: true, workspaceThreads, threadBackends: { native: ['m1'], acp: [] } }) });
  it('requires workspaceThreads', () => expect(misfit(workspace, host())).toBe('workspace_threads'));
  it('fits a workspace host', () => expect(misfit(workspace, host(true))).toBeNull());
  it('keeps workspace_threads recoverable', () => expect((PERMANENT_MISFITS as ReadonlySet<string>).has('workspace_threads')).toBe(false));
});

/**
 * US-005: an AGENT job runs `nax agents run`, so it is placed only on a runner advertising `agentsRun`. The
 * refusal is recoverable — a runner upgrade fixes it — so the job waits QUEUED instead of being refused.
 */
describe('AGENT placement (US-005)', () => {
  const agentJob = (over: Partial<PlacementJob> = {}) => job({ command: 'AGENT', ...over });
  const agentRunner = (over: Partial<RunnerCapabilities> = {}, runnerOver: Partial<PlacementRunner> = {}) =>
    runner({ capabilities: caps({ agentsRun: true, ...over }), ...runnerOver });

  it('AC-2: reports agents_run on a runner whose capabilities lack agentsRun', () => {
    expect(misfit(agentJob(), runner())).toBe('agents_run');
  });

  it('AC-2: reports no misfit on an otherwise fitting runner with agentsRun', () => {
    expect(misfit(agentJob(), agentRunner())).toBeNull();
  });

  it('AC-3: agents_run is recoverable, so a pinned AGENT dispatch is not refused', () => {
    expect(PERMANENT_MISFITS.has('agents_run')).toBe(false);
    // The pinned runner is still judged: the job stays QUEUED with the reason, it is not cancelled.
    expect(misfit(agentJob({ pinnedRunnerId: 'r1' }), runner())).toBe('agents_run');
  });

  it('keeps every other placement constraint on an AGENT job', () => {
    expect(misfit(agentJob(), agentRunner({ tools: { git: true, gh: false, glab: false } }))).toBe('tools');
    expect(misfit(agentJob(), agentRunner({}, { lastSeenAt: new Date(NOW.getTime() - 91_000) }))).toBe('offline');
    expect(misfit(agentJob(), agentRunner({}, { labels: [] }))).toBe('labels');
  });

  it('control: a RUN job does not need agentsRun', () => {
    expect(misfit(job(), runner())).toBeNull();
  });
});

describe('servesThreadBackend (#399)', () => {
  it('AC-9: admits a model from the native catalog union', () => {
    expect(servesThreadBackend({ native: ['openai/gpt-5'], acp: [] }, { kind: 'native', model: 'zai/glm-5' }, ['openai/gpt-5', 'zai/glm-5'])).toBe(true);
  });
  it('AC-10: does not admit a catalog model when no catalog is supplied', () => {
    expect(servesThreadBackend({ native: ['openai/gpt-5'], acp: [] }, { kind: 'native', model: 'zai/glm-5' }, undefined)).toBe(false);
  });
  it('AC-11: still admits a configured model when catalog is supplied', () => {
    expect(servesThreadBackend({ native: ['openai/gpt-5'], acp: [] }, { kind: 'native', model: 'openai/gpt-5' }, ['zai/glm-5'])).toBe(true);
  });
  it('AC-12: admits an automatic native backend when only the catalog is non-empty', () => {
    expect(servesThreadBackend({ native: [], acp: [] }, { kind: 'native' }, ['zai/glm-5'])).toBe(true);
  });
  const backends: ThreadBackends = { native: ['opencode-go/deepseek-v4.1-flash'], acp: ['claude'] };
  it('a native backend without a model takes any native model the runner offers', () => {
    expect(servesThreadBackend(backends, { kind: 'native' })).toBe(true);
  });
  it('a native backend with a model needs that exact id', () => {
    expect(servesThreadBackend(backends, { kind: 'native', model: 'opencode-go/deepseek-v4.1-flash' })).toBe(true);
    expect(servesThreadBackend(backends, { kind: 'native', model: 'deepseek/deepseek-v4.1-flash-1017' })).toBe(false);
  });
  it('a runner with no native models serves no native backend', () => {
    expect(servesThreadBackend({ native: [], acp: ['claude'] }, { kind: 'native' })).toBe(false);
    expect(servesThreadBackend(undefined, { kind: 'native' })).toBe(false);
  });
  it('an ACP backend needs its agent', () => {
    expect(servesThreadBackend(backends, { kind: 'acp', agent: 'claude' })).toBe(true);
    expect(servesThreadBackend(backends, { kind: 'acp', agent: 'cursor' })).toBe(false);
    expect(servesThreadBackend(undefined, { kind: 'acp', agent: 'claude' })).toBe(false);
  });
});

/**
 * US-001 (#424): placement's thread rules as one pure function, so thread create and a mode change can refuse a
 * thread no runner can host. The order is placement's own: the kind rules first, then the mode rule, then the
 * backend rule.
 */
describe('threadCapabilityMisfit (US-001)', () => {
  const threadCaps = (over: Partial<RunnerCapabilities> = {}) => caps({ threadBackends: { native: ['m1'], acp: [] }, ...over });
  const thread = (over: Partial<Parameters<typeof threadCapabilityMisfit>[0]> = {}) => ({
    enabled: true, backend: { kind: 'native' as const, model: 'm1' }, mode: 'read' as const, ...over,
  });

  it('AC-1: a PROJECT session on a runner without projectThreads is project_threads', () => {
    expect(threadCapabilityMisfit(thread({ kind: 'PROJECT' }), threadCaps())).toBe('project_threads');
  });

  it('AC-1 control: the same PROJECT session fits a runner advertising projectThreads', () => {
    expect(threadCapabilityMisfit(thread({ kind: 'PROJECT' }), threadCaps({ projectThreads: true }))).toBeNull();
  });

  it('AC-2: a WORKSPACE session on a runner without workspaceThreads is workspace_threads', () => {
    expect(threadCapabilityMisfit(thread({ kind: 'WORKSPACE' }), threadCaps())).toBe('workspace_threads');
  });

  it('AC-2 control: the same WORKSPACE session fits a runner advertising workspaceThreads', () => {
    expect(threadCapabilityMisfit(thread({ kind: 'WORKSPACE' }), threadCaps({ workspaceThreads: true }))).toBeNull();
  });

  it('AC-3: a REPO session in mode ask on a runner without threadModes is thread_modes', () => {
    expect(threadCapabilityMisfit(thread({ kind: 'REPO', mode: 'ask' }), threadCaps())).toBe('thread_modes');
  });

  it('AC-4: a REPO session in mode read on the same capabilities fits, because read needs no mode capability', () => {
    expect(threadCapabilityMisfit(thread({ kind: 'REPO', mode: 'read' }), threadCaps())).toBeNull();
  });

  it('AC-5: a REPO session in mode full on a mode-capable runner whose backend it does not offer is thread_backend', () => {
    expect(threadCapabilityMisfit(thread({ kind: 'REPO', mode: 'full', backend: { kind: 'native', model: 'other/model' } }), threadCaps({ threadModes: true }))).toBe('thread_backend');
  });

  it('AC-5 control: the same session fits when the runner offers the backend', () => {
    expect(threadCapabilityMisfit(thread({ kind: 'REPO', mode: 'full' }), threadCaps({ threadModes: true }))).toBeNull();
  });

  it('AC-13: a native SESSION fits when its model is in the catalog', () => {
    const capability = threadCaps({ threadBackends: { native: ['openai/gpt-5'], acp: [] }, threadNativeCatalog: ['zai/glm-5'] });
    expect(threadCapabilityMisfit(thread({ kind: 'REPO', backend: { kind: 'native', model: 'zai/glm-5' } }), capability)).toBeNull();
  });

  it('names the kind rule before the mode rule, and the mode rule before the backend rule', () => {
    expect(threadCapabilityMisfit(thread({ kind: 'PROJECT', mode: 'ask' }), threadCaps())).toBe('project_threads');
    expect(threadCapabilityMisfit(thread({ kind: 'REPO', mode: 'ask', backend: { kind: 'native', model: 'other/model' } }), threadCaps())).toBe('thread_modes');
  });

  it('a non-session action needs threadWrite, not a backend', () => {
    expect(threadCapabilityMisfit(thread({ kind: 'REPO', action: 'PUBLISH' }), threadCaps())).toBe('thread_write');
    expect(threadCapabilityMisfit(thread({ kind: 'REPO', action: 'PUBLISH' }), threadCaps({ threadWrite: true }))).toBeNull();
  });
});

/**
 * thread-images US-007: an image turn needs a runner that can receive images (`threadImages`). The rule runs after the
 * backend rule, so a runner that cannot host the session at all reports that cause first, and it never applies to a
 * turn without images — a text-only thread keeps working on a runner that has no `threadImages`.
 */
describe('thread image placement (thread-images US-007)', () => {
  const threadCaps = (over: Partial<RunnerCapabilities> = {}) => caps({ threadBackends: { native: ['m1'], acp: [] }, ...over });
  const imageThread = (over: Partial<PlacementThread> = {}): PlacementThread => ({
    kind: 'REPO', enabled: true, action: 'SESSION', mode: 'read', backend: { kind: 'native', model: 'm1' }, images: true, ...over,
  });
  const textThread = (over: Partial<PlacementThread> = {}): PlacementThread => ({
    kind: 'REPO', enabled: true, action: 'SESSION', mode: 'read', backend: { kind: 'native', model: 'm1' }, ...over,
  });

  it("AC-1: a SESSION thread with images on a runner serving its backend without threadImages answers 'thread_images'", () => {
    expect(threadCapabilityMisfit(imageThread(), threadCaps())).toBe('thread_images');
  });

  it("AC-2: the same thread on a runner with threadImages answers null", () => {
    // The control: the same thread on the same runner without the capability is refused, so the null above is the
    // capability answering rather than a rule that never fires.
    expect(threadCapabilityMisfit(imageThread(), threadCaps())).toBe('thread_images');
    expect(threadCapabilityMisfit(imageThread(), threadCaps({ threadImages: true }))).toBeNull();
  });

  it("AC-3: a SESSION thread without images on a runner without threadImages answers null", () => {
    // The control for AC-1: the same runner, the same backend, only the image flag differs.
    expect(threadCapabilityMisfit(imageThread(), threadCaps())).toBe('thread_images');
    expect(threadCapabilityMisfit(textThread(), threadCaps())).toBeNull();
  });

  it('AC-4: THREAD_MISFIT_ORDER ranks thread_images 4 and thread_write 5', () => {
    expect(THREAD_MISFIT_ORDER).toEqual({
      project_threads: 1, workspace_threads: 1, thread_modes: 2, thread_worktrees: 2, thread_backend: 3, thread_images: 4, thread_write: 5,
    });
  });

  it("AC-5: a thread whose backend no runner serves answers 'thread_backend', not 'thread_images'", () => {
    // This runner serves 'm1' only, so the backend rule fails before the image rule is reached.
    const unserved = imageThread({ backend: { kind: 'native', model: 'other/model' } });
    expect(threadCapabilityMisfit(unserved, threadCaps())).toBe('thread_backend');
  });

  it('AC-6: placementThreadOf answers images: true for a turn whose initial message carries one ref', () => {
    const ref: ThreadImageRef = { id: 'img1', mime: 'image/png', sha256: 'a'.repeat(64), sizeBytes: 512 };
    const assign: ThreadAssign = {
      threadId: 't1', mode: 'ask', action: 'SESSION', kind: 'REPO', feature: 'f1', resume: false, instructions: 'go',
      backend: { kind: 'native', model: 'm1' }, skills: [], initialMessage: { messageId: 'm1', text: 'see this', images: [ref] },
    };

    expect(placementThreadOf(assign, true)).toEqual({
      backend: { kind: 'native', model: 'm1' }, enabled: true, action: 'SESSION', kind: 'REPO', mode: 'ask', images: true,
    });
  });

  it('AC-6: placementThreadOf for a turn without images answers no images property', () => {
    const withEmptyImages: ThreadAssign = {
      threadId: 't1', mode: 'read', action: 'SESSION', kind: 'REPO', feature: 'f1', resume: false, instructions: 'go',
      backend: { kind: 'native', model: 'm1' }, skills: [], initialMessage: { messageId: 'm1', text: 'hi', images: [] },
    };
    for (const assign of [withEmptyImages, { ...withEmptyImages, initialMessage: { messageId: 'm1', text: 'hi' } }, { ...withEmptyImages, initialMessage: null }]) {
      const mapped = placementThreadOf(assign, false);
      expect(mapped).not.toHaveProperty('images');
      expect(mapped).toEqual({ backend: { kind: 'native', model: 'm1' }, enabled: false, action: 'SESSION', kind: 'REPO', mode: 'read' });
    }
  });

  it('AC-7: the dashboard misfit reason list includes thread_images', () => {
    expect(MISFIT_REASONS).toContain('thread_images');
  });
});

describe('job variables placement misfit', () => {
  const capable = runner({ capabilities: caps({ jobVariables: true, botReview: true, botFix: true, agentsRun: true }) });
  const incapable = runner({ capabilities: caps({ botReview: true, botFix: true, agentsRun: true }) });
  const holding = new Set([providerScopeLookupKey({ projectId: 'p1', repoId: 'repo-1' })]);
  const judged = (command: string) => withJobVariables(job({ command }), holding);

  it.each(['RUN', 'FIX', 'AGENT'])('%s in a scope with variables needs a runner with jobVariables', (command) => {
    expect(judged(command).needsJobVariables).toBe(true);
    expect(misfit(judged(command), capable)).toBeNull();
    expect(misfit(judged(command), incapable)).toBe('job_variables');
  });

  it.each(['RUN', 'FIX', 'AGENT'])('%s in a scope without variables takes a runner without jobVariables', (command) => {
    const plain = withJobVariables(job({ command }), new Set([providerScopeLookupKey({ projectId: 'p1', repoId: 'repo-2' })]));
    expect(plain).not.toHaveProperty('needsJobVariables');
    expect(misfit(plain, incapable)).toBeNull();
  });

  it.each(['THREAD', 'PLAN', 'REVIEW', 'CONFIG', 'CONFIG_READ', 'CONFIG_WRITE'])('%s never needs the capability', (command) => {
    expect(judged(command)).not.toHaveProperty('needsJobVariables');
    expect(misfit(judged(command), incapable)).not.toBe('job_variables');
  });

  const threadCaps: Partial<RunnerCapabilities> = { threadModes: true, threadBackends: { native: ['m1'], acp: [] } };
  const thread = (over: Partial<PlacementThread> = {}): PlacementThread =>
    ({ action: 'SESSION', kind: 'REPO', mode: 'ask', enabled: true, backend: { kind: 'native', model: 'm1' }, ...over });
  const threadJob = (over: Partial<PlacementThread> = {}) => withJobVariables(job({ command: 'THREAD', thread: thread(over) }), holding);
  const threadRunner = (over: Partial<RunnerCapabilities>) =>
    runner({ protocolVersion: 4, threadCapacity: 2, capabilities: caps({ ...threadCaps, ...over }) });

  it('a thread needs threadVariables; jobVariables does not do', () => {
    expect(misfit(threadJob(), threadRunner({ jobVariables: true }))).toBe('job_variables');
    expect(misfit(threadJob(), threadRunner({ threadVariables: true }))).toBeNull();
  });

  it('a run does not do with threadVariables', () => {
    expect(misfit(judged('RUN'), runner({ capabilities: caps({ threadVariables: true }) }))).toBe('job_variables');
  });

  it('a read thread, and a project thread with only a repository secret, take any runner', () => {
    expect(threadJob({ mode: 'read' })).not.toHaveProperty('needsJobVariables');
    expect(threadJob({ kind: 'PROJECT' })).not.toHaveProperty('needsJobVariables');
  });

  it('names a thread wait for variables before another recoverable thread misfit, as a run does', () => {
    expect(misfit(threadJob(), threadRunner({ threadModes: undefined }))).toBe('job_variables');
    expect(misfit(threadJob(), threadRunner({ threadModes: undefined, threadVariables: true }))).toBe('thread_modes');
  });

  it('is named after the command capability', () => {
    expect(misfit(judged('AGENT'), runner())).toBe('agents_run');
  });

  const oldRunner = (over: Partial<RunnerCapabilities>) => runner({ capabilities: caps(over) });

  it.each<[string, Partial<RunnerCapabilities>, Partial<PlacementJob>]>([
    ['approvals_relay', {}, { bashMode: 'gated' }],
    ['protocol', { nax: { version: '0.83.0', protocols: [] } }, {}],
    ['provider_missing', { credentials: [] }, {}],
    ['sandbox', { sandbox: { available: false, probedAt: NOW.toISOString() } }, {}],
    ['tools', { tools: { git: false, gh: true, glab: true } }, {}],
  ])('yields to the permanent misfit %s of a runner without the capability', (reason, over, jobOver) => {
    const needing = withJobVariables(job(jobOver), holding);

    expect(misfit(needing, oldRunner(over))).toBe(reason);
  });

  it.each<[string, Partial<RunnerCapabilities>]>([
    ['provider_unavailable', { credentials: [cred({ available: false })] }],
    ['interaction', { profiles: brokenFast }],
  ])('is named before the recoverable misfit %s', (_reason, over) => {
    expect(misfit(judged('RUN'), oldRunner(over))).toBe('job_variables');
  });

  it('is recoverable and listed for the dashboard', () => {
    expect(PERMANENT_MISFITS.has('job_variables')).toBe(false);
    expect(MISFIT_REASONS).toContain('job_variables');
  });
});

describe('PHASE placement (missions)', () => {
  const phaseJob = job({ command: 'PHASE', profiles: [] });

  it('a runner without missions is the recoverable misfit missions', () => {
    expect(misfit(phaseJob, runner())).toBe('missions');
    expect(PERMANENT_MISFITS.has('missions')).toBe(false);
    expect(MISFIT_REASONS).toContain('missions');
  });

  it('fits a runner with missions', () => {
    expect(misfit(phaseJob, runner({ capabilities: caps({ missions: true }) }))).toBeNull();
  });

  it('AC-9..11: mission review agents alone need the missionReview runner capability', () => {
    const review = job({ command: 'AGENT', agentInputName: 'koda-job-review', profiles: [], selectorLabels: [] });
    const withoutReview = runner({ capabilities: caps({ agentsRun: true }) });
    const withReview = runner({ capabilities: caps({ agentsRun: true, missions: true, missionReview: true }) });
    expect(misfit(review, withoutReview)).toBe('missions');
    expect(misfit(review, withReview)).toBeNull();
    expect(misfit({ ...review, agentInputName: 'explore' }, withoutReview)).toBeNull();
  });

  it('keeps the capability from a runner report', () => {
    expect(parseCapabilitiesCore({ ...caps(), missions: true }).missions).toBe(true);
    expect(parseCapabilitiesCore({ ...caps(), missions: true, agentsRun: true, missionReview: true }).missionReview).toBe(true);
    expect(() => parseCapabilitiesCore({ ...caps(), missionReview: true })).toThrow();
    expect(parseCapabilitiesCore(caps())).not.toHaveProperty('missions');
    expect(() => parseCapabilitiesCore({ ...caps(), missions: 'yes' })).toThrow();
  });
});
