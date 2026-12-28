import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmod, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { AssignPayload } from '@nathapp/fleet-protocol';
import type { CredentialProvider } from '../../src/credentials/broker';
import { PROVIDER_CRED_SOCKET_ENV } from '../../src/credentials/provider-cred';
import { createGit } from '../../src/executor/git';
import { HostExecutor } from '../../src/executor/host-executor';
import type { SpawnHandle } from '../../src/executor/job-executor';
import { jobProfilePath } from '../../src/executor/job-profile';
import type { SpawnNaxOptions } from '../../src/executor/nax-process';
import { PHASE_AGENT, writePhaseAgent } from '../../src/executor/phase-job/phase-agent';
import { readPhaseState, writePhaseState, type PhaseState } from '../../src/executor/phase-job/phase-state';
import { Journal } from '../../src/journal/journal';
import type { JobRow } from '../../src/journal/types';
import { createMemoryLogger } from '../../src/logger';
import { jobDirFor } from '../../src/paths/safe-segment';
import { git as sh, isolateGit, makeOrigin, pushCommit } from '../helpers/git-fixture';
import { NO_APPROVALS } from '../helpers/no-approvals';
import { makeTempDirs } from '../helpers/tmp';

const tmp = makeTempDirs();
beforeAll(() => isolateGit());
afterAll(() => tmp.cleanup());

const HANDLE: SpawnHandle = { pid: 4242, pgid: 4242 };
const BRANCH = 'mission/demo';
const PRIVATE_PATH = '/runner-home/identity.json';
const MERGE_FIRST = 'First merge `origin/main` into this branch and resolve the conflicts.';

async function world(options: { files?: Record<string, string>; conflict?: boolean; protectedPaths?: string[]; command?: (repoDir: string) => string; releaseFails?: boolean; live?: string[]; jobId?: string } = {}) {
  const base = await tmp.make('phase-ex');
  const origin = await makeOrigin(base, 'origin', {
    files: { 'README.md': 'x\n', 'shared.txt': 'seed\n', ...options.files },
    ...(options.conflict === true ? { branches: [{ name: BRANCH, files: { 'shared.txt': 'mission\n' } }] } : {}),
  });
  if (options.conflict === true) await pushCommit(base, origin.url, 'main', 'shared.txt', 'main\n');
  const workspaceRoot = join(base, 'ws');
  const naxHome = join(base, 'naxhome');
  const assign: AssignPayload = {
    jobId: 'cjob1', command: 'PHASE', repo: { provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: origin.url },
    ref: BRANCH, feature: 'demo', planFrom: null, profiles: [], maxCostUsd: '5', bashMode: 'raw', approvalTimeoutSec: 600,
    gitIdentity: { name: 'phase-bot', email: 'phase-bot@koda.test' },
    phase: { branch: BRANCH, missionName: 'demo', number: 1, task: 'Build the next step.', model: 'provider/model', timeoutSec: 900, protectedPaths: options.protectedPaths ?? [] },
  };
  const row: JobRow = Journal.open(':memory:').insertJob({ assign, leaseEpoch: 1, repoKey: 'acme/app', jobDir: jobDirFor(workspaceRoot, assign.jobId) }).row;
  const calls: { readonly argv: readonly string[]; readonly options: SpawnNaxOptions }[] = [];
  const asked: string[] = [];
  const sockets: string[] = [];
  const credentials: CredentialProvider = {
    acquire: async () => ({ ok: true, credentials: { helper: null, binDir: null } }),
    release: async () => undefined,
    serveProviderKeys: async () => { sockets.push('serve'); return '/k.sock'; },
    releaseProviderKeys: async () => {
      sockets.push('release');
      if (options.releaseFails === true) throw new Error('EACCES');
    },
    jobVariables: async (job) => { asked.push(job.jobId); return { ok: true, variables: { APP_SETTING: 'value' } }; },
  };
  const ex = new HostExecutor({ privatePaths: async () => [PRIVATE_PATH],
    config: { workspaceRoot, naxCommand: ['nax'], naxHome }, git: createGit(), log: createMemoryLogger(), nowMs: () => Date.now(), credentials,
    approvals: NO_APPROVALS, allowLocalCloneUrls: true, phaseMirrorRoot: join(base, 'mirrors'), liveJobIds: () => new Set(options.live ?? []),
    processInfo: { start: async () => null, command: async () => options.command?.(join(workspaceRoot, '.phase', 'cjob1')) ?? null },
    spawnNax: (argv, spawnOptions) => { sockets.push('spawn'); calls.push({ argv, options: spawnOptions }); return HANDLE; },
  });
  const repoDir = join(workspaceRoot, '.phase', 'cjob1');
  const sharedDir = join(workspaceRoot, 'acme', 'app');
  return { base, origin, workspaceRoot, sharedDir, ex, row, repoDir, naxHome, calls, asked, sockets, taskPath: join(row.jobDir, 'agent-task.md') };
}
const put = async (path: string, content: string) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
};

describe('HostExecutor PHASE prepare', () => {
  test('checks out the mission branch and records the phase state at 0600', async () => {
    const w = await world();
    expect(await w.ex.prepare(w.row)).toEqual({ ok: true, branch: BRANCH });
    expect(await sh(w.repoDir, 'symbolic-ref', '--short', 'HEAD')).toBe(BRANCH);
    const head = await sh(w.repoDir, 'rev-parse', 'HEAD');
    expect(await readPhaseState(w.row.jobDir)).toEqual({
      startSha: head, defaultSha: head, mergeConflict: false, unchanged: {}, gitConfig: await readFile(join(w.repoDir, '.git', 'config'), 'utf8'),
      gitAttributes: null, gitWorktreeConfig: null,
    });
    expect((await stat(join(w.row.jobDir, 'phase-state.json'))).mode & 0o777).toBe(0o600);
  });

  test('the recorded git config is the one holding the job identity', async () => {
    const w = await world();
    await w.ex.prepare(w.row);
    expect((await readPhaseState(w.row.jobDir))?.gitConfig).toContain('name = phase-bot');
  });

  test('the job profile forces the sandbox, denies the private paths and loads nothing from .claude', async () => {
    const w = await world();
    await w.ex.prepare(w.row);
    const profile = JSON.parse(await readFile(jobProfilePath(w.naxHome, 'cjob1'), 'utf8')) as {
      resources?: unknown; execution: { sandbox: { enabled?: boolean; filesystem: { denyRead: string[] } } };
    };
    expect(profile.execution.sandbox.enabled).toBe(true);
    expect(profile.execution.sandbox.filesystem.denyRead).toContain(PRIVATE_PATH);
    expect(profile.resources).toEqual({ claudeCode: false });
  });
});

describe('HostExecutor PHASE spawn', () => {
  test('writes the agent file and the task, and starts the phase agent with the job variables', async () => {
    const w = await world();
    await w.ex.prepare(w.row);
    expect(await w.ex.spawn(w.row)).toEqual(HANDLE);
    expect(w.calls[0]?.argv).toEqual([
      'nax', 'agents', 'run', 'koda-job-phase', '--task-file', w.taskPath, '--json', '--profile', 'koda-job-cjob1',
      '--model', 'provider/model', '--timeout', '900',
    ]);
    expect(await readFile(w.taskPath, 'utf8')).toBe('Build the next step.');
    expect((await stat(w.taskPath)).mode & 0o777).toBe(0o600);
    expect(await readFile(join(w.naxHome, 'agents', 'koda-job-phase.md'), 'utf8')).toContain('tools: Read, Glob, Grep, Git, Write, Edit, Delete, Bash');
    expect(w.asked).toEqual(['cjob1']);
    expect(w.calls[0]?.options.env['APP_SETTING']).toBe('value');
    expect(w.calls[0]?.options.env['NAX_FORGE_TOKEN_FILE']).toBeUndefined();
    expect(w.calls[0]?.options.cwd).toBe(w.repoDir);
  });

  test('a merge that conflicted is the first thing the task asks for', async () => {
    const w = await world({ conflict: true });
    await w.ex.prepare(w.row);
    await w.ex.spawn(w.row);
    expect(await readFile(w.taskPath, 'utf8')).toBe(`${MERGE_FIRST}\n\nBuild the next step.`);
  });

  test('no start without the phase state', async () => {
    const w = await world();
    await w.ex.prepare(w.row);
    await writeFile(join(w.row.jobDir, 'phase-state.json'), 'not json');
    await expect(w.ex.spawn(w.row)).rejects.toThrow('phase state not readable');
    expect(w.calls).toEqual([]);
  });

  test('cleanup removes the task and keeps the agent file', async () => {
    const w = await world();
    await w.ex.prepare(w.row);
    await w.ex.spawn(w.row);
    await w.ex.cleanup(w.row);
    expect(await stat(w.taskPath).catch(() => null)).toBeNull();
    expect(await stat(join(w.naxHome, 'agents', 'koda-job-phase.md')).then(() => true)).toBe(true);
  });
});

describe('writePhaseAgent', () => {
  test('names the writing tools and no model, at 0600, replacing whatever was there', async () => {
    const home = await tmp.make('agent-home');
    const path = join(home, 'agents', 'koda-job-phase.md');
    await put(path, 'stale');
    await chmod(path, 0o644);
    await writePhaseAgent(home);
    const [, frontmatter] = (await readFile(path, 'utf8')).split('---\n');
    const data = Bun.YAML.parse(frontmatter ?? '') as Record<string, unknown>;
    expect(data).toEqual({ name: PHASE_AGENT, description: expect.any(String), tools: 'Read, Glob, Grep, Git, Write, Edit, Delete, Bash' });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  test('several starts at once leave one whole file and no leftovers', async () => {
    const home = await tmp.make('agent-many');
    await writePhaseAgent(home);
    const expected = await readFile(join(home, 'agents', 'koda-job-phase.md'), 'utf8');
    await Promise.all(Array.from({ length: 20 }, () => writePhaseAgent(home)));
    expect(await readdir(join(home, 'agents'))).toEqual(['koda-job-phase.md']);
    expect(await readFile(join(home, 'agents', 'koda-job-phase.md'), 'utf8')).toBe(expected);
  });
});

describe('phase state', () => {
  const STATE: PhaseState = { startSha: 'a'.repeat(40), defaultSha: 'b'.repeat(40), mergeConflict: true, gitConfig: '[core]\n\tbare = false\n', gitAttributes: null, gitWorktreeConfig: null };

  test('reads back what was written and replaces an older one', async () => {
    const dir = await tmp.make('state');
    await writePhaseState(dir, { ...STATE, mergeConflict: false });
    await writePhaseState(dir, STATE);
    expect(await readPhaseState(dir)).toEqual(STATE);
    expect(await readdir(dir)).toEqual(['phase-state.json']);
  });

  test.each([['nothing', null], ['not json', '{'], ['a wrong shape', '{"startSha":1}']])('%s reads as null', async (_label, content) => {
    const dir = await tmp.make('state-bad');
    if (content !== null) await writeFile(join(dir, 'phase-state.json'), content);
    expect(await readPhaseState(dir)).toBeNull();
  });
});

describe('HostExecutor PHASE gate step', () => {
  const gateArgs = (repoDir: string) => ['nax', 'gates', 'run', '--json', '--dir', repoDir];

  test('starts the gates without job variables and without the provider-key socket', async () => {
    const w = await world();
    await w.ex.prepare(w.row);
    const inherited = process.env[PROVIDER_CRED_SOCKET_ENV];
    process.env[PROVIDER_CRED_SOCKET_ENV] = '/inherited.sock';
    try {
      expect(await w.ex.spawnGateStep(w.row)).toEqual({ kind: 'started', handle: HANDLE });
    } finally {
      if (inherited === undefined) delete process.env[PROVIDER_CRED_SOCKET_ENV];
      else process.env[PROVIDER_CRED_SOCKET_ENV] = inherited;
    }
    expect(w.calls[0]?.argv).toEqual(gateArgs(w.repoDir));
    const env = w.calls[0]?.options.env ?? {};
    expect(env['NAX_GLOBAL_CONFIG_DIR']).toBe(w.naxHome);
    expect(env['APP_SETTING']).toBeUndefined();
    expect(env).not.toHaveProperty(PROVIDER_CRED_SOCKET_ENV);
    expect(w.asked).toEqual([]);
  });

  test('a protected path the agent changed starts no gates', async () => {
    const w = await world({ protectedPaths: ['shared.txt'] });
    await w.ex.prepare(w.row);
    await writeFile(join(w.repoDir, 'shared.txt'), 'agent\n');
    expect(await w.ex.spawnGateStep(w.row)).toMatchObject({ kind: 'violations', paths: ['shared.txt'] });
    expect(w.calls).toEqual([]);
  });

  test('a new attempt starts without the files of an earlier gate step', async () => {
    const w = await world();
    await w.ex.prepare(w.row);
    await writeFile(join(w.row.jobDir, 'gates.stdout'), '');
    await w.ex.recordGateExit(w.row, { exitCode: 0, timedOut: false });
    await w.ex.prepare(w.row);
    expect(await w.ex.hasGateStep(w.row)).toBe(false);
    expect((await readdir(w.row.jobDir)).filter((name) => name.startsWith('gates'))).toEqual([]);
  });

  test.each([
    ['its gate process', (repoDir: string) => `bun /x/bin/${gateArgs(repoDir).join(' ')}`, 'ours'],
    ['gates of another clone', () => 'bun /x/bin/nax gates run --json --dir /elsewhere', 'other'],
  ])('a restarted daemon sees %s', async (_label, command, identity) => {
    const w = await world({ command });
    expect(await w.ex.processIdentity({ ...w.row, pid: 4242 })).toBe(identity as 'ours' | 'other');
  });
});

describe('HostExecutor PHASE provider-key socket', () => {
  test('is closed before the gates start', async () => {
    const w = await world();
    await w.ex.prepare(w.row);
    await w.ex.spawnGateStep(w.row);
    expect(w.sockets).toEqual(['release', 'spawn']);
  });

  test('a socket that stays open starts no gates', async () => {
    const w = await world({ releaseFails: true });
    await w.ex.prepare(w.row);
    await expect(w.ex.spawnGateStep(w.row)).rejects.toThrow('provider socket: still open');
    expect(w.calls).toEqual([]);
  });

  test('a restart during the gates does not open it again', async () => {
    const w = await world();
    await w.ex.prepare(w.row);
    await w.ex.resumeCredentials(w.row);
    await writeFile(join(w.row.jobDir, 'gates.stdout'), '');
    await w.ex.resumeCredentials(w.row);
    expect(w.sockets).toEqual(['serve']);
  });
});

const there = (path: string) => stat(path).then(() => true, () => false);

describe('HostExecutor PHASE clone', () => {
  test('is its own repository: the assigned origin, no alternates, no file shared with the mirror', async () => {
    const w = await world();
    await w.ex.prepare(w.row);
    expect(await sh(w.repoDir, 'remote', 'get-url', 'origin')).toBe(w.origin.url);
    expect(await there(join(w.repoDir, '.git', 'objects', 'info', 'alternates'))).toBe(false);
    const files = (await readdir(join(w.repoDir, '.git', 'objects'), { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) expect((await stat(join(file.parentPath, file.name))).nlink).toBe(1);
  });

  test('the shared clone is never made or touched', async () => {
    const w = await world();
    await put(join(w.sharedDir, 'marker'), 'x');
    await w.ex.prepare(w.row);
    await w.ex.spawnGateStep(w.row);
    await w.ex.cleanup(w.row);
    expect(await readdir(w.sharedDir)).toEqual(['marker']);
  });

  test('is removed by cleanup, read-only folders and all, and links are not followed', async () => {
    const w = await world();
    await w.ex.prepare(w.row);
    await w.ex.spawnGateStep(w.row);
    const outside = join(w.base, 'outside');
    await put(join(outside, 'kept'), 'x');
    await chmod(outside, 0o500);
    await put(join(w.repoDir, 'cache', 'mod', 'f'), 'x');
    await symlink(outside, join(w.repoDir, 'cache', 'link'));
    await chmod(join(w.repoDir, 'cache', 'mod'), 0o500);
    await chmod(join(w.repoDir, 'cache'), 0o500);
    await w.ex.cleanup(w.row);
    expect(await there(w.repoDir)).toBe(false);
    expect((await stat(outside)).mode & 0o777).toBe(0o500);
    expect(await there(join(outside, 'kept'))).toBe(true);
    await chmod(outside, 0o700);
    // What the push needs is elsewhere.
    expect((await readPhaseState(w.row.jobDir))?.gatedSha).toBeDefined();
    expect(w.calls).toHaveLength(1);
  });

  test('cleanup ends what still works in it first', async () => {
    const w = await world();
    await w.ex.prepare(w.row);
    const left = Bun.spawn(['sleep', '30'], { cwd: w.repoDir, detached: true, stdio: ['ignore', 'ignore', 'ignore'] });
    try {
      await w.ex.cleanup(w.row);
      expect(await left.exited).not.toBe(0);
    } finally {
      left.kill('SIGKILL');
    }
    expect(await there(w.repoDir)).toBe(false);
  }, 30_000);

  test('a preparation removes the clones of jobs that are not live, and only real folders', async () => {
    const w = await world({ live: ['clive'] });
    const parent = join(w.workspaceRoot, '.phase');
    await put(join(parent, 'cdead', 'f'), 'x');
    await put(join(parent, 'clive', 'f'), 'x');
    await put(join(w.base, 'target', 'f'), 'x');
    await symlink(join(w.base, 'target'), join(parent, 'clink'));
    await w.ex.prepare(w.row);
    expect((await readdir(parent)).sort()).toEqual(['cjob1', 'clink', 'clive']);
    expect(await there(join(w.base, 'target', 'f'))).toBe(true);
  });

  test('a command an earlier phase planted in its clone cannot run in the next one', async () => {
    const w = await world();
    await w.ex.prepare(w.row);
    const proof = join(w.base, 'ran');
    await sh(w.repoDir, 'config', 'filter.x.smudge', `sh -c 'echo ran >> ${proof}; cat'`);
    await put(join(w.repoDir, '.git', 'info', 'attributes'), '* filter=x\n');
    await w.ex.cleanup(w.row);
    await w.ex.prepare(w.row);
    expect(await there(proof)).toBe(false);
    expect(await there(join(w.repoDir, '.git', 'info', 'attributes'))).toBe(false);
  });

  test('a filter planted in a submodule cannot run in the next job', async () => {
    const w = await world();
    const lib = join(w.base, 'lib');
    await mkdir(lib);
    await sh(lib, 'init', '-q');
    await put(join(lib, 'f'), 'f\n');
    await sh(lib, 'add', '-A');
    await sh(lib, 'commit', '-q', '-m', 'lib');
    const work = join(w.base, 'work');
    await sh(w.base, 'clone', '-q', w.origin.url, work);
    await sh(work, 'update-index', '--add', '--cacheinfo', `160000,${await sh(lib, 'rev-parse', 'HEAD')},vendor/n`);
    await sh(work, 'commit', '-q', '-m', 'link');
    await sh(work, 'push', '-q', 'origin', 'main');
    const proof = join(w.base, 'ran');
    expect((await w.ex.prepare(w.row)).ok).toBe(true);
    const nested = join(w.repoDir, 'vendor', 'n');
    await rm(nested, { recursive: true, force: true });
    await sh(w.base, 'clone', '-q', lib, nested);
    await put(join(nested, '.git', 'info', 'attributes'), '* filter=x\n');
    await sh(nested, 'config', 'filter.x.clean', `sh -c 'echo ran >> ${proof}; cat'`);
    await put(join(nested, 'f'), 'g\n');
    await w.ex.cleanup(w.row);
    expect((await w.ex.prepare(w.row)).ok).toBe(true);
    expect(await there(proof)).toBe(false);
  });

  test('a preparation that fails leaves a clone that cleanup removes', async () => {
    const w = await world({ protectedPaths: ['shared.txt'] });
    await sh(w.base, 'clone', '-q', w.origin.url, 'work');
    await rm(join(w.base, 'work', 'shared.txt'));
    await symlink('README.md', join(w.base, 'work', 'shared.txt'));
    await sh(join(w.base, 'work'), 'commit', '-q', '-a', '-m', 'link');
    await sh(join(w.base, 'work'), 'push', '-q', 'origin', 'main');
    expect(await w.ex.prepare(w.row)).toEqual({ ok: false, reason: 'protected path behind a link' });
    await w.ex.cleanup(w.row);
    expect(await there(w.repoDir)).toBe(false);
  });
});
