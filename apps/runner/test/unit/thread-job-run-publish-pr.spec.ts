import { afterAll, expect, test } from 'bun:test';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentSession, SessionEvent } from '@nathapp/nax-agent';
import type { ThreadAssign, ThreadPublishedPr } from '@nathapp/fleet-protocol';
import type { Git } from '../../src/executor/git';
import { StoppedError } from '../../src/executor/config-job/types';
import { Journal } from '../../src/journal/journal';
import { createMemoryLogger } from '../../src/logger';
import { ThreadJobRun, type ThreadPublishResult } from '../../src/thread/thread-job-run';
import type { ThreadPullRequestInput } from '../../src/thread/thread-publish-pr';
import { threadWorktreeDir } from '../../src/thread/thread-paths';
import { assignFor } from '../helpers/assign';
import { manualClock } from '../helpers/manual-clock';
import { startThreadRun } from '../helpers/thread-running';
import { waitFor } from '../helpers/wait';

/**
 * US-010: both publish paths — the no-session PUBLISH job and a live session's THREAD_PUBLISH — pass `reservePr`
 * to the publish, run the host's PR step after it succeeds, and put its outcome on the `published` line.
 */
const roots: string[] = [];
const tuning = {
  threadIdleMs: 60_000, threadHeartbeatMs: 30_000, threadWakeGapMs: 0, threadSearchTimeoutMs: 1_000,
  threadSkillFetchTimeoutMs: 1_000, logDrainTimeoutMs: 1_000, threadCloseTimeoutMs: 10, threadRunningAckPollMs: 250,
  threadRunningAckWaitMs: 0,
};
const CREATED: ThreadPublishedPr = { url: 'https://github.com/acme/app/pull/12', number: 12, created: true };
const threadBase = {
  threadId: 'thread-1', feature: 'divide', resume: false, instructions: 'help',
  backend: { kind: 'native' as const, model: 'minimax/MiniMax-M3' }, skills: [], initialMessage: null,
};
const turnEnd = { type: 'turn_end', sessionId: 'thread-1', turnId: 'turn-1', at: new Date(0).toISOString(), status: 'completed' } as never;
const JOB_ID = 'thread-publish-pr-1';

function rootDir(): string {
  const path = join(import.meta.dir, `.thread-publish-pr-${crypto.randomUUID()}`);
  roots.push(path);
  return path;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/** The stream file's lines, or none when nothing was written (or no stream was opened at all). */
async function linesOf(path: string | undefined): Promise<Array<Record<string, unknown>>> {
  if (path === undefined) return [];
  let text: string;
  try { text = await readFile(path, 'utf8'); } catch { return []; }
  const trimmed = text.trim();
  return trimmed === '' ? [] : trimmed.split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
}

const silentLogs = () => ({ register() {}, wake() {}, async drain() { return 'drained' as const; }, stopJob() {} });
const fakeGit = (): Git => ({ async run() { return { code: 0, stdout: '', stderr: '' }; }, async ok() { return ''; } });

interface ActionOptions {
  readonly openPr?: boolean;
  readonly prBody?: string;
  readonly publish?: () => Promise<ThreadPublishResult>;
  readonly prStep?: () => Promise<ThreadPublishedPr>;
}

interface ActionHarness {
  readonly root: string;
  readonly jobId: string;
  readonly journal: Journal;
  readonly run: ThreadJobRun;
  /** The order in which the publish and PR steps began. */
  readonly events: string[];
  readonly publishInputs: Array<Record<string, unknown>>;
  readonly prInputs: ThreadPullRequestInput[];
  start(): Promise<void>;
  stream(): Promise<Array<Record<string, unknown>>>;
  states(): Array<{ to: string; reason?: string }>;
}

/** A THREAD job with action PUBLISH: no session, one result line. */
function actionHarness(options: ActionOptions = {}): ActionHarness {
  const root = rootDir();
  const workspaceRoot = join(root, 'workspace');
  const jobDir = join(workspaceRoot, '.jobs', JOB_ID);
  const journal = Journal.open(':memory:');
  const thread: ThreadAssign = {
    ...threadBase, action: 'PUBLISH',
    ...(options.openPr === true ? { openPr: true as const, prBody: options.prBody ?? 'ASSIGN body' } : {}),
  };
  journal.insertJob({ assign: assignFor('THREAD', { jobId: JOB_ID, ref: 'refs/heads/main', thread }), leaseEpoch: 1, repoKey: 'acme/app', jobDir });
  const events: string[] = [];
  const publishInputs: Array<Record<string, unknown>> = [];
  const prInputs: ThreadPullRequestInput[] = [];
  const host = {
    sessions: { async open() { throw new Error('a PUBLISH job opens no session'); } },
    credentials: { async acquire() { return { ok: true as const, credentials: { helper: 'unused', binDir: null } }; }, async release() {} },
    git: fakeGit(),
    homeDir: join(root, 'home'),
    workspaceRoot,
    async prepareWorktree() { throw new Error('a PUBLISH job prepares no worktree'); },
    async ensureSkills() { throw new Error('a PUBLISH job fetches no skills'); },
    async publish(input: Record<string, unknown>) {
      publishInputs.push(input);
      events.push('publish');
      return options.publish ? options.publish() : { ok: true as const, sha: 'bbb', paths: ['docs/a.md'], ignored: [], specPresent: false };
    },
    async publishPullRequest(input: ThreadPullRequestInput) {
      prInputs.push(input);
      events.push('pr');
      return options.prStep ? options.prStep() : CREATED;
    },
  };
  const run = new ThreadJobRun({
    journal, log: createMemoryLogger(), now: () => new Date('2026-01-01T00:00:00.000Z'), sleep: async () => undefined,
    mutex: { acquire: async () => () => undefined }, logs: silentLogs(), host, tuning,
  } as never, JOB_ID, 1);
  return {
    root, jobId: JOB_ID, journal, run, events, publishInputs, prInputs,
    async start() { await mkdir(jobDir, { recursive: true }); await run.start('prepare'); },
    stream: () => linesOf(join(jobDir, 'thread-events.jsonl')),
    states: () => journal.pendingEvents(JOB_ID, 1, 100).filter((event) => event.type === 'state')
      .map((event) => event.payload as { to: string; reason?: string }),
  };
}

/**
 * US-005: the sha the interruption runs commit. A publication whose local commit succeeded must report it even when
 * the optional PR step was interrupted.
 */
const COMMIT_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const committed = (): ThreadPublishResult => ({ ok: true, sha: COMMIT_SHA, paths: ['docs/a.md'], ignored: [], specPresent: false });

/**
 * US-005: the cancel-during-commit run. The cancel lands while the publish is committing, and the publish then answers
 * ok — the local commit is real, so it is the publication this job reports.
 */
async function cancelDuringCommit(): Promise<ActionHarness> {
  const publish = deferred<ThreadPublishResult>();
  const ctx = actionHarness({ openPr: true, prBody: 'Ship the divide docs', publish: () => publish.promise });
  const starting = ctx.start();
  await waitFor(() => ctx.publishInputs.length === 1);
  expect(ctx.run.requestCancel()).toBe(true);
  publish.resolve(committed());
  await starting;
  return ctx;
}

/** US-005: the cancel-during-PR-step run. The step is pending when the cancel arrives; it then answers `step`. */
async function cancelDuringPrStep(step: () => Promise<ThreadPublishedPr>): Promise<ActionHarness> {
  const gate = deferred<void>();
  const ctx = actionHarness({
    openPr: true,
    publish: async () => committed(),
    prStep: async () => { await gate.promise; return step(); },
  });
  const starting = ctx.start();
  await waitFor(() => ctx.prInputs.length === 1);
  expect(ctx.run.requestCancel()).toBe(true);
  gate.resolve();
  await starting;
  return ctx;
}

/** The publication lines a stream carries, either kind. */
const publicationLines = (lines: Array<Record<string, unknown>>): Array<Record<string, unknown>> =>
  lines.filter((line) => line.type === 'published' || line.type === 'publish_failed');

interface LiveOptions {
  readonly publish?: () => Promise<ThreadPublishResult>;
  readonly prStep?: () => Promise<ThreadPublishedPr>;
}

interface LiveHarness {
  readonly root: string;
  readonly run: ThreadJobRun;
  readonly journal: Journal;
  readonly events: string[];
  readonly publishInputs: Array<Record<string, unknown>>;
  readonly prInputs: ThreadPullRequestInput[];
  stream(): Promise<Array<Record<string, unknown>>>;
}

/** A live SESSION whose THREAD_PUBLISH commands reach this host, once the run takes commands. */
async function liveHarness(options: LiveOptions = {}): Promise<{ harness: LiveHarness; started: Promise<void> }> {
  const root = rootDir();
  const workspaceRoot = join(root, 'workspace');
  const jobDir = join(workspaceRoot, '.jobs', JOB_ID);
  const clock = manualClock(Date.parse('2026-01-01T00:00:00.000Z'));
  const journal = Journal.open(':memory:');
  const thread: ThreadAssign = { ...threadBase, action: 'SESSION' };
  journal.insertJob({ assign: assignFor('THREAD', { jobId: JOB_ID, ref: 'refs/heads/base', thread }), leaseEpoch: 1, repoKey: 'acme/app', jobDir });
  const events: string[] = [];
  const publishInputs: Array<Record<string, unknown>> = [];
  const prInputs: ThreadPullRequestInput[] = [];
  let threadPath: string | undefined;
  const logs = {
    register(job: { threadPath: string }) { threadPath = job.threadPath; }, wake() {},
    async drain() { return 'drained' as const; }, stopJob() {},
  };
  const session: AgentSession = {
    id: 'thread-1', backend: { kind: 'native', capabilities: {} }, lastTurn: undefined,
    async *send(): AsyncGenerator<SessionEvent> { yield turnEnd; },
    answer: () => 'accepted', cancel() {}, async close() {},
  };
  const host = {
    sessions: { async open() { return { ok: true as const, session, resumed: false }; } },
    credentials: { async acquire() { return { ok: true as const, credentials: { helper: '/cred', binDir: null } }; }, async release() {} },
    git: fakeGit(),
    homeDir: join(root, 'home'),
    workspaceRoot,
    async prepareWorktree() { return { ok: true as const, worktree: join(root, 'worktree'), tipSha: 'a'.repeat(40) }; },
    async ensureSkills() { return { ok: true as const }; },
    async publish(input: Record<string, unknown>) {
      publishInputs.push(input);
      events.push('publish');
      return options.publish ? options.publish() : { ok: true as const, sha: 'bbb', paths: ['docs/a.md'], ignored: [], specPresent: false };
    },
    async publishPullRequest(input: ThreadPullRequestInput) {
      prInputs.push(input);
      events.push('pr');
      return options.prStep ? options.prStep() : CREATED;
    },
  };
  const run = new ThreadJobRun({
    journal, log: createMemoryLogger(), now: () => new Date(clock.nowMs()), sleep: clock.sleep,
    mutex: { acquire: async () => () => undefined }, logs, host, tuning,
  } as never, JOB_ID, 1);
  const { started } = await startThreadRun({ run, journal, jobDir }, JOB_ID, 1);
  const harness: LiveHarness = { root, run, journal, events, publishInputs, prInputs, stream: () => linesOf(threadPath) };
  return { harness, started };
}

afterAll(async () => { await Promise.all(roots.map((path) => rm(path, { recursive: true, force: true }))); });

test('AC-1: a PUBLISH job whose ASSIGN asked for a PR runs the PR step once, after the publish, with the ASSIGN prBody', async () => {
  const ctx = actionHarness({ openPr: true, prBody: 'Ship the divide docs' });
  await ctx.start();
  expect(ctx.prInputs).toHaveLength(1);
  expect(ctx.events).toEqual(['publish', 'pr']);
  expect(ctx.prInputs[0]?.prBody).toBe('Ship the divide docs');
  expect(ctx.prInputs[0]?.feature).toBe('divide');
  expect(ctx.prInputs[0]?.worktree).toBe(threadWorktreeDir(join(ctx.root, 'home'), 'thread-1'));
  expect(ctx.states().at(-1)).toEqual({ to: 'COMPLETED', reason: 'published' });
  ctx.journal.close();
});

test('AC-2: a live publish that asked for a PR runs the PR step once with the command prBody', async () => {
  const { harness, started } = await liveHarness();
  expect(harness.run.command('THREAD_PUBLISH', { openPr: true, prBody: 'b' })).toEqual({ result: 'ok' });
  await waitFor(() => harness.prInputs.length === 1);
  expect(harness.events).toEqual(['publish', 'pr']);
  expect(harness.prInputs[0]?.prBody).toBe('b');
  expect(harness.prInputs[0]?.feature).toBe('divide');
  expect(harness.prInputs[0]?.worktree).toBe(join(harness.root, 'worktree'));
  harness.run.halt();
  await started;
  harness.journal.close();
});

test('AC-3: a live publish that asked for no PR publishes without running the PR step', async () => {
  const plain = await liveHarness();
  expect(plain.harness.run.command('THREAD_PUBLISH', {})).toEqual({ result: 'ok' });
  await waitFor(async () => (await plain.harness.stream()).some((line) => line.type === 'published'));
  expect(plain.harness.prInputs).toEqual([]);
  plain.harness.run.halt();
  await plain.started;
  plain.harness.journal.close();

  // The control: the same live session does run the step when its command asks for a PR, so the assertion above is real.
  const asked = await liveHarness();
  expect(asked.harness.run.command('THREAD_PUBLISH', { openPr: true, prBody: 'b' })).toEqual({ result: 'ok' });
  await waitFor(() => asked.harness.prInputs.length === 1);
  asked.harness.run.halt();
  await asked.started;
  asked.harness.journal.close();
});

test('AC-4: a PUBLISH job whose ASSIGN asked for no PR publishes without running the PR step', async () => {
  const plain = actionHarness();
  await plain.start();
  expect(await plain.stream()).toContainEqual(expect.objectContaining({ type: 'published' }));
  expect(plain.prInputs).toEqual([]);
  expect(plain.publishInputs[0]?.reservePr).toBeUndefined();
  plain.journal.close();

  // The control: the same job does run the step when its ASSIGN carries openPr.
  const asked = actionHarness({ openPr: true });
  await asked.start();
  expect(asked.prInputs).toHaveLength(1);
  asked.journal.close();
});

test('AC-5: a failed publish writes publish_failed and never runs the PR step', async () => {
  const failed = actionHarness({ openPr: true, publish: async () => ({ ok: false, reason: 'branch_moved' }) });
  await failed.start();
  const lines = await failed.stream();
  expect(lines).toContainEqual(expect.objectContaining({ type: 'publish_failed', reason: 'branch_moved' }));
  expect(lines.some((line) => line.type === 'published')).toBe(false);
  expect(failed.prInputs).toEqual([]);
  expect(failed.states().at(-1)).toEqual({ to: 'COMPLETED', reason: 'publish_failed' });
  failed.journal.close();

  // The control: with a publish that succeeds, the same ASSIGN does reach the PR step.
  const succeeded = actionHarness({ openPr: true });
  await succeeded.start();
  expect(succeeded.prInputs).toHaveLength(1);
  succeeded.journal.close();
});

test('AC-6: the published line carries the PR the forge answered', async () => {
  const ctx = actionHarness({ openPr: true, prStep: async () => CREATED });
  await ctx.start();
  const published = (await ctx.stream()).find((line) => line.type === 'published');
  expect(published).toMatchObject({ pr: { url: 'https://github.com/acme/app/pull/12', number: 12, created: true } });
  ctx.journal.close();
});

test('AC-7: a failed PR step still publishes locally, with pr.error on the published line', async () => {
  const ctx = actionHarness({ openPr: true, prStep: async () => ({ error: 'push_rejected' }) });
  await ctx.start();
  const lines = await ctx.stream();
  expect(lines).toContainEqual(expect.objectContaining({ type: 'published', pr: { error: 'push_rejected' } }));
  expect(lines.some((line) => line.type === 'publish_failed')).toBe(false);
  expect(ctx.states().at(-1)).toEqual({ to: 'COMPLETED', reason: 'published' });
  ctx.journal.close();
});

test('AC-8: a PUBLISH job halted while the PR step is pending writes no published line', async () => {
  const pr = deferred<ThreadPublishedPr>();
  const ctx = actionHarness({ openPr: true, prStep: () => pr.promise });
  const starting = ctx.start();
  await waitFor(() => ctx.prInputs.length === 1);
  ctx.run.halt();
  pr.resolve(CREATED);
  await starting;
  expect(await ctx.stream()).toEqual([]);
  expect(ctx.journal.getJob(ctx.jobId, 1)?.state).toBe('RUNNING');
  ctx.journal.close();
});

test('AC-9: a PUBLISH job whose ASSIGN asked for a PR reserves the PR bytes', async () => {
  const ctx = actionHarness({ openPr: true });
  await ctx.start();
  expect(ctx.publishInputs[0]?.reservePr).toBe(true);
  ctx.journal.close();
});

test('AC-10: a live publish reserves the PR bytes only when its command asked for a PR', async () => {
  const asked = await liveHarness();
  expect(asked.harness.run.command('THREAD_PUBLISH', { openPr: true, prBody: 'b' })).toEqual({ result: 'ok' });
  await waitFor(() => asked.harness.publishInputs.length === 1);
  expect(asked.harness.publishInputs[0]?.reservePr).toBe(true);
  asked.harness.run.halt();
  await asked.started;
  asked.harness.journal.close();

  const plain = await liveHarness();
  expect(plain.harness.run.command('THREAD_PUBLISH', {})).toEqual({ result: 'ok' });
  await waitFor(() => plain.harness.publishInputs.length === 1);
  expect(plain.harness.publishInputs[0]?.reservePr).toBeUndefined();
  plain.harness.run.halt();
  await plain.started;
  plain.harness.journal.close();
});

test('AC-11: a live publish cancelled while the PR step is pending writes no publication line', async () => {
  const pr = deferred<ThreadPublishedPr>();
  const { harness, started } = await liveHarness({ prStep: () => pr.promise });
  expect(harness.run.command('THREAD_PUBLISH', { openPr: true, prBody: 'b' })).toEqual({ result: 'ok' });
  await waitFor(() => harness.prInputs.length === 1);
  expect(harness.run.requestCancel()).toBe(true);
  pr.resolve(CREATED);
  await started;
  const lines = await harness.stream();
  // The cancel did take the session down, and with it the publication this step would have reported.
  expect(lines).toContainEqual(expect.objectContaining({ type: 'session_closed', reason: 'cancelled' }));
  expect(lines.filter((line) => line.type === 'published' || line.type === 'publish_failed')).toEqual([]);
  harness.journal.close();
});

test('US-005 AC-1: a PUBLISH job cancelled while its publish ran writes exactly one published line with the commit sha', async () => {
  const ctx = await cancelDuringCommit();
  const published = (await ctx.stream()).filter((line) => line.type === 'published');
  expect(published).toHaveLength(1);
  expect(published[0]).toMatchObject({ sha: COMMIT_SHA });
  ctx.journal.close();
});

test('US-005 AC-2: the published line of the cancel-during-commit run has no pr field', async () => {
  const ctx = await cancelDuringCommit();
  const published = (await ctx.stream()).filter((line) => line.type === 'published');
  expect(published).toHaveLength(1);
  expect(published[0]).not.toHaveProperty('pr');
  ctx.journal.close();
});

test('US-005 AC-3: the cancel-during-commit run never calls publishPullRequest', async () => {
  const ctx = await cancelDuringCommit();
  // The publish did reach the host, so the empty PR-step list is the cancel's doing and not a run that never started.
  expect(ctx.publishInputs).toHaveLength(1);
  expect(ctx.prInputs).toEqual([]);
  expect(ctx.events).toEqual(['publish']);
  ctx.journal.close();
});

test('US-005 AC-4: the cancel-during-commit run ends COMPLETED with reason published', async () => {
  const ctx = await cancelDuringCommit();
  expect(ctx.states().at(-1)).toEqual({ to: 'COMPLETED', reason: 'published' });
  expect(ctx.states().map((state) => state.to)).toEqual(['RUNNING', 'UPLOADING', 'COMPLETED']);
  expect(ctx.journal.getJob(ctx.jobId, 1)?.doneAt).not.toBeNull();
  ctx.journal.close();
});

test('US-005 AC-5: a cancel-during-PR-step publication whose step answers no_credentials writes its commit without a pr', async () => {
  // The cancelled credential acquire answers `no_credentials`: an outcome, and an artefact of the interruption.
  const ctx = await cancelDuringPrStep(async () => ({ error: 'no_credentials' }));
  const published = (await ctx.stream()).filter((line) => line.type === 'published');
  expect(published).toHaveLength(1);
  expect(published[0]).toMatchObject({ sha: COMMIT_SHA });
  expect(published[0]).not.toHaveProperty('pr');
  ctx.journal.close();
});

test('US-005 AC-6: the cancel-during-PR-step run ends COMPLETED with reason published', async () => {
  const ctx = await cancelDuringPrStep(async () => ({ error: 'no_credentials' }));
  expect(ctx.states().at(-1)).toEqual({ to: 'COMPLETED', reason: 'published' });
  expect(ctx.journal.getJob(ctx.jobId, 1)?.doneAt).not.toBeNull();
  ctx.journal.close();
});

test('US-005 AC-7: a PUBLISH job whose PR step stops on a cancel writes one published line with no pr', async () => {
  const ctx = await cancelDuringPrStep(async () => { throw new StoppedError(); });
  const lines = await ctx.stream();
  const published = lines.filter((line) => line.type === 'published');
  expect(published).toHaveLength(1);
  expect(published[0]).toMatchObject({ sha: COMMIT_SHA });
  expect(published[0]).not.toHaveProperty('pr');
  expect(lines.some((line) => line.type === 'publish_failed')).toBe(false);
  ctx.journal.close();
});

test('US-005 AC-8: the stopped-step run ends COMPLETED with reason published', async () => {
  const ctx = await cancelDuringPrStep(async () => { throw new StoppedError(); });
  expect(ctx.states().at(-1)).toEqual({ to: 'COMPLETED', reason: 'published' });
  expect(ctx.journal.getJob(ctx.jobId, 1)?.doneAt).not.toBeNull();
  ctx.journal.close();
});

test('US-005 AC-9: a PUBLISH job halted while its PR step is pending writes no publication line', async () => {
  /**
   * One halted run: the PR step is pending, the daemon stops, and the step then answers. The publication's line is
   * withheld either way, because a halted row belongs to the server; `cancelFirst` adds the cancel that first marked
   * the row.
   */
  const halted = async (cancelFirst: boolean): Promise<Array<Record<string, unknown>>> => {
    const pr = deferred<ThreadPublishedPr>();
    const ctx = actionHarness({ openPr: true, publish: async () => committed(), prStep: () => pr.promise });
    const starting = ctx.start();
    await waitFor(() => ctx.prInputs.length === 1);
    if (cancelFirst) expect(ctx.run.requestCancel()).toBe(true);
    ctx.run.halt();
    pr.resolve(CREATED);
    await starting;
    // The step did run and answer: what the halt withholds is the line, not the PR the forge made.
    expect(ctx.prInputs).toHaveLength(1);
    expect(ctx.journal.getJob(ctx.jobId, 1)?.state).toBe('RUNNING');
    const lines = publicationLines(await ctx.stream());
    ctx.journal.close();
    return lines;
  };
  expect(await halted(false)).toEqual([]);
  // A cancel that arrived first changes nothing here: the halt still leaves the row to the server.
  expect(await halted(true)).toEqual([]);
});
