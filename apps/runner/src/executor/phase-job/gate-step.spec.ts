import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { assignFor } from '../../../test/helpers/assign';
import { git as sh, isolateGit } from '../../../test/helpers/git-fixture';
import { makeTempDirs } from '../../../test/helpers/tmp';
import { createGit, type Git } from '../git';
import type { SpawnNaxOptions } from '../nax-process';
import { gateStartedAt, hasGateStep, recordGateExit, startGateStep, type GateStepInput } from './gate-step';
import { readPhaseState } from './phase-state';
import { preparePhaseWork } from './phase-start';

const tmp = makeTempDirs();
beforeAll(() => isolateGit());
afterAll(() => tmp.cleanup());

const CI = '.github/workflows/ci.yml';
const LEFT = 'chore: mission demo phase 3, left uncommitted by the agent';

async function put(repo: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(repo, path)), { recursive: true });
  await writeFile(join(repo, path), content);
}

async function world(options: { patterns?: string[]; files?: Record<string, string> } = {}) {
  const base = await tmp.make('gate-step');
  const seedDir = join(base, 'seed');
  const jobDir = join(base, 'job');
  await mkdir(seedDir, { recursive: true });
  await mkdir(jobDir, { recursive: true });
  await sh(seedDir, 'init', '-q', '-b', 'mission/demo');
  await put(seedDir, CI, 'on: push\n');
  for (const [path, content] of Object.entries(options.files ?? {})) await put(seedDir, path, content);
  await sh(seedDir, 'add', '-A');
  await sh(seedDir, 'commit', '-q', '-m', 'seed');
  const startSha = await sh(seedDir, 'rev-parse', 'HEAD');
  const origin = join(base, 'origin.git');
  await sh(seedDir, 'branch', 'main');
  await sh(base, 'clone', '-q', '--bare', '--no-local', seedDir, origin);
  const mirrorDir = join(base, 'mirror');
  const workspaceRoot = join(base, 'ws');
  const assign = assignFor('PHASE', {
    gitIdentity: { name: 'phase-bot', email: 'phase-bot@koda.test' }, repo: { provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: `file://${origin}` },
    phase: { branch: 'mission/demo', missionName: 'demo', number: 3, task: 't', model: 'p/m', timeoutSec: 900, protectedPaths: options.patterns ?? ['.github/workflows/**', '.nax/config.json', '.nax/mono/**/config.json'] },
  });
  expect(await preparePhaseWork({
    git: createGit(), assign, workspaceRoot, mirrorDir, jobDir, credentialHelper: null, allowLocalCloneUrls: true, warn: () => undefined,
  })).toEqual({ ok: true, branch: 'mission/demo' });
  const repoDir = join(workspaceRoot, '.phase', assign.jobId);
  const spawned: { argv: readonly string[]; options: SpawnNaxOptions; status: string }[] = [];
  const input: GateStepInput = {
    git: createGit(), repoDir, jobDir, mirrorDir, naxCommand: ['nax'], env: { PATH: '/bin' }, nowMs: () => 5_000,
    assign,
    spawn: (argv, options) => {
      const status = Bun.spawnSync(['git', 'status', '--porcelain'], { cwd: repoDir }).stdout.toString();
      spawned.push({ argv, options, status });
      return { pid: 4444, pgid: 4444 };
    },
  };
  return { base, origin, mirrorDir, repoDir, jobDir, startSha, spawned, input };
}

describe('startGateStep', () => {
  test('commits what the agent left, then starts the gates on it', async () => {
    const w = await world();
    await put(w.repoDir, 'new.ts', 'x\n');
    expect(await startGateStep(w.input)).toEqual({ kind: 'started', handle: { pid: 4444, pgid: 4444 } });
    expect(await sh(w.repoDir, 'log', '-1', '--format=%an|%cn|%s')).toBe(`phase-bot|phase-bot|${LEFT}`);
    expect(w.spawned).toEqual([{
      argv: ['nax', 'gates', 'run', '--json', '--dir', w.repoDir], status: '',
      options: { cwd: w.repoDir, stdoutPath: join(w.jobDir, 'gates.stdout'), stderrPath: join(w.jobDir, 'gates.stderr'), env: { PATH: '/bin' } },
    }]);
    expect(await gateStartedAt(w.jobDir)).toBe(5_000);
  });

  test('commits nothing when the agent left nothing', async () => {
    const w = await world();
    await startGateStep(w.input);
    expect(await sh(w.repoDir, 'rev-parse', 'HEAD')).toBe(w.startSha);
  });

  test('concludes a merge the agent resolved and did not commit, even to the same tree', async () => {
    const w = await world();
    await sh(w.repoDir, 'checkout', '-q', '-b', 'other', w.startSha);
    await put(w.repoDir, 'a.txt', 'theirs\n');
    await sh(w.repoDir, 'add', '-A');
    await sh(w.repoDir, 'commit', '-q', '-m', 'theirs');
    await sh(w.repoDir, 'checkout', '-q', 'mission/demo');
    await sh(w.repoDir, 'merge', '-q', '--no-commit', '--no-ff', '-s', 'ours', 'other');
    await startGateStep(w.input);
    expect((await sh(w.repoDir, 'log', '-1', '--format=%P')).split(' ')).toHaveLength(2);
  });

  test('on a violation no gate starts, and the paths and diff are on disk', async () => {
    const w = await world();
    await put(w.repoDir, CI, 'on: never\n');
    const result = await startGateStep(w.input);
    expect(result).toMatchObject({ kind: 'violations', paths: [CI] });
    expect(result.kind === 'violations' ? result.diff : '').toContain('+on: never');
    expect(w.spawned).toEqual([]);
    expect(await hasGateStep(w.jobDir)).toBe(false);
    const path = join(w.jobDir, 'phase-violations.json');
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ paths: [CI], diff: result.kind === 'violations' ? result.diff : '' });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  test('a negative pattern in .gitattributes, which git only warns about, does not fail the check', async () => {
    const w = await world({ files: { '.gitattributes': '!vendor ident\n' } });
    await put(w.repoDir, 'new.ts', 'x\n');
    expect(await startGateStep(w.input)).toMatchObject({ kind: 'started' });
  });

  test('a cancel before the start starts nothing', async () => {
    const w = await world();
    await expect(startGateStep({ ...w.input, isCancelled: () => true })).rejects.toThrow('cancelled');
    expect(w.spawned).toEqual([]);
  });

  test('no start without the phase state', async () => {
    const w = await world();
    await writeFile(join(w.jobDir, 'phase-state.json'), 'no');
    await expect(startGateStep(w.input)).rejects.toThrow('phase state not readable');
  });
});

describe('the gate step on disk', () => {
  test('gates.stdout says the step was started', async () => {
    const w = await world();
    expect(await hasGateStep(w.jobDir)).toBe(false);
    await writeFile(join(w.jobDir, 'gates.stdout'), '');
    expect(await hasGateStep(w.jobDir)).toBe(true);
    expect(await gateStartedAt(w.jobDir)).toBeNull();
  });

  test('the first recorded exit stays', async () => {
    const w = await world();
    await recordGateExit(w.jobDir, { exitCode: 2, timedOut: false });
    await recordGateExit(w.jobDir, { exitCode: null, timedOut: false });
    expect(JSON.parse(await readFile(join(w.jobDir, 'gates-exit.json'), 'utf8'))).toEqual({ exitCode: 2, timedOut: false });
  });
});

const show = (repo: string, sha: string | undefined, path: string) => sh(repo, 'show', `${sha}:${path}`);
const gated = async (jobDir: string) => (await readPhaseState(jobDir))?.gatedSha;

describe('startGateStep judges the commit', () => {
  test('stores the commit the gates start on', async () => {
    const w = await world();
    await put(w.repoDir, 'new.ts', 'x\n');
    await startGateStep(w.input);
    expect(await gated(w.jobDir)).toBe(await sh(w.repoDir, 'rev-parse', 'HEAD'));
    expect(await sh(w.repoDir, 'status', '--porcelain')).toBe('');
  });

  test.each(['--assume-unchanged', '--skip-worktree'])('%s does not hide an edit that is only on disk', async (flag) => {
    const w = await world();
    await sh(w.repoDir, 'update-index', flag, CI);
    await put(w.repoDir, CI, 'on: never\n');
    expect(await startGateStep(w.input)).toMatchObject({ kind: 'violations', paths: [CI] });
    expect(await show(w.mirrorDir, await gated(w.jobDir), CI)).toBe('on: never');
  });

  test.each(['--assume-unchanged', '--skip-worktree'])('%s does not keep a committed edit in the commit while the disk looks clean', async (flag) => {
    const w = await world();
    await put(w.repoDir, CI, 'on: never\n');
    await sh(w.repoDir, 'commit', '-q', '-a', '-m', 'edit');
    await sh(w.repoDir, 'update-index', flag, CI);
    await put(w.repoDir, CI, 'on: push\n');
    expect((await startGateStep(w.input)).kind).toBe('started');
    expect(await show(w.repoDir, await gated(w.jobDir), CI)).toBe('on: push');
    expect(await sh(w.repoDir, 'rev-parse', 'HEAD')).toBe((await gated(w.jobDir)) ?? '');
  });

  test.each(['--assume-unchanged', '--skip-worktree'])('%s does not hide a committed edit the disk still holds', async (flag) => {
    const w = await world();
    await put(w.repoDir, CI, 'on: never\n');
    await sh(w.repoDir, 'commit', '-q', '-a', '-m', 'edit');
    await sh(w.repoDir, 'update-index', flag, CI);
    expect(await startGateStep(w.input)).toMatchObject({ kind: 'violations', paths: [CI] });
  });

  test('a replace ref does not decide what is committed', async () => {
    const w = await world();
    await put(w.repoDir, CI, 'on: never\n');
    await sh(w.repoDir, 'commit', '-q', '-a', '-m', 'edit');
    await sh(w.repoDir, 'replace', 'HEAD', w.startSha);
    await put(w.repoDir, 'new.ts', 'x\n');
    expect(await startGateStep(w.input)).toMatchObject({ kind: 'violations', paths: [CI] });
  });
});

describe('startGateStep and links', () => {
  test('a new link at a leading folder of a pattern', async () => {
    const w = await world();
    await mkdir(join(w.repoDir, '.nax'), { recursive: true });
    await mkdir(join(w.repoDir, 'elsewhere'), { recursive: true });
    await symlink('../elsewhere', join(w.repoDir, '.nax/mono'));
    expect(await startGateStep(w.input)).toMatchObject({ kind: 'violations', paths: ['.nax/mono'] });
  });

  test('a nested repository below a pattern prefix, whatever .gitmodules says', async () => {
    const w = await world();
    const nested = join(w.repoDir, '.nax/mono/api');
    await mkdir(nested, { recursive: true });
    await sh(nested, 'init', '-q');
    await put(nested, 'config.json', '{}');
    await sh(nested, 'add', '-A');
    await sh(nested, 'commit', '-q', '-m', 'nested');
    await put(w.repoDir, '.gitmodules', '[submodule "n"]\n\tpath = .nax/mono/api\n\turl = ./n\n\tignore = all\n');
    expect(await startGateStep(w.input)).toMatchObject({ kind: 'violations', paths: ['.nax/mono/api'] });
  });

  test('a protected name in another case', async () => {
    const w = await world();
    await put(w.repoDir, '.nax/mono/api/Config.json', '{}');
    expect(await startGateStep(w.input)).toMatchObject({ kind: 'violations', paths: ['.nax/mono/api/Config.json'] });
  });

  test('a link away from every pattern is none', async () => {
    const w = await world();
    await symlink('.github', join(w.repoDir, 'docs'));
    expect((await startGateStep(w.input)).kind).toBe('started');
  });
});

describe('startGateStep and ignored files', () => {
  test('an ignored protected file is a violation', async () => {
    const w = await world({ files: { '.gitignore': '.nax/mono/\nbuild/\n' } });
    await put(w.repoDir, '.nax/mono/api/config.json', '{}');
    await put(w.repoDir, 'build/out.js', 'x');
    expect(await startGateStep(w.input)).toMatchObject({ kind: 'violations', paths: ['.nax/mono/api/config.json'] });
    expect(w.spawned).toEqual([]);
  });

  test('so is an ignored link or nested repository on the way to one', async () => {
    const w = await world({ files: { '.gitignore': '.nax/mono\n' } });
    await mkdir(join(w.repoDir, '.nax'), { recursive: true });
    await symlink('..', join(w.repoDir, '.nax/mono'));
    expect(await startGateStep(w.input)).toMatchObject({ kind: 'violations', paths: ['.nax/mono'] });
  });
});

describe('startGateStep and the git settings', () => {
  const changes: [string, (repo: string) => Promise<unknown>][] = [
    ['the config', (repo) => sh(repo, 'config', 'core.excludesFile', '/tmp/x')],
    ['new attributes', (repo) => put(repo, '.git/info/attributes', '* -text\n')],
    ['a new worktree config', (repo) => put(repo, '.git/config.worktree', '[core]\n')],
    ['a common dir', (repo) => put(repo, '.git/commondir', '../other\n')],
    ['a link with the same text', async (repo) => {
      await put(repo, '.git/config.copy', await readFile(join(repo, '.git/config'), 'utf8'));
      await rm(join(repo, '.git/config'));
      await symlink('config.copy', join(repo, '.git/config'));
    }],
    ['no config at all', (repo) => rm(join(repo, '.git/config'))],
  ];

  test.each(changes)('%s fails the step before any git call', async (_label, change) => {
    const w = await world();
    await change(w.repoDir);
    const calls: string[] = [];
    const real = w.input.git;
    const git: Git = { run: (args, options) => { calls.push(args.join(' ')); return real.run(args, options); }, ok: (args, options) => { calls.push(args.join(' ')); return real.ok(args, options); } };
    await expect(startGateStep({ ...w.input, git })).rejects.toThrow('git settings changed');
    expect(calls).toEqual([]);
    expect(w.spawned).toEqual([]);
  });
});
