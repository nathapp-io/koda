jest.mock('chalk', () => ({
  cyan: { bold: (s: string) => s }, gray: (s: string) => s, green: (s: string) => s, red: (s: string) => s, yellow: (s: string) => s,
}));
const mockStore = { get: jest.fn(() => ''), set: jest.fn() };
jest.mock('conf', () => jest.fn(() => mockStore));
jest.mock('../generated', () => ({
  fleetDashboardControllerGet: jest.fn(),
  projectFleetDashboardControllerGet: jest.fn(),
}));
jest.mock('../config', () => ({ resolveContext: jest.fn() }));

import { Command } from 'commander';
import { fleetCommand } from './fleet';
import { describeAttention, secText } from './fleet-status';
import { fleetDashboardControllerGet, projectFleetDashboardControllerGet, type AttentionItemDto } from '../generated';
import { resolveContext } from '../config';

const CTX = { apiKey: 'jwt', apiUrl: 'https://koda.example.com', projectSlug: 'web' };
const ok = (data: unknown) => ({ ret: 0, data });
const item = (over: Partial<AttentionItemDto>): AttentionItemDto => ({
  key: 'job_silent:j1', kind: 'job_silent', severity: 'error', subjectType: 'job', subjectId: 'j1', subjectName: 'add-auth',
  projectSlug: 'web', since: new Date(Date.now() - 200_000).toISOString(), ...over,
} as AttentionItemDto);
const snapshot = (attention: AttentionItemDto[] = []) => ({
  generatedAt: new Date().toISOString(),
  counts: { runnersOnline: 2, runnersTotal: 3, queued: 1, running: 2, attention: attention.length },
  runners: [], activeJobs: [], activeTruncated: false, recentJobs: [], recentTruncated: false, attention,
});

describe('koda fleet status', () => {
  let program: Command;
  let exitSpy: jest.SpyInstance;
  let logSpy: jest.SpyInstance;
  const out = () => logSpy.mock.calls.flat().join('\n');
  const run = (...args: string[]) => program.parseAsync(['node', 'koda', 'fleet', 'status', ...args]);

  beforeEach(() => {
    program = new Command();
    program.exitOverride();
    program.configureOutput({ writeErr: () => {}, writeOut: () => {} });
    fleetCommand(program);
    (resolveContext as jest.Mock).mockResolvedValue(CTX);
    exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {}) as never);
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.clearAllMocks());

  it('uses the project route by default and prints the counts and All clear', async () => {
    (projectFleetDashboardControllerGet as jest.Mock).mockResolvedValue(ok(snapshot()));
    await run();
    expect(projectFleetDashboardControllerGet).toHaveBeenCalledWith({ path: { slug: 'web' } });
    expect(out()).toContain('runners 2/3 online · queued 1 · running 2 · attention 0');
    expect(out()).toContain('All clear');
    expect(exitSpy).toHaveBeenLastCalledWith(0);
  });

  it('words a failed CI copy from its count, repos and failure', async () => {
    const attention = [item({
      key: 'ci_sync_failed:s1', kind: 'ci_sync_failed', subjectType: 'secret', subjectId: 's1', subjectName: 'DEPLOY_VALUE',
      failure: 'permission_missing', failedTargets: 4, repos: ['acme/a', 'acme/b', 'acme/c'],
    })];
    (projectFleetDashboardControllerGet as jest.Mock).mockResolvedValue(ok(snapshot(attention)));
    await run();
    expect(out()).toContain('CI sync failed for 4 copies (koda may not write there): acme/a, acme/b, acme/c');
  });

  it('uses the admin route with --all-projects and lists attention items', async () => {
    (fleetDashboardControllerGet as jest.Mock).mockResolvedValue(ok(snapshot([item({ stage: 'running', silentSec: 200, runnerName: 'wk-mac' })])));
    await run('--all-projects');
    expect(fleetDashboardControllerGet).toHaveBeenCalled();
    expect(projectFleetDashboardControllerGet).not.toHaveBeenCalled();
    expect(out()).toContain('No heartbeat for 3m 20s on wk-mac');
    expect(out()).toContain('add-auth');
  });

  it('refuses --all-projects with --project before calling the API', async () => {
    await run('--all-projects', '--project', 'web');
    expect(fleetDashboardControllerGet).not.toHaveBeenCalled();
    expect(projectFleetDashboardControllerGet).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(3);
  });

  it('prints the admin-token hint and exits 2 when --all-projects is refused', async () => {
    (fleetDashboardControllerGet as jest.Mock).mockRejectedValue({ statusCode: 403, message: 'Forbidden' });
    await run('--all-projects');
    expect(exitSpy).toHaveBeenCalledWith(2);
    expect((console.error as jest.Mock).mock.calls.flat().join('\n')).toContain('global-admin');
  });

  it('prints the DTO unchanged with --json, including leftover fields', async () => {
    const attention = [item({
      kind: 'job_leftover', subjectType: 'job', leftover: { processes: 2, programs: ['node', 'vite'] }, runnerName: 'build-1',
    })];
    const dashboard = snapshot(attention);
    (projectFleetDashboardControllerGet as jest.Mock).mockResolvedValue(ok(dashboard));
    await run('--json');
    expect(out()).toBe(JSON.stringify(dashboard, null, 2));
    expect(JSON.parse(out()).attention[0]).toMatchObject({
      kind: 'job_leftover', leftover: { processes: 2, programs: ['node', 'vite'] },
    });
  });

  it('escapes control characters in names coming from the API', async () => {
    (projectFleetDashboardControllerGet as jest.Mock).mockResolvedValue(ok(snapshot([item({ subjectName: 'evil\u001b[2J', stage: 'running', silentSec: 5, runnerName: 'r\u0007' })])));
    await run();
    expect(out()).not.toContain('\u001b');
    expect(out()).not.toContain('\u0007');
    expect(out()).toContain('evil\\x1b[2J');
  });
});

describe('describeAttention on CI copies', () => {
  const failedCopy = (over: Partial<AttentionItemDto>) => item({
    kind: 'ci_sync_failed', subjectType: 'secret', failedTargets: 1, repos: ['acme/a'], ...over,
  });

  it.each([
    ['store_unavailable', 'the secret store could not be reached'],
    ['provider_unreachable', 'the forge could not be reached'],
    ['provider_error', 'the forge answered with an error'],
    ['permission_missing', 'koda may not write there'],
    ['token_missing', 'there is no CI sync token'],
    ['token_invalid', "koda's access was refused"],
    ['destination_missing', 'the destination does not exist'],
    ['already_exists', 'a value koda did not write is there'],
    ['value_not_maskable', 'GitLab cannot mask the value'],
    ['value_too_long', 'the value is too long'],
    ['value_refused', 'GitLab did not accept the variable'],
    ['name_reserved', 'the name can change how CI jobs run'],
    ['project_deleted', 'the project of the repository was deleted'],
    ['hiding_unsupported', 'GitLab cannot hide variables'],
    ['token_scope_missing', 'the CI sync token does not have the api scope'],
    ['something_new', 'the reason is not known'],
    [undefined, 'the reason is not known'],
  ])('words %s', (failure, words) => {
    expect(describeAttention(failedCopy({ failure: failure as AttentionItemDto['failure'] }))).toBe(`CI sync failed for 1 copy (${words}): acme/a`);
  });

  it('says of a left-over copy that its secret was deleted', () => {
    expect(describeAttention(failedCopy({ subjectType: 'ci_target', failure: 'destination_missing' })))
      .toBe('CI sync failed for 1 copy left over from a deleted secret (the destination does not exist): acme/a');
  });
});

describe('describeAttention', () => {
  it.each([
    [{ state: 'timed_out', jobs: ['test', 'build'], blockedBy: null }, 'CI hit its time limit: test, build'],
    [{ state: 'timed_out', jobs: ['test'], blockedBy: 'failure' }, 'CI hit its time limit: test; not rerun, another job failed'],
    [{ state: 'timed_out', jobs: ['test'], blockedBy: 'cancelled' }, 'CI hit its time limit: test; not rerun, a person cancelled the run'],
    [{ state: 'rerunning', jobs: ['test'], blockedBy: null }, 'CI is running again after a time limit: test'],
    [{ state: 'failed_again', jobs: ['test'], blockedBy: null }, 'CI failed again after a rerun: test'],
  ] as const)('words a timed-out CI run %#', (ciRun, expected) => {
    const value = { ...ciRun, repo: 'acme/web', prNumber: 12, url: 'https://github.com/acme/web/pull/12' };
    expect(describeAttention(item({ kind: 'ci_timed_out', subjectType: 'ci_run', ciRun: value } as unknown as Partial<AttentionItemDto>)))
      .toBe(expected);
  });

  it('words plural leftover processes with their runner and programs', () => {
    expect(describeAttention(item({
      kind: 'job_leftover', subjectType: 'job', leftover: { processes: 2, programs: ['node', 'vite'] }, runnerName: 'build-1',
    }))).toBe('2 processes left running on build-1: node, vite');
  });

  it('words one leftover process in the singular', () => {
    expect(describeAttention(item({
      kind: 'job_leftover', subjectType: 'job', leftover: { processes: 1, programs: ['node'] }, runnerName: 'build-1',
    }))).toBe('1 process left running on build-1: node');
  });

  it('uses the fallback when leftover details are missing', () => {
    expect(describeAttention(item({ kind: 'job_leftover', subjectType: 'job' })))
      .toBe('Processes left running');
  });

  it('words a long-running job using secText and its runner', () => {
    expect(describeAttention(item({ kind: 'job_long', runningSec: 3900, runnerName: 'runner-1' })))
      .toBe('Running for 1h 5m on runner-1');
  });

  it('words a connected runner that ignores cancels', () => {
    expect(describeAttention(item({
      kind: 'runner_unhealthy', subjectType: 'runner', conditions: [{ type: 'unresponsive', ignoredCancels: 2 }],
    }))).toBe('connected, but 2 job(s) ignore their cancel');
  });

  it('words unreleased work with its commit count and release tag', () => {
    expect(describeAttention(item({
      kind: 'work_unreleased', subjectType: 'repo', release: { tag: 'v1.2.3', commits: 7, url: 'https://example.test/compare' },
    }))).toBe('7 commits not included in release v1.2.3');
  });

  it('words a behind environment with its version and latest release tag', () => {
    expect(describeAttention(item({
      kind: 'release_undeployed', subjectType: 'environment',
      environment: { state: 'behind', version: 'v1.2.3', tag: 'v1.3.0' },
    }))).toBe('Environment is running v1.2.3; latest release is v1.3.0');
  });

  it('says when an unread environment version could not be read', () => {
    expect(describeAttention(item({
      kind: 'release_undeployed', subjectType: 'environment',
      environment: { state: 'unread', version: null, tag: 'v1.3.0' },
    }))).toBe('Could not read the environment version');
  });

  it('words a late heartbeat and its last ping age', () => {
    const now = new Date('2027-03-02T12:00:00.000Z');
    const heartbeat = item({ kind: 'heartbeat_late', subjectType: 'heartbeat', heartbeat: 'late', lastPingAt: '2027-03-01T05:00:00.000Z' } as Partial<AttentionItemDto>);
    expect(describeAttention(heartbeat, now)).toBe('Heartbeat is late, last ping 1d ago');
  });

  it('words a late heartbeat that has never pinged', () => {
    const heartbeat = item({ kind: 'heartbeat_late', subjectType: 'heartbeat', heartbeat: 'late', lastPingAt: null } as Partial<AttentionItemDto>);
    expect(describeAttention(heartbeat, new Date('2027-03-02T12:00:00.000Z'))).toBe('Heartbeat is late, never pinged');
  });

  it('words a failed heartbeat', () => {
    const heartbeat = item({ kind: 'heartbeat_late', subjectType: 'heartbeat', heartbeat: 'failed' } as Partial<AttentionItemDto>);
    expect(describeAttention(heartbeat)).toBe('Heartbeat reported a failure');
  });

  it.each([
    [item({ stage: 'starting', silentSec: 360, runnerName: 'wk-mac' }), 'Assigned to wk-mac 6m 0s ago, not started'],
    [item({ kind: 'job_waiting_approval', pending: 2, oldestSec: 190 }), '2 approval(s) pending, oldest 3m 10s'],
    [item({ kind: 'job_unplaceable', verdict: 'no_fit', reasons: [{ runnerName: 'a', reason: 'offline' }], reasonsTotal: 3 }), 'No runner fits: a offline (+2 more)'],
    [item({ kind: 'job_unplaceable', verdict: 'never', reasons: [{ runnerName: 'a', reason: 'disabled' }], reasonsTotal: 1 }), 'No runner can ever run this: a disabled'],
    [item({ kind: 'job_unplaceable', verdict: 'budget_paused' }), 'Budget paused; this job will be cancelled'],
    [item({ kind: 'job_unplaceable', verdict: 'runners_paused' }), 'Every runner is budget-paused'],
    [item({ kind: 'job_unplaceable', verdict: 'waiting_capacity' }), 'Waiting for a free runner'],
    [item({ kind: 'job_unplaceable', verdict: 'no_runners' }), 'No runner can take this job'],
    [item({ kind: 'job_unplaceable', verdict: 'fits_not_placed' }), 'A runner fits but the job has not been placed'],
    [item({ kind: 'runner_unhealthy', subjectType: 'runner', conditions: [
      { type: 'offline', jobsHeld: 1 }, { type: 'credential', providerId: 'deepseek', why: 'unavailable' }, { type: 'stale_nax', version: '0.82.0', latest: '0.83.0' },
    ] }), 'offline, holding 1 job(s); credential deepseek unavailable; nax 0.82.0 behind 0.83.0'],
    [item({ kind: 'runner_unhealthy', subjectType: 'runner', conditions: [{ type: 'offline', jobsHeld: 0 }, { type: 'configuration' }] }), 'offline; configuration problem'],
    [item({ kind: 'runner_unhealthy', subjectType: 'runner', conditions: [
      { type: 'interaction', plugin: 'telegram', code: 'TELEGRAM_NOT_CONFIGURED' }, { type: 'interaction', code: 'WEBHOOK_URL_MISSING', profile: 'fast' },
    ] }), 'interaction telegram TELEGRAM_NOT_CONFIGURED (base config); interaction ? WEBHOOK_URL_MISSING (profile fast)'],
  ])('words %#', (a, text) => {
    expect(describeAttention(a)).toBe(text);
  });

  it('formats durations', () => {
    expect([secText(42), secText(190), secText(7260), secText(undefined)]).toEqual(['42s', '3m 10s', '2h 1m', '0s']);
  });
});
