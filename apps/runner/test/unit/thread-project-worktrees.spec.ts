import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ThreadAssign, ThreadWorktreeAssign } from '@nathapp/fleet-protocol';
import type { AgentSession } from '@nathapp/nax-agent';
import type { RepoCredentialProvider } from '../../src/credentials/broker';
import { createGit, type Git } from '../../src/executor/git';
import { Journal } from '../../src/journal/journal';
import { createMemoryLogger } from '../../src/logger';
import { repoDirFor } from '../../src/paths/safe-segment';
import { RepoMutex } from '../../src/supervisor/repo-mutex';
import { prepareProjectWorktrees, type PrepareProjectWorktreesInput } from '../../src/thread/project-worktrees';
import { ThreadJobRun, type ThreadHostDeps, type ThreadOpenInput } from '../../src/thread/thread-job-run';
import { threadDirFor, threadMetaPath, threadProjectWorktreeDir, threadRecordDir, threadWorktreeDir } from '../../src/thread/thread-paths';
import { prepareThreadWorktree, pruneArchivedThreads } from '../../src/thread/thread-worktree';
import { assignFor } from '../helpers/assign';
import { git, isolateGit, makeOrigin, type Origin } from '../helpers/git-fixture';
import { waitFor } from '../helpers/wait';

/**
 * US-011: a PROJECT session prepares every worktree its ASSIGN carries, over the shared clone of each repository,
 * and records them in `thread.json`. Real git and real temporary origins, with the credential acquisition injected.
 */
beforeAll(isolateGit);
const contexts: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of contexts.splice(0)) await cleanup(); });

const threadId = 't1';
const jobId = 'j1';

/** One worktree the ASSIGN carries. `missing` points its clone URL at an origin that does not exist. */
interface WorktreeSpec {
  readonly repoId: string;
  readonly owner: string;
  readonly name: string;
  readonly missing?: boolean;
}

interface SetupOptions {
  readonly worktrees?: readonly WorktreeSpec[];
  /** Runs before the session starts, for a test that pre-seeds the shared clone. */
  readonly beforeStart?: (origin: Origin, root: string) => Promise<void>;
}

async function setup(options: SetupOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'project-worktrees-'));
  const homeDir = join(root, 'home');
  const workspaceRoot = join(root, 'workspace');
  const specs = options.worktrees ?? [{ repoId: 'r-app', owner: 'acme', name: 'app' }];
  const origins = new Map<string, Origin>();
  const worktrees: ThreadWorktreeAssign[] = [];
  for (const spec of specs) {
    let cloneUrl = `file://${join(root, `absent-${spec.name}.git`)}`;
    if (spec.missing !== true) {
      const origin = await makeOrigin(root, `origin-${spec.name}`, {
        files: { 'README.md': `${spec.name} main\n` },
        branches: [{ name: 'feature-tip', files: { 'README.md': `${spec.name} feature tip\n` } }],
      });
      origins.set(`${spec.owner}/${spec.name}`, origin);
      cloneUrl = origin.url;
    }
    worktrees.push({
      repoId: spec.repoId, owner: spec.owner, name: spec.name, defaultBranch: 'main',
      cloneUrl, feature: 'f', baseRef: 'main',
    });
  }
  const origin = origins.values().next().value as Origin;
  const thread: ThreadAssign = {
    threadId, kind: 'PROJECT', action: 'SESSION', feature: `thread-${threadId}`, resume: false,
    instructions: 'help', initialMessage: null, backend: { kind: 'native', model: 'test' }, skills: [],
    projectRepos: [], worktrees,
  };
  const jobDir = join(workspaceRoot, '.jobs', jobId);
  await mkdir(jobDir, { recursive: true });
  const journal = Journal.open(':memory:');
  journal.insertJob({ assign: assignFor('THREAD', { jobId, thread }), leaseEpoch: 1, repoKey: 'acme/app', jobDir });
  const acquired: Array<{ repoId: string; cloneUrl: string }> = [];
  const released: string[] = [];
  const provider: RepoCredentialProvider = {
    async acquireRepo(_row, repo) { acquired.push(repo); return { ok: true, credentials: { helper: null, binDir: null } }; },
    async releaseRepo(_row, repoId) { released.push(repoId); },
    async dropRepo() {},
  };
  const opens: ThreadOpenInput[] = [];
  const host: ThreadHostDeps & { repoCredentials: RepoCredentialProvider } = {
    homeDir, workspaceRoot, git: createGit(), repoCredentials: provider,
    // The fixture origins are `file://` paths, so this spec (like the daemon's own tests) admits the local transport.
    allowLocalCloneUrls: true,
    credentials: { async acquire() { throw new Error('unexpected job credentials'); }, async release() {} },
    async ensureSkills() { return { ok: true }; },
    sessions: {
      async open(input) {
        opens.push(input);
        return {
          ok: true, resumed: false,
          session: { id: 's1', backend: { kind: 'native', capabilities: {} }, lastTurn: undefined, async *send() {}, answer: () => 'accepted', cancel() {}, async close() {} } as AgentSession,
        };
      },
    },
  };
  const run = new ThreadJobRun({
    journal, host, mutex: new RepoMutex(), log: createMemoryLogger(), now: () => new Date(), sleep: Bun.sleep,
    logs: { register() {}, wake() {}, async drain() { return 'drained'; }, stopJob() {} },
    tuning: { threadIdleMs: 60000, threadHeartbeatMs: 60000, threadWakeGapMs: 0, threadSearchTimeoutMs: 1000, threadSkillFetchTimeoutMs: 1000, logDrainTimeoutMs: 1000, threadCloseTimeoutMs: 1000, threadRunningAckPollMs: 1, threadRunningAckWaitMs: 0 },
  }, jobId, 1);
  if (options.beforeStart !== undefined) await options.beforeStart(origin, root);
  let starting: Promise<void> | undefined;
  contexts.push(async () => { run.halt(); await starting; journal.close(); await rm(root, { recursive: true, force: true }); });
  return {
    root, homeDir, workspaceRoot, origin, worktrees, acquired, released, opens, run,
    cloneDirFor: (owner: string, name: string) => repoDirFor(workspaceRoot, owner, name),
    originFor: (owner: string, name: string) => origins.get(`${owner}/${name}`) as Origin,
    worktreeDirFor: (owner: string, name: string) => threadProjectWorktreeDir(homeDir, threadId, owner, name),
    start() { starting = run.start('prepare'); return starting; },
    async opened() { await waitFor(() => opens.length === 1); },
    async meta(): Promise<Record<string, unknown>> {
      return JSON.parse(await readFile(threadMetaPath(homeDir, threadId), 'utf8')) as Record<string, unknown>;
    },
    async tool(name: string, input: unknown = {}) {
      const tool = opens[0]?.tools?.find((candidate) => candidate.name === name);
      expect(tool).toBeDefined();
      if (tool === undefined) throw new Error(`missing tool ${name}`);
      return tool.run(input, { sessionId: 's1', toolCallId: 'call1', signal: new AbortController().signal });
    },
  };
}

describe('PROJECT session worktree preparation (US-011)', () => {
  test('US-011 AC-4: the worktree is registered in the shared clone at the origin main tip', async () => {
    const c = await setup();
    c.start(); await c.opened();
    const worktree = c.worktreeDirFor('acme', 'app');
    expect(await git(worktree, 'rev-parse', 'HEAD')).toBe(await git(c.origin.dir, 'rev-parse', 'main'));
    expect(await git(c.cloneDirFor('acme', 'app'), 'worktree', 'list')).toContain(worktree);
  });

  test('US-011 AC-5: a local feat/f branch in the clone wins over the origin base tip', async () => {
    const c = await setup({
      beforeStart: async (origin, root) => {
        const cloneDir = repoDirFor(join(root, 'workspace'), 'acme', 'app');
        await git(root, 'clone', '-q', origin.url, cloneDir);
        await git(cloneDir, 'branch', 'feat/f', 'origin/feature-tip');
      },
    });
    c.start(); await c.opened();
    const worktree = c.worktreeDirFor('acme', 'app');
    expect(await git(worktree, 'rev-parse', 'HEAD')).toBe(await git(c.origin.dir, 'rev-parse', 'feature-tip'));
  });

  test('US-011 AC-6: acquireRepo is called once per worktree with its repoId and cloneUrl, then released', async () => {
    const c = await setup({ worktrees: [{ repoId: 'r-app', owner: 'acme', name: 'app' }, { repoId: 'r-lib', owner: 'acme', name: 'lib' }] });
    c.start(); await c.opened();
    expect(c.acquired).toEqual(c.worktrees.map(({ repoId, cloneUrl }) => ({ repoId, cloneUrl })));
    expect(c.released).toEqual(['r-app', 'r-lib']);
  });

  test('US-011 AC-7: a worktree that cannot be prepared still opens the session, and list_repos reports it', async () => {
    const c = await setup({
      worktrees: [{ repoId: 'r-good', owner: 'acme', name: 'app' }, { repoId: 'r-broken', owner: 'acme', name: 'broken', missing: true }],
    });
    c.start(); await c.opened();
    const content = (await c.tool('list_repos')).content as string;
    expect(content).toMatch(/^acme\/broken: worktree unavailable: .+$/m);
    // The other worktree stays usable: it is registered at its own origin's main tip.
    const worktree = c.worktreeDirFor('acme', 'app');
    expect(await git(worktree, 'rev-parse', 'HEAD')).toBe(await git(c.origin.dir, 'rev-parse', 'main'));
  });

  test('US-011 AC-8: thread.json holds registration fields and exact registration timestamp', async () => {
    const c = await setup();
    const registeredAt = 1_800_000_000_000;
    const actualDateNow = Date.now;
    Date.now = () => registeredAt;
    try {
      c.start(); await c.opened();
    } finally {
      Date.now = actualDateNow;
    }
    const meta = await c.meta() as { worktrees: { repoId: string; repoDir: string; dir: string; lastUsedAt?: number }[] };
    expect(meta.worktrees).toHaveLength(1);
    expect(meta.worktrees[0]).toMatchObject({
      repoId: 'r-app', repoDir: c.cloneDirFor('acme', 'app'), dir: c.worktreeDirFor('acme', 'app'),
    });
    expect(meta.worktrees[0]?.lastUsedAt).toBe(registeredAt);
  });
});

/** A git that records every call and delegates to the real one, so a test can prove prune ran none. */
function recordedGit(): { git: Git; calls: string[][] } {
  const real = createGit();
  const calls: string[][] = [];
  const git: Git = {
    run: async (args, options) => { calls.push([...args]); return real.run(args, options); },
    ok: async (args, options) => { calls.push([...args]); return real.ok(args, options); },
  };
  return { git, calls };
}

/** A runner home and workspace with the given archives' metadata written, and the row a prepare needs. */
async function pruneFixture(threadIds: readonly string[]) {
  const root = await mkdtemp(join(tmpdir(), 'project-prune-'));
  const homeDir = join(root, 'home');
  const workspaceRoot = join(root, 'workspace');
  const row = await jobRow(root, workspaceRoot);
  const log = createMemoryLogger();
  const contexts2 = contexts;
  const cleanups: Array<() => Promise<void>> = [async () => { row.journal.close(); await rm(root, { recursive: true, force: true }); }];
  contexts2.push(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
  const metaFor = async (threadId: string, meta: Record<string, unknown>): Promise<void> => {
    await mkdir(threadDirFor(homeDir, threadId), { recursive: true });
    await mkdir(threadRecordDir(homeDir, threadId), { recursive: true });
    await writeFile(threadMetaPath(homeDir, threadId), JSON.stringify(meta));
  };
  return { root, homeDir, workspaceRoot, row, log, metaFor, threadIds };
}

/** A journal row for the prepare: the worktrees carry their own repository, so the row's repo is only a placeholder. */
async function jobRow(root: string, workspaceRoot: string) {
  const journal = Journal.open(':memory:');
  const jobId = 'j1';
  const jobDir = join(root, 'jobs', jobId);
  await mkdir(jobDir, { recursive: true });
  journal.insertJob({ assign: assignFor('THREAD', { jobId }), leaseEpoch: 1, repoKey: 'acme/app', jobDir });
  const row = journal.getJob(jobId, 1);
  if (row === null) throw new Error('job row missing');
  return { journal, row };
}

/** The project worktrees a prepare would register, for the origin `name` of `owner/name`. */
async function originWorktree(root: string, spec: WorktreeSpec, id = 't1'): Promise<ThreadWorktreeAssign> {
  const origin = await makeOrigin(root, `origin-${spec.name}`, { files: { 'README.md': 'main\n' } });
  return { repoId: spec.repoId, owner: spec.owner, name: spec.name, defaultBranch: 'main', cloneUrl: origin.url, feature: 'f', baseRef: 'main' };
}

describe('archived PROJECT thread prune (US-011)', () => {
  test('US-011 AC-9: both worktrees are withdrawn from their clones and the thread directory goes', async () => {
    const f = await pruneFixture(['t1']);
    const app = await originWorktree(f.root, { repoId: 'r-app', owner: 'acme', name: 'app' });
    const lib = await originWorktree(f.root, { repoId: 'r-lib', owner: 'acme', name: 'lib' });
    const credentials: RepoCredentialProvider = {
      async acquireRepo() { return { ok: true, credentials: { helper: null, binDir: null } }; },
      async releaseRepo() {},
      async dropRepo() {},
    };
    const prepared = await prepareProjectWorktrees({
      git: createGit(), mutex: new RepoMutex(), credentials, row: f.row.row,
      homeDir: f.homeDir, workspaceRoot: f.workspaceRoot, threadId: 't1', identity: { owner: 'acme', repo: 'app' },
      worktrees: [app, lib], allowLocalCloneUrls: true, log: f.log,
    });
    expect(prepared.worktrees.map((entry) => entry.dir)).toEqual([
      threadProjectWorktreeDir(f.homeDir, 't1', 'acme', 'app'),
      threadProjectWorktreeDir(f.homeDir, 't1', 'acme', 'lib'),
    ]);

    const { git: tracking, calls } = recordedGit();
    await pruneArchivedThreads({ git: tracking, homeDir: f.homeDir, workspaceRoot: f.workspaceRoot, threadIds: ['t1'], activeThreadIds: [], log: f.log });

    for (const name of ['app', 'lib']) {
      const cloneDir = repoDirFor(f.workspaceRoot, 'acme', name);
      expect(await git(cloneDir, 'worktree', 'list')).not.toContain(threadProjectWorktreeDir(f.homeDir, 't1', 'acme', name));
    }
    expect(existsSync(threadDirFor(f.homeDir, 't1'))).toBe(false);
    expect(calls.some((args) => args[0] === 'worktree' && args[1] === 'remove')).toBe(true);
  });

  test('US-011 AC-10: a REPO thread whose thread.json holds only repoDir still loses its wt worktree', async () => {
    const f = await pruneFixture(['t2']);
    const origin = await makeOrigin(f.root, 'origin-repo', { files: { 'README.md': 'main\n' } });
    const cloneDir = repoDirFor(f.workspaceRoot, 'acme', 'app');
    await git(f.root, 'clone', '-q', origin.url, cloneDir);
    const prepared = await prepareThreadWorktree({
      git: createGit(), mutex: new RepoMutex(), repoKey: 'acme/app', repoDir: cloneDir, cloneUrl: origin.url,
      identity: { owner: 'acme', repo: 'app' }, credentialHelper: null, homeDir: f.homeDir, threadId: 't2',
      baseRef: 'main', feature: 'f', allowLocalCloneUrls: true,
    });
    expect(prepared.ok).toBe(true);
    expect(await readFile(threadMetaPath(f.homeDir, 't2'), 'utf8')).toBe(JSON.stringify({ repoDir: cloneDir }));

    await pruneArchivedThreads({
      git: createGit(), homeDir: f.homeDir, workspaceRoot: f.workspaceRoot, threadIds: ['t2'], activeThreadIds: [], log: f.log,
    });

    expect(await git(cloneDir, 'worktree', 'list')).not.toContain(threadWorktreeDir(f.homeDir, 't2'));
    expect(existsSync(threadDirFor(f.homeDir, 't2'))).toBe(false);
  });

  test('US-011 AC-11: an entry whose dir is outside the thread worktrees directory is skipped, logged and never given to git', async () => {
    const f = await pruneFixture(['t3']);
    const dir = threadProjectWorktreeDir(f.homeDir, 't3', 'acme', 'app');
    await f.metaFor('t3', { worktrees: [{ repoId: 'r-app', repoDir: repoDirFor(f.workspaceRoot, 'acme', 'app'), dir: join(f.root, 'elsewhere') }] });
    const { git: tracking, calls } = recordedGit();

    await pruneArchivedThreads({ git: tracking, homeDir: f.homeDir, workspaceRoot: f.workspaceRoot, threadIds: ['t3'], activeThreadIds: [], log: f.log });

    expect(calls).toEqual([]);
    expect(f.log.lines.some((line) => line.message === 'thread prune: skipped a worktree entry outside the thread worktrees directory')).toBe(true);
    expect(existsSync(threadDirFor(f.homeDir, 't3'))).toBe(false);
    expect(dir).toContain('/threads/t3/project/worktrees/');
  });

  test('US-011 AC-14: an entry whose repoDir is not under the workspace root is skipped, logged and never given to git', async () => {
    const f = await pruneFixture(['t4']);
    const dir = threadProjectWorktreeDir(f.homeDir, 't4', 'acme', 'app');
    await f.metaFor('t4', { worktrees: [{ repoId: 'r-app', repoDir: join(f.root, 'outside', 'acme', 'app'), dir }] });
    const { git: tracking, calls } = recordedGit();

    await pruneArchivedThreads({ git: tracking, homeDir: f.homeDir, workspaceRoot: f.workspaceRoot, threadIds: ['t4'], activeThreadIds: [], log: f.log });

    expect(calls).toEqual([]);
    expect(f.log.lines.some((line) => line.message === 'thread prune: skipped a worktree entry outside the workspace')).toBe(true);
    expect(existsSync(threadDirFor(f.homeDir, 't4'))).toBe(false);
  });
});

/** Any repository credential the prepare asks for is granted, and no socket is involved. */
const anyCredentials: RepoCredentialProvider = {
  async acquireRepo() { return { ok: true, credentials: { helper: null, binDir: null } }; },
  async releaseRepo() {},
  async dropRepo() {},
};

/** One worktree over a clone of a real origin: the fixture a prepare needs to reach placement. */
async function clonedFixture(threadId: string) {
  const f = await pruneFixture([threadId]);
  const origin = await makeOrigin(f.root, 'origin-app', { files: { 'README.md': 'main\n' } });
  const cloneDir = repoDirFor(f.workspaceRoot, 'acme', 'app');
  await git(f.root, 'clone', '-q', origin.url, cloneDir);
  const worktree: ThreadWorktreeAssign = {
    repoId: 'r-app', owner: 'acme', name: 'app', defaultBranch: 'main',
    cloneUrl: origin.url, feature: 'f', baseRef: 'main',
  };
  const prepare = (over: Partial<Parameters<typeof prepareProjectWorktrees>[0]> = {}) => prepareProjectWorktrees({
    git: createGit(), mutex: new RepoMutex(), credentials: anyCredentials, row: f.row.row,
    homeDir: f.homeDir, workspaceRoot: f.workspaceRoot, threadId, identity: { owner: 'acme', repo: 'app' },
    worktrees: [worktree], allowLocalCloneUrls: true, log: f.log, ...over,
  });
  const meta = async (): Promise<unknown> => JSON.parse(await readFile(threadMetaPath(f.homeDir, threadId), 'utf8')) as unknown;
  return { ...f, cloneDir, worktree, dir: threadProjectWorktreeDir(f.homeDir, threadId, 'acme', 'app'), prepare, meta };
}

describe('PROJECT worktree preparation failure cleanup (US-011 F1)', () => {
  test('US-011 F1: a registration this attempt made and then failed on is withdrawn, leaving no orphan', async () => {
    const f = await clonedFixture('t5');
    const prepared = await f.prepare({
      // A placement that registered the worktree and then refused it, as `placeWorktree` does on a conflict.
      prepareWorktree: async (input) => {
        await git(f.cloneDir, 'worktree', 'add', '--detach', '--lock', '--reason', 'koda-thread', input.dir as string, 'HEAD');
        return { ok: false, reason: 'worktree_conflict' };
      },
    });

    expect(prepared.unavailable.map((entry) => entry.repo)).toEqual(['acme/app']);
    expect(prepared.unavailable[0]?.reason).toBe('worktree_conflict');
    expect(await git(f.cloneDir, 'worktree', 'list')).not.toContain(f.dir);
    expect(existsSync(f.dir)).toBe(false);
    // Nothing is left registered, so `thread.json` names no worktree for this session either.
    expect(await f.meta()).toEqual({ worktrees: [] });
    expect(f.log.lines.some((line) => line.message === 'project worktree unavailable')).toBe(true);
  });

  test('US-011 F1: a registration that predates the attempt is kept and recorded, and the prune pass withdraws it', async () => {
    const f = await clonedFixture('t6');
    await git(f.cloneDir, 'worktree', 'add', '--detach', '--lock', '--reason', 'koda-thread', f.dir, 'HEAD');

    const prepared = await f.prepare({ prepareWorktree: async () => ({ ok: false, reason: 'worktree_conflict' }) });

    expect(prepared.unavailable).toHaveLength(1);
    expect(await git(f.cloneDir, 'worktree', 'list')).toContain(f.dir);
    expect(await f.meta()).toEqual({ worktrees: [{ repoId: 'r-app', repoDir: f.cloneDir, dir: f.dir }] });

    await pruneArchivedThreads({ git: createGit(), homeDir: f.homeDir, workspaceRoot: f.workspaceRoot, threadIds: ['t6'], activeThreadIds: [], log: f.log });

    expect(await git(f.cloneDir, 'worktree', 'list')).not.toContain(f.dir);
    expect(existsSync(threadDirFor(f.homeDir, 't6'))).toBe(false);
  });
});

/**
 * branch fix B2: `thread.json` is a merged read-modify-write, so a session that cannot prepare a worktree right now
 * (a temporary token timeout) and two openings running at once never lose a registration the prune still has to
 * withdraw.
 */
describe('PROJECT thread.json registrations (branch fix B2)', () => {
  const anyRepoCredentials: RepoCredentialProvider = {
    async acquireRepo() { return { ok: true, credentials: { helper: null, binDir: null } }; },
    async releaseRepo() {},
    async dropRepo() {},
  };

  const prepareOneFor = (f: Awaited<ReturnType<typeof pruneFixture>>, threadId: string, worktree: ThreadWorktreeAssign, credentials: RepoCredentialProvider) =>
    prepareProjectWorktrees({
      git: createGit(), mutex: new RepoMutex(), credentials, row: f.row.row,
      homeDir: f.homeDir, workspaceRoot: f.workspaceRoot, threadId, identity: { owner: 'acme', repo: 'app' },
      worktrees: [worktree], allowLocalCloneUrls: true, log: f.log,
    });

  test('B2: a credential timeout at session start keeps the registration thread.json already names, and archive withdraws it', async () => {
    const f = await pruneFixture(['t7']);
    const app = await originWorktree(f.root, { repoId: 'r-app', owner: 'acme', name: 'app' });
    const dir = threadProjectWorktreeDir(f.homeDir, 't7', 'acme', 'app');
    const cloneDir = repoDirFor(f.workspaceRoot, 'acme', 'app');
    expect((await prepareOneFor(f, 't7', app, anyRepoCredentials)).worktrees).toHaveLength(1);

    const refused: RepoCredentialProvider = {
      async acquireRepo() { return { ok: false, reason: 'git token: timeout' }; },
      async releaseRepo() {},
      async dropRepo() {},
    };
    const resumed = await prepareOneFor(f, 't7', app, refused);

    expect(resumed.worktrees).toEqual([]);
    // The agent reads a sanitized reason; the operator log keeps the full one.
    expect(resumed.unavailable).toHaveLength(1);
    expect(f.log.lines.some((line) => line.message === 'project worktree unavailable'
      && String((line.fields as { reason?: unknown } | undefined)?.reason).includes('git token: timeout'))).toBe(true);
    // The earlier registration survives the failed attempt, so the prune can withdraw the locked worktree.
    const kept = JSON.parse(await readFile(threadMetaPath(f.homeDir, 't7'), 'utf8')) as { worktrees: { repoId: string; repoDir: string; dir: string; lastUsedAt?: number }[] };
    expect(kept.worktrees[0]).toMatchObject({ repoId: 'r-app', repoDir: cloneDir, dir });
    expect(typeof kept.worktrees[0]?.lastUsedAt).toBe('number');

    await pruneArchivedThreads({ git: createGit(), homeDir: f.homeDir, workspaceRoot: f.workspaceRoot, threadIds: ['t7'], activeThreadIds: [], log: f.log });

    expect(await git(cloneDir, 'worktree', 'list')).not.toContain(dir);
  });

  test('B2: two concurrent openings both keep their registration in thread.json', async () => {
    const f = await pruneFixture(['t8']);
    const app = await originWorktree(f.root, { repoId: 'r-app', owner: 'acme', name: 'app' });
    const lib = await originWorktree(f.root, { repoId: 'r-lib', owner: 'acme', name: 'lib' });

    await Promise.all([
      prepareOneFor(f, 't8', app, anyRepoCredentials),
      prepareOneFor(f, 't8', lib, anyRepoCredentials),
    ]);

    const meta = JSON.parse(await readFile(threadMetaPath(f.homeDir, 't8'), 'utf8')) as { worktrees: Array<{ repoId: string }> };
    expect(meta.worktrees.map((entry) => entry.repoId).sort()).toEqual(['r-app', 'r-lib']);
  });

  test('B2: a delayed failed open does not drop a concurrent successful open of the same repository', async () => {
    const f = await pruneFixture(['t9']);
    const threadId = 't9';
    const cloneDir = repoDirFor(f.workspaceRoot, 'acme', 'app');
    await mkdir(join(cloneDir, '.git'), { recursive: true });
    const dir = threadProjectWorktreeDir(f.homeDir, threadId, 'acme', 'app');
    const worktree: ThreadWorktreeAssign = {
      repoId: 'r-app', owner: 'acme', name: 'app', defaultBranch: 'main',
      cloneUrl: 'https://example.invalid/acme/app.git', feature: 'f', baseRef: 'main',
    };
    const registered = new Set<string>();
    const git: Git = (() => {
      const run: Git['run'] = async (args) => {
        if (args[0] === 'worktree' && args[1] === 'list') {
          return { code: 0, stdout: [...registered].map((path) => `worktree ${path}\n`).join(''), stderr: '' };
        }
        if (args[0] === 'worktree' && args[1] === 'remove') {
          const target = args.at(-1);
          if (target !== undefined) registered.delete(target);
          return { code: 0, stdout: '', stderr: '' };
        }
        return { code: 1, stdout: '', stderr: `unexpected git call: ${args.join(' ')}` };
      };
      return {
        run,
        async ok(args, options) {
          const result = await run(args, options);
          if (result.code !== 0) throw new Error(result.stderr);
          return result.stdout;
        },
      };
    })();

    // The failed open pauses in credential release: the window the race was reproduced in.
    let releaseFailed!: () => void;
    const failedGate = new Promise<void>((resolveGate) => { releaseFailed = resolveGate; });
    let atRelease!: () => void;
    const releaseStarted = new Promise<void>((resolveStart) => { atRelease = resolveStart; });
    const failingCredentials: RepoCredentialProvider = {
      async acquireRepo() { return { ok: true, credentials: { helper: null, binDir: null } }; },
      async releaseRepo() { atRelease(); await failedGate; },
      async dropRepo() {},
    };
    const succeededCalls = { acquire: 0 };
    const succeedingCredentials: RepoCredentialProvider = {
      async acquireRepo() { succeededCalls.acquire += 1; return { ok: true, credentials: { helper: null, binDir: null } }; },
      async releaseRepo() {},
      async dropRepo() {},
    };
    const prepareFor = (
      credentials: RepoCredentialProvider,
      prepareWorktree: NonNullable<PrepareProjectWorktreesInput['prepareWorktree']>,
    ) => prepareProjectWorktrees({
      git, mutex: new RepoMutex(), credentials, row: f.row.row, homeDir: f.homeDir,
      workspaceRoot: f.workspaceRoot, threadId, identity: { owner: 'acme', repo: 'app' },
      worktrees: [worktree], allowLocalCloneUrls: true, log: f.log, prepareWorktree,
    });

    const failed = prepareFor(failingCredentials, async () => ({ ok: false, reason: 'worktree_conflict' }));
    await releaseStarted;
    const succeeded = prepareFor(succeedingCredentials, async () => {
      registered.add(dir);
      return { ok: true, worktree: dir, tipSha: 'abc123', stale: false };
    });

    // While the failed attempt is paused it holds the repository's preparation lock, so the successful open has not
    // even acquired its credential yet. (Without the lock it starts inside `prepareProjectWorktrees` synchronously.)
    expect(succeededCalls.acquire).toBe(0);

    releaseFailed();
    const [failedResult, succeededResult] = await Promise.all([failed, succeeded]);
    expect(failedResult.worktrees).toEqual([]);
    expect(succeededResult.worktrees.map((entry) => entry.dir)).toEqual([dir]);
    // The successful open's registration survives in the shared clone and in thread.json.
    expect(registered.has(dir)).toBe(true);
    const saved = JSON.parse(await readFile(threadMetaPath(f.homeDir, threadId), 'utf8')) as { worktrees: { repoId: string; repoDir: string; dir: string; lastUsedAt?: number }[] };
    expect(saved.worktrees[0]).toMatchObject({ repoId: 'r-app', repoDir: cloneDir, dir });
    expect(typeof saved.worktrees[0]?.lastUsedAt).toBe('number');
  });
});

/**
 * US-006 (R-L4): an open that is cancelled stops preparing — the loop prepares nothing more and a credential wait is
 * told to stop too, so a cancelled open does not hold the repository mutex or a wanted token.
 */
describe('PROJECT worktree preparation abort signal (US-006)', () => {
  test('US-006 AC-6: an already aborted signal prepares no worktree and asks for no credential', async () => {
    const f = await pruneFixture(['taborted']);
    const app = await originWorktree(f.root, { repoId: 'r-app', owner: 'acme', name: 'app' });
    const prepared: unknown[] = [];
    const acquired: string[] = [];
    const credentials: RepoCredentialProvider = {
      async acquireRepo(_row, repo) { acquired.push(repo.repoId); return { ok: true, credentials: { helper: null, binDir: null } }; },
      async releaseRepo() {},
      async dropRepo() {},
    };

    const preparedWorktrees = await prepareProjectWorktrees({
      git: createGit(), mutex: new RepoMutex(), credentials, row: f.row.row,
      homeDir: f.homeDir, workspaceRoot: f.workspaceRoot, threadId: 'taborted', identity: { owner: 'acme', repo: 'app' },
      worktrees: [app], allowLocalCloneUrls: true, log: f.log,
      signal: AbortSignal.abort(),
      prepareWorktree: async (input) => { prepared.push(input); return { ok: false, reason: 'must not run' }; },
    });

    expect(preparedWorktrees).toEqual({ worktrees: [], unavailable: [], staleRepoIds: [] });
    expect(prepared).toEqual([]);
    expect(acquired).toEqual([]);
  });

  test('US-006: a credential wait is told to stop once the signal aborts', async () => {
    const f = await pruneFixture(['tcred']);
    const app = await originWorktree(f.root, { repoId: 'r-app', owner: 'acme', name: 'app' });
    const cancel = new AbortController();
    const answers: boolean[] = [];
    const credentials: RepoCredentialProvider = {
      async acquireRepo(_row, _repo, options) {
        answers.push(options.isCancelled?.() === true);
        cancel.abort();
        answers.push(options.isCancelled?.() === true);
        return { ok: false, reason: 'git token: cancelled' };
      },
      async releaseRepo() {},
      async dropRepo() {},
    };

    const preparedWorktrees = await prepareProjectWorktrees({
      git: createGit(), mutex: new RepoMutex(), credentials, row: f.row.row,
      homeDir: f.homeDir, workspaceRoot: f.workspaceRoot, threadId: 'tcred', identity: { owner: 'acme', repo: 'app' },
      worktrees: [app], allowLocalCloneUrls: true, log: f.log, signal: cancel.signal,
    });

    expect(answers).toEqual([false, true]);
    expect(preparedWorktrees.worktrees).toEqual([]);
    expect(preparedWorktrees.unavailable).toHaveLength(1);
  });
});
