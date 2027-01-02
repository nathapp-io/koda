import { DASH_NOW, DASH_THRESHOLDS, dashCaps, dashJob, dashRunner, secAgo } from '../../common/test-helpers/fleet-dashboard';
import { AttentionInput, buildAttention, forProjectScope, sortAttention } from './attention-rules';
import type { AttentionItem, JobLeftover } from './dashboard.types';

const NO_PAUSE = { runnerPaused: () => false, match: () => null };
const broken = dashCaps({ nax: { version: '0.82.0', protocols: ['native'] }, credentials: [{ providerId: 'deepseek', available: false, stored: null, ambient: false }] });

/** web job j1 RUNNING on an offline runner r2 (silent), ops QUEUED job j9 with no fitting runner, r3 newer nax. */
const input = (scope: AttentionInput['scope']): AttentionInput => ({
  scope,
  runners: [
    dashRunner({ id: 'r2', name: 'old-box', lastSeenAt: secAgo(500), capabilities: broken }),
    dashRunner({ id: 'r3', name: 'new-box', labels: ['linux'] }),
  ],
  heldByRunner: new Map([['r2', 1]]),
  activeJobs: scope.kind === 'global'
    ? [dashJob({ runnerId: 'r2', lastHeartbeatAt: secAgo(900) })]
    : [dashJob({ runnerId: 'r2', lastHeartbeatAt: secAgo(900) })].filter((j) => j.projectId === scope.projectId),
  pending: new Map(),
  dryRun: {
    queued: [dashJob({ id: 'j9', projectId: 'p2', projectSlug: 'ops', feature: 'secret-feature', state: 'QUEUED', runnerId: null, queuedAt: secAgo(300), selectorLabels: ['gpu'] })],
    loads: new Map([['r2', { active: 1, repoIds: new Set(['repo1']), projectIds: new Set<string>(), rawProjectIds: new Set<string>() }]]),
    pauses: NO_PAUSE,
    threadsEnabled: true,
  },
  secretStores: {
    health: [{ storeId: 'bao', reachable: true, locked: true, checkedAt: DASH_NOW, since: DASH_NOW }],
    bindings: [{ level: 'LOW', storeId: 'bao' }],
  },
  ciFailures: [],
  heartbeats: [],
  ciTimeouts: [],
  ignoredCancels: new Map(),
  releaseWatch: { unreleased: [], undeployed: [] },
  leftovers: [],
});

describe('buildAttention (S2b (c) §2)', () => {
  it('global scope: one runner item for the offline runner (no job_silent), the foreign queued job, full conditions', () => {
    const items = buildAttention(input({ kind: 'global' }), DASH_NOW, DASH_THRESHOLDS);
    expect(items.map((i) => i.key)).toEqual(['runner_unhealthy:r2', 'secret_store:bao', 'job_unplaceable:j9']);
    expect(items[0]).toMatchObject({ severity: 'error' });
    expect(items[0].conditions).toEqual([
      { type: 'offline', jobsHeld: 1 },
      { type: 'credential', providerId: 'deepseek', why: 'unavailable' },
      { type: 'stale_nax', version: '0.82.0', latest: '0.83.3' },
    ]);
  });

  it('lists a failed CI copy among the other items, in the scope that may see it', () => {
    const ciFailures = [{
      id: 't1', secretId: 's1', targetName: 'A', secretName: 'A', secretProjectId: 'p1', secretProjectSlug: 'web',
      globalSecret: false, repo: 'acme/app', repoProjectId: 'p1', repoProjectSlug: 'web',
      failure: 'token_invalid' as const, failingSince: DASH_NOW,
    }];
    const keys = (scope: AttentionInput['scope']) =>
      buildAttention({ ...input(scope), ciFailures }, DASH_NOW, DASH_THRESHOLDS).map((i) => i.key);

    expect(keys({ kind: 'global' })).toContain('ci_sync_failed:s1');
    expect(keys({ kind: 'project', projectId: 'p1' })).toContain('ci_sync_failed:s1');
    expect(keys({ kind: 'project', projectId: 'p2' })).not.toContain('ci_sync_failed:s1');
  });

  it('project scope: drops other projects\' queued jobs and collapses runner detail to configuration', () => {
    const items = buildAttention(input({ kind: 'project', projectId: 'p1' }), DASH_NOW, DASH_THRESHOLDS);
    expect(items.map((i) => i.key)).toEqual(['runner_unhealthy:r2']);
    expect(items[0].conditions).toEqual([{ type: 'offline', jobsHeld: 1 }, { type: 'configuration' }]);
    const json = JSON.stringify(items);
    for (const leak of ['secret-feature', 'j9', 'ops', 'deepseek', '0.82.0', '0.83.3', 'bao', 'secret_store']) expect(json).not.toContain(leak);
  });
});

describe('unresponsive in project scope (US-002)', () => {
  const ignored = new Map([['r3', { count: 2, oldest: secAgo(1200) }]]);
  const projectItems = () => buildAttention(
    { ...input({ kind: 'project', projectId: 'p1' }), ignoredCancels: ignored },
    DASH_NOW, DASH_THRESHOLDS,
  );

  it('AC-7: carries neither the type unresponsive nor ignoredCancels in any item', () => {
    const items = projectItems();
    const runner = items.find((i) => i.key === 'runner_unhealthy:r3');
    expect(runner?.conditions).toEqual([{ type: 'configuration' }]);
    const json = JSON.stringify(items);
    expect(json).not.toContain('unresponsive');
    expect(json).not.toContain('ignoredCancels');
  });

  it('AC-10: since is null for the online ignored-cancel runner and kept for the offline runner', () => {
    const items = projectItems();
    const online = items.find((i) => i.key === 'runner_unhealthy:r3');
    const offline = items.find((i) => i.key === 'runner_unhealthy:r2');
    expect(online?.conditions).toEqual([{ type: 'configuration' }]);
    expect(online?.since).toBeNull();
    expect(offline?.conditions).toEqual([{ type: 'offline', jobsHeld: 1 }, { type: 'configuration' }]);
    expect(offline?.since).toBe(secAgo(500).toISOString());
  });
});

describe('job_long (US-001)', () => {
  const longJob = dashJob({ command: 'REVIEW', runnerId: 'r3', startedAt: secAgo(3601), lastHeartbeatAt: null });

  it('AC-8: a project scope holds the job_long item of a job of that project', () => {
    const items = buildAttention(
      { ...input({ kind: 'project', projectId: 'p1' }), activeJobs: [longJob] },
      DASH_NOW, DASH_THRESHOLDS,
    );

    expect(items.find((i) => i.key === 'job_long:j1')).toMatchObject({
      kind: 'job_long', severity: 'warning', subjectType: 'job', runningSec: 3601, runnerName: 'new-box',
    });
  });

  it('the global scope holds it as well', () => {
    const items = buildAttention(
      { ...input({ kind: 'global' }), activeJobs: [longJob] },
      DASH_NOW, DASH_THRESHOLDS,
    );

    expect(items.map((i) => i.key)).toContain('job_long:j1');
  });
});

describe('job_leftover (US-010)', () => {
  const leftover: JobLeftover = {
    runnerId: 'r2', runnerName: 'old-box', jobId: 'j7', feature: 'add-auth', projectId: 'p1', projectSlug: 'web',
    processes: 2, programs: ['bun', 'node'], finishedAt: new Date(secAgo(600)),
  };

  it('AC-15: with leftovers empty, returns the previously supported items with unchanged order, keys and fields', () => {
    const items = buildAttention(input({ kind: 'global' }), DASH_NOW, DASH_THRESHOLDS);

    // Complete objects, so losing any optional field (conditions, verdict, reasons, store details) fails here too.
    expect(items).toEqual([
      {
        key: 'runner_unhealthy:r2',
        kind: 'runner_unhealthy',
        severity: 'error',
        subjectType: 'runner',
        subjectId: 'r2',
        subjectName: 'old-box',
        projectSlug: null,
        since: secAgo(500).toISOString(),
        conditions: [
          { type: 'offline', jobsHeld: 1 },
          { type: 'credential', providerId: 'deepseek', why: 'unavailable' },
          { type: 'stale_nax', version: '0.82.0', latest: '0.83.3' },
        ],
      },
      {
        key: 'secret_store:bao',
        kind: 'secret_store_unavailable',
        severity: 'error',
        subjectType: 'secret_store',
        subjectId: 'bao',
        subjectName: 'bao',
        projectSlug: null,
        since: DASH_NOW.toISOString(),
        storeId: 'bao',
        state: 'locked',
        levels: ['LOW'],
      },
      {
        key: 'job_unplaceable:j9',
        kind: 'job_unplaceable',
        severity: 'warning',
        subjectType: 'job',
        subjectId: 'j9',
        subjectName: 'secret-feature',
        projectSlug: 'ops',
        since: secAgo(300).toISOString(),
        verdict: 'no_fit',
        reasons: [
          { runnerName: 'new-box', reason: 'labels' },
          { runnerName: 'old-box', reason: 'offline' },
        ],
        reasonsTotal: 2,
      },
    ]);
  });

  it('adds one leftover item in both scopes, keeping the other items', () => {
    for (const scope of [{ kind: 'global' }, { kind: 'project', projectId: 'p1' }] as const) {
      const items = buildAttention({ ...input(scope), leftovers: [leftover] }, DASH_NOW, DASH_THRESHOLDS);
      expect(items.find((i) => i.key === 'job_leftover:r2:j7')).toMatchObject({
        kind: 'job_leftover', severity: 'warning', subjectType: 'job', subjectId: 'j7', subjectName: 'add-auth',
        projectSlug: 'web', since: leftover.finishedAt.toISOString(), runnerId: 'r2', runnerName: 'old-box',
        leftover: { processes: 2, programs: ['bun', 'node'] },
      });
    }
    expect(buildAttention({ ...input({ kind: 'global' }), leftovers: [leftover] }, DASH_NOW, DASH_THRESHOLDS).map((i) => i.key))
      .toContain('job_unplaceable:j9');
  });
});

describe('forProjectScope', () => {
  const runnerItem = (conditions: AttentionItem['conditions'], severity: AttentionItem['severity'] = 'error'): AttentionItem => ({
    key: 'runner_unhealthy:r1', kind: 'runner_unhealthy', severity, subjectType: 'runner', subjectId: 'r1', subjectName: 'wk-mac',
    projectSlug: null, since: null, conditions,
  });

  it('keeps an error only for an offline runner holding jobs', () => {
    expect(forProjectScope(runnerItem([{ type: 'credential', providerId: 'x', why: 'missing' }]))).toMatchObject({
      severity: 'warning', conditions: [{ type: 'configuration' }],
    });
    expect(forProjectScope(runnerItem([{ type: 'offline', jobsHeld: 1 }])).severity).toBe('error');
  });

  it('leaves job items untouched', () => {
    const job: AttentionItem = { ...runnerItem(undefined), key: 'job_silent:j1', kind: 'job_silent', subjectType: 'job' };
    expect(forProjectScope(job)).toBe(job);
  });

  it('#207: collapses an interaction condition to configuration, hiding plugin and code', () => {
    const item = forProjectScope(runnerItem([{ type: 'interaction', plugin: 'telegram', code: 'TELEGRAM_NOT_CONFIGURED', profile: 'fast' }]));
    expect(item.conditions).toEqual([{ type: 'configuration' }]);
    expect(item.severity).toBe('warning');
  });
});

describe('sortAttention', () => {
  it('orders errors first, then oldest since (unknown last), then key', () => {
    const item = (key: string, severity: AttentionItem['severity'], since: string | null): AttentionItem => ({
      key, kind: 'job_silent', severity, subjectType: 'job', subjectId: key, subjectName: key, projectSlug: 'web', since,
    });
    const sorted = sortAttention([
      item('w-new', 'warning', '2026-10-05T11:00:00.000Z'), item('e-null', 'error', null), item('e-old', 'error', '2026-10-05T10:00:00.000Z'),
      item('w-old-b', 'warning', '2026-10-05T09:00:00.000Z'), item('w-old-a', 'warning', '2026-10-05T09:00:00.000Z'),
    ]);
    expect(sorted.map((i) => i.key)).toEqual(['e-old', 'e-null', 'w-old-a', 'w-old-b', 'w-new']);
  });
});
