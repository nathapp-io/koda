import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Git, GitOptions, GitResult } from '../executor/git';
import { createMemoryLogger } from '../logger';
import { RepoMutex } from '../supervisor/repo-mutex';
import { makeTempDirs } from '../../test/helpers/tmp';
import { pruneAndGcClones, type PruneAndGcClonesInput } from './clone-gc';

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());

interface RecordedCall {
  readonly args: readonly string[];
  readonly cwd: string;
}

function fakeGit(options: { readonly gcFails?: ReadonlySet<string> } = {}): { git: Git; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const run = async (args: readonly string[], callOptions: GitOptions): Promise<GitResult> => {
    calls.push({ args: [...args], cwd: callOptions.cwd });
    if (args[0] === 'gc' && options.gcFails?.has(callOptions.cwd)) return { code: 128, stdout: '', stderr: 'fatal: gc failed' };
    return { code: 0, stdout: '', stderr: '' };
  };
  return { git: { run, ok: async (args, callOptions) => (await run(args, callOptions)).stdout }, calls };
}

async function workspaceWithClones(...clones: ReadonlyArray<readonly [string, string]>): Promise<{ workspaceRoot: string; dirs: string[] }> {
  const base = await tmp.make('clone-gc');
  const workspaceRoot = join(base, 'workspace');
  const dirs: string[] = [];
  for (const [owner, name] of clones) {
    const dir = join(workspaceRoot, owner, name);
    await mkdir(join(dir, '.git'), { recursive: true });
    dirs.push(dir);
  }
  return { workspaceRoot, dirs };
}

describe('pruneAndGcClones (US-008)', () => {
  test('runs git worktree prune on every clone a worktree was removed from', async () => {
    const { workspaceRoot } = await workspaceWithClones(['acme', 'app']);
    const clone = join(workspaceRoot, 'acme', 'app');
    const { git, calls } = fakeGit();

    await pruneAndGcClones({ git, workspaceRoot, mutex: new RepoMutex(), clones: [clone], jobHoldsRepo: () => false, log: createMemoryLogger() });

    expect(calls).toContainEqual({ args: ['worktree', 'prune'], cwd: clone });
  });

  test('#702 R-L5: git worktree prune skips a clone whose key is locked or held by a job, and runs under the key otherwise', async () => {
    const { workspaceRoot, dirs } = await workspaceWithClones(['acme', 'free'], ['acme', 'held'], ['acme', 'locked']);
    const mutex = new RepoMutex();
    await mutex.acquire('acme/locked');
    const { git, calls } = fakeGit();
    const lockedDuringPrune: boolean[] = [];
    const wrapped: Git = {
      ...git,
      run: async (args, options) => {
        if (args[0] === 'worktree') lockedDuringPrune.push(mutex.isLocked('acme/free'));
        return await git.run(args, options);
      },
    };

    await pruneAndGcClones({
      mutex, git: wrapped, workspaceRoot, clones: dirs,
      jobHoldsRepo: (key) => key === 'acme/held',
      log: createMemoryLogger(),
    });

    expect(calls.filter((call) => call.args[0] === 'worktree').map((call) => call.cwd)).toEqual([dirs[0]]);
    expect(lockedDuringPrune).toEqual([true]);
  });

  test('#702 R-M1: an aborted pass starts no further git worktree prune or gc', async () => {
    const { workspaceRoot, dirs } = await workspaceWithClones(['acme', 'aa'], ['acme', 'bb']);
    const { git, calls } = fakeGit();
    const abort = new AbortController();
    abort.abort();

    await pruneAndGcClones({ git, workspaceRoot, mutex: new RepoMutex(), clones: dirs, jobHoldsRepo: () => false, log: createMemoryLogger(), signal: abort.signal });

    expect(calls).toEqual([]);
  });

  test('AC-4: a failing git gc on one clone is logged as a warning and the next clone still runs', async () => {
    const { workspaceRoot, dirs } = await workspaceWithClones(['acme', 'aa'], ['acme', 'bb']);
    const { git, calls } = fakeGit({ gcFails: new Set([dirs[0]]) });
    const log = createMemoryLogger();

    await pruneAndGcClones({ git, workspaceRoot, mutex: new RepoMutex(), clones: [], jobHoldsRepo: () => false, log });

    const gcDirs = calls.filter((call) => call.args[0] === 'gc').map((call) => call.cwd);
    expect(gcDirs).toHaveLength(2);
    expect(gcDirs).toContain(dirs[0]);
    expect(gcDirs).toContain(dirs[1]);
    const warnings = log.lines.filter((line) => line.level === 'warn');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.fields).toMatchObject({ exitCode: 128 });
  });

  test('AC-3 helper: runs git gc --auto --quiet and skips a prelocked key and a job-held key without waiting', async () => {
    const { workspaceRoot, dirs } = await workspaceWithClones(['acme', 'free'], ['acme', 'held'], ['acme', 'locked']);
    const mutex = new RepoMutex();
    await mutex.acquire('acme/locked');
    const { git, calls } = fakeGit();

    await pruneAndGcClones({
      mutex, git, workspaceRoot, clones: [],
      jobHoldsRepo: (key) => key === 'acme/held',
      log: createMemoryLogger(),
    });

    expect(calls.filter((call) => call.args[0] === 'gc').map((call) => call.cwd)).toEqual([join(workspaceRoot, 'acme', 'free')]);
    expect(calls.some((call) => call.cwd === dirs[1] || call.cwd === dirs[2])).toBe(false);
  });

  test('rechecks jobHoldsRepo under the acquired key, so a job assigned while the pass walked keeps its clone', async () => {
    const { workspaceRoot, dirs } = await workspaceWithClones(['acme', 'app']);
    const { git, calls } = fakeGit();
    let reads = 0;
    const input: PruneAndGcClonesInput = {
      git, workspaceRoot, clones: [], log: createMemoryLogger(),
      mutex: { isLocked: () => false, acquire: async () => () => undefined },
      jobHoldsRepo: () => { reads += 1; return reads > 1; },
    };

    await pruneAndGcClones(input);

    expect(reads).toBe(2);
    expect(calls).toEqual([]);
    expect(dirs).toHaveLength(1);
  });

  test('a missing workspace root is not a failure', async () => {
    const base = await tmp.make('clone-gc-missing');
    const { git, calls } = fakeGit();
    await expect(pruneAndGcClones({
      git, workspaceRoot: join(base, 'nope'), mutex: new RepoMutex(), clones: [], jobHoldsRepo: () => false, log: createMemoryLogger(),
    })).resolves.toBeUndefined();
    expect(calls).toEqual([]);
  });

  test('ignores .jobs and directories that are not clones', async () => {
    const { workspaceRoot } = await workspaceWithClones(['acme', 'app']);
    await mkdir(join(workspaceRoot, '.jobs', 'j1'), { recursive: true });
    await mkdir(join(workspaceRoot, 'acme', 'notes'), { recursive: true });
    const { git, calls } = fakeGit();

    await pruneAndGcClones({ git, workspaceRoot, mutex: new RepoMutex(), clones: [], jobHoldsRepo: () => false, log: createMemoryLogger() });

    expect(calls.filter((call) => call.args[0] === 'gc').map((call) => call.cwd)).toEqual([join(workspaceRoot, 'acme', 'app')]);
  });
});
