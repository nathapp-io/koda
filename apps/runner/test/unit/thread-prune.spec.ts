import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type { Git, GitOptions, GitResult } from '../../src/executor/git';
import { createGit } from '../../src/executor/git';
import { createMemoryLogger } from '../../src/logger';
import { RepoMutex } from '../../src/supervisor/repo-mutex';
import { threadDirFor, threadMetaPath, threadProjectWorktreeDir, threadRecordDir, threadWorktreeDir } from '../../src/thread/thread-paths';
import { pruneThreads, type PruneThreadsInput } from '../../src/thread/thread-prune';
import { pruneArchivedThreads, updateThreadWorktrees } from '../../src/thread/thread-worktree';
import * as threadWorktreePrune from '../../src/thread/thread-worktree-prune';
import * as cloneGc from '../../src/thread/clone-gc';
import { git, isolateGit, makeOrigin } from '../helpers/git-fixture';
import { makeTempDirs } from '../helpers/tmp';

beforeAll(() => isolateGit());
const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());

interface FakeGit {
  git: Git;
  calls: string[][];
  worktrees: Set<string>;
  /** What `worktree remove` answers: 0 withdraws the registration, anything else is git's refusal. */
  removeCode: number;
  /** A git that cannot run at all: `worktree list` rejects the way a missing binary or a timeout does. */
  listThrows: boolean;
}

/** A clone that lists the registrations a test planted and removes them on a zero verdict. */
function fakeGit(): FakeGit {
  const fake: FakeGit = {
    git: { run: async () => ({ code: 0, stdout: '', stderr: '' }), ok: async () => '' },
    calls: [], worktrees: new Set(), removeCode: 0, listThrows: false,
  };
  const run = async (args: readonly string[], _options: GitOptions): Promise<GitResult> => {
    fake.calls.push([...args]);
    if (args[0] === 'worktree' && args[1] === 'list') {
      if (fake.listThrows) throw new Error('spawn git ENOENT');
      return { code: 0, stdout: [...fake.worktrees].map((path) => `worktree ${path}\nHEAD abc\n`).join('\n'), stderr: '' };
    }
    if (args[0] === 'worktree' && args[1] === 'remove') {
      if (fake.removeCode !== 0) return { code: fake.removeCode, stdout: '', stderr: 'fatal: cannot remove' };
      fake.worktrees.delete(args.at(-1) ?? '');
      return { code: 0, stdout: '', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  fake.git = { run, ok: async (args, options) => (await run(args, options)).stdout };
  return fake;
}

/** A fixture home, a clone the thread metadata can name, and a seed for one archived thread directory. */
async function fixture() {
  const base = await tmp.make('prune');
  const homeDir = join(base, 'home');
  const repoDir = join(base, 'repo');
  await mkdir(join(repoDir, '.git'), { recursive: true });
  /** `meta` writes the `thread.json` that names the clone to withdraw a worktree registration from. */
  const seed = async (threadId: string, meta: boolean) => {
    const dir = threadDirFor(homeDir, threadId);
    await mkdir(dir, { recursive: true });
    await mkdir(threadRecordDir(homeDir, threadId), { recursive: true });
    if (meta) await writeFile(threadMetaPath(homeDir, threadId), JSON.stringify({ repoDir }));
    return { dir, worktree: threadWorktreeDir(homeDir, threadId) };
  };
  return { homeDir, workspaceRoot: join(base, 'workspace'), seed };
}

const removes = (fake: FakeGit): string[][] => fake.calls.filter((args) => args[0] === 'worktree' && args[1] === 'remove');

/** US-008: every required field of `pruneThreads` with neutral defaults, so each test states only what it drives. */
function pruneInput(over: Partial<PruneThreadsInput> & { readonly homeDir: string; readonly workspaceRoot: string }): PruneThreadsInput {
  return {
    log: createMemoryLogger(), archivedThreadIds: [], activeThreadIds: [],
    mutex: new RepoMutex(), doneWorktrees: [], currentActiveThreadIds: () => new Set<string>(),
    idleTtlMs: 14 * 86_400_000, jobHoldsRepo: () => false,
    ...over,
  };
}

describe('archived thread prune resilience (US-007)', () => {
  test('a refusal keeps the thread for the next pass and does not skip the ids after it', async () => {
    const f = await fixture();
    const one = await f.seed('t1', true);
    const two = await f.seed('t2', true);
    const fake = fakeGit();
    fake.worktrees.add(one.worktree);
    fake.worktrees.add(two.worktree);
    fake.removeCode = 128;

    await expect(pruneArchivedThreads({ git: fake.git, homeDir: f.homeDir, workspaceRoot: f.workspaceRoot, log: createMemoryLogger(), threadIds: ['t1', 't2'], activeThreadIds: [] }))
      .rejects.toThrow(/git worktree failed/);

    expect(removes(fake)).toHaveLength(2);   // t2 was attempted even though t1 failed
    expect(existsSync(one.dir)).toBe(true);  // git still claims the registration: the directory stays
    expect(existsSync(two.dir)).toBe(true);
  });

  test('a git that cannot run keeps the thread and still prunes the ids after it', async () => {
    const f = await fixture();
    const one = await f.seed('t1', true);
    const two = await f.seed('t2', false);
    const fake = fakeGit();
    fake.listThrows = true;

    await expect(pruneArchivedThreads({ git: fake.git, homeDir: f.homeDir, workspaceRoot: f.workspaceRoot, log: createMemoryLogger(), threadIds: ['t1', 't2'], activeThreadIds: [] }))
      .rejects.toThrow(/spawn git ENOENT/);

    expect(existsSync(one.dir)).toBe(true);
    expect(existsSync(two.dir)).toBe(false);
  });

  test('an unregistered thread loses its directory without a git removal', async () => {
    const f = await fixture();
    const one = await f.seed('t1', true);
    const fake = fakeGit();

    await pruneArchivedThreads({ git: fake.git, homeDir: f.homeDir, workspaceRoot: f.workspaceRoot, log: createMemoryLogger(), threadIds: ['t1'], activeThreadIds: [] });

    expect(removes(fake)).toEqual([]);
    expect(existsSync(one.dir)).toBe(false);
  });

  test('a registered worktree is withdrawn before its directory goes', async () => {
    const f = await fixture();
    const one = await f.seed('t1', true);
    const fake = fakeGit();
    fake.worktrees.add(one.worktree);

    await pruneArchivedThreads({ git: fake.git, homeDir: f.homeDir, workspaceRoot: f.workspaceRoot, log: createMemoryLogger(), threadIds: ['t1'], activeThreadIds: [] });

    expect(fake.worktrees.has(one.worktree)).toBe(false);
    expect(existsSync(one.dir)).toBe(false);
  });
});

describe('thread prune pass isolation (US-007)', () => {
  test('an unprunable thread does not starve the skill cache, and the pass still reports the failure', async () => {
    const f = await fixture();
    const one = await f.seed('t9', true);
    const snapshot = join(f.homeDir, 'skills', 's1', 'a'.repeat(40));
    await mkdir(snapshot, { recursive: true });
    const old = new Date(Date.now() - 31 * 86_400_000);
    await utimes(snapshot, old, old);
    const fake = fakeGit();
    fake.listThrows = true;

    await expect(pruneThreads(pruneInput({ git: fake.git, homeDir: f.homeDir, workspaceRoot: f.workspaceRoot, archivedThreadIds: ['t9'], now: () => new Date() })))
      .rejects.toThrow(/spawn git ENOENT/);

    expect(existsSync(one.dir)).toBe(true);
    expect(existsSync(snapshot)).toBe(false);
  });

  test('a clean pass removes the archived thread and the stale skill snapshot', async () => {
    const f = await fixture();
    const one = await f.seed('t9', false);
    const snapshot = join(f.homeDir, 'skills', 's1', 'a'.repeat(40));
    await mkdir(snapshot, { recursive: true });
    const old = new Date(Date.now() - 31 * 86_400_000);
    await utimes(snapshot, old, old);

    await pruneThreads(pruneInput({ homeDir: f.homeDir, workspaceRoot: f.workspaceRoot, archivedThreadIds: ['t9'], now: () => new Date() }));

    expect(existsSync(one.dir)).toBe(false);
    expect(existsSync(snapshot)).toBe(false);
  });

  test('#702 R-M1: a pass whose signal is already aborted removes nothing', async () => {
    const f = await fixture();
    const one = await f.seed('t9', false);
    const snapshot = join(f.homeDir, 'skills', 's1', 'a'.repeat(40));
    await mkdir(snapshot, { recursive: true });
    const old = new Date(Date.now() - 31 * 86_400_000);
    await utimes(snapshot, old, old);
    const abort = new AbortController();
    abort.abort();

    await expect(pruneThreads({ ...pruneInput({ homeDir: f.homeDir, workspaceRoot: f.workspaceRoot, archivedThreadIds: ['t9'], now: () => new Date() }), signal: abort.signal }))
      .resolves.toEqual({ removed: [] });

    expect(existsSync(one.dir)).toBe(true);
    expect(existsSync(snapshot)).toBe(true);
  });
});

/** git prints the real path of a registered worktree, which on macOS differs from `tmpdir()`'s `/var` alias. */
async function normalize(path: string): Promise<string> {
  const absolute = resolve(path);
  const parent = await realpath(dirname(absolute)).catch(() => dirname(absolute));
  return join(parent, basename(absolute));
}

async function worktreeListed(repoDir: string, dir: string): Promise<boolean> {
  const listed = (await git(repoDir, 'worktree', 'list', '--porcelain')).split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length).trim());
  const target = await normalize(dir);
  for (const path of listed) {
    if (await normalize(path) === target) return true;
  }
  return false;
}

describe('pruneThreads worktree phase and clone housekeeping (US-008)', () => {
  async function realFixture() {
    const base = await tmp.make('thread-prune-real');
    const homeDir = join(base, 'home');
    const workspaceRoot = join(base, 'workspace');
    await mkdir(homeDir, { recursive: true });
    await mkdir(workspaceRoot, { recursive: true });
    const origin = await makeOrigin(base, 'origin', { files: { 'README.md': 'base\n' } });
    const log = createMemoryLogger();
    const engine = createGit();
    const calls: Array<{ readonly args: readonly string[]; readonly cwd: string }> = [];
    const recording: Git = {
      run: async (args, options) => { calls.push({ args: [...args], cwd: options.cwd }); return engine.run(args, options); },
      ok: async (args, options) => { calls.push({ args: [...args], cwd: options.cwd }); return engine.ok(args, options); },
    };
    const cloneRepo = async (owner: string, name: string): Promise<string> => {
      const dir = join(workspaceRoot, owner, name);
      await mkdir(dirname(dir), { recursive: true });
      await git(workspaceRoot, 'clone', '-q', origin.url, dir);
      return dir;
    };
    const addWorktree = async (
      threadId: string, repoId: string, repoDir: string, owner: string, name: string, lastUsedAt?: number,
    ): Promise<{ dir: string }> => {
      const dir = threadProjectWorktreeDir(homeDir, threadId, owner, name);
      await mkdir(dirname(dir), { recursive: true });
      await git(repoDir, 'worktree', 'add', '--detach', '--lock', '--reason', 'koda-thread', dir, 'origin/main');
      await updateThreadWorktrees(homeDir, threadId, (entries) => [
        ...entries,
        { repoId, repoDir, dir, ...(lastUsedAt === undefined ? {} : { lastUsedAt }) },
      ]);
      return { dir };
    };
    return { base, homeDir, workspaceRoot, log, git: recording, calls, cloneRepo, addWorktree };
  }

  test('AC-1: a done safe worktree of an inactive thread is removed and named in the result', async () => {
    const f = await realFixture();
    const clone = await f.cloneRepo('acme', 'app');
    const { dir } = await f.addWorktree('T', 'r1', clone, 'acme', 'app', 1_000);
    expect(await worktreeListed(clone, dir)).toBe(true);

    const result = await pruneThreads(pruneInput({
      homeDir: f.homeDir, workspaceRoot: f.workspaceRoot, git: f.git, log: f.log,
      doneWorktrees: [{ threadId: 'T', repoId: 'r1', feature: 'feat1' }],
    }));

    expect(result.removed).toEqual([{ threadId: 'T', repoId: 'r1', reason: 'pr_done' }]);
    expect(await worktreeListed(clone, dir)).toBe(false);
  });

  test('AC-2: after a removal, pruneThreads runs git worktree prune on that clone', async () => {
    const f = await realFixture();
    const clone = await f.cloneRepo('acme', 'app');
    await f.addWorktree('T', 'r1', clone, 'acme', 'app', 1_000);
    // A worktree registered in the same clone whose directory was deleted by hand: only `git worktree prune` drops it.
    const stray = join(f.base, 'stray-wt');
    await git(clone, 'worktree', 'add', '--detach', stray, 'origin/main');
    await rm(stray, { recursive: true, force: true });
    expect(await worktreeListed(clone, stray)).toBe(true);

    await pruneThreads(pruneInput({
      homeDir: f.homeDir, workspaceRoot: f.workspaceRoot, git: f.git, log: f.log,
      doneWorktrees: [{ threadId: 'T', repoId: 'r1', feature: 'feat1' }],
    }));

    expect(await worktreeListed(clone, stray)).toBe(false);
    expect(f.calls.some((call) => call.args.join(' ') === 'worktree prune' && call.cwd === clone)).toBe(true);
  });

  test('AC-3: runs git gc --auto --quiet on unlocked clones no active job holds, and not on a job-held one', async () => {
    const f = await realFixture();
    const free = await f.cloneRepo('acme', 'one');
    const held = await f.cloneRepo('acme', 'two');

    await pruneThreads(pruneInput({
      homeDir: f.homeDir, workspaceRoot: f.workspaceRoot, git: f.git, log: f.log,
      jobHoldsRepo: (key) => key === 'acme/two',
    }));

    const gc = f.calls.filter((call) => call.args.join(' ') === 'gc --auto --quiet').map((call) => call.cwd);
    expect(gc).toEqual([free]);
    expect(gc).not.toContain(held);
  });

  test('AC-4: a failing git gc on one clone is logged as a warning and the next clone still runs', async () => {
    const f = await realFixture();
    await f.cloneRepo('acme', 'one');
    const second = await f.cloneRepo('acme', 'two');
    const failing: Git = {
      run: async (args, options) => {
        if (args.join(' ') === 'gc --auto --quiet') {
          f.calls.push({ args: [...args], cwd: options.cwd });
          return { code: 128, stdout: '', stderr: 'fatal: gc failed' };
        }
        return f.git.run(args, options);
      },
      ok: (args, options) => f.git.ok(args, options),
    };

    await pruneThreads(pruneInput({ homeDir: f.homeDir, workspaceRoot: f.workspaceRoot, git: failing, log: f.log }));

    const gc = f.calls.filter((call) => call.args.join(' ') === 'gc --auto --quiet').map((call) => call.cwd);
    expect(gc).toHaveLength(2);
    expect(gc).toContain(second);
    expect(f.log.lines.some((line) => line.level === 'warn' && line.fields['exitCode'] === 128)).toBe(true);
  });

  test('AC-5: still removes an archived thread and prunes the skill cache when the worktree phase throws', async () => {
    const f = await realFixture();
    const archived = join(threadDirFor(f.homeDir, 't9'));
    await mkdir(archived, { recursive: true });
    const snapshot = join(f.homeDir, 'skills', 's1', 'a'.repeat(40));
    await mkdir(snapshot, { recursive: true });
    const old = new Date(Date.now() - 31 * 86_400_000);
    await utimes(snapshot, old, old);
    const blast = spyOn(threadWorktreePrune, 'pruneThreadWorktrees').mockRejectedValue(new Error('worktree phase exploded'));
    try {
      await expect(pruneThreads(pruneInput({
        homeDir: f.homeDir, workspaceRoot: f.workspaceRoot, git: f.git, log: f.log,
        archivedThreadIds: ['t9'], now: () => new Date(),
      }))).rejects.toThrow('worktree phase exploded');
    } finally {
      blast.mockRestore();
    }

    expect(existsSync(archived)).toBe(false);
    expect(existsSync(snapshot)).toBe(false);
  });

  // Branch fix B2: the worktree phase has already deleted the checkout and dropped its `thread.json` entry by the time
  // the clone `git worktree prune`/`gc` or the skill-cache prune throws, so a removal that only reached the return
  // value would be lost — no later pass can rediscover it, and its API row would stay live forever. `onRemoved`
  // delivers the removals while the pass is still running.
  test('B2: hands the worktree removal to onRemoved even when a later phase of the pass throws', async () => {
    const f = await realFixture();
    const clone = await f.cloneRepo('acme', 'app');
    await f.addWorktree('T', 'r1', clone, 'acme', 'app', 1_000);
    const delivered: unknown[] = [];
    const blast = spyOn(cloneGc, 'pruneAndGcClones').mockRejectedValue(new Error('clone gc exploded'));
    try {
      await expect(pruneThreads(pruneInput({
        homeDir: f.homeDir, workspaceRoot: f.workspaceRoot, git: f.git, log: f.log,
        doneWorktrees: [{ threadId: 'T', repoId: 'r1', feature: 'feat1' }],
        onRemoved: (removed) => { delivered.push(...removed); },
        // The skill-cache phase runs here too and finishes: only the clone phase fails.
      }))).rejects.toThrow('clone gc exploded');
    } finally {
      blast.mockRestore();
    }

    expect(delivered).toEqual([{ threadId: 'T', repoId: 'r1', reason: 'pr_done' }]);
  });
});
