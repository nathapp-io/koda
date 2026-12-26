import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Git, GitOptions, GitResult } from '../../src/executor/git';
import { createMemoryLogger } from '../../src/logger';
import { threadDirFor, threadMetaPath, threadRecordDir, threadWorktreeDir } from '../../src/thread/thread-paths';

const worktreeModule = await import('../../src/thread/thread-worktree').catch(() => undefined);
const root = join(import.meta.dir, `.thread-worktree-${crypto.randomUUID()}`);
const homeDir = join(root, 'home');
const repoDir = join(root, 'repo');
const threadId = 't1';
const feature = 'feature-one';
const baseRef = 'main';
const repoKey = 'owner/repo';

interface FakeGit extends Git {
  calls: { args: readonly string[]; options: GitOptions }[];
  refs: Map<string, string>;
  worktrees: Set<string>;
}

function fakeGit(): FakeGit {
  const git: FakeGit = {
    calls: [],
    refs: new Map([['refs/remotes/origin/main', 'base-sha-1']]),
    worktrees: new Set(),
    async run(args, options): Promise<GitResult> {
      this.calls.push({ args, options });
      if (args[0] === 'fetch') return { code: 0, stdout: '', stderr: '' };
      if (args[0] === 'worktree' && args[1] === 'list') {
        return { code: 0, stdout: [...this.worktrees].map((path) => `worktree ${path}\nHEAD abc\n`).join('\n'), stderr: '' };
      }
      if (args[0] === 'worktree' && args[1] === 'remove') {
        this.worktrees.delete(args.at(-1) ?? '');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'worktree' && args[1] === 'add') {
        this.worktrees.add(args.at(-2) ?? '');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'checkout') return { code: 0, stdout: '', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
    async ok(args, options): Promise<string> {
      this.calls.push({ args, options });
      const joined = args.join(' ');
      if (joined.includes('show-ref') || joined.includes('rev-parse')) {
        const ref = args.at(-1) ?? '';
        const sha = this.refs.get(ref);
        if (sha) return `${sha}\n`;
        throw new Error('ref not found');
      }
      if (args[0] === 'worktree' && args[1] === 'list') {
        return [...this.worktrees].map((path) => `worktree ${path}\nHEAD abc\n`).join('\n');
      }
      return '';
    },
  };
  return git;
}

const noOpMutex = { acquire: async (_key: string) => () => undefined };
const repoIdentity = { owner: 'owner', repo: 'repo' };
const gitIdentity = { name: 'koda-fleet[bot]', email: 'koda-fleet[bot]@users.noreply.github.com' };
/** A thread's `identity` is the job's git identity when it has one, else the repository it belongs to. */
type ThreadIdentity = typeof repoIdentity | typeof gitIdentity;

async function setupExistingClone(): Promise<void> {
  await mkdir(join(repoDir, '.git'), { recursive: true });
  await mkdir(homeDir, { recursive: true });
}

/** A fake git whose `clone` really creates the `.git` directory the next `isClone` check looks for. */
function cloningGit(): FakeGit {
  const git = fakeGit();
  git.run = async (args, options) => {
    git.calls.push({ args, options });
    if (args[0] === 'clone') await mkdir(join(repoDir, '.git'), { recursive: true });
    return { code: 0, stdout: '', stderr: '' };
  };
  return git;
}

/** `ensureClone` writes the commit author as `git config user.name` / `user.email` in the clone. */
const configCalls = (git: FakeGit, key: string): { args: readonly string[]; options: GitOptions }[] =>
  git.calls.filter(({ args }) => args[0] === 'config' && args[1] === key);

async function prepare(git: Git, mutex = noOpMutex, identity: ThreadIdentity = repoIdentity, signal?: AbortSignal) {
  return worktreeModule?.prepareThreadWorktree({
    git,
    mutex,
    repoKey,
    repoDir,
    cloneUrl: 'https://example.invalid/repo.git',
    identity,
    credentialHelper: '/job/git-cred',
    homeDir,
    threadId,
    baseRef,
    feature,
    ...(signal === undefined ? {} : { signal }),
  });
}

beforeEach(async () => {
  await mkdir(root, { recursive: true });
  await setupExistingClone();
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('thread worktree preparation (US-005)', () => {
  test('US-005 AC-1: resolves the origin base ref when the feature branch is absent', async () => {
    const git = fakeGit();
    const result = await prepare(git);
    expect(result).toMatchObject({ ok: true, tipSha: 'base-sha-1' });
  });

  test('US-005 AC-2: registers the prepared worktree as locked', async () => {
    const git = fakeGit();
    const result = await prepare(git);
    expect(git.calls.some(({ args }) => args[0] === 'worktree' && args.includes('--lock'))).toBe(true);
    expect(result?.ok).toBe(true);
  });

  test('US-005 AC-3: prepares the worktree in detached HEAD state', async () => {
    const git = fakeGit();
    const result = await prepare(git);
    expect(result?.ok).toBe(true);
    expect(git.calls.some(({ args }) => args[0] === 'checkout' && args.includes('--detach'))).toBe(true);
  });

  test('US-005 AC-4: prefers the local feature branch tip', async () => {
    const git = fakeGit();
    git.refs.set(`refs/heads/feat/${feature}`, 'feature-sha');
    const result = await prepare(git);
    expect(result).toMatchObject({ ok: true, tipSha: 'feature-sha' });
  });

  test('US-005 AC-5: returns a moved origin base tip on refresh', async () => {
    const git = fakeGit();
    await prepare(git);
    git.refs.set('refs/remotes/origin/main', 'base-sha-2');
    const result = await prepare(git);
    expect(result).toMatchObject({ ok: true, tipSha: 'base-sha-2' });
  });

  test('US-005 AC-6: updates the existing worktree to the moved base tip', async () => {
    const git = fakeGit();
    await prepare(git);
    git.refs.set('refs/remotes/origin/main', 'base-sha-2');
    await prepare(git);
    expect(git.calls.some(({ args }) => args[0] === 'checkout' && args.includes('base-sha-2'))).toBe(true);
  });

  test('US-005 AC-7: recreates a registered worktree whose directory was removed', async () => {
    const git = fakeGit();
    const wt = threadWorktreeDir(homeDir, threadId);
    git.worktrees.add(wt);
    await mkdir(threadDirFor(homeDir, threadId), { recursive: true });
    await mkdir(threadRecordDir(homeDir, threadId), { recursive: true });
    await writeFile(threadMetaPath(homeDir, threadId), JSON.stringify({ repoDir }));
    const result = await prepare(git);
    expect(result?.ok).toBe(true);
  });

  test('#702 R-L1: a directory its clone no longer registers is moved aside, never deleted, before the worktree is re-added', async () => {
    const git = fakeGit();
    const wt = threadWorktreeDir(homeDir, threadId);
    await mkdir(wt, { recursive: true });
    await writeFile(join(wt, 'unpublished.md'), 'draft');

    const result = await prepare(git);

    expect(result?.ok).toBe(true);
    const siblings = await readdir(threadDirFor(homeDir, threadId));
    // Hidden, so an agent listing the thread's tree does not wander into a checkout whose gitdir is gone.
    const aside = siblings.filter((name) => name.startsWith('.wt.orphaned-'));
    expect(aside).toHaveLength(1);
    expect(await readFile(join(threadDirFor(homeDir, threadId), aside[0] as string, 'unpublished.md'), 'utf8')).toBe('draft');
  });

  test('#702 R-L1: an empty unregistered directory, or a file where the worktree goes, is removed rather than kept aside', async () => {
    for (const kind of ['empty', 'file'] as const) {
      const git = fakeGit();
      const wt = threadWorktreeDir(homeDir, threadId);
      await rm(threadDirFor(homeDir, threadId), { recursive: true, force: true });
      await mkdir(threadDirFor(homeDir, threadId), { recursive: true });
      if (kind === 'empty') await mkdir(wt);
      else await writeFile(wt, 'not a directory');

      const result = await prepare(git);

      expect(result?.ok).toBe(true);
      expect((await readdir(threadDirFor(homeDir, threadId))).some((name) => name.includes('orphaned'))).toBe(false);
    }
  });

  test('US-005 AC-8: reports a missing base ref with the checkout reason', async () => {
    const git = fakeGit();
    git.refs.clear();
    const result = await prepare(git);
    expect(result).toEqual({ ok: false, reason: 'checkout: ref not found' });
  });

  test('US-005 AC-9: a checkout refused for local changes is a stale start on the worktree HEAD', async () => {
    const git = fakeGit();
    const wt = threadWorktreeDir(homeDir, threadId);
    git.worktrees.add(wt);
    git.refs.set('HEAD', 'worktree-head-sha');
    await mkdir(wt, { recursive: true });
    await mkdir(threadRecordDir(homeDir, threadId), { recursive: true });
    await writeFile(threadMetaPath(homeDir, threadId), JSON.stringify({ repoDir }));
    git.run = async (args, options) => {
      git.calls.push({ args, options });
      if (args[0] === 'checkout') return { code: 1, stdout: '', stderr: 'untracked working tree files would be overwritten' };
      return { code: 0, stdout: '', stderr: '' };
    };
    const result = await prepare(git);
    expect(result).toEqual({ ok: true, worktree: wt, tipSha: 'worktree-head-sha', stale: true });
  });

  test('US-005 stale AC-1: a checkout refused for untracked files is a stale start, not a conflict', async () => {
    const git = fakeGit();
    const wt = threadWorktreeDir(homeDir, threadId);
    git.worktrees.add(wt);
    git.refs.set('HEAD', 'worktree-head-sha');
    await mkdir(wt, { recursive: true });
    git.run = async (args, options) => {
      git.calls.push({ args, options });
      if (args[0] === 'checkout') return { code: 1, stdout: '', stderr: 'untracked working tree files would be overwritten by checkout' };
      return { code: 0, stdout: '', stderr: '' };
    };
    const result = await prepare(git);
    expect(result).toMatchObject({ ok: true, stale: true });
  });

  test('US-005 stale AC-2: the stale start is on the worktree HEAD, not the refused tip', async () => {
    const git = fakeGit();
    const wt = threadWorktreeDir(homeDir, threadId);
    git.worktrees.add(wt);
    git.refs.set('HEAD', 'worktree-head-sha');
    await mkdir(wt, { recursive: true });
    git.run = async (args, options) => {
      git.calls.push({ args, options });
      if (args[0] === 'checkout') return { code: 1, stdout: '', stderr: 'error: Your local changes would be overwritten by checkout' };
      return { code: 0, stdout: '', stderr: '' };
    };
    const result = await prepare(git);
    expect(result).toMatchObject({ ok: true, tipSha: 'worktree-head-sha', stale: true });
    expect(result).not.toMatchObject({ tipSha: 'base-sha-1' });
    expect(git.calls.some(({ args, options }) => args[0] === 'rev-parse' && args.at(-1) === 'HEAD' && options.cwd === wt)).toBe(true);
  });

  test('US-005 stale AC-3: a checkout that succeeds in an existing worktree is not stale', async () => {
    const git = fakeGit();
    const wt = threadWorktreeDir(homeDir, threadId);
    git.worktrees.add(wt);
    await mkdir(wt, { recursive: true });
    const result = await prepare(git);
    expect(result).toEqual({ ok: true, worktree: wt, tipSha: 'base-sha-1', stale: false });
  });

  test('US-005 stale AC-4: a freshly added worktree is not stale', async () => {
    const git = fakeGit();
    const wt = threadWorktreeDir(homeDir, threadId);
    const result = await prepare(git);
    expect(result).toEqual({ ok: true, worktree: wt, tipSha: 'base-sha-1', stale: false });
    expect(git.calls.some(({ args }) => args[0] === 'worktree' && args[1] === 'add' && args.includes(wt))).toBe(true);
  });

  test('US-005 stale AC-5: a checkout refused for another reason is still a worktree conflict', async () => {
    const git = fakeGit();
    const wt = threadWorktreeDir(homeDir, threadId);
    git.worktrees.add(wt);
    await mkdir(wt, { recursive: true });
    git.run = async (args, options) => {
      git.calls.push({ args, options });
      if (args[0] === 'checkout') return { code: 128, stdout: '', stderr: 'fatal: reference is not a tree: base-sha-1' };
      return { code: 0, stdout: '', stderr: '' };
    };
    const result = await prepare(git);
    expect(result).toEqual({ ok: false, reason: 'worktree_conflict' });
  });

  test('US-005 stale: a refused worktree add still fails and is not a stale start', async () => {
    const git = fakeGit();
    git.ok = async (args, options) => {
      git.calls.push({ args, options });
      if (args[0] === 'worktree' && args[1] === 'add') throw new Error('fatal: could not add worktree');
      return '';
    };
    const result = await prepare(git);
    expect(result).toMatchObject({ ok: false });
    expect(result).not.toHaveProperty('stale');
  });

  test('US-005 AC-10: does not acquire the repository mutex for an existing clone', async () => {
    let acquired = false;
    const mutex = { acquire: async (_key: string) => { acquired = true; return () => undefined; } };
    const result = await prepare(fakeGit(), mutex);
    expect(result?.ok).toBe(true);
    expect(acquired).toBe(false);
  });

  test('US-005 AC-11: acquires the repository mutex using the repo key for a missing clone', async () => {
    await rm(repoDir, { recursive: true, force: true });
    const keys: string[] = [];
    const mutex = { acquire: async (key: string) => { keys.push(key); return () => undefined; } };
    await prepare(cloningGit(), mutex);
    expect(keys).toEqual([repoKey]);
  });

  test('US-005 AC-12: does not persist the job credential helper in an existing clone', async () => {
    const git = fakeGit();
    const result = await prepare(git);
    expect(result?.ok).toBe(true);
    expect(git.calls.some(({ args }) => args.includes('config') && args.includes('credential.helper'))).toBe(false);
  });

  test('US-005 identity: writes the job git identity into a clone it creates', async () => {
    await rm(repoDir, { recursive: true, force: true });
    const git = cloningGit();
    const result = await prepare(git, noOpMutex, gitIdentity);
    expect(result?.ok).toBe(true);
    expect(configCalls(git, 'user.name').map(({ args, options }) => [args[2], options.cwd])).toEqual([[gitIdentity.name, repoDir]]);
    expect(configCalls(git, 'user.email').map(({ args, options }) => [args[2], options.cwd])).toEqual([[gitIdentity.email, repoDir]]);
  });

  test('US-005 identity: invents no commit author from a repository-only identity', async () => {
    await rm(repoDir, { recursive: true, force: true });
    const git = cloningGit();
    const result = await prepare(git);
    expect(result?.ok).toBe(true);
    expect(git.calls.some(({ args }) => args[0] === 'clone')).toBe(true);
    expect(configCalls(git, 'user.name')).toEqual([]);
    expect(configCalls(git, 'user.email')).toEqual([]);
  });

  test('US-006 AC-7: a missing clone is created with the open signal on the git clone call', async () => {
    await rm(repoDir, { recursive: true, force: true });
    const git = cloningGit();
    const cancel = new AbortController();

    const result = await prepare(git, noOpMutex, repoIdentity, cancel.signal);

    expect(result?.ok).toBe(true);
    const clone = git.calls.find(({ args }) => args[0] === 'clone' && args[1] === '--');
    expect(clone?.options.signal).toBe(cancel.signal);
  });

  test('US-006 AC-8: the refresh fetch carries the open signal', async () => {
    const git = fakeGit();
    const cancel = new AbortController();

    const result = await prepare(git, noOpMutex, repoIdentity, cancel.signal);

    expect(result?.ok).toBe(true);
    const fetch = git.calls.filter(({ args }) => args[0] === 'fetch');
    expect(fetch).toHaveLength(1);
    expect(fetch[0]?.options.signal).toBe(cancel.signal);
  });
});

describe('archived thread pruning (US-005)', () => {
  test('US-005 AC-13: deletes the archived thread registration directory', async () => {
    const git = fakeGit();
    await mkdir(threadDirFor(homeDir, threadId), { recursive: true });
    await mkdir(threadRecordDir(homeDir, threadId), { recursive: true });
    await writeFile(threadMetaPath(homeDir, threadId), JSON.stringify({ repoDir }));
    await worktreeModule?.pruneArchivedThreads({ git, homeDir, workspaceRoot: root, log: createMemoryLogger(), threadIds: [threadId], activeThreadIds: [] });
    await expect(readFile(threadMetaPath(homeDir, threadId), 'utf8')).rejects.toThrow();
  });

  test('US-005 AC-14: removes the archived thread worktree registration from git', async () => {
    const git = fakeGit();
    const wt = threadWorktreeDir(homeDir, threadId);
    git.worktrees.add(wt);
    await mkdir(threadDirFor(homeDir, threadId), { recursive: true });
    await mkdir(threadRecordDir(homeDir, threadId), { recursive: true });
    await writeFile(threadMetaPath(homeDir, threadId), JSON.stringify({ repoDir }));
    await worktreeModule?.pruneArchivedThreads({ git, homeDir, workspaceRoot: root, log: createMemoryLogger(), threadIds: [threadId], activeThreadIds: [] });
    expect(git.worktrees.has(wt)).toBe(false);
  });

  test('US-005 AC-15: keeps an active thread directory', async () => {
    expect(worktreeModule).toBeDefined();
    const git = fakeGit();
    await mkdir(threadDirFor(homeDir, threadId), { recursive: true });
    await mkdir(threadRecordDir(homeDir, threadId), { recursive: true });
    await writeFile(threadMetaPath(homeDir, threadId), JSON.stringify({ repoDir }));
    await worktreeModule?.pruneArchivedThreads({ git, homeDir, workspaceRoot: root, log: createMemoryLogger(), threadIds: [threadId], activeThreadIds: [threadId] });
    await expect(readFile(threadMetaPath(homeDir, threadId), 'utf8')).resolves.toContain(repoDir);
  });
});
