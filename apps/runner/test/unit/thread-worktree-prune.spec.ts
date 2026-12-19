import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type { Git, GitOptions, GitResult } from '../../src/executor/git';
import { createGit, GitError } from '../../src/executor/git';
import type { MemoryLogger } from '../../src/logger';
import { createMemoryLogger } from '../../src/logger';
import { repoDirFor } from '../../src/paths/safe-segment';
import { RepoMutex } from '../../src/supervisor/repo-mutex';
import { threadMetaPath, threadProjectWorktreeDir, threadProjectWorktreesDir } from '../../src/thread/thread-paths';
import { updateThreadWorktrees, writeThreadMeta } from '../../src/thread/thread-worktree';
import { pruneThreadWorktrees, type PruneThreadWorktreesInput } from '../../src/thread/thread-worktree-prune';
import { git, isolateGit, makeOrigin } from '../helpers/git-fixture';
import { makeTempDirs } from '../helpers/tmp';

beforeAll(isolateGit);

const DAY = 86_400_000;
const IDLE_TTL = 14 * DAY;
const NOW = 1_800_000_000_000;

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());

interface SeedSpec {
  readonly threadId: string;
  readonly owner: string;
  readonly name: string;
  readonly repoId: string;
  readonly lastUsedAt?: number;
}

interface BuiltWorktree {
  readonly threadId: string;
  readonly repoId: string;
  readonly repoDir: string;
  readonly dir: string;
}

interface Fixture {
  readonly homeDir: string;
  readonly workspaceRoot: string;
  readonly git: Git;
  readonly log: MemoryLogger;
  /** One origin, clone and locked detached worktree at `origin/main` per seed, recorded in `thread.json`. */
  seed(specs: readonly SeedSpec[]): Promise<BuiltWorktree[]>;
  /** The `worktrees` list currently on disk in `thread.json` for one thread. */
  entries(threadId: string): Promise<Record<string, unknown>[]>;
}

async function setup(): Promise<Fixture> {
  const base = await tmp.make('wt-prune');
  await mkdir(base, { recursive: true });
  const homeDir = join(base, 'home');
  const workspaceRoot = join(base, 'workspace');
  await mkdir(workspaceRoot, { recursive: true });
  const clones = new Map<string, string>();
  const log = createMemoryLogger();
  const engine = createGit();

  const seed = async (specs: readonly SeedSpec[]): Promise<BuiltWorktree[]> => {
    const built: BuiltWorktree[] = [];
    for (const spec of specs) {
      const cloneKey = `${spec.owner}/${spec.name}`;
      let repoDir = clones.get(cloneKey);
      if (repoDir === undefined) {
        const made = await makeOrigin(base, `${spec.owner}-${spec.name}`, { files: { 'README.md': 'base\n' } });
        const created = repoDirFor(workspaceRoot, spec.owner, spec.name);
        await mkdir(dirname(created), { recursive: true });
        await git(workspaceRoot, 'clone', '-q', made.url, created);
        clones.set(cloneKey, created);
        repoDir = created;
      }
      const cloneDir = repoDir;
      const dir = threadProjectWorktreeDir(homeDir, spec.threadId, spec.owner, spec.name);
      await mkdir(dirname(dir), { recursive: true });
      await git(cloneDir, 'worktree', 'add', '--detach', '--lock', '--reason', 'koda-thread', dir, 'origin/main');
      await updateThreadWorktrees(homeDir, spec.threadId, (entries) => [
        ...entries,
        {
          repoId: spec.repoId, repoDir: cloneDir, dir,
          ...(spec.lastUsedAt === undefined ? {} : { lastUsedAt: spec.lastUsedAt }),
        },
      ]);
      built.push({ threadId: spec.threadId, repoId: spec.repoId, repoDir: cloneDir, dir });
    }
    return built;
  };

  const entries = async (threadId: string): Promise<Record<string, unknown>[]> => {
    const text = await readFile(threadMetaPath(homeDir, threadId), 'utf8').catch(() => '{}');
    const meta = JSON.parse(text) as { worktrees?: Record<string, unknown>[] };
    return meta.worktrees ?? [];
  };

  return { homeDir, workspaceRoot, git: engine, log, seed, entries };
}

function pruneInput(f: Fixture, overrides: Partial<PruneThreadWorktreesInput> = {}): PruneThreadWorktreesInput {
  return {
    git: f.git,
    homeDir: f.homeDir,
    workspaceRoot: f.workspaceRoot,
    mutex: new RepoMutex(),
    doneWorktrees: [],
    archivedThreadIds: [],
    currentActiveThreadIds: () => new Set<string>(),
    idleTtlMs: IDLE_TTL,
    nowMs: NOW,
    log: f.log,
    ...overrides,
  };
}

async function headSha(dir: string): Promise<string> {
  return git(dir, 'rev-parse', 'HEAD');
}

async function branchSha(repoDir: string, feature: string): Promise<string | null> {
  try {
    return await git(repoDir, 'rev-parse', '--verify', `refs/heads/feat/${feature}`);
  } catch {
    return null;
  }
}

async function setBranch(repoDir: string, feature: string, sha: string): Promise<void> {
  await git(repoDir, 'update-ref', `refs/heads/feat/${feature}`, sha);
}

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

/** Delegating Git whose one failing command answers a nonzero exit for worktrees under `cwd`. */
function failingGitOn(real: Git, command: string, subcommand: string | null, cwd: string): Git {
  const matches = (args: readonly string[], options: GitOptions): boolean =>
    args[0] === command && (subcommand === null || args[1] === subcommand) && options.cwd === cwd;
  const wrapped: Git = {
    async run(args: readonly string[], options: GitOptions): Promise<GitResult> {
      if (matches(args, options)) return { code: 128, stdout: '', stderr: `injected ${command} failure` };
      return real.run(args, options);
    },
    async ok(args: readonly string[], options: GitOptions): Promise<string> {
      const result = await wrapped.run(args, options);
      if (result.code !== 0) throw new GitError(args, result);
      return result.stdout;
    },
  };
  return wrapped;
}

describe('thread worktree prune pass (US-007)', () => {
  test('AC-1: a done safe worktree with its feature branch at HEAD is withdrawn, branch deleted and entry dropped', async () => {
    const f = await setup();
    const [w] = await f.seed([{ threadId: 'T', owner: 'acme', name: 'r1', repoId: 'r1' }]);
    const head = await headSha(w.dir);
    await setBranch(w.repoDir, 'feat1', head);

    const result = await pruneThreadWorktrees(pruneInput(f, {
      doneWorktrees: [{ threadId: 'T', repoId: 'r1', feature: 'feat1' }],
    }));

    expect(existsSync(w.dir)).toBe(false);
    expect(await worktreeListed(w.repoDir, w.dir)).toBe(false);
    expect(await branchSha(w.repoDir, 'feat1')).toBeNull();
    expect(await f.entries('T')).toEqual([]);
    expect(result.removed).toEqual([{ threadId: 'T', repoId: 'r1', reason: 'pr_done' }]);
    expect(result.clones).toEqual([w.repoDir]);
  });

  test('AC-2: a feature branch pointing somewhere else and unpushed is kept while the worktree is withdrawn', async () => {
    const f = await setup();
    const [w] = await f.seed([{ threadId: 'T', owner: 'acme', name: 'r1', repoId: 'r1' }]);
    const head = await headSha(w.dir);
    const tree = await git(w.repoDir, 'rev-parse', 'HEAD^{tree}');
    const elsewhere = await git(w.repoDir, 'commit-tree', tree, '-p', head, '-m', 'local only commit');
    await setBranch(w.repoDir, 'feat1', elsewhere);

    const result = await pruneThreadWorktrees(pruneInput(f, {
      doneWorktrees: [{ threadId: 'T', repoId: 'r1', feature: 'feat1' }],
    }));

    expect(existsSync(w.dir)).toBe(false);
    expect(await branchSha(w.repoDir, 'feat1')).toBe(elsewhere);
    expect(await f.entries('T')).toEqual([]);
    expect(result.removed).toEqual([{ threadId: 'T', repoId: 'r1', reason: 'pr_done' }]);
  });

  test('AC-3: a done worktree with an untracked file keeps the worktree, the branch and the entry', async () => {
    const f = await setup();
    const [w] = await f.seed([{ threadId: 'T', owner: 'acme', name: 'r1', repoId: 'r1' }]);
    const head = await headSha(w.dir);
    await setBranch(w.repoDir, 'feat1', head);
    await Bun.write(join(w.dir, 'notes.txt'), 'unpublished\n');

    const result = await pruneThreadWorktrees(pruneInput(f, {
      doneWorktrees: [{ threadId: 'T', repoId: 'r1', feature: 'feat1' }],
    }));

    expect(result.removed).toEqual([]);
    expect(result.clones).toEqual([]);
    expect(existsSync(w.dir)).toBe(true);
    expect(await branchSha(w.repoDir, 'feat1')).toBe(head);
    // An unsafe done entry falls through to the no-lastUsedAt grace rule: it is stamped and kept.
    expect(await f.entries('T')).toEqual([{ repoId: 'r1', repoDir: w.repoDir, dir: w.dir, lastUsedAt: NOW }]);
  });

  test('AC-4: a clean done worktree whose unpushed HEAD equals the reported headSha is removed as pr_done', async () => {
    const f = await setup();
    const [w] = await f.seed([{ threadId: 'T', owner: 'acme', name: 'r1', repoId: 'r1' }]);
    await Bun.write(join(w.dir, 'draft.txt'), 'draft\n');
    await git(w.dir, 'add', 'draft.txt');
    await git(w.dir, 'commit', '-q', '-m', 'merged PR head');
    const head = await headSha(w.dir);

    const result = await pruneThreadWorktrees(pruneInput(f, {
      doneWorktrees: [{ threadId: 'T', repoId: 'r1', feature: 'feat1', headSha: head }],
    }));

    expect(existsSync(w.dir)).toBe(false);
    expect(await f.entries('T')).toEqual([]);
    expect(result.removed).toEqual([{ threadId: 'T', repoId: 'r1', reason: 'pr_done' }]);
  });

  for (const change of ['new open PR', 'live flow', 'changed feature or PR head', 'unavailable API']) {
    test(`D-2: a retained done offer does not authorize removal after ${change}`, async () => {
      const f = await setup();
      const [w] = await f.seed([{ threadId: 'T', owner: 'acme', name: 'r1', repoId: 'r1', lastUsedAt: NOW }]);
      const head = await headSha(w.dir);
      await setBranch(w.repoDir, 'feat1', head);
      const offer = { threadId: 'T', repoId: 'r1', feature: 'feat1', headSha: head };
      const checks: unknown[] = [];
      const mutex = new RepoMutex();
      const result = await pruneThreadWorktrees(pruneInput(f, {
        mutex, doneWorktrees: [offer],
        confirmDoneWorktree: async (candidate) => {
          checks.push({ candidate, locked: mutex.isLocked('acme/r1') });
          if (change === 'unavailable API') throw new Error('offline');
          return false;
        },
      }));
      expect(checks).toEqual([{ candidate: offer, locked: true }]);
      expect(result.removed).toEqual([]);
      expect(existsSync(w.dir)).toBe(true);
      expect(await branchSha(w.repoDir, 'feat1')).toBe(head);
      expect(await f.entries('T')).toHaveLength(1);
    });
  }

  for (const becomesActive of [false, true]) {
    test(`D-2: a confirmed offer is removed only if the thread is still inactive (active=${becomesActive})`, async () => {
      const f = await setup();
      const [w] = await f.seed([{ threadId: 'T', owner: 'acme', name: 'r1', repoId: 'r1', lastUsedAt: NOW }]);
      let active = false;
      let checked = false;
      const result = await pruneThreadWorktrees(pruneInput(f, {
        doneWorktrees: [{ threadId: 'T', repoId: 'r1', feature: 'feat1' }],
        currentActiveThreadIds: () => new Set(active ? ['T'] : []),
        confirmDoneWorktree: async () => {
          checked = true;
          active = becomesActive;
          return true;
        },
      }));
      expect(checked).toBe(true);
      expect(existsSync(w.dir)).toBe(becomesActive);
      expect(result.removed).toEqual(becomesActive ? [] : [{ threadId: 'T', repoId: 'r1', reason: 'pr_done' }]);
    });
  }

  test('AC-5: a safe worktree idle 15 days past the TTL is withdrawn as idle and its local branch is kept', async () => {
    const f = await setup();
    const [w] = await f.seed([{ threadId: 'T', owner: 'acme', name: 'r1', repoId: 'r1', lastUsedAt: NOW - 15 * DAY }]);
    const head = await headSha(w.dir);
    await setBranch(w.repoDir, 'feat1', head);

    const result = await pruneThreadWorktrees(pruneInput(f));

    expect(existsSync(w.dir)).toBe(false);
    expect(await f.entries('T')).toEqual([]);
    expect(result.removed).toEqual([{ threadId: 'T', repoId: 'r1', reason: 'idle' }]);
    expect(result.clones).toEqual([w.repoDir]);
    expect(await branchSha(w.repoDir, 'feat1')).toBe(head);
  });

  test('review R-L3: an idle worktree whose thread becomes active during the safety check is kept', async () => {
    const f = await setup();
    const [w] = await f.seed([{ threadId: 'T', owner: 'acme', name: 'r1', repoId: 'r1', lastUsedAt: NOW - 15 * DAY }]);
    let calls = 0;
    // The first read is the check under the clone key; the thread is assigned while the git safety checks run.
    const result = await pruneThreadWorktrees(pruneInput(f, {
      currentActiveThreadIds: () => new Set((calls += 1) > 1 ? ['T'] : []),
    }));

    expect(calls).toBeGreaterThan(1);
    expect(existsSync(w.dir)).toBe(true);
    expect(result.removed).toEqual([]);
    expect(await f.entries('T')).toHaveLength(1);
  });

  test('#702 R-M1: an aborted pass examines no entry', async () => {
    const f = await setup();
    const [w] = await f.seed([{ threadId: 'T', owner: 'acme', name: 'r1', repoId: 'r1', lastUsedAt: NOW - 15 * DAY }]);
    const abort = new AbortController();
    abort.abort();

    const result = await pruneThreadWorktrees(pruneInput(f, { signal: abort.signal }));

    expect(existsSync(w.dir)).toBe(true);
    expect(result.removed).toEqual([]);
    expect(await f.entries('T')).toHaveLength(1);
  });

  test('AC-6: a safe worktree idle 13 days is kept', async () => {
    const f = await setup();
    const [w] = await f.seed([{ threadId: 'T', owner: 'acme', name: 'r1', repoId: 'r1', lastUsedAt: NOW - 13 * DAY }]);

    const result = await pruneThreadWorktrees(pruneInput(f));

    expect(result.removed).toEqual([]);
    expect(existsSync(w.dir)).toBe(true);
    expect(await f.entries('T')).toEqual([{ repoId: 'r1', repoDir: w.repoDir, dir: w.dir, lastUsedAt: NOW - 13 * DAY }]);
  });

  test('AC-7: an entry without lastUsedAt that is not done is kept and stamped with nowMs', async () => {
    const f = await setup();
    const [w] = await f.seed([{ threadId: 'T', owner: 'acme', name: 'r1', repoId: 'r1' }]);

    const result = await pruneThreadWorktrees(pruneInput(f));

    expect(result.removed).toEqual([]);
    expect(existsSync(w.dir)).toBe(true);
    expect(await f.entries('T')).toEqual([{ repoId: 'r1', repoDir: w.repoDir, dir: w.dir, lastUsedAt: NOW }]);
  });

  test('AC-8: a thread currentActiveThreadIds names is not touched even when done', async () => {
    const f = await setup();
    const [w] = await f.seed([{ threadId: 'T', owner: 'acme', name: 'r1', repoId: 'r1' }]);
    const head = await headSha(w.dir);
    await setBranch(w.repoDir, 'feat1', head);

    const result = await pruneThreadWorktrees(pruneInput(f, {
      doneWorktrees: [{ threadId: 'T', repoId: 'r1', feature: 'feat1' }],
      currentActiveThreadIds: () => new Set(['T']),
    }));

    expect(result.removed).toEqual([]);
    expect(result.clones).toEqual([]);
    expect(existsSync(w.dir)).toBe(true);
    expect(await branchSha(w.repoDir, 'feat1')).toBe(head);
    expect(await f.entries('T')).toEqual([{ repoId: 'r1', repoDir: w.repoDir, dir: w.dir }]);
  });

  test('AC-8 (dynamic): a thread assigned while the pass waits for the clone key is seen under the key', async () => {
    const f = await setup();
    const [w] = await f.seed([{ threadId: 'T', owner: 'acme', name: 'r1', repoId: 'r1' }]);
    const head = await headSha(w.dir);
    await setBranch(w.repoDir, 'feat1', head);
    const active = new Set<string>();
    const held = new RepoMutex();
    const mutex = {
      isLocked: (key: string): boolean => held.isLocked(key),
      acquire: async (key: string): Promise<() => void> => {
        const release = await held.acquire(key);
        active.add('T');
        return release;
      },
    };

    const result = await pruneThreadWorktrees(pruneInput(f, {
      mutex,
      doneWorktrees: [{ threadId: 'T', repoId: 'r1', feature: 'feat1' }],
      currentActiveThreadIds: () => active,
    }));

    expect(result.removed).toEqual([]);
    expect(existsSync(w.dir)).toBe(true);
    expect(await branchSha(w.repoDir, 'feat1')).toBe(head);
  });

  test('AC-9: an entry whose clone key is already locked is kept and the pass does not wait for the key', async () => {
    const f = await setup();
    const [w] = await f.seed([{ threadId: 'T', owner: 'acme', name: 'r1', repoId: 'r1' }]);
    const head = await headSha(w.dir);
    await setBranch(w.repoDir, 'feat1', head);
    const held = new RepoMutex();
    const release = await held.acquire('acme/r1');
    try {
      const mutex = {
        isLocked: (key: string): boolean => held.isLocked(key),
        acquire: async (key: string): Promise<() => void> => {
          if (held.isLocked(key)) throw new Error(`waited for locked clone key ${key}`);
          return held.acquire(key);
        },
      };

      const result = await pruneThreadWorktrees(pruneInput(f, {
        mutex,
        doneWorktrees: [{ threadId: 'T', repoId: 'r1', feature: 'feat1' }],
      }));

      expect(result.removed).toEqual([]);
      expect(result.clones).toEqual([]);
      expect(existsSync(w.dir)).toBe(true);
      expect(await branchSha(w.repoDir, 'feat1')).toBe(head);
      expect(await f.entries('T')).toEqual([{ repoId: 'r1', repoDir: w.repoDir, dir: w.dir }]);
    } finally {
      release();
    }
  });

  test('AC-10: a failing withdrawal keeps its entry and the pass still removes the next thread worktree', async () => {
    const f = await setup();
    const [first, second] = await f.seed([
      { threadId: 'T1', owner: 'acme', name: 'r1', repoId: 'r1', lastUsedAt: NOW - DAY },
      { threadId: 'T2', owner: 'acme', name: 'r2', repoId: 'r2', lastUsedAt: NOW - DAY },
    ]);

    const result = await pruneThreadWorktrees(pruneInput(f, {
      git: failingGitOn(f.git, 'worktree', 'remove', first.repoDir),
      doneWorktrees: [
        { threadId: 'T1', repoId: 'r1', feature: 'feat1' },
        { threadId: 'T2', repoId: 'r2', feature: 'feat2' },
      ],
    }));

    expect(existsSync(first.dir)).toBe(true);
    expect(await f.entries('T1')).toEqual([{ repoId: 'r1', repoDir: first.repoDir, dir: first.dir, lastUsedAt: NOW - DAY }]);
    expect(existsSync(second.dir)).toBe(false);
    expect(await f.entries('T2')).toEqual([]);
    expect(result.removed).toEqual([{ threadId: 'T2', repoId: 'r2', reason: 'pr_done' }]);
    expect(result.clones).toEqual([second.repoDir]);
  });

  test('AC-11: an entry whose directory no longer exists is dropped and reported idle without a withdrawal', async () => {
    const f = await setup();
    const [w] = await f.seed([{ threadId: 'T', owner: 'acme', name: 'r1', repoId: 'r1', lastUsedAt: NOW - DAY }]);
    await rm(w.dir, { recursive: true, force: true });

    const result = await pruneThreadWorktrees(pruneInput(f, {
      doneWorktrees: [{ threadId: 'T', repoId: 'r1', feature: 'feat1' }],
    }));

    expect(await f.entries('T')).toEqual([]);
    expect(result.removed).toEqual([{ threadId: 'T', repoId: 'r1', reason: 'idle' }]);
    expect(result.clones).toEqual([]);
  });

  test('#702 R-L1 (was AC-11 unregistered): a directory its clone no longer registers is kept, with its entry, and no removal is reported', async () => {
    const f = await setup();
    const [w] = await f.seed([{ threadId: 'T', owner: 'acme', name: 'r1', repoId: 'r1', lastUsedAt: NOW - 15 * DAY }]);
    await git(w.repoDir, 'worktree', 'remove', '--force', '--force', w.dir);
    await mkdir(w.dir, { recursive: true });
    await writeFile(join(w.dir, 'unpublished.md'), 'draft');

    const result = await pruneThreadWorktrees(pruneInput(f, { doneWorktrees: [{ threadId: 'T', repoId: 'r1', feature: 'feat1' }] }));

    expect(result.removed).toEqual([]);
    expect(result.clones).toEqual([]);
    expect(await f.entries('T')).toHaveLength(1);
    expect(existsSync(join(w.dir, 'unpublished.md'))).toBe(true);
    expect(f.log.lines.some((line) => line.message === 'thread prune: kept a worktree directory its clone no longer registers')).toBe(true);
  });

  test('#702 R-L1: an empty unregistered directory is a leftover, not work: its entry is dropped as before', async () => {
    const f = await setup();
    const [w] = await f.seed([{ threadId: 'T', owner: 'acme', name: 'r1', repoId: 'r1', lastUsedAt: NOW - DAY }]);
    await git(w.repoDir, 'worktree', 'remove', '--force', '--force', w.dir);
    await mkdir(w.dir, { recursive: true });

    const result = await pruneThreadWorktrees(pruneInput(f));

    expect(await f.entries('T')).toEqual([]);
    expect(result.removed).toEqual([{ threadId: 'T', repoId: 'r1', reason: 'idle' }]);
  });

  test('AC-12: a thread named in archivedThreadIds is not examined', async () => {
    const f = await setup();
    const [w] = await f.seed([{ threadId: 'T', owner: 'acme', name: 'r1', repoId: 'r1' }]);
    const head = await headSha(w.dir);
    await setBranch(w.repoDir, 'feat1', head);

    const result = await pruneThreadWorktrees(pruneInput(f, {
      archivedThreadIds: ['T'],
      doneWorktrees: [{ threadId: 'T', repoId: 'r1', feature: 'feat1' }],
    }));

    expect(result.removed).toEqual([]);
    expect(existsSync(w.dir)).toBe(true);
    expect(await branchSha(w.repoDir, 'feat1')).toBe(head);
    expect(await f.entries('T')).toEqual([{ repoId: 'r1', repoDir: w.repoDir, dir: w.dir }]);
  });

  test('AC-13: a failed withdrawal logs a warning and records no removal', async () => {
    const f = await setup();
    const [w] = await f.seed([{ threadId: 'T', owner: 'acme', name: 'r1', repoId: 'r1' }]);

    const result = await pruneThreadWorktrees(pruneInput(f, {
      git: failingGitOn(f.git, 'worktree', 'remove', w.repoDir),
      doneWorktrees: [{ threadId: 'T', repoId: 'r1', feature: 'feat1' }],
    }));

    expect(result.removed).toEqual([]);
    expect(existsSync(w.dir)).toBe(true);
    expect(await f.entries('T')).toEqual([{ repoId: 'r1', repoDir: w.repoDir, dir: w.dir }]);
    const warnings = f.log.lines.filter((line) => line.level === 'warn');
    expect(warnings.some((line) => line.fields['threadId'] === 'T' && line.fields['repoId'] === 'r1')).toBe(true);
  });

  test('AC-14: a failed safety git command keeps that worktree and the pass continues to the next entry', async () => {
    const f = await setup();
    const [first, second] = await f.seed([
      { threadId: 'T1', owner: 'acme', name: 'r1', repoId: 'r1', lastUsedAt: NOW - DAY },
      { threadId: 'T2', owner: 'acme', name: 'r2', repoId: 'r2', lastUsedAt: NOW - DAY },
    ]);

    const result = await pruneThreadWorktrees(pruneInput(f, {
      git: failingGitOn(f.git, 'status', null, first.dir),
      doneWorktrees: [
        { threadId: 'T1', repoId: 'r1', feature: 'feat1' },
        { threadId: 'T2', repoId: 'r2', feature: 'feat2' },
      ],
    }));

    expect(existsSync(first.dir)).toBe(true);
    expect(await f.entries('T1')).toEqual([{ repoId: 'r1', repoDir: first.repoDir, dir: first.dir, lastUsedAt: NOW - DAY }]);
    expect(existsSync(second.dir)).toBe(false);
    expect(result.removed).toEqual([{ threadId: 'T2', repoId: 'r2', reason: 'pr_done' }]);
  });

  test('an entry outside the thread worktrees directory is warned about and kept', async () => {
    const f = await setup();
    const [w] = await f.seed([{ threadId: 'T', owner: 'acme', name: 'r1', repoId: 'r1', lastUsedAt: NOW - DAY }]);
    const outside = join(f.homeDir, 'elsewhere');
    await writeThreadMeta(f.homeDir, 'T', {
      worktrees: [{ repoId: 'r1', repoDir: w.repoDir, dir: outside, lastUsedAt: NOW - DAY }],
    });

    const result = await pruneThreadWorktrees(pruneInput(f, {
      doneWorktrees: [{ threadId: 'T', repoId: 'r1', feature: 'feat1' }],
    }));

    expect(result.removed).toEqual([]);
    expect(existsSync(w.dir)).toBe(true);
    expect(await f.entries('T')).toEqual([{ repoId: 'r1', repoDir: w.repoDir, dir: outside, lastUsedAt: NOW - DAY }]);
    expect(f.log.lines.some((line) => line.level === 'warn')).toBe(true);
  });

  test('F1: a stat failure other than ENOENT keeps the entry and warns instead of dropping it', async () => {
    const f = await setup();
    const worktreesDir = threadProjectWorktreesDir(f.homeDir, 'T');
    // A regular file where a path component should be a directory: stat answers ENOTDIR, not ENOENT.
    const blocker = join(worktreesDir, 'acme', 'r1');
    await mkdir(dirname(blocker), { recursive: true });
    await writeFile(blocker, 'not a directory\n');
    const repoDir = repoDirFor(f.workspaceRoot, 'acme', 'r1');
    const dir = join(blocker, 'wt');
    await writeThreadMeta(f.homeDir, 'T', {
      worktrees: [{ repoId: 'r1', repoDir, dir, lastUsedAt: NOW - DAY }],
    });

    const result = await pruneThreadWorktrees(pruneInput(f, {
      doneWorktrees: [{ threadId: 'T', repoId: 'r1', feature: 'feat1' }],
    }));

    expect(result.removed).toEqual([]);
    expect(result.clones).toEqual([]);
    expect(await f.entries('T')).toEqual([{ repoId: 'r1', repoDir, dir, lastUsedAt: NOW - DAY }]);
    expect(f.log.lines.some((line) =>
      line.level === 'warn' && line.fields['threadId'] === 'T' && line.fields['repoId'] === 'r1')).toBe(true);
  });
});
