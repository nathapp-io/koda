import { DASH_NOW, DASH_THRESHOLDS, dashCaps, dashJob, dashRunner, secAgo } from '../../common/test-helpers/fleet-dashboard';
import type { RunnerLoad } from '../jobs/placement-rules';
import { DryRunInput, jobUnplaceableItems } from './attention-unplaceable';
import type { DashboardRunnerRow } from './dashboard.types';
import type { RunnerCapabilities } from '../common/protocol';
import { providerScopeLookupKey } from '../provider-credentials/provider-credential.domain';

const QUEUED = dashJob({ state: 'QUEUED', runnerId: null, assignedAt: null, startedAt: null, lastHeartbeatAt: null, queuedAt: secAgo(120) });
const NO_PAUSE = { runnerPaused: () => false, match: () => null };
const input = (over: Partial<DryRunInput> = {}): DryRunInput => ({
  queued: [QUEUED], runners: [dashRunner()], loads: new Map<string, RunnerLoad>(), pauses: NO_PAUSE, threadsEnabled: true, ...over,
});
const run = (over: Partial<DryRunInput> = {}) => jobUnplaceableItems(input(over), DASH_NOW, DASH_THRESHOLDS);
const only = (over: Partial<DryRunInput> = {}) => {
  const { items } = run(over);
  expect(items).toHaveLength(1);
  return items[0];
};

describe('job_unplaceable (S2b (c) §2.3)', () => {
  /**
   * US-002 (#425): a queued THREAD job is judged like any other job, so the thread page can explain why it waits.
   * The turn carries what placement needs (backend, action, kind, mode); the kill switch comes from the config.
   */
  const THREAD_TURN = { backend: { kind: 'native', model: 'm1' }, action: 'SESSION', kind: 'REPO', mode: 'read', images: false, worktreeCount: 0 } as const;
  const THREAD = { ...QUEUED, command: 'THREAD' as const, threadTurn: THREAD_TURN };
  /** A protocol-4 runner that offers the backend and has a free thread slot. */
  const threadHost = (over: Partial<DashboardRunnerRow> = {}) => dashRunner({
    protocolVersion: 4, threadCapacity: 2, capabilities: dashCaps({ threadBackends: { native: ['m1'], acp: [] } }), ...over,
  });

  it('AC-7: names the backend no runner offers for a queued THREAD job', () => {
    const runners = [dashRunner({ id: 'r1', name: 'aa-box', protocolVersion: 4 }), dashRunner({ id: 'r2', name: 'zz-box', protocolVersion: 4 })];
    const item = only({ queued: [THREAD], runners }).item;
    expect(item).toMatchObject({ kind: 'job_unplaceable', severity: 'warning' });
    expect(item.reasons).toEqual([{ runnerName: 'aa-box', reason: 'thread_backend' }, { runnerName: 'zz-box', reason: 'thread_backend' }]);
  });

  it('AC-8: skips a queued THREAD job with no turn (placement skips it too)', () => {
    expect(run({ queued: [{ ...QUEUED, command: 'THREAD' }] }).items).toEqual([]);
  });

  it('AC-9: names threads_disabled for every runner when the thread kill switch is off', () => {
    const item = only({ queued: [THREAD], threadsEnabled: false }).item;
    expect(item.reasons).toEqual([{ runnerName: 'wk-mac', reason: 'threads_disabled' }]);
  });

  it('AC-10: a pinned runner out of thread capacity is waiting_capacity', () => {
    const runner = threadHost({ threadCapacity: 1 });
    const loads = new Map<string, RunnerLoad>([['r1', { active: 0, repoIds: new Set(), projectIds: new Set(), rawProjectIds: new Set(), threads: 1 }]]);
    const item = only({ queued: [{ ...THREAD, pinnedRunnerId: 'r1' }], runners: [runner], loads }).item;
    expect(item).toMatchObject({
      verdict: 'waiting_capacity', severity: 'warning', reasons: [{ runnerName: 'wk-mac', reason: 'thread_capacity' }], reasonsTotal: 1,
    });
  });

  it('AC-11: a runner that can take the turn yields no item', () => {
    expect(run({ queued: [THREAD], runners: [threadHost()] }).items).toEqual([]);
    // The same runner with its only thread slot taken is reported, so the empty answer above is the runner's
    // fitness and not the dry-run skipping THREAD jobs.
    const held = new Map<string, RunnerLoad>([['r1', { active: 0, repoIds: new Set(), projectIds: new Set(), rawProjectIds: new Set(), threads: 1 }]]);
    expect(run({ queued: [THREAD], runners: [threadHost({ threadCapacity: 1 })], loads: held }).items).toHaveLength(1);
  });

  it('#746: names thread_images for a queued turn with images when no runner can receive them', () => {
    const queued = [{ ...THREAD, threadTurn: { ...THREAD_TURN, images: true } }];
    expect(only({ queued, runners: [threadHost()] }).item).toMatchObject({
      verdict: 'no_fit', severity: 'warning', reasons: [{ runnerName: 'wk-mac', reason: 'thread_images' }], reasonsTotal: 1,
    });
    const capable = dashCaps({ threadBackends: { native: ['m1'], acp: [] }, threadImages: true });
    expect(run({ queued, runners: [threadHost({ capabilities: capable })] }).items).toEqual([]);
  });

  it('#746: names thread_worktrees for a queued read turn of a PROJECT thread with open worktrees', () => {
    const caps = { threadBackends: { native: ['m1'], acp: [] }, projectThreads: true } satisfies Partial<RunnerCapabilities>;
    const turn = (worktreeCount: number) => [{ ...THREAD, threadTurn: { ...THREAD_TURN, kind: 'PROJECT' as const, worktreeCount } }];
    const without = [threadHost({ capabilities: dashCaps(caps) })];
    expect(only({ queued: turn(1), runners: without }).item).toMatchObject({
      verdict: 'no_fit', severity: 'warning', reasons: [{ runnerName: 'wk-mac', reason: 'thread_worktrees' }], reasonsTotal: 1,
    });
    expect(run({ queued: turn(0), runners: without }).items).toEqual([]);
    expect(run({ queued: turn(1), runners: [threadHost({ capabilities: dashCaps({ ...caps, threadWorktrees: true }) })] }).items).toEqual([]);
  });

  it('AC-15: a RUN job whose every runner is disabled is still never (error)', () => {
    const item = only({ runners: [dashRunner({ enabled: false })] }).item;
    expect(item).toMatchObject({
      verdict: 'never', severity: 'error', reasons: [{ runnerName: 'wk-mac', reason: 'disabled' }], reasonsTotal: 1,
    });
  });

  // #745: the dry-run asks placement's own rules, so it must hand them every field they read.
  const EXPLORE = { ...QUEUED, command: 'AGENT', agentInput: { name: 'explore', task: 'look around' } } as const;
  it.each([
    ['linked to its flow', { flowId: 'flow1', flowStep: 'SPEC_REVIEW' }],
    ['requeued after its flow stopped', { flowId: null, flowStep: 'SPEC_REVIEW' }],
  ] as const)('#745: names builtin_explore for a queued explore job %s when no runner can host it', (_name, link) => {
    const queued = [{ ...EXPLORE, ...link }];
    const without = [dashRunner({ capabilities: dashCaps({ agentsRun: true }) })];
    expect(only({ queued, runners: without }).item).toMatchObject({
      verdict: 'no_fit', severity: 'warning', reasons: [{ runnerName: 'wk-mac', reason: 'builtin_explore' }], reasonsTotal: 1,
    });
    const capable = [dashRunner({ capabilities: dashCaps({ agentsRun: true, builtinExplore: true }) })];
    expect(run({ queued, runners: capable }).items).toEqual([]);
  });

  it('#745: names bot_rulings for a queued FIX job with rulings when no runner can take them', () => {
    const prRulings = { headSha: 'abc', rulings: [{ rulingId: 'r', item: 'F1', ruling: 'fix it', by: 'u1', at: DASH_NOW.toISOString() }] };
    const queued = [{ ...QUEUED, command: 'FIX' as const, prRulings }];
    const without = [dashRunner({ capabilities: dashCaps({ botReview: true, botFix: true }) })];
    expect(only({ queued, runners: without }).item).toMatchObject({
      verdict: 'no_fit', severity: 'warning', reasons: [{ runnerName: 'wk-mac', reason: 'bot_rulings' }], reasonsTotal: 1,
    });
    const capable = [dashRunner({ capabilities: dashCaps({ botReview: true, botFix: true, botRulings: true }) })];
    expect(run({ queued, runners: capable }).items).toEqual([]);
  });

  it('names job_variables for a queued job whose scope holds variables when no runner can deliver them', () => {
    const jobVariableScopes = new Set([providerScopeLookupKey({ projectId: 'p1', repoId: 'repo1' })]);
    expect(only({ jobVariableScopes }).item).toMatchObject({
      verdict: 'no_fit', severity: 'warning', reasons: [{ runnerName: 'wk-mac', reason: 'job_variables' }], reasonsTotal: 1,
    });
    expect(run({ jobVariableScopes, runners: [dashRunner({ capabilities: dashCaps({ jobVariables: true }) })] }).items).toEqual([]);
    expect(run({ jobVariableScopes: new Set([providerScopeLookupKey({ projectId: 'p1', repoId: 'other' })]) }).items).toEqual([]);
  });

  it('ignores a job younger than FLEET_JOB_QUEUED_WARN_SEC and a job of a soft-deleted project', () => {
    expect(run({ queued: [{ ...QUEUED, queuedAt: secAgo(59) }] }).items).toEqual([]);
    expect(run({ queued: [{ ...QUEUED, projectDeleted: true }], runners: [] }).items).toEqual([]);
  });

  it('does not report a job as unplaceable when a runner fits', () => {
    expect(run().items).toEqual([]);
  });

  it('reports budget_paused when the job scope itself is paused (placement will cancel it)', () => {
    const pauses = { runnerPaused: () => false, match: (keys: readonly string[]) => (keys.includes('project:p1') ? { id: 'b1' } : null) };
    expect(only({ pauses }).item).toMatchObject({ verdict: 'budget_paused', severity: 'warning', reasons: [], reasonsTotal: 0 });
  });

  it('reports no_runners (error) with no readable candidate', () => {
    expect(only({ runners: [] }).item).toMatchObject({ verdict: 'no_runners', severity: 'error' });
    expect(only({ runners: [dashRunner({ capabilities: null })] }).item).toMatchObject({ verdict: 'no_runners', severity: 'error' });
  });

  it('reports never (error) when every misfit is permanent', () => {
    expect(only({ runners: [dashRunner({ enabled: false })] }).item).toMatchObject({
      verdict: 'never', severity: 'error', reasons: [{ runnerName: 'wk-mac', reason: 'disabled' }], reasonsTotal: 1,
    });
  });

  it('reports waiting_capacity (warning) when every runner is busy', () => {
    const loads = new Map([['r1', { active: 1, repoIds: new Set(['other']), projectIds: new Set<string>(), rawProjectIds: new Set<string>() }]]);
    expect(only({ loads }).item).toMatchObject({ verdict: 'waiting_capacity', severity: 'warning', reasons: [{ runnerName: 'wk-mac', reason: 'capacity' }] });
  });

  it('US-004 AC-1: reports waiting_capacity when every runner misfits only on trust_domain', () => {
    const loads = new Map([['r1', {
      active: 1, repoIds: new Set(['other-repo']), projectIds: new Set(['p2']), rawProjectIds: new Set(['p2']), threads: 0,
    }]]);
    expect(only({ loads }).item).toMatchObject({
      verdict: 'waiting_capacity', severity: 'warning', reasons: [{ runnerName: 'wk-mac', reason: 'trust_domain' }], reasonsTotal: 1,
    });
  });

  it('US-004 AC-8: keeps waiting_capacity when the only misfits are capacity and busy_repo', () => {
    const loads = new Map([
      ['r1', { active: 1, repoIds: new Set(['other-repo']), projectIds: new Set(['p1']), rawProjectIds: new Set(['p1']), threads: 0 }],
      ['r2', { active: 1, repoIds: new Set(['repo1']), projectIds: new Set(['p1']), rawProjectIds: new Set(['p1']), threads: 0 }],
    ]);
    const runners = [dashRunner({ id: 'r1', name: 'aa-box' }), dashRunner({ id: 'r2', name: 'zz-box' })];
    expect(only({ loads, runners }).item).toMatchObject({
      verdict: 'waiting_capacity', severity: 'warning', reasonsTotal: 2,
      reasons: [{ runnerName: 'aa-box', reason: 'capacity' }, { runnerName: 'zz-box', reason: 'busy_repo' }],
    });
  });

  it('reports runners_paused when every runner is budget-paused', () => {
    expect(only({ pauses: { runnerPaused: () => true, match: () => null } }).item).toMatchObject({ verdict: 'runners_paused', severity: 'warning' });
  });

  it('reports no_fit for any other mix, reasons sorted by runner name', () => {
    const runners = [dashRunner({ id: 'r2', name: 'zz-box', lastSeenAt: secAgo(500) }), dashRunner({ id: 'r1', name: 'aa-box', labels: ['mac'] })];
    const item = only({ runners, queued: [{ ...QUEUED, selectorLabels: ['gpu'] }] }).item;
    expect(item).toMatchObject({ verdict: 'no_fit', severity: 'warning', reasonsTotal: 2 });
    expect(item.reasons).toEqual([{ runnerName: 'aa-box', reason: 'labels' }, { runnerName: 'zz-box', reason: 'offline' }]);
  });

  it('evaluates only the pinned runner for a pinned job', () => {
    const runners = [dashRunner({ id: 'r1', name: 'free', capacity: 4 }), dashRunner({ id: 'r2', name: 'pinned', lastSeenAt: secAgo(500) })];
    const item = only({ runners, queued: [{ ...QUEUED, pinnedRunnerId: 'r2' }] }).item;
    expect(item).toMatchObject({ verdict: 'no_fit', reasons: [{ runnerName: 'pinned', reason: 'offline' }], reasonsTotal: 1 });
  });

  it('caps reasons at 20 and reports the total', () => {
    const runners = Array.from({ length: 25 }, (_, i) => dashRunner({ id: `r${i}`, name: `box-${String(i).padStart(2, '0')}`, enabled: false }));
    const item = only({ runners }).item;
    expect(item.reasons).toHaveLength(20);
    expect(item.reasonsTotal).toBe(25);
    expect(item.reasons?.[0].runnerName).toBe('box-00');
  });

  it('collects runners that block an unplaced job on something the runner can fix (credential or interaction)', () => {
    const broken = dashCaps({ credentials: [{ providerId: 'deepseek', available: false, stored: null, ambient: false }] });
    const { fixableBlockedRunnerIds } = run({ runners: [dashRunner({ capabilities: broken })] });
    expect([...fixableBlockedRunnerIds]).toEqual(['r1']);
    expect([...run().fixableBlockedRunnerIds]).toEqual([]);
  });

  it('#207: a no-profile job on a runner whose base config cannot start its plugin is no_fit on interaction', () => {
    const tg = dashCaps({ interaction: { ok: false, plugin: 'telegram', code: 'TELEGRAM_NOT_CONFIGURED' } });
    const result = run({ queued: [{ ...QUEUED, profiles: [] }], runners: [dashRunner({ capabilities: tg })] });
    expect(result.items[0]?.item).toMatchObject({ verdict: 'no_fit', severity: 'warning', reasons: [{ runnerName: 'wk-mac', reason: 'interaction' }] });
    expect([...result.fixableBlockedRunnerIds]).toEqual(['r1']);
  });

  /**
   * C10 (branch review B3): the dry-run must judge provider needs exactly as placement does — a vault runner
   * is only a candidate for a provider koda can serve for that job's scope. Without the resolver, or with no
   * applicable key, the job is unplaceable here too, so the dashboard cannot drift from dispatch.
   */
  describe('C10 B3: a provider-vault runner is judged on the keys koda can serve', () => {
    const vaultCaps = dashCaps({ providerVault: true, credentials: [], profiles: { fast: { protocol: 'native', providers: ['openrouter'], sandbox: false } } });
    const vaultOnly = () => [dashRunner({ capabilities: vaultCaps })];
    const serves = (providers: string[]) => () => new Set(providers);

    it('reports the job unplaceable (and the runner fixable-blocked) when koda holds no applicable key', () => {
      const result = run({ runners: vaultOnly() });
      expect(result.items[0]?.item).toMatchObject({ verdict: 'never', severity: 'error', reasons: [{ runnerName: 'wk-mac', reason: 'provider_missing' }] });
      expect([...result.fixableBlockedRunnerIds]).toEqual(['r1']);
      expect(run({ runners: vaultOnly(), vaultProviders: serves([]) }).items).toHaveLength(1);
      expect(run({ runners: vaultOnly(), vaultProviders: serves(['deepseek']) }).items).toHaveLength(1);
    });

    it('does not report unplaceable when the vault can serve the job provider', () => {
      expect(run({ runners: vaultOnly(), vaultProviders: serves(['openrouter']) }).items).toEqual([]);
    });
  });
});
