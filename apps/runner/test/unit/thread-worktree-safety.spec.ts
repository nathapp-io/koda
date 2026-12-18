import { describe, expect, test } from 'bun:test';
import type { Git, GitOptions, GitResult } from '../../src/executor/git';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { stampProjectWorktreeUse, updateThreadWorktrees, writeThreadMeta } from '../../src/thread/thread-worktree';
import { worktreeIsSafe } from '../../src/thread/thread-worktree-cleanup';

function gitWith(results: Readonly<Record<string, GitResult>>): Git {
  return {
    async run(args: readonly string[], options: GitOptions): Promise<GitResult> {
      const key = `${options.cwd}:${args.join(' ')}`;
      return results[key] ?? { code: 1, stdout: '', stderr: 'unexpected command' };
    },
    async ok(args: readonly string[], options: GitOptions): Promise<string> {
      const result = await this.run(args, options);
      if (result.code !== 0) throw new Error(result.stderr);
      return result.stdout;
    },
  };
}

const status = (cwd: string, stdout = ''): [string, GitResult] => [
  `${cwd}:status --porcelain=v1 -z --untracked-files=all`, { code: 0, stdout, stderr: '' },
];
const head = (cwd: string, sha = 'base'): [string, GitResult] => [
  `${cwd}:rev-parse --verify HEAD`, { code: 0, stdout: `${sha}\n`, stderr: '' },
];
const containing = (cwd: string, stdout = 'refs/remotes/origin/main\n'): [string, GitResult] => [
  `${cwd}:for-each-ref --contains HEAD refs/remotes/origin`, { code: 0, stdout, stderr: '' },
];

describe('worktree safety predicate', () => {
  test('AC-1: safe when clean and origin contains HEAD', async () => {
    const cwd = '/worktree';
    expect(await worktreeIsSafe(gitWith(Object.fromEntries([status(cwd), containing(cwd)])), cwd)).toBe(true);
  });
  test('AC-2: unsafe with untracked files', async () => {
    const cwd = '/worktree';
    expect(await worktreeIsSafe(gitWith(Object.fromEntries([status(cwd, '?? new-file\0'), containing(cwd)])), cwd)).toBe(false);
  });
  test('AC-3: unsafe when no origin ref contains HEAD', async () => {
    const cwd = '/worktree';
    expect(await worktreeIsSafe(gitWith(Object.fromEntries([status(cwd), containing(cwd, ''), head(cwd, 'draft')])), cwd)).toBe(false);
  });
  test('AC-4: done worktree is safe when HEAD equals the reported PR head', async () => {
    const cwd = '/worktree';
    expect(await worktreeIsSafe(gitWith(Object.fromEntries([status(cwd), containing(cwd, ''), head(cwd, 'draft')])), cwd, 'draft')).toBe(true);
  });
  test('AC-5: status command failure fails closed', async () => {
    const cwd = '/worktree';
    expect(await worktreeIsSafe(gitWith({}), cwd)).toBe(false);
  });
  test('AC-9: any Git command failure fails closed', async () => {
    const cwd = '/worktree';
    const forEachFailure = gitWith(Object.fromEntries([status(cwd), [
      `${cwd}:for-each-ref --contains HEAD refs/remotes/origin`, { code: 1, stdout: '', stderr: 'failed' },
    ]]));
    expect(await worktreeIsSafe(forEachFailure, cwd)).toBe(false);
    const headFailure = gitWith(Object.fromEntries([status(cwd), containing(cwd, ''), [
      `${cwd}:rev-parse --verify HEAD`, { code: 1, stdout: '', stderr: 'failed' },
    ]]));
    expect(await worktreeIsSafe(headFailure, cwd, 'done')).toBe(false);
  });
});

describe('PROJECT worktree last-use metadata', () => {
  const home = join(import.meta.dir, `.worktree-last-use-${crypto.randomUUID()}`);
  const threadId = 'thread-1';
  const original = { repoId: 'repo-1', repoDir: '/workspace/repo', dir: '/threads/thread-1/worktree', lastUsedAt: 123 };

  test('AC-7: read-modify-write preserves each existing metadata field and timestamp', async () => {
    try {
      await writeThreadMeta(home, threadId, { worktrees: [original] });
      await updateThreadWorktrees(home, threadId, (entries) => entries);
      const saved = JSON.parse(await readFile(join(home, 'threads', threadId, 'thread.json'), 'utf8')) as { worktrees: unknown[] };
      expect(saved.worktrees).toEqual([original]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test('AC-8: completed-turn stamping updates every assigned repository and keeps unrelated entries', async () => {
    try {
      await mkdir(join(home, 'threads', threadId), { recursive: true });
      await writeThreadMeta(home, threadId, { worktrees: [
        original,
        { repoId: 'repo-2', repoDir: '/workspace/repo2', dir: '/threads/thread-1/worktree2', lastUsedAt: 456 },
        { repoId: 'other', repoDir: '/workspace/other', dir: '/threads/thread-1/other', lastUsedAt: 789 },
      ] });
      await stampProjectWorktreeUse(home, threadId, ['repo-1', 'repo-2'], 999);
      const saved = JSON.parse(await readFile(join(home, 'threads', threadId, 'thread.json'), 'utf8')) as { worktrees: { repoId: string; lastUsedAt?: number }[] };
      expect(saved.worktrees.map(({ repoId, lastUsedAt }) => [repoId, lastUsedAt])).toEqual([
        ['repo-1', 999], ['repo-2', 999], ['other', 789],
      ]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
