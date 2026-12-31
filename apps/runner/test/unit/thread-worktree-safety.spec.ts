import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { threadMetaPath } from '../../src/thread/thread-paths';
import type { Git, GitOptions, GitResult } from '../../src/executor/git';
import { createGit } from '../../src/executor/git';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { stampProjectWorktreeUse, updateThreadWorktrees, writeThreadMeta } from '../../src/thread/thread-worktree';
import { worktreeIsSafe } from '../../src/thread/thread-worktree-cleanup';
import { git, isolateGit, makeOrigin } from '../helpers/git-fixture';
import { makeTempDirs } from '../helpers/tmp';

beforeAll(isolateGit);

// Fixtures live in the OS temp dir, never under test/unit: a failed or interrupted run must not
// leave git repositories inside the checkout for an auto-commit to sweep up.
const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());

function failingGit(failedCommand: string): Git {
  const real = createGit();
  return {
    async run(args: readonly string[], options: GitOptions): Promise<GitResult> {
      if (args[0] === failedCommand) return { code: 1, stdout: '', stderr: 'injected command failure' };
      return real.run(args, options);
    },
    ok: real.ok.bind(real),
  };
}

async function worktreeFixture() {
  const root = await tmp.make('worktree-safety');
  const origin = await makeOrigin(root, 'origin', { files: { 'README.md': 'base\n' } });
  const clone = join(root, 'clone');
  const dir = join(root, 'worktree');
  await git(root, 'clone', '-q', origin.url, clone);
  await git(clone, 'worktree', 'add', '--detach', '--lock', dir, 'origin/main');
  return { root, clone, dir };
}

const threadId = 'thread-1';
const original = { repoId: 'repo-1', repoDir: '/workspace/repo', dir: '/threads/thread-1/worktree', lastUsedAt: 123 };

describe('worktree safety predicate', () => {
  test('AC-1: safe when clean and origin contains HEAD', async () => {
    const f = await worktreeFixture();
    try {
      expect(await worktreeIsSafe(createGit(), f.dir)).toBe(true);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
  test('AC-2: unsafe with untracked files', async () => {
    const f = await worktreeFixture();
    try {
      await Bun.write(join(f.dir, 'untracked.txt'), 'untracked');
      expect(await worktreeIsSafe(createGit(), f.dir)).toBe(false);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
  test('AC-3: unsafe when no origin ref contains a clean local commit', async () => {
    const f = await worktreeFixture();
    try {
      await Bun.write(join(f.dir, 'draft.txt'), 'draft');
      await git(f.dir, 'add', 'draft.txt');
      await git(f.dir, 'commit', '-q', '-m', 'unpublished draft');
      expect(await worktreeIsSafe(createGit(), f.dir)).toBe(false);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
  test('AC-4: done worktree is safe when HEAD equals the reported PR head', async () => {
    const f = await worktreeFixture();
    try {
      await Bun.write(join(f.dir, 'draft.txt'), 'draft');
      await git(f.dir, 'add', 'draft.txt');
      await git(f.dir, 'commit', '-q', '-m', 'merged PR head');
      const headSha = await git(f.dir, 'rev-parse', 'HEAD');
      expect(await worktreeIsSafe(createGit(), f.dir, headSha)).toBe(true);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
  test('AC-5: status command failure fails closed', async () => {
    const f = await worktreeFixture();
    try { expect(await worktreeIsSafe(failingGit('status'), f.dir)).toBe(false); }
    finally { await rm(f.root, { recursive: true, force: true }); }
  });
  test('AC-9: any Git command failure fails closed', async () => {
    const f = await worktreeFixture();
    try {
      expect(await worktreeIsSafe(failingGit('for-each-ref'), f.dir)).toBe(false);
      await git(f.dir, 'checkout', '-q', '--detach', 'HEAD');
      const headFailure: Git = {
        ...failingGit('rev-parse'),
        async run(args: readonly string[], options: GitOptions) {
          if (args[0] === 'for-each-ref') return { code: 0, stdout: '', stderr: '' };
          if (args[0] === 'rev-parse') return { code: 1, stdout: '', stderr: 'injected command failure' };
          return createGit().run(args, options);
        },
      };
      expect(await worktreeIsSafe(headFailure, f.dir, 'reported-sha')).toBe(false);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
});

describe('PROJECT worktree last-use metadata', () => {
  test('AC-7: read-modify-write preserves each existing metadata field and timestamp', async () => {
    const home = await tmp.make('worktree-last-use');
    try {
      await writeThreadMeta(home, threadId, { worktrees: [original] });
      await updateThreadWorktrees(home, threadId, (entries) => entries);
      const saved = JSON.parse(await readFile(threadMetaPath(home, threadId), 'utf8')) as { worktrees: unknown[] };
      expect(saved.worktrees).toEqual([original]);
    } finally { await rm(home, { recursive: true, force: true }); }
  });

  test('AC-8: completed-turn stamping updates every assigned repository and keeps unrelated entries', async () => {
    const home = await tmp.make('worktree-last-use');
    try {
      await writeThreadMeta(home, threadId, { worktrees: [
        original,
        { repoId: 'repo-2', repoDir: '/workspace/repo2', dir: '/threads/thread-1/worktree2', lastUsedAt: 456 },
        { repoId: 'other', repoDir: '/workspace/other', dir: '/threads/thread-1/other', lastUsedAt: 789 },
      ] });
      await stampProjectWorktreeUse(home, threadId, ['repo-1', 'repo-2'], 999);
      const saved = JSON.parse(await readFile(threadMetaPath(home, threadId), 'utf8')) as { worktrees: { repoId: string; lastUsedAt?: number }[] };
      expect(saved.worktrees.map(({ repoId, lastUsedAt }) => [repoId, lastUsedAt])).toEqual([
        ['repo-1', 999], ['repo-2', 999], ['other', 789],
      ]);
    } finally { await rm(home, { recursive: true, force: true }); }
  });
});
