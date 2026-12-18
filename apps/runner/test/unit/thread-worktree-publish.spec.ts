import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentSession } from '@nathapp/nax-agent';
import type { ThreadAssign, ThreadPublishedPr, ThreadWorktreeAssign } from '@nathapp/fleet-protocol';
import type { RepoCredentialProvider } from '../../src/credentials/broker';
import { createGit } from '../../src/executor/git';
import { Journal } from '../../src/journal/journal';
import { createMemoryLogger } from '../../src/logger';
import { repoDirFor } from '../../src/paths/safe-segment';
import { parseAssign } from '../../src/supervisor/assign-parser';
import { RepoMutex } from '../../src/supervisor/repo-mutex';
import { prepareProjectWorktrees } from '../../src/thread/project-worktrees';
import { publishThreadDocs } from '../../src/thread/thread-publish';
import type { ThreadPullRequestInput } from '../../src/thread/thread-publish-pr';
import { ThreadJobRun, type ThreadHostDeps, type ThreadOpenInput, type ThreadPublishResult } from '../../src/thread/thread-job-run';
import { threadProjectWorktreeDir, threadWorktreeDir } from '../../src/thread/thread-paths';
import { pushThreadBranch } from '../../src/thread/thread-push';
import { assignFor } from '../helpers/assign';
import { git, isolateGit, makeOrigin, pushCommit, type Origin } from '../helpers/git-fixture';
import { startThreadRun } from '../helpers/thread-running';
import { waitFor } from '../helpers/wait';

/**
 * US-013: publication, live publication and Discard address one worktree of a PROJECT thread — the one a PUBLISH or
 * DISCARD assign names with `targetRepoId`, or the one a `THREAD_PUBLISH` payload names with `repoId`. Real git over
 * two fixture origins (r1 = acme/app on feat/f1, r2 = acme/lib on feat/f2), with only the credential and PR-step
 * seams substituted.
 */
beforeAll(isolateGit);
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

const threadId = 't-wt';
const jobId = 'j-wt';
const tuning = {
  threadIdleMs: 60_000, threadHeartbeatMs: 30_000, threadWakeGapMs: 0, threadSearchTimeoutMs: 1_000,
  threadSkillFetchTimeoutMs: 1_000, logDrainTimeoutMs: 1_000, threadCloseTimeoutMs: 10_000, threadRunningAckPollMs: 250,
  threadRunningAckWaitMs: 0,
};
const CREATED: ThreadPublishedPr = { url: 'https://github.com/acme/app/pull/12', number: 12, created: true };
const turnEnd = { type: 'turn_end', sessionId: threadId, turnId: 'turn-1', at: new Date(0).toISOString(), status: 'completed' } as never;
const idleSession = (): AgentSession => ({
  id: threadId, backend: { kind: 'native', capabilities: {} }, lastTurn: undefined,
  async *send() { yield turnEnd; }, answer: () => 'accepted', cancel: () => undefined, close: async () => undefined,
});

/** An origin the fixture made; a missing one is a fixture bug, not a case under test. */
function originFor(origins: Record<string, Origin>, name: string): Origin {
  const origin = origins[name];
  if (origin === undefined) throw new Error(`fixture origin ${name} missing`);
  return origin;
}

/** One repository of the fixture project. */
interface RepoSpec { readonly repoId: string; readonly owner: string; readonly name: string; readonly feature: string }
const APP: RepoSpec = { repoId: 'r1', owner: 'acme', name: 'app', feature: 'f1' };
const LIB: RepoSpec = { repoId: 'r2', owner: 'acme', name: 'lib', feature: 'f2' };
const SPECS: readonly RepoSpec[] = [APP, LIB];

const repoCredentialCalls: Array<{ repoId: string; cloneUrl: string }> = [];
const anyRepoCredentials = (): RepoCredentialProvider => ({
  async acquireRepo(_row, repo) { repoCredentialCalls.push(repo); return { ok: true, credentials: { helper: null, binDir: null } }; },
  async releaseRepo() {},
  async dropRepo() {},
});

const threadBase = (over: Partial<ThreadAssign> = {}): ThreadAssign => ({
  threadId, action: 'SESSION', kind: 'PROJECT', feature: `thread-${threadId}`, resume: false,
  instructions: 'be helpful', backend: { kind: 'native', model: 'test' }, skills: [], initialMessage: null, ...over,
});

const worktreesOf = (origins: Record<string, Origin>): ThreadWorktreeAssign[] => SPECS.map((spec) => ({
  repoId: spec.repoId, owner: spec.owner, name: spec.name, defaultBranch: 'main', cloneUrl: originFor(origins, spec.name).url,
  feature: spec.feature, baseRef: 'main',
}));

/**
 * The ASSIGN's thread block of a PROJECT PUBLISH or DISCARD job, as the API builds it: the addressed worktree row
 * (its own feature `f2`), the turn's `targetRepoId`, and the thread's `thread-<id>` placeholder feature — a PROJECT
 * thread has no feature of its own, so the worktree row is the only place the runner learns the branch.
 */
const projectActionThread = (
  f: Fixture, action: 'PUBLISH' | 'DISCARD', over: Partial<ThreadAssign> = {},
): Partial<ThreadAssign> => ({
  action,
  targetRepoId: LIB.repoId,
  worktrees: [worktreeEntryFor(f.origins, LIB.repoId)],
  ...over,
});

const worktreeEntryFor = (origins: Record<string, Origin>, repoId: string): ThreadWorktreeAssign => {
  const entry = worktreesOf(origins).find((candidate) => candidate.repoId === repoId);
  if (entry === undefined) throw new Error(`fixture worktree ${repoId} missing`);
  return entry;
};

interface Fixture {
  readonly root: string;
  readonly homeDir: string;
  readonly workspaceRoot: string;
  readonly origins: Record<string, Origin>;
  /** `threads/<id>/project/worktrees/acme/<name>` */
  worktreeDir(name: string): string;
  /** The shared clone `repoDirFor(workspaceRoot, acme, name)`. */
  cloneDir(name: string): string;
  /** The prepared worktree of `name` with a file in it, uncommitted. */
  write(name: string, path: string, content: string): Promise<void>;
  read(name: string, path: string): Promise<string>;
}

/** The runner home and workspace with one bare origin per fixture repository (nothing prepared yet). */
async function fixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'thread-wt-publish-'));
  const homeDir = join(root, 'home');
  const workspaceRoot = join(root, 'workspace');
  const origins: Record<string, Origin> = {};
  for (const spec of SPECS) {
    origins[spec.name] = await makeOrigin(root, `origin-${spec.name}`, { files: { 'README.md': `${spec.name} main\n` } });
  }
  cleanups.push(async () => { await rm(root, { recursive: true, force: true }); });
  const worktreeDir = (name: string): string => threadProjectWorktreeDir(homeDir, threadId, 'acme', name);
  return {
    root, homeDir, workspaceRoot, origins, worktreeDir,
    cloneDir: (name) => repoDirFor(workspaceRoot, 'acme', name),
    async write(name, path, content) {
      await mkdir(join(worktreeDir(name), path, '..'), { recursive: true });
      await writeFile(join(worktreeDir(name), path), content);
    },
    read: (name, path) => readFile(join(worktreeDir(name), path), 'utf8'),
  };
}

/** Every worktree is prepared as a session prepares it: registered in the shared clone of its repository. */
async function prepareProject(f: Fixture): Promise<void> {
  const journal = Journal.open(':memory:');
  try {
    journal.insertJob({
      assign: assignFor('THREAD', { jobId: 'prep', thread: threadBase({ worktrees: worktreesOf(f.origins) }) }),
      leaseEpoch: 1, repoKey: 'acme/app', jobDir: join(f.workspaceRoot, '.jobs', 'prep'),
    });
    const row = journal.getJob('prep', 1);
    if (row === null) throw new Error('prepare row missing');
    const prepared = await prepareProjectWorktrees({
      git: createGit(), mutex: new RepoMutex(), credentials: anyRepoCredentials(), row,
      homeDir: f.homeDir, workspaceRoot: f.workspaceRoot, threadId, identity: { owner: 'acme', repo: 'app' },
      worktrees: worktreesOf(f.origins), allowLocalCloneUrls: true,
    });
    expect(prepared.worktrees.map((entry) => entry.repo)).toEqual(['acme/app', 'acme/lib']);
  } finally {
    journal.close();
  }
}

async function streamLines(path: string): Promise<Array<Record<string, unknown>>> {
  const text = await readFile(path, 'utf8').catch(() => '');
  const trimmed = text.trim();
  return trimmed === '' ? [] : trimmed.split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
}

interface SessionOptions {
  readonly publish?: (input: Record<string, unknown>) => Promise<ThreadPublishResult>;
  readonly prStep?: (input: ThreadPullRequestInput) => Promise<ThreadPublishedPr>;
  /** The ASSIGN's worktrees, when a case needs fields the fixture's default entries do not carry. */
  readonly worktrees?: ThreadWorktreeAssign[];
}

/** A running PROJECT SESSION over the fixture's prepared worktrees, with the publish and PR seams spied on. */
async function session(f: Fixture, options: SessionOptions = {}) {
  const journal = Journal.open(':memory:');
  const jobDir = join(f.workspaceRoot, '.jobs', jobId);
  await mkdir(jobDir, { recursive: true });
  const worktrees = options.worktrees ?? worktreesOf(f.origins);
  journal.insertJob({
    assign: assignFor('THREAD', { jobId, thread: threadBase({ worktrees }), ref: 'main' }),
    leaseEpoch: 1, repoKey: 'acme/app', jobDir,
  });
  const stream = join(jobDir, 'thread-events.jsonl');
  const opens: ThreadOpenInput[] = [];
  const publishInputs: Array<Record<string, unknown>> = [];
  const prInputs: ThreadPullRequestInput[] = [];
  const host: ThreadHostDeps & { repoCredentials: RepoCredentialProvider } = {
    sessions: { async open(input) { opens.push(input); return { ok: true as const, session: idleSession(), resumed: false }; } },
    credentials: { async acquire() { return { ok: true as const, credentials: { helper: '/job/git-cred', binDir: null } }; }, async release() {} },
    repoCredentials: anyRepoCredentials(),
    git: createGit(),
    homeDir: f.homeDir, workspaceRoot: f.workspaceRoot, allowLocalCloneUrls: true,
    async ensureSkills() { return { ok: true as const }; },
    ...(options.publish === undefined ? {} : {
      async publish(input: Record<string, unknown>) {
        publishInputs.push(input);
        return options.publish?.(input) ?? { ok: false as const, reason: 'unexpected' };
      },
    }),
    ...(options.prStep === undefined ? {} : {
      async publishPullRequest(input: ThreadPullRequestInput) { prInputs.push(input); return options.prStep?.(input) ?? CREATED; },
    }),
  };
  const run = new ThreadJobRun({
    journal, host, mutex: new RepoMutex(), log: createMemoryLogger(), now: () => new Date('2026-01-01T00:00:00.000Z'),
    sleep: async () => undefined, logs: { register() {}, wake() {}, async drain() { return 'drained' as const; }, stopJob() {} }, tuning,
  }, jobId, 1);
  const { started } = await startThreadRun({ run, journal, jobDir }, jobId, 1);
  cleanups.push(async () => { run.halt(); await started; journal.close(); });
  return {
    run, journal, opens, publishInputs, prInputs, lines: () => streamLines(stream),
    async finish() { run.halt(); await started; },
  };
}

interface ActionOptions {
  readonly action: 'PUBLISH' | 'DISCARD';
  /**
   * The thread block the ASSIGN carries, in the API's production shape: a PROJECT action carries the addressed
   * worktree row plus `targetRepoId`, and the thread's `thread-<id>` placeholder feature.
   */
  readonly thread: Partial<ThreadAssign>;
  /** The job's own repository, which for a PUBLISH or DISCARD job is the worktree's repository. */
  readonly repo?: RepoSpec;
  /** The PR step's answer; absent, the publication creates a draft PR without pushing anything. */
  readonly prStep?: (input: ThreadPullRequestInput) => Promise<ThreadPublishedPr>;
}

/** A no-session PUBLISH or DISCARD THREAD job over the fixture. */
async function action(f: Fixture, options: ActionOptions) {
  const journal = Journal.open(':memory:');
  const repo = options.repo ?? LIB;
  const jobDir = join(f.workspaceRoot, '.jobs', jobId);
  await mkdir(jobDir, { recursive: true });
  const stream = join(jobDir, 'thread-events.jsonl');
  // #675: the ASSIGN goes through the real parser, as `CommandHandler` does, so a parser rule that refuses the
  // production shape fails here instead of only on a live runner.
  const parsed = parseAssign({
    commandId: 'c1', type: 'ASSIGN', jobId, leaseEpoch: 1,
    payload: assignFor('THREAD', {
      jobId, ref: 'main',
      repo: { provider: 'github', owner: repo.owner, name: repo.name, defaultBranch: 'main', cloneUrl: originFor(f.origins, repo.name).url },
      thread: threadBase({ action: options.action, ...options.thread }),
    }) as never,
  }, { allowLocalCloneUrls: true });
  if (!parsed.ok) throw new Error(`ASSIGN refused by the parser: ${parsed.detail}`);
  journal.insertJob({ assign: parsed.assign, leaseEpoch: 1, repoKey: `${repo.owner}/${repo.name}`, jobDir });
  const publishInputs: Array<Record<string, unknown>> = [];
  const prInputs: ThreadPullRequestInput[] = [];
  const host: ThreadHostDeps & { repoCredentials: RepoCredentialProvider } = {
    sessions: { async open() { throw new Error('an action job opens no session'); } },
    credentials: { async acquire() { return { ok: true as const, credentials: { helper: '/job/git-cred', binDir: null } }; }, async release() {} },
    repoCredentials: anyRepoCredentials(),
    git: createGit(),
    homeDir: f.homeDir, workspaceRoot: f.workspaceRoot, allowLocalCloneUrls: true,
    async ensureSkills() { throw new Error('an action job fetches no skills'); },
    // A recording double that runs the real publisher, so the publication is real and its inputs visible.
    async publish(input: Record<string, unknown>) {
      publishInputs.push(input);
      return publishThreadDocs(input as never);
    },
    async publishPullRequest(input: ThreadPullRequestInput) {
      prInputs.push(input);
      return options.prStep === undefined ? CREATED : options.prStep(input);
    },
  };
  const run = new ThreadJobRun({
    journal, host, mutex: new RepoMutex(), log: createMemoryLogger(), now: () => new Date('2026-01-01T00:00:00.000Z'),
    sleep: async () => undefined, logs: { register() {}, wake() {}, async drain() { return 'drained' as const; }, stopJob() {} }, tuning,
  }, jobId, 1);
  cleanups.push(async () => { journal.close(); });
  await run.start('prepare');
  return { journal, publishInputs, prInputs, lines: () => streamLines(stream), run };
}

/** Whether `ref` exists in the clone of `name`. */
async function hasRef(f: Fixture, name: string, ref: string): Promise<boolean> {
  return git(f.cloneDir(name), 'show-ref', '--verify', '--quiet', ref).then(() => true, () => false);
}

describe('PUBLISH and DISCARD jobs name one worktree (US-013)', () => {
  test('AC-1: a PUBLISH job targeting r2 commits and pushes the r2 worktree on feat/f2, leaving r1 alone', async () => {
    const f = await fixture();
    await prepareProject(f);
    await f.write('lib', 'docs/a.md', 'r2 document\n');
    await f.write('app', 'docs/b.md', 'r1 work in progress\n');

    const ctx = await action(f, {
      action: 'PUBLISH',
      // The production-shaped ASSIGN: the worktree row the turn addresses, and the thread's placeholder feature.
      thread: projectActionThread(f, 'PUBLISH', { openPr: true, prBody: 'Ship r2' }),
      // The PR step of the job pushes its worktree's branch to its own repository; an unauthenticated `file://`
      // origin needs no helper, so the push is real and lands on the r2 origin.
      prStep: async (input) => {
        const pushed = await pushThreadBranch({
          git: createGit(), worktree: input.worktree, feature: input.feature,
          cloneUrl: originFor(f.origins, 'lib').url, credentialHelper: null,
          timeoutMs: () => 30_000, sleep: async () => undefined, isCancelled: () => false,
        });
        return pushed.kind === 'pushed' ? CREATED : { error: 'push_failed' };
      },
    });

    // The publication addressed r2's worktree over r2's repository key, on the worktree's own feature `f2` — never
    // the thread's `thread-<id>` placeholder.
    expect(ctx.publishInputs).toHaveLength(1);
    expect(ctx.publishInputs[0]).toMatchObject({
      worktree: f.worktreeDir('lib'), repoKey: 'acme/lib', feature: 'f2', repoId: LIB.repoId,
      identity: { name: 'koda-fleet[bot]', email: 'koda-fleet[bot]@users.noreply.github.com' },
    });
    expect(await git(f.cloneDir('lib'), 'show', 'refs/heads/feat/f2:docs/a.md')).toBe('r2 document');
    expect(await hasRef(f, 'lib', `refs/heads/feat/thread-${threadId}`)).toBe(false);
    // feat/f2 reached the r2 origin, and the PR step ran for that worktree with the job's own r2 repository.
    expect(await git(originFor(f.origins, 'lib').dir, 'show', 'refs/heads/feat/f2:docs/a.md')).toBe('r2 document');
    expect(ctx.prInputs).toHaveLength(1);
    expect(ctx.prInputs[0]).toMatchObject({ worktree: f.worktreeDir('lib'), feature: 'f2', prBody: 'Ship r2' });
    expect(ctx.prInputs[0]?.row.assign.repo).toMatchObject({ owner: 'acme', name: 'lib' });
    // r1 has uncommitted work: neither its content nor its branch is touched.
    expect(await hasRef(f, 'app', 'refs/heads/feat/f1')).toBe(false);
    expect(await f.read('app', 'docs/b.md')).toBe('r1 work in progress\n');
  });

  test('AC-2: a DISCARD job targeting r2 resets the r2 worktree to feat/f2\'s tip and keeps r1\'s uncommitted file', async () => {
    const f = await fixture();
    await prepareProject(f);
    // feat/f2 in the r2 clone carries a commit of its own, so the tip a discard re-detaches to is distinguishable
    // from origin/main — which is what a discard on the wrong feature would reach.
    const base = await git(f.worktreeDir('lib'), 'rev-parse', 'HEAD');
    await f.write('lib', 'docs/on-branch.md', 'on feat/f2\n');
    await git(f.worktreeDir('lib'), 'add', 'docs/on-branch.md');
    await git(f.worktreeDir('lib'), 'commit', '-q', '-m', 'on feat/f2');
    const tip = await git(f.worktreeDir('lib'), 'rev-parse', 'HEAD');
    await git(f.cloneDir('lib'), 'branch', 'feat/f2', tip);
    await git(f.worktreeDir('lib'), 'checkout', '--detach', base);
    await f.write('lib', 'docs/a.md', 'r2 unpublished\n');
    await f.write('app', 'docs/b.md', 'r1 work in progress\n');

    await action(f, { action: 'DISCARD', thread: projectActionThread(f, 'DISCARD') });

    expect(await git(f.worktreeDir('lib'), 'status', '--porcelain')).toBe('');
    expect(await Bun.file(join(f.worktreeDir('lib'), 'docs/a.md')).exists()).toBe(false);
    // Re-detached at feat/f2's tip, not at origin/main: the discard used the worktree's feature, not the thread's.
    expect(await git(f.worktreeDir('lib'), 'rev-parse', 'HEAD')).toBe(tip);
    expect(await f.read('lib', 'docs/on-branch.md')).toBe('on feat/f2\n');
    expect(await f.read('app', 'docs/b.md')).toBe('r1 work in progress\n');
  });

  test('AC-8: the discarded line of a PROJECT worktree discard carries its repoId', async () => {
    const f = await fixture();
    await prepareProject(f);
    await f.write('lib', 'docs/a.md', 'r2 unpublished\n');

    const ctx = await action(f, { action: 'DISCARD', thread: projectActionThread(f, 'DISCARD') });

    const lines = await ctx.lines();
    expect(lines).toContainEqual(expect.objectContaining({ type: 'discarded', repoId: 'r2' }));
    expect(lines.some((line) => line.type === 'discard_failed')).toBe(false);
  });

  test('AC-10: a REPO thread\'s PUBLISH job with no targetRepoId still publishes threads/<id>/wt', async () => {
    const f = await fixture();
    // A REPO thread's single worktree, registered in the shared clone exactly as a REPO session prepares it.
    const cloneDir = f.cloneDir('app');
    await git(f.root, 'clone', '-q', originFor(f.origins, 'app').url, cloneDir);
    const worktree = threadWorktreeDir(f.homeDir, threadId);
    await mkdir(join(f.homeDir, 'threads', threadId), { recursive: true });
    await git(cloneDir, 'worktree', 'add', '--detach', worktree, 'HEAD');
    await mkdir(join(worktree, 'docs'), { recursive: true });
    await writeFile(join(worktree, 'docs/a.md'), 'repo thread document\n');

    const ctx = await action(f, {
      action: 'PUBLISH', repo: APP, thread: { kind: 'REPO', feature: 'divide', targetRepoId: undefined },
    });

    expect(ctx.publishInputs[0]).toMatchObject({ worktree, repoKey: 'acme/app', feature: 'divide' });
    expect(await git(cloneDir, 'show', 'refs/heads/feat/divide:docs/a.md')).toBe('repo thread document');
    const published = (await ctx.lines()).find((line) => line.type === 'published');
    expect(published).toMatchObject({ type: 'published', paths: ['docs/a.md'] });
    expect(published).not.toHaveProperty('repoId');
  });

  test('a PROJECT action assign carrying no worktree row (an older API) falls back to the thread feature', async () => {
    const f = await fixture();
    await prepareProject(f);
    await f.write('lib', 'docs/a.md', 'r2 document\n');

    const ctx = await action(f, {
      action: 'PUBLISH',
      // The older API's shape: `targetRepoId` and the thread's placeholder feature, with no worktree row to read.
      thread: { targetRepoId: LIB.repoId, feature: `thread-${threadId}` },
    });

    // The worktree is still the PROJECT layout of the job's repository; only the feature falls back.
    expect(ctx.publishInputs[0]).toMatchObject({ worktree: f.worktreeDir('lib'), repoKey: 'acme/lib', feature: `thread-${threadId}` });
    expect(await git(f.cloneDir('lib'), 'show', `refs/heads/feat/thread-${threadId}:docs/a.md`)).toBe('r2 document');
  });
});

describe('live publish of one PROJECT worktree (US-013)', () => {
  test('AC-3: THREAD_PUBLISH with { repoId: r1 } is accepted and publishes the r1 worktree', async () => {
    const f = await fixture();
    await prepareProject(f);
    await f.write('app', 'docs/a.md', 'r1 document\n');
    await f.write('lib', 'docs/b.md', 'r2 work in progress\n');
    const ctx = await session(f);

    expect(ctx.run.command('THREAD_PUBLISH', { repoId: 'r1' })).toEqual({ result: 'ok' });
    await waitFor(async () => (await ctx.lines()).some((line) => line.type === 'published'), { message: 'no published line' });

    expect(await git(f.cloneDir('app'), 'show', 'refs/heads/feat/f1:docs/a.md')).toBe('r1 document');
    // r2's worktree keeps its uncommitted file and gains no branch.
    expect(await f.read('lib', 'docs/b.md')).toBe('r2 work in progress\n');
    expect(await hasRef(f, 'lib', 'refs/heads/feat/f2')).toBe(false);
    expect((await ctx.lines()).find((line) => line.type === 'published')).toMatchObject({ repoId: 'r1' });
    await ctx.finish();
  });

  test('AC-4: THREAD_PUBLISH naming no worktree of the PROJECT session is rejected no_worktree', async () => {
    const f = await fixture();
    await prepareProject(f);
    const ctx = await session(f);

    expect(ctx.run.command('THREAD_PUBLISH', { repoId: 'r-unknown' })).toEqual({ result: 'rejected', detail: 'no_worktree' });
    // A payload that names no repository at all names no worktree either.
    expect(ctx.run.command('THREAD_PUBLISH', {})).toEqual({ result: 'rejected', detail: 'no_worktree' });
    // A PR request naming no worktree is refused the same way, and reserves nothing.
    expect(ctx.run.command('THREAD_PUBLISH', { repoId: 'r-unknown', openPr: true, prBody: 'b' })).toEqual({ result: 'rejected', detail: 'no_worktree' });
    // Nothing was published either: only the session's own start and todo lines are on the stream.
    expect((await ctx.lines()).filter((line) => line.type === 'published' || line.type === 'publish_failed')).toEqual([]);
    expect(ctx.run.command('THREAD_PUBLISH', { repoId: 'r1' })).toEqual({ result: 'ok' });
    await ctx.finish();
  });

  test('AC-5: THREAD_PUBLISH on a running WORKSPACE session is still rejected not_repo_thread', async () => {
    const f = await fixture();
    const journal = Journal.open(':memory:');
    const jobDir = join(f.workspaceRoot, '.jobs', jobId);
    await mkdir(jobDir, { recursive: true });
    journal.insertJob({
      assign: assignFor('THREAD', { jobId, thread: threadBase({ kind: 'WORKSPACE' }) }),
      leaseEpoch: 1, repoKey: 'acme/app', jobDir,
    });
    const host: ThreadHostDeps & { repoCredentials: RepoCredentialProvider } = {
      sessions: { async open() { return { ok: true as const, session: idleSession(), resumed: false }; } },
      credentials: { async acquire() { return { ok: true as const, credentials: { helper: null, binDir: null } }; }, async release() {} },
      repoCredentials: anyRepoCredentials(),
      git: createGit(), homeDir: f.homeDir, workspaceRoot: f.workspaceRoot, allowLocalCloneUrls: true,
      async ensureSkills() { return { ok: true as const }; },
    };
    const run = new ThreadJobRun({
      journal, host, mutex: new RepoMutex(), log: createMemoryLogger(), now: () => new Date('2026-01-01T00:00:00.000Z'),
      sleep: async () => undefined, logs: { register() {}, wake() {}, async drain() { return 'drained' as const; }, stopJob() {} }, tuning,
    }, jobId, 1);
    const { started } = await startThreadRun({ run, journal, jobDir }, jobId, 1);
    try {
      expect(run.command('THREAD_PUBLISH', {})).toEqual({ result: 'rejected', detail: 'not_repo_thread' });
      expect(run.command('THREAD_PUBLISH', { repoId: 'r1' })).toEqual({ result: 'rejected', detail: 'not_repo_thread' });
    } finally {
      run.halt();
      await started;
      journal.close();
    }
  });

  test('AC-6: the published line written for a PROJECT worktree publish carries its repoId', async () => {
    const f = await fixture();
    await prepareProject(f);
    const published: ThreadPublishResult = { ok: true, sha: 'b'.repeat(40), paths: ['docs/a.md'], ignored: [], specPresent: true };
    const ctx = await session(f, { publish: async () => published });

    expect(ctx.run.command('THREAD_PUBLISH', { repoId: 'r2' })).toEqual({ result: 'ok' });
    await waitFor(async () => (await ctx.lines()).some((line) => line.type === 'published'), { message: 'no published line' });

    expect(ctx.publishInputs[0]).toMatchObject({ worktree: f.worktreeDir('lib'), repoKey: 'acme/lib', feature: 'f2', repoId: LIB.repoId });
    expect((await ctx.lines()).find((line) => line.type === 'published')).toEqual({
      type: 'published', at: '2026-01-01T00:00:00.000Z', sha: published.sha, paths: ['docs/a.md'], ignored: [], specPresent: true, repoId: 'r2',
    });
    await ctx.finish();
  });

  test('AC-7: the write_doc line written for a PROJECT worktree write carries its repoId', async () => {
    const f = await fixture();
    await prepareProject(f);
    const ctx = await session(f);
    const write = ctx.opens[0]?.tools?.find((tool) => tool.name === 'write_doc');
    if (write === undefined) throw new Error('missing write_doc');

    const reply = await write.run({ repo: 'acme/app', path: '.nax/features/f1/spec.md', content: '# spec\n' },
      { sessionId: threadId, toolCallId: 'call1', signal: new AbortController().signal });

    expect(reply.isError).toBeUndefined();
    expect(await f.read('app', '.nax/features/f1/spec.md')).toBe('# spec\n');
    expect(await ctx.lines()).toContainEqual(expect.objectContaining({
      type: 'write_doc', path: '.nax/features/f1/spec.md', bytes: 7, repoId: 'r1',
    }));
    await ctx.finish();
  });

  test('AC-9: session_started lists staleRepoIds for a PROJECT worktree whose preparation was stale', async () => {
    const f = await fixture();
    await prepareProject(f);
    // r2's origin moves on and its worktree has a local edit the new tip would overwrite: its preparation is stale.
    await pushCommit(f.root, originFor(f.origins, 'lib').url, 'main', 'README.md', 'lib main moved on\n');
    await writeFile(join(f.worktreeDir('lib'), 'README.md'), 'local edit\n');

    const ctx = await session(f);

    const started = (await ctx.lines()).find((line) => line.type === 'session_started');
    expect(started).toMatchObject({ type: 'session_started', staleRepoIds: ['r2'] });
    await ctx.finish();
  });

  test('AC-11: THREAD_PUBLISH with { repoId: r1, openPr: true, prBody } runs the PR step for r1\'s owner and name', async () => {
    const f = await fixture();
    await prepareProject(f);
    await f.write('app', 'docs/a.md', 'r1 document\n');
    const ctx = await session(f, { prStep: async () => CREATED });

    expect(ctx.run.command('THREAD_PUBLISH', { repoId: 'r1', openPr: true, prBody: 'Ship r1' })).toEqual({ result: 'ok' });
    await waitFor(() => ctx.prInputs.length === 1, { message: 'the PR step never ran' });

    expect(ctx.prInputs[0]).toMatchObject({
      worktree: f.worktreeDir('app'), feature: 'f1', prBody: 'Ship r1',
      repo: { repoId: 'r1', slug: 'acme/app', cloneUrl: originFor(f.origins, 'app').url, baseRef: 'main' },
    });
    await waitFor(async () => (await ctx.lines()).some((line) => line.type === 'published'), { message: 'no published line' });
    expect((await ctx.lines()).find((line) => line.type === 'published')).toMatchObject({ repoId: 'r1', pr: CREATED });
    await ctx.finish();
  });

  /**
   * branch fix B4: a live publication of a worktree on another forge than the session job's anchor repository hands
   * the PR step the target worktree's own provider and host, so the forge CLI is that repository's.
   */
  test('B4: a live publish of a GitLab worktree under a GitHub anchor gives the PR step the worktree\'s own forge', async () => {
    const f = await fixture();
    await prepareProject(f);
    await f.write('lib', 'docs/b.md', 'r2 document\n');
    const worktrees = worktreesOf(f.origins).map((entry) => entry.repoId === LIB.repoId
      ? { ...entry, provider: 'gitlab' as const, host: 'https://gitlab.com' }
      : entry);
    const ctx = await session(f, { prStep: async () => CREATED, worktrees });

    expect(ctx.run.command('THREAD_PUBLISH', { repoId: LIB.repoId, openPr: true, prBody: 'Ship lib' })).toEqual({ result: 'ok' });
    await waitFor(() => ctx.prInputs.length === 1, { message: 'the PR step never ran' });

    expect(ctx.prInputs[0]?.repo).toMatchObject({
      repoId: LIB.repoId, slug: 'acme/lib', provider: 'gitlab', host: 'https://gitlab.com', baseRef: 'main',
    });
    await ctx.finish();
  });
});
