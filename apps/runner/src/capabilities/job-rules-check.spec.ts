import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, rm, symlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { makeTempDirs } from '../../test/helpers/tmp';
import { FakeNaxCli, TIMED_OUT, json, naxError } from '../../test/helpers/fake-nax-cli';
import type { JobRow } from '../journal/types';
import type { NaxResult } from '../nax/nax-cli';
import { NaxJobRulesCheck, RetryingJobRulesCheck } from './job-rules-check';
import { writeGuardOf } from './write-overlap';

const job = { jobId: 'cjob1', assign: { profiles: ['fast', 'team'] } } as unknown as JobRow;
const CHAIN = 'fast,team,koda-job-cjob1';
const report = (sandbox: unknown): NaxResult => json({ config: { execution: { sandbox } } });
const ON = { enabled: true, filesystem: { denyRead: ['own', '/a', '/b'] } };
const required = { denyRead: ['/a', '/b'], sandbox: true, guard: { protectedPaths: ['/a', '/b'], workspaceRoot: '/ws' } };
const NOT_APPLIED = { ok: false, reason: 'sandbox rules not applied' } as const;

const check = (result: NaxResult) => {
  const nax = new FakeNaxCli({ config: { [CHAIN]: result } });
  return { nax, rules: new NaxJobRulesCheck({ nax, timeoutMs: 1234 }) };
};

describe('NaxJobRulesCheck', () => {
  test('resolves the whole chain in the clone, the job profile last, within the job check\'s time limit', async () => {
    const w = check(report(ON));
    expect(await w.rules.check(job, '/clone', required)).toEqual({ ok: true });
    expect(w.nax.calls).toEqual([{ args: ['config', '-d', '/clone', '--profile', CHAIN, '--json'], cwd: '/clone', timeoutMs: 1234 }]);
  });

  test.each([
    ['a private path is missing', report({ enabled: true, filesystem: { denyRead: ['/a'] } })],
    ['the list is empty', report({ enabled: true })],
    ['the sandbox is off', report({ ...ON, enabled: false })],
    ['nothing says the sandbox is on', report({ filesystem: ON.filesystem })],
    ['the list cannot be read', report({ enabled: true, filesystem: { denyRead: ['/a', '/b', '***'] } })],
    ['nax answers an error', naxError('PROFILE_NOT_FOUND')],
    ['nax answers nothing', { code: 0, stdout: '', stderr: '', timedOut: false }],
  ] as const)('is not applied when %s', async (_name, result) => {
    expect(await check(result).rules.check(job, '/clone', required)).toEqual(NOT_APPLIED);
  });

  test('a job that does not force the sandbox needs the paths alone', async () => {
    const w = check(report({ ...ON, enabled: false }));
    expect(await w.rules.check(job, '/clone', { ...required, sandbox: false })).toEqual({ ok: true });
  });

  test('a call that ran out of time says so', async () => {
    expect(await check(TIMED_OUT).rules.check(job, '/clone', required)).toEqual({ ...NOT_APPLIED, timedOut: true });
  });
});

describe('RetryingJobRulesCheck', () => {
  const retrying = (answers: readonly NaxResult[], cancelled = () => false) => {
    const slept: number[] = [];
    let call = 0;
    const nax = new FakeNaxCli();
    nax.run = async () => answers[Math.min(call++, answers.length - 1)] as NaxResult;
    const rules = new RetryingJobRulesCheck({
      inner: new NaxJobRulesCheck({ nax }), retries: 2, backoffMs: 10, sleep: async (ms) => { slept.push(ms); },
    });
    return { slept, ask: () => rules.check(job, '/clone', required, { isCancelled: cancelled }), calls: () => call };
  };

  test('asks again while nax runs out of time', async () => {
    const w = retrying([TIMED_OUT, TIMED_OUT, report(ON)]);
    expect(await w.ask()).toEqual({ ok: true });
    expect(w.slept).toEqual([10, 20]);
  });

  test('gives up after the retries, and does not retry a verdict or a cancelled job', async () => {
    const timedOut = retrying([TIMED_OUT]);
    expect((await timedOut.ask()).ok).toBe(false);
    expect(timedOut.calls()).toBe(3);
    const verdict = retrying([naxError('CONFIG_PARSE_ERROR')]);
    await verdict.ask();
    expect(verdict.calls()).toBe(1);
    const cancelled = retrying([TIMED_OUT], () => true);
    await cancelled.ask();
    expect(cancelled.calls()).toBe(1);
  });
});

describe('NaxJobRulesCheck with masks', () => {
  const masks = { hosts: ['api.example.com'] };
  const masked = (sandbox: Record<string, unknown>): NaxResult =>
    json({ requirements: { transport: 'native' }, config: { execution: { sandbox: { ...ON, ...sandbox } } } });
  const allowed = { network: { allowedDomains: ['registry.npmjs.org', 'api.example.com'] } };

  test('holds when the config has a credentials block and allows every host', async () => {
    expect(await check(masked({ ...allowed, credentials: '***' })).rules.check(job, '/clone', { ...required, masks })).toEqual({ ok: true });
  });

  test.each([
    ['there is no credentials block', masked(allowed)],
    ['a host is not allowed', masked({ network: { allowedDomains: ['registry.npmjs.org'] }, credentials: '***' })],
    ['there is no allow-list', masked({ credentials: '***' })],
  ])('is not applied when %s', async (_name, result) => {
    expect(await check(result).rules.check(job, '/clone', { ...required, masks })).toEqual(NOT_APPLIED);
  });
});

describe('the sandbox facts of a job', () => {
  const NOT_READABLE = { ok: false, reason: 'masked variables: nax config not readable' } as const;
  const report = json({ requirements: { transport: 'native' }, config: { execution: { sandbox: { network: { allowedDomains: ['a.example.com'] } } } } });

  test('are read from the same chain and within the same time limit', async () => {
    const w = check(report);
    expect(await w.rules.facts(job, '/clone')).toEqual({ ok: true, facts: { transport: 'native', allowedDomains: ['a.example.com'], hasOwnMasks: false } });
    expect(w.nax.calls).toEqual([{ args: ['config', '-d', '/clone', '--profile', CHAIN, '--json'], cwd: '/clone', timeoutMs: 1234 }]);
  });

  test.each([['nax answers an error', naxError('PROFILE_NOT_FOUND')], ['the answer is not the shape', json({ config: {} })]])('are not readable when %s', async (_name, result) => {
    expect(await check(result).rules.facts(job, '/clone')).toEqual(NOT_READABLE);
  });

  test('a call that ran out of time is asked again', async () => {
    let call = 0;
    const nax = new FakeNaxCli();
    nax.run = async () => (call++ === 0 ? TIMED_OUT : report);
    const rules = new RetryingJobRulesCheck({ inner: new NaxJobRulesCheck({ nax }), retries: 2, backoffMs: 1, sleep: async () => undefined });
    expect((await rules.facts(job, '/clone')).ok).toBe(true);
    expect(call).toBe(2);
  });
});

describe('NaxJobRulesCheck and what a job may write', () => {
  const tmp = makeTempDirs();
  afterAll(() => tmp.cleanup());
  const REFUSED = { ...NOT_APPLIED, setting: 'execution.sandbox.filesystem.allowWrite' } as const;

  /** A runner home with a private folder, a nax home, and a workspace with this job's clone and another one. */
  async function folders(layout: 'beside' | 'workspace in the home' = 'beside') {
    const base = await tmp.make('writes');
    const home = join(base, 'home');
    const ws = layout === 'beside' ? join(base, 'ws') : join(home, 'workspace');
    const repo = join(ws, 'acme', 'app');
    const other = join(ws, 'acme', 'other');
    const jobDir = join(ws, '.jobs', 'cjob1');
    const naxHome = join(base, 'naxhome');
    const secret = join(home, 'private');
    const outside = join(base, 'elsewhere');
    await Promise.all([join(secret, 'inner'), join(repo, 'build'), other, jobDir, naxHome, outside].map((dir) => mkdir(dir, { recursive: true })));
    const links = { link: secret, dangling: join(secret, 'not-yet'), 'to-other': other, 'to-nax': naxHome, 'to-outside': outside };
    await Promise.all(Object.entries(links).map(([name, target]) => symlink(target, join(repo, name))));
    await symlink(outside, join(other, 'out'));
    return { base, ws, repo, other, jobDir, home, secret, naxHome, outside };
  }
  type Folders = Awaited<ReturnType<typeof folders>>;

  const ask = async (w: Folders, allowWrite: unknown, privatePaths = [w.secret], denyRead = privatePaths) => {
    const rules = check(report({ enabled: true, filesystem: { denyRead, allowWrite } })).rules;
    const guard = writeGuardOf({ workspaceRoot: w.ws, naxHome: w.naxHome }, privatePaths);
    return rules.check(job, w.repo, { denyRead, sandbox: true, guard });
  };

  test.each([
    ['is the private path', (w: Folders) => w.secret],
    ['lies inside it', (w: Folders) => join(w.secret, 'inner')],
    ['lies inside it and does not exist yet', (w: Folders) => join(w.secret, 'new', 'file')],
    ['contains it', (w: Folders) => w.home],
    ['is the root', () => '/'],
    ['reaches it past a folder that is not there', (w: Folders) => `${w.base}/nothing/../home`],
    ['is a link to it', () => 'link'],
    ['goes through a link to it', () => 'link/inner'],
    ['is a link to something in it that is not there yet', () => 'dangling'],
    ['is the nax home', (w: Folders) => w.naxHome],
    ['lies in the nax home', (w: Folders) => join(w.naxHome, 'config.json')],
    ['is a link to the nax home', () => 'to-nax'],
    ['is the workspace', (w: Folders) => w.ws],
    ['contains the workspace', (w: Folders) => w.base],
    ['is another job\'s clone', (w: Folders) => w.other],
    ['lies in another job\'s clone', (w: Folders) => join(w.other, 'build')],
    ['is the owner folder that holds the clone', (w: Folders) => join(w.ws, 'acme')],
    ['is this job\'s own job folder', (w: Folders) => w.jobDir],
    ['is the folder of all job folders', (w: Folders) => join(w.ws, '.jobs')],
    ['is a link to another job\'s clone', () => 'to-other'],
    ['lies in another job\'s clone and leads out of the workspace', (w: Folders) => join(w.other, 'out')],
    ['leaves the repository by a relative path', () => '../cache'],
    ['is the folder above the repository', () => '..'],
    ['climbs out after going in', () => 'build/../../cache'],
    ['leaves the repository and comes back', () => '../app/build'],
  ])('refuses an entry that %s', async (_name, entry) => {
    const w = await folders();
    expect(await ask(w, ['build', entry(w)])).toEqual(REFUSED);
  });

  test('refuses the folder of all job folders under the place it is linked to', async () => {
    const w = await folders();
    const disk = join(w.base, 'disk');
    await mkdir(disk, { recursive: true });
    await rm(join(w.ws, '.jobs'), { recursive: true });
    await symlink(disk, join(w.ws, '.jobs'));
    expect(await ask(w, [disk])).toEqual(REFUSED);
  });

  test('reads ~ as the home folder', async () => {
    const w = await folders();
    const private_ = [join(homedir(), 'koda-absent-runner', 'identity.json')];
    expect(await ask(w, ['~/koda-absent-runner'], private_)).toEqual(REFUSED);
    expect(await ask(w, ['~'], private_)).toEqual(REFUSED);
    expect(await ask(w, ['~/.cache/koda-absent-tool'], private_)).toEqual({ ok: true });
  });

  test('sees one place under two spellings', async () => {
    const w = await folders();
    await symlink(w.base, join(w.repo, 'base'));
    expect(await ask(w, [w.secret], [join(w.repo, 'base', 'home', 'private')])).toEqual(REFUSED);
  });

  test('an empty list is allowed', async () => {
    expect(await ask(await folders(), [])).toEqual({ ok: true });
  });

  test.each([
    ['a folder in the repository', () => 'build'],
    ['a relative folder that is not there yet', () => './dist'],
    ['a folder of the nax settings of the repository', () => '.nax/x'],
    ['a path that climbs and stays inside', () => 'build/../dist'],
    ['the repository', () => '.'],
    ['the repository by its absolute path', (w: Folders) => w.repo],
    ['a cache folder that does not exist', (w: Folders) => join(w.base, 'cache')],
    ['an absolute path elsewhere', (w: Folders) => w.outside],
    ['a link in the repository that leads elsewhere', () => 'to-outside'],
    ['a neighbour whose name only starts alike', (w: Folders) => `${w.secret}-cache`],
    ['a neighbour of the workspace whose name only starts alike', (w: Folders) => `${w.ws}-cache`],
  ])('allows %s', async (_name, entry) => {
    const w = await folders();
    expect(await ask(w, [entry(w)])).toEqual({ ok: true });
  });

  test('allows the clone of a workspace inside the runner home, and nothing else of that home', async () => {
    const w = await folders('workspace in the home');
    expect(await ask(w, ['build', './dist', join(w.repo, 'build')])).toEqual({ ok: true });
    expect(await ask(w, [w.other])).toEqual(REFUSED);
    expect(await ask(w, [w.home])).toEqual(REFUSED);
  });

  test('a read deny of the repository may be written', async () => {
    const w = await folders();
    expect(await ask(w, ['build'], [w.secret], [w.secret, join(w.repo, 'build')])).toEqual({ ok: true });
  });

  test.each([['a hidden entry', ['***']], ['a value that is no list', '/tmp'], ['an entry that is no string', [1]]])('refuses %s', async (_name, allowWrite) => {
    expect(await ask(await folders(), allowWrite)).toEqual(REFUSED);
  });
});
