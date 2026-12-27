import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { assignFor } from '../../../test/helpers/assign';
import { git as sh, isolateGit } from '../../../test/helpers/git-fixture';
import { makeTempDirs } from '../../../test/helpers/tmp';
import { createGit } from '../git';
import type { SpawnNaxOptions } from '../nax-process';
import { gateStartedAt, hasGateStep, recordGateExit, startGateStep, type GateStepInput } from './gate-step';
import { writePhaseState } from './phase-state';

const tmp = makeTempDirs();
beforeAll(() => isolateGit());
afterAll(() => tmp.cleanup());

const CI = '.github/workflows/ci.yml';
const LEFT = 'chore: mission demo phase 3, left uncommitted by the agent';

async function put(repo: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(repo, path)), { recursive: true });
  await writeFile(join(repo, path), content);
}

async function world() {
  const base = await tmp.make('gate-step');
  const repoDir = join(base, 'repo');
  const jobDir = join(base, 'job');
  await mkdir(repoDir, { recursive: true });
  await mkdir(jobDir, { recursive: true });
  await sh(repoDir, 'init', '-q', '-b', 'mission/demo');
  await put(repoDir, CI, 'on: push\n');
  await sh(repoDir, 'add', '-A');
  await sh(repoDir, 'commit', '-q', '-m', 'seed');
  const startSha = await sh(repoDir, 'rev-parse', 'HEAD');
  await writePhaseState(jobDir, { startSha, defaultSha: startSha, mergeConflict: false, gitConfig: '' });
  const spawned: { argv: readonly string[]; options: SpawnNaxOptions; status: string }[] = [];
  const input: GateStepInput = {
    git: createGit(), repoDir, jobDir, naxCommand: ['nax'], env: { PATH: '/bin' }, nowMs: () => 5_000,
    assign: assignFor('PHASE', {
      gitIdentity: { name: 'phase-bot', email: 'phase-bot@koda.test' },
      phase: { branch: 'mission/demo', missionName: 'demo', number: 3, task: 't', model: 'p/m', timeoutSec: 900, protectedPaths: ['.github/workflows/**'] },
    }),
    spawn: (argv, options) => {
      const status = Bun.spawnSync(['git', 'status', '--porcelain'], { cwd: repoDir }).stdout.toString();
      spawned.push({ argv, options, status });
      return { pid: 4444, pgid: 4444 };
    },
  };
  return { repoDir, jobDir, startSha, spawned, input };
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
