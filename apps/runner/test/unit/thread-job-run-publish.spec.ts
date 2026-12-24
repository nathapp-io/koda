import { afterAll, expect, test } from 'bun:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentSession, SessionEvent } from '@nathapp/nax-agent';
import type { ThreadAssign } from '@nathapp/fleet-protocol';
import type { Git } from '../../src/executor/git';
import { Journal } from '../../src/journal/journal';
import { createMemoryLogger } from '../../src/logger';
import { THREAD_MOCK_READS_CLOSE_MS, ThreadJobRun, type ThreadOpenInput, type ThreadPublishResult } from '../../src/thread/thread-job-run';
import { assignFor } from '../helpers/assign';
import { manualClock } from '../helpers/manual-clock';
import { waitFor } from '../helpers/wait';
import { startThreadRun } from '../helpers/thread-running';

const roots: string[] = [];
const thread: ThreadAssign = {
  threadId: 'thread-1', action: 'SESSION', feature: 'divide', title: 'Divide brainstorm', resume: false,
  instructions: 'be helpful', backend: { kind: 'native', model: 'minimax/MiniMax-M3' }, skills: [], initialMessage: null,
};
const tuning = { threadIdleMs: 60_000, threadHeartbeatMs: 30_000, threadWakeGapMs: 0, threadSearchTimeoutMs: 1_000, threadSkillFetchTimeoutMs: 1_000, logDrainTimeoutMs: 1_000, threadCloseTimeoutMs: 10, threadRunningAckPollMs: 250, threadRunningAckWaitMs: 0 };
const turnEnd = { type: 'turn_end', sessionId: 'thread-1', turnId: 'turn-1', at: new Date(0).toISOString(), status: 'completed' } as never;
function deferred<T = void>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
function setup(options: { send?: () => AsyncGenerator<SessionEvent>; publish?: (input: Record<string, unknown>) => Promise<ThreadPublishResult>; stale?: boolean; title?: string; noTitle?: boolean; mode?: 'read' | 'ask' | 'full' } = {}) {
  const root = join(import.meta.dir, `.thread-publish-${crypto.randomUUID()}`); roots.push(root);
  const workspaceRoot = join(root, 'workspace'); const jobDir = join(workspaceRoot, '.jobs', 'thread-publish-1');
  const clock = manualClock(Date.parse('2026-01-01T00:00:00.000Z')); const journal = Journal.open(':memory:');
  const assignedThread: ThreadAssign = options.noTitle
    ? (({ title: _title, ...rest }) => ({ ...rest, ...(options.mode === undefined ? {} : { mode: options.mode }) }))(thread)
    : { ...thread, ...(options.title === undefined ? {} : { title: options.title }), ...(options.mode === undefined ? {} : { mode: options.mode }) };
  const assign = assignFor('THREAD', { jobId: 'thread-publish-1', ref: 'refs/heads/base', approvalTimeoutSec: 30, thread: assignedThread });
  journal.insertJob({ assign, leaseEpoch: 1, repoKey: 'acme/app', jobDir });
  const lines: string[] = []; const logs = { register(job: { threadPath: string }) { lines.push(job.threadPath); }, wake() {}, async drain() { return 'drained' as const; }, stopJob() {} };
  const calls: unknown[] = []; const sent: string[] = []; const gate = deferred<void>();
  const session: AgentSession = { id: 'thread-1', backend: { kind: 'native', capabilities: {} }, lastTurn: undefined,
    async *send(text: string) { sent.push(text); if (options.send) yield* options.send(); else yield turnEnd; },
    answer: () => 'accepted', cancel() {}, async close() {} };
  const host = {
    sessions: { async open(input: ThreadOpenInput) { calls.push(input); return { ok: true as const, session, resumed: false }; } },
    credentials: { async acquire() { return { ok: true as const, credentials: { helper: '/cred', binDir: null } }; }, async release() {} },
    git: { async run() { return { code: 0, stdout: '', stderr: '' }; }, async ok() { return ''; } } as Git,
    homeDir: join(root, 'home'), workspaceRoot,
    async prepareWorktree() { return { ok: true as const, worktree: join(root, 'worktree'), tipSha: 'a'.repeat(40), stale: options.stale }; },
    async ensureSkills() { return { ok: true as const }; },
    publish: async (input: Record<string, unknown>) => { calls.push(input); await gate.promise; return options.publish ? options.publish(input) : { ok: true as const, sha: 'bbb', paths: ['docs/a.md'], ignored: [], specPresent: false }; },
  };
  const run = new ThreadJobRun({ journal, log: createMemoryLogger(), now: () => new Date(clock.nowMs()), sleep: clock.sleep, mutex: { acquire: async () => () => undefined }, logs, host, tuning }, 'thread-publish-1', 1);
  return { root, jobDir, clock, journal, run, session, host, calls, sent, lines, gate };
}
const started = (ctx: ReturnType<typeof setup>) => startThreadRun(ctx, 'thread-publish-1', 1);
async function stream(ctx: ReturnType<typeof setup>) { const file = ctx.lines[0]; return (await readFile(file, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>); }
afterAll(async () => { await Promise.all(roots.map((path) => rm(path, { recursive: true, force: true }))); });

test('US-006 AC-1: opened tool set includes write_doc', async () => {
  const ctx = setup(); const { started: startedRun } = await started(ctx); const open = ctx.calls[0] as { tools?: readonly { name: string; run(input: unknown): Promise<unknown> }[] };
  expect((open.tools ?? []).map((tool) => tool.name)).toContain('write_doc');
  ctx.run.halt(); await startedRun; ctx.journal.close();
});

test('US-006 AC-2: running write_doc writes and announces docs/a.md', async () => {
  const ctx = setup(); const { started: startedRun } = await started(ctx); const open = ctx.calls[0] as { tools?: readonly { name: string; run(input: unknown): Promise<unknown> }[] };
  const tools = open.tools ?? []; await mkdir(join(ctx.root, 'worktree'), { recursive: true });
  const writerTool = tools.find((tool) => tool.name === 'write_doc');
  expect(writerTool).toBeDefined();
  if (writerTool === undefined) throw new Error('write_doc tool missing');
  const result = await writerTool.run({ path: 'docs/a.md', content: 'hi' });
  expect(result).toMatchObject({ content: 'wrote docs/a.md (2 bytes)' });
  expect(await stream(ctx)).toContainEqual(expect.objectContaining({ type: 'write_doc', path: 'docs/a.md', bytes: 2 }));
  ctx.run.halt(); await startedRun; ctx.journal.close();
});

test('a retained write_doc cannot overwrite a resumed worktree after a timed-out turn', async () => {
  const turn = deferred<void>();
  const ctx = setup({ send: async function* () { await turn.promise; yield turnEnd; } });
  const { started: run } = await started(ctx);
  try {
    const tools = (ctx.calls[0] as ThreadOpenInput).tools;
    const write = tools?.find((tool) => tool.name === 'write_doc');
    if (!write) throw new Error('missing write_doc');
    ctx.run.command('THREAD_INPUT', { messageId: 'm1', text: 'edit' });
    ctx.run.command('THREAD_CLOSE', {});
    await waitFor(() => ctx.clock.sleepingFor(tuning.threadCloseTimeoutMs));
    const transcript = (ctx.calls[0] as ThreadOpenInput).transcriptSignal;
    expect(transcript?.aborted).toBe(false);
    ctx.clock.advance(tuning.threadCloseTimeoutMs);
    await run;
    expect(transcript?.aborted).toBe(true);
    const docs = join(ctx.root, 'worktree', 'docs');
    await mkdir(docs, { recursive: true });
    await writeFile(join(docs, 'guide.md'), 'new session');
    const reply = await write.run({ path: 'docs/guide.md', content: 'old session' },
      { sessionId: 'thread-1', toolCallId: 'late', signal: new AbortController().signal });
    expect(await readFile(join(docs, 'guide.md'), 'utf8')).toBe('new session');
    expect(reply.isError).toBe(true);
  } finally {
    turn.resolve();
    ctx.run.halt();
    await run;
    ctx.journal.close();
  }
});

test('publish during ask-mode SESSION forwards assign mode', async () => {
  const ctx = setup({ mode: 'ask' });
  const { started: startedRun } = await started(ctx);
  await Bun.sleep(10);
  expect(ctx.run.command('THREAD_PUBLISH', {})).toEqual({ result: 'ok' });
  await Bun.sleep(0);
  expect(ctx.calls.at(-1)).toMatchObject({ mode: 'ask' });
  ctx.gate.resolve(); ctx.run.halt(); await startedRun; ctx.journal.close();
});

test('halt waits for an already-started publish before retiring the worktree', async () => {
  const ctx = setup();
  const { started: run } = await started(ctx);
  let retired = false;
  try {
    ctx.run.command('THREAD_PUBLISH', {});
    await waitFor(() => ctx.calls.length === 2);
    ctx.run.halt();
    void run.then(() => { retired = true; });
    await Bun.sleep(0);
    expect(retired).toBe(false);
  } finally {
    ctx.gate.resolve();
    ctx.run.halt();
    await run;
    ctx.journal.close();
  }
});

test('mock-publish: a live publish with a mock set reads each mock through the host transport for this job epoch', async () => {
  const ctx = setup();
  const read: unknown[] = [];
  Object.assign(ctx.host, { threadMocks: { fetch: async (args: unknown) => { read.push(args); return new Uint8Array(); } } });
  const { started: startedRun } = await started(ctx);
  const ref = { id: 'mock_1', slug: 'inbox', version: 3, sha256: 'b'.repeat(64), bytes: 4 };
  const mocks = { sha256: 'c'.repeat(64), mocks: [ref] };
  expect(ctx.run.command('THREAD_PUBLISH', { mocks })).toEqual({ result: 'ok' });
  await waitFor(() => ctx.calls.length === 2);
  const input = ctx.calls.at(-1) as { mocks?: { set: unknown; fetch(wanted: unknown): Promise<Uint8Array> } };
  expect(input.mocks?.set).toEqual(mocks);
  await input.mocks?.fetch(ref);
  const signal = (input.mocks as { signal?: AbortSignal } | undefined)?.signal;
  expect(read).toEqual([{ jobId: 'thread-publish-1', leaseEpoch: 1, mockId: 'mock_1', version: 3, signal }]);
  expect(signal?.aborted).toBe(false);
  ctx.gate.resolve(); ctx.run.halt(); await startedRun; ctx.journal.close();
  expect(signal?.aborted).toBe(true);
});

async function publishingWithMocks(options: Parameters<typeof setup>[0] = {}) {
  const ctx = setup(options);
  Object.assign(ctx.host, { threadMocks: { fetch: async () => new Uint8Array() } });
  const { started: run } = await started(ctx);
  const mocks = { sha256: 'c'.repeat(64), mocks: [{ id: 'mock_1', slug: 'inbox', version: 1, sha256: 'b'.repeat(64), bytes: 4 }] };
  ctx.run.command('THREAD_PUBLISH', { mocks });
  ctx.run.command('THREAD_PUBLISH', { mocks });
  await waitFor(() => ctx.calls.length === 2);
  const signalOf = (call: number) => (ctx.calls[call] as { mocks: { signal: AbortSignal } }).mocks.signal;
  return { ctx, run, signalOf };
}

test('mock-publish: ending the session leaves the mock reads of accepted publishes running', async () => {
  const aborted: boolean[] = [];
  const { ctx, run, signalOf } = await publishingWithMocks({ publish: async (input) => {
    aborted.push((input as { mocks: { signal: AbortSignal } }).mocks.signal.aborted);
    return { ok: true, sha: 'bbb', paths: [], ignored: [], specPresent: false };
  } });
  ctx.run.command('THREAD_CLOSE', {});
  ctx.gate.resolve(); await run;
  expect(aborted).toEqual([false, false]);
  expect((await stream(ctx)).filter((line) => line.type === 'published')).toHaveLength(2);
  expect(signalOf(1).aborted).toBe(true);
  ctx.journal.close();
});

test('mock-publish: a close gives the mock reads a bounded time', async () => {
  const { ctx, run, signalOf } = await publishingWithMocks();
  ctx.run.command('THREAD_CLOSE', {});
  await waitFor(() => ctx.clock.sleepingFor(THREAD_MOCK_READS_CLOSE_MS));
  ctx.clock.advance(THREAD_MOCK_READS_CLOSE_MS - 1); await Bun.sleep(0);
  expect(signalOf(1).aborted).toBe(false);
  ctx.clock.advance(1);
  await waitFor(() => signalOf(1).aborted);
  ctx.gate.resolve(); await run; ctx.journal.close();
});

test.each(['cancel', 'halt', 'cancel after close'] as const)('mock-publish: %s stops the mock reads at once', async (how) => {
  const { ctx, run, signalOf } = await publishingWithMocks();
  if (how === 'cancel after close') ctx.run.command('THREAD_CLOSE', {});
  if (how === 'halt') ctx.run.halt(); else ctx.run.requestCancel();
  expect(signalOf(1).aborted).toBe(true);
  ctx.gate.resolve(); await run; ctx.journal.close();
});

test('US-006 AC-3, AC-4, AC-5, AC-6: publish acknowledges, passes assignment and writes result', async () => {
  const ctx = setup(); const { started: startedRun } = await started(ctx);
  expect(ctx.run.command('THREAD_PUBLISH', {})).toEqual({ result: 'ok' });
  await Bun.sleep(0);
  expect(ctx.calls.at(-1)).toMatchObject({ worktree: join(ctx.root, 'worktree'), feature: 'divide', threadId: 'thread-1', title: 'Divide brainstorm', repoKey: 'acme/app', identity: { name: 'koda-fleet[bot]', email: 'koda-fleet[bot]@users.noreply.github.com' } });
  ctx.gate.resolve(); await Bun.sleep(10);
  expect(await stream(ctx)).toContainEqual(expect.objectContaining({ type: 'published', sha: 'bbb', paths: ['docs/a.md'], ignored: [], specPresent: false }));
  ctx.run.halt(); await startedRun; ctx.journal.close();
});

test('US-006 AC-7, AC-8, AC-9, AC-10, AC-11: failure and publishing contention are handled', async () => {
  const ctx = setup({ publish: async () => ({ ok: false, reason: 'branch_moved' }) }); const { started: startedRun } = await started(ctx);
  expect(ctx.run.command('THREAD_INPUT', { messageId: 'm2', text: 'x' })).toEqual({ result: 'ok' });
  // This turn resolves immediately, so the command below observes the idle session.
  for (let i=0;i<20;i++) await Bun.sleep(2);
  expect(ctx.run.command('THREAD_PUBLISH', {})).toEqual({ result: 'ok' });
  expect(ctx.run.command('THREAD_PUBLISH', {})).toEqual({ result: 'ok' });
  expect(ctx.run.command('THREAD_INPUT', { messageId: 'm3', text: 'x' })).toEqual({ result: 'rejected', detail: 'publishing' });
  ctx.gate.resolve(); await Bun.sleep(10);
  expect(await stream(ctx)).toContainEqual(expect.objectContaining({ type: 'publish_failed', reason: 'branch_moved' }));
  expect(ctx.run.command('THREAD_INPUT', { messageId: 'm4', text: 'x' })).toEqual({ result: 'ok' });
  ctx.run.halt(); await startedRun; ctx.journal.close();
});

test('US-006 AC-11: synchronous publish throw writes git_error and accepts later input', async () => {
  const ctx = setup({ publish: () => { throw new Error('sync failure'); } }); const { started: startedRun } = await started(ctx);
  expect(ctx.run.command('THREAD_PUBLISH', {})).toEqual({ result: 'ok' });
  ctx.gate.resolve(); await Bun.sleep(10);
  expect(await stream(ctx)).toContainEqual(expect.objectContaining({ type: 'publish_failed', reason: 'git_error' }));
  expect(ctx.run.command('THREAD_INPUT', { messageId: 'm5', text: 'x' })).toEqual({ result: 'ok' });
  ctx.run.halt(); await startedRun; ctx.journal.close();
});

test('US-006 AC-8: publish is rejected while a turn is running', async () => {
  const turn = deferred<void>(); const ctx = setup({ send: async function* () { await turn.promise; yield turnEnd; } }); const { started: startedRun } = await started(ctx);
  expect(ctx.run.command('THREAD_INPUT', { messageId: 'm2', text: 'x' })).toEqual({ result: 'ok' });
  expect(ctx.run.command('THREAD_PUBLISH', {})).toEqual({ result: 'rejected', detail: 'turn_running' });
  turn.resolve(); ctx.run.halt(); await startedRun; ctx.journal.close();
});

test('US-006 AC-12, AC-13: close waits for pending publish and idle does not close during it', async () => {
  const ctx = setup(); const { started: startedRun } = await started(ctx); ctx.run.command('THREAD_PUBLISH', {});
  ctx.clock.advance(tuning.threadIdleMs * 2); await Bun.sleep(10);
  expect(ctx.journal.getJob('thread-publish-1',1)?.state).toBe('RUNNING');
  expect(ctx.run.command('THREAD_CLOSE', {})).toEqual({ result: 'ok' }); ctx.gate.resolve();
  await startedRun; const got = await stream(ctx); expect(got.findIndex((line) => line.type === 'published')).toBeLessThan(got.findIndex((line) => line.type === 'session_closed'));
  expect(ctx.journal.getJob('thread-publish-1',1)?.state).toBe('COMPLETED'); ctx.journal.close();
});

test('R-M1: a THREAD_CLOSE (not a cancel) still runs every queued publication before closing', async () => {
  const ctx = setup(); const { started: startedRun } = await started(ctx);
  ctx.run.command('THREAD_PUBLISH', {}); ctx.run.command('THREAD_PUBLISH', {});
  await waitFor(() => ctx.calls.length === 2);
  expect(ctx.run.command('THREAD_CLOSE', {})).toEqual({ result: 'ok' });
  ctx.gate.resolve(); await startedRun;
  const got = await stream(ctx);
  expect(ctx.calls).toHaveLength(3);
  expect(got.filter((line) => line.type === 'published')).toHaveLength(2);
  expect(got.findLastIndex((line) => line.type === 'published')).toBeLessThan(got.findIndex((line) => line.type === 'session_closed'));
  expect(ctx.journal.getJob('thread-publish-1',1)?.state).toBe('COMPLETED'); ctx.journal.close();
});

test('US-006 AC-14, AC-15: stale is announced and idle closes after publish settles', async () => {
  const ctx = setup({ stale: true }); const { started: startedRun } = await started(ctx); expect(await stream(ctx)).toContainEqual(expect.objectContaining({ type: 'session_started', stale: true }));
  ctx.run.command('THREAD_PUBLISH', {}); ctx.gate.resolve(); await Bun.sleep(10); ctx.clock.advance(tuning.threadIdleMs); await startedRun;
  expect(ctx.journal.getJob('thread-publish-1',1)?.state).toBe('COMPLETED');
  expect(ctx.journal.pendingEvents('thread-publish-1',1,100).some((event) => event.type === 'state' && (event.payload as { reason?: string }).reason === 'idle')).toBe(true); ctx.journal.close();
});

test('US-006 AC-5: missing thread title falls back to feature', async () => {
  const ctx = setup({ noTitle: true }); const { started: startedRun } = await started(ctx); ctx.run.command('THREAD_PUBLISH', {});
  await Bun.sleep(0);
  expect(ctx.calls.at(-1)).toMatchObject({ title: 'divide' }); ctx.gate.resolve(); ctx.run.halt(); await startedRun; ctx.journal.close();
});
