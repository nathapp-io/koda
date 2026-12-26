import { afterAll, describe, expect, test } from 'bun:test';
import { threadMetaPath } from '../../src/thread/thread-paths';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ThreadAssign } from '@nathapp/fleet-protocol';
import type { AgentSession } from '@nathapp/nax-agent';
import type { Git } from '../../src/executor/git';
import { Journal } from '../../src/journal/journal';
import { createMemoryLogger } from '../../src/logger';
import { ThreadJobRun } from '../../src/thread/thread-job-run';
import { writeThreadMeta } from '../../src/thread/thread-worktree';
import { assignFor } from '../helpers/assign';
import { manualClock } from '../helpers/manual-clock';

const jobId = 'thread-turns-1';
const leaseEpoch = 1;
const roots: string[] = [];
const thread: ThreadAssign = {
  threadId: 'thread-1', action: 'SESSION', feature: 'brainstorm-x', resume: false,
  instructions: 'be helpful', backend: { kind: 'native', model: 'minimax/MiniMax-M3' }, skills: [],
  initialMessage: { messageId: 'm1', text: 'hi' },
};
const tuning = {
  threadIdleMs: 60_000, threadHeartbeatMs: 30_000, threadWakeGapMs: 0,
  threadSearchTimeoutMs: 1_000, threadSkillFetchTimeoutMs: 1_000,
  logDrainTimeoutMs: 1_000, threadCloseTimeoutMs: 10_000, threadRunningAckPollMs: 250, threadRunningAckWaitMs: 0,
};
const completed = { type: 'turn_end', sessionId: 'thread-1', turnId: 'turn-1', at: new Date(0).toISOString(), status: 'completed' };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function setup(options: {
  backend?: ThreadAssign['backend'];
  send?: (text: string) => AsyncGenerator<unknown>;
  holdDrain?: boolean;
  streamMaxBytes?: number;
  maxCostUsd?: string;
  hangClose?: boolean;
  /** US-003: the idle callback, handed the run that just armed its idle timer. Absent, the run has no `onIdle`. */
  onIdle?: (run: ThreadJobRun) => void;
  projectWorktrees?: NonNullable<ThreadAssign['worktrees']>;
} = {}) {
  const root = join(import.meta.dir, `.thread-job-run-turns-${crypto.randomUUID()}`);
  roots.push(root);
  const homeDir = join(root, 'runner-home');
  const workspaceRoot = join(root, 'workspace');
  const jobDir = join(workspaceRoot, '.jobs', jobId);
  const worktree = join(root, 'prepared-worktree');
  const clock = manualClock(Date.parse('2026-01-01T00:00:00.000Z'));
  const journal = Journal.open(':memory:');
  const assign = assignFor('THREAD', {
    jobId, ref: 'refs/heads/base-for-thread', approvalTimeoutSec: 321,
    thread: options.projectWorktrees === undefined
      ? { ...thread, backend: options.backend ?? thread.backend }
      : { ...thread, kind: 'PROJECT', backend: options.backend ?? thread.backend, worktrees: options.projectWorktrees },
    ...(options.maxCostUsd === undefined ? {} : { maxCostUsd: options.maxCostUsd }),
  });
  journal.insertJob({ assign, leaseEpoch, repoKey: 'acme/app', jobDir });
  let drainHeld = options.holdDrain ?? false;
  const drainGate = deferred();
  const drainStarted = deferred();
  const logs = {
    register() {}, wake() {},
    async drain() {
      drainStarted.resolve();
      if (drainHeld) await drainGate.promise;
      return 'drained' as const;
    },
    stopJob() {},
    holdDrain() { drainHeld = true; },
    waitDrain() { return drainStarted.promise; },
    releaseDrain() { drainHeld = false; drainGate.resolve(); },
  };
  let cancelCalls = 0;
  let closeCalls = 0;
  const session: AgentSession = {
    id: 'thread-1', backend: { kind: 'native', capabilities: {} }, lastTurn: undefined,
    async *send(text: string) {
      if (options.send === undefined) { yield completed as never; return; }
      yield* options.send(text) as AsyncIterable<never>;
    },
    answer: () => 'accepted', cancel: () => { cancelCalls += 1; },
    close: async () => { closeCalls += 1; if (options.hangClose) await new Promise<void>(() => {}); },
  };
  const host = {
    sessions: { async open() { return { ok: true as const, session, resumed: false }; } },
    credentials: { async acquire() { return { ok: true as const, credentials: { helper: '/job/git-cred', binDir: null } }; }, async release() {} },
    git: { async run() { return { code: 0, stdout: '', stderr: '' }; }, async ok() { return ''; } } as Git,
    homeDir, workspaceRoot,
    async prepareWorktree() { return { ok: true as const, worktree, tipSha: 'b'.repeat(40) }; },
    async ensureSkills() { return { ok: true as const }; }, skillOrigin: 'file:///fixture/skills',
  };
  const deps = {
    journal, log: createMemoryLogger(), now: () => new Date(clock.nowMs()), sleep: clock.sleep,
    mutex: { acquire: async () => () => undefined }, logs,
    host,
    tuning: { ...tuning, ...(options.streamMaxBytes === undefined ? {} : { streamMaxBytes: options.streamMaxBytes }) },
    // US-003: the callback runs long after construction, so it reaches the run this harness is building.
    ...(options.onIdle === undefined ? {} : { onIdle: () => { options.onIdle?.(run); } }),
  };
  const run = new ThreadJobRun(deps, jobId, leaseEpoch);
  return {
    journal, clock, logs, session, jobDir, homeDir, cancelCalls: () => cancelCalls, closeCalls: () => closeCalls, run,
  };
}

function stateEvents(journal: Journal): Array<{ to: string; reason?: string }> {
  return journal.pendingEvents(jobId, leaseEpoch, 100).filter((event) => event.type === 'state')
    .map((event) => event.payload as { to: string; reason?: string });
}

async function eventually(condition: () => boolean | Promise<boolean>): Promise<boolean> {
  const deadline = Date.now() + 300;
  while (Date.now() <= deadline) {
    if (await condition()) return true;
    await Bun.sleep(10);
  }
  return false;
}

async function running(context: ReturnType<typeof setup>): Promise<{ started: Promise<void> }> {
  await mkdir(context.jobDir, { recursive: true });
  const started = context.run.start('prepare');
  const streamCreated = await eventually(() => streamLines(context).then(() => true, () => false));
  expect(streamCreated).toBe(true);
  return { started };
}

async function streamLines(context: ReturnType<typeof setup>): Promise<Array<Record<string, unknown>>> {
  return (await readFile(join(context.jobDir, 'thread-events.jsonl'), 'utf8')).trim().split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/**
 * The stream's lines, or null while the run is recreating the file. `openStream` removes the stream and appends the
 * start line afterwards, so a read that lands in that window sees a missing or still-empty file; that is "not yet",
 * never a failure. Anything else — a file that exists but holds a line that is not JSON — still throws.
 */
async function presentStreamLines(context: ReturnType<typeof setup>): Promise<Array<Record<string, unknown>> | null> {
  let text: string;
  try {
    text = await readFile(join(context.jobDir, 'thread-events.jsonl'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const body = text.trim();
  if (body === '') return null;
  return body.split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** Waits until the stream carries a line of `type`, polling past the recreation window; null when it never does. */
async function waitForStreamLine(
  context: ReturnType<typeof setup>, type: string, timeoutMs = 1_000,
): Promise<Array<Record<string, unknown>> | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const lines = await presentStreamLines(context);
    if (lines !== null && lines.some((line) => line.type === type)) return lines;
    await Bun.sleep(10);
  }
  return null;
}

afterAll(async () => { await Promise.all(roots.map((path) => rm(path, { recursive: true, force: true }))); });

describe('ThreadJobRun turns, idle, caps and failure (US-004)', () => {
  test('capacity pressure only closes a session after its turn has finished', async () => {
    const gate = deferred();
    const context = setup({ send: async function* () { await gate.promise; yield completed; } });
    const { started } = await running(context);
    expect(context.run.idleSince).toBeNull();
    context.run.releaseIdle();
    expect(context.closeCalls()).toBe(0);
    gate.resolve();
    expect(await eventually(() => context.run.idleSince != null)).toBe(true);
    context.run.releaseIdle();
    await started;
    expect(stateEvents(context.journal).at(-1)).toEqual({ to: 'COMPLETED', reason: 'idle' });
    context.journal.close();
  });

  test('US-006 AC-8: turn end stamps every assigned PROJECT worktree', async () => {
    const assigned = [
      { repoId: 'r1', owner: 'acme', name: 'one', cloneUrl: 'https://example.invalid/one.git', feature: 'f1', baseRef: 'main', defaultBranch: 'main' },
      { repoId: 'r2', owner: 'acme', name: 'two', cloneUrl: 'https://example.invalid/two.git', feature: 'f2', baseRef: 'main', defaultBranch: 'main' },
    ];
    const context = setup({ projectWorktrees: assigned });
    const lastUsedAt = context.clock.nowMs();
    await writeThreadMeta(context.homeDir, 'thread-1', { worktrees: assigned.map((entry) => ({
      repoId: entry.repoId, repoDir: join(context.homeDir, entry.name), dir: join(context.homeDir, entry.name, 'wt'), lastUsedAt: 1,
    })) });
    const { started } = await running(context);
    const metaPath = threadMetaPath(context.homeDir, 'thread-1');
    expect(await eventually(async () => {
      const meta = JSON.parse(await readFile(metaPath, 'utf8')) as { worktrees: { lastUsedAt?: number }[] };
      return meta.worktrees.length === 2 && meta.worktrees.every((entry) => entry.lastUsedAt === lastUsedAt);
    })).toBe(true);
    context.run.halt();
    await started;
    context.journal.close();
  });

  test('US-004 AC-1: a completed turn followed by the idle deadline completes with idle reason', async () => {
    const context = setup();
    const { started } = await running(context);
    await Bun.sleep(25);
    context.clock.advance(tuning.threadIdleMs);
    expect(await eventually(() => context.journal.getJob(jobId, leaseEpoch)?.state === 'COMPLETED')).toBe(true);
    expect(stateEvents(context.journal)).toEqual([{ to: 'RUNNING' }, { to: 'UPLOADING' }, { to: 'COMPLETED', reason: 'idle' }]);
    await started; context.journal.close();
  });

  test('run close timeout still seals the stream and completes the row', async () => {
    const context = setup({ hangClose: true });
    const { started } = await running(context);
    expect(await eventually(() => context.clock.sleepingFor(tuning.threadIdleMs))).toBe(true);
    context.clock.advance(tuning.threadIdleMs);
    expect(await eventually(() => context.closeCalls() === 1)).toBe(true);
    expect(await eventually(() => context.clock.sleepingFor(tuning.threadCloseTimeoutMs))).toBe(true);
    context.clock.advance(tuning.threadCloseTimeoutMs);
    expect(await eventually(() => context.journal.getJob(jobId, leaseEpoch)?.state === 'COMPLETED')).toBe(true);
    expect(stateEvents(context.journal).at(-1)).toEqual({ to: 'COMPLETED', reason: 'idle' });
    expect((await streamLines(context)).at(-1)).toMatchObject({ type: 'session_closed', reason: 'idle' });
    await started; context.journal.close();
  });

  test('US-004 AC-2: idle completion writes session_closed with idle reason as the final stream line', async () => {
    const context = setup();
    const { started } = await running(context);
    await Bun.sleep(25);
    context.clock.advance(tuning.threadIdleMs);
    expect(await eventually(() => context.journal.getJob(jobId, leaseEpoch)?.state === 'COMPLETED')).toBe(true);
    const lines = await streamLines(context);
    expect(lines.at(-1)).toMatchObject({ type: 'session_closed', reason: 'idle' });
    await started; context.journal.close();
  });

  test('US-004 AC-3: an idle close remains RUNNING until held log drain is released', async () => {
    const context = setup({ holdDrain: true });
    const { started } = await running(context);
    await Bun.sleep(25);
    context.clock.advance(tuning.threadIdleMs);
    const drainStarted = await Promise.race([context.logs.waitDrain().then(() => true), Bun.sleep(300).then(() => false)]);
    const remainedRunning = context.journal.getJob(jobId, leaseEpoch)?.state === 'RUNNING';
    context.logs.releaseDrain();
    await eventually(() => context.journal.getJob(jobId, leaseEpoch)?.state === 'COMPLETED');
    expect(drainStarted && remainedRunning).toBe(true);
    await started; context.journal.close();
  });

  test('US-004 AC-4: the idle deadline does not upload while the current turn is still delivering events', async () => {
    const gate = deferred();
    const context = setup({ send: async function* () { await gate.promise; yield completed; } });
    const { started } = await running(context);
    context.clock.advance(tuning.threadIdleMs);
    await Bun.sleep(20);
    expect(stateEvents(context.journal).map((event) => event.to)).not.toContain('UPLOADING');
    gate.resolve(); context.run.halt(); await started; context.journal.close();
  });

  test('US-004 AC-5: the heartbeat deadline persists a snapshot with heartbeatAt', async () => {
    const context = setup();
    const { started } = await running(context);
    context.clock.advance(tuning.threadHeartbeatMs);
    expect(await eventually(() => context.journal.pendingEvents(jobId, leaseEpoch, 100).some((event) => event.type === 'snapshot'))).toBe(true);
    const snapshot = context.journal.pendingEvents(jobId, leaseEpoch, 100).find((event) => event.type === 'snapshot');
    expect((snapshot?.payload as { heartbeatAt?: unknown }).heartbeatAt).toEqual(expect.any(String));
    context.run.halt(); await started; context.journal.close();
  });

  test('US-004 AC-6: a timed_out turn leaves the job RUNNING', async () => {
    const context = setup({ send: async function* () { yield { ...completed, status: 'timed_out' }; } });
    const { started } = await running(context);
    await Bun.sleep(25);
    expect(context.journal.getJob(jobId, leaseEpoch)?.state).toBe('RUNNING');
    context.run.halt(); await started; context.journal.close();
  });

  test('Codex catalog rejection is readable and releases its session immediately', async () => {
    const output = 'Warning: Model metadata for test not found.\n' + JSON.stringify({
      type: 'error', status: 400, error: { code: 'model_not_found', subreason: 'model_not_in_accessible_catalog' },
    });
    const context = setup({ backend: { kind: 'acp', agent: 'codex' }, send: async function* () {
      yield { ...completed, output };
    } });
    const { started } = await running(context);
    expect(await eventually(() => context.closeCalls() === 1)).toBe(true);
    await started;
    expect(stateEvents(context.journal).at(-1)).toEqual({ to: 'FAILED', reason: 'session_error' });
    expect((await streamLines(context)).find(row => row.type === 'turn_end')).toMatchObject({
      status: 'errored', output: '', error: { code: 'model_not_found', message: expect.stringContaining('Choose another model') },
    });
    context.journal.close();
  });

  test('an example JSON reply is not a provider failure', async () => {
    const context = setup({ backend: { kind: 'acp', agent: 'codex' }, send: async function* () {
      yield { ...completed, output: JSON.stringify({
        type: 'error', status: 400, error: { code: 'model_not_found', subreason: 'model_not_in_accessible_catalog' },
      }) };
    } });
    const { started } = await running(context);
    expect(await eventually(() => context.run.idleSince !== null)).toBe(true);
    expect(context.closeCalls()).toBe(0);
    context.run.halt(); await started; context.journal.close();
  });

  test('US-004 AC-7: an errored turn does not close its session', async () => {
    const context = setup({ send: async function* () { yield { ...completed, status: 'errored' }; } });
    const { started } = await running(context);
    await Bun.sleep(25);
    expect(context.closeCalls()).toBe(0);
    context.run.halt(); await started; context.journal.close();
  });

  test('US-004 AC-8: an interrupted turn leaves the job RUNNING', async () => {
    const context = setup({ send: async function* () { yield { ...completed, status: 'interrupted' }; } });
    const { started } = await running(context);
    await Bun.sleep(25);
    expect(context.journal.getJob(jobId, leaseEpoch)?.state).toBe('RUNNING');
    context.run.halt(); await started; context.journal.close();
  });

  test('US-004 AC-9: cumulative usage reaching the assigned budget cancels the session', async () => {
    const context = setup({ maxCostUsd: '1.00', send: async function* () {
      yield { type: 'usage', costUsd: 0.6 };
      yield { type: 'usage', costUsd: 0.5 };
      yield completed;
    } });
    const { started } = await running(context);
    expect(await eventually(() => context.cancelCalls() > 0)).toBe(true);
    expect(context.cancelCalls()).toBeGreaterThan(0);
    context.run.halt(); await started; context.journal.close();
  });

  test('US-004 AC-10: cumulative usage reaching the assigned budget closes as cost_cap', async () => {
    const context = setup({ maxCostUsd: '1.00', send: async function* () {
      yield { type: 'usage', costUsd: 0.6 };
      yield { type: 'usage', costUsd: 0.5 };
      yield completed;
    } });
    const { started } = await running(context);
    expect(await eventually(() => context.journal.getJob(jobId, leaseEpoch)?.state === 'COMPLETED')).toBe(true);
    expect(stateEvents(context.journal).at(-1)).toEqual({ to: 'COMPLETED', reason: 'cost_cap' });
    await started; context.journal.close();
  });

  test('US-004 AC-11: turn_end cost is not counted a second time after its usage event', async () => {
    const context = setup({ maxCostUsd: '1.00', send: async function* () {
      yield { type: 'usage', costUsd: 0.6 };
      yield { ...completed, costUsd: 0.6 };
    } });
    const { started } = await running(context);
    await Bun.sleep(25);
    expect(context.journal.getJob(jobId, leaseEpoch)?.state).toBe('RUNNING');
    context.run.halt(); await started; context.journal.close();
  });

  test('US-004 AC-12: a session iterator failure transitions through UPLOADING to session_error', async () => {
    const context = setup({ send: async function* () { yield { type: 'thinking_delta', text: 'first event' }; throw new Error('session broke'); } });
    const { started } = await running(context);
    expect(await eventually(() => context.journal.getJob(jobId, leaseEpoch)?.state === 'FAILED')).toBe(true);
    expect(stateEvents(context.journal)).toEqual([{ to: 'RUNNING' }, { to: 'UPLOADING' }, { to: 'FAILED', reason: 'session_error' }]);
    await started; context.journal.close();
  });

  test('US-004 AC-13: a session iterator failure writes session_failed as the final stream line', async () => {
    const context = setup({ send: async function* () { yield { type: 'thinking_delta', text: 'first event' }; throw new Error('session broke'); } });
    const { started } = await running(context);
    expect(await eventually(() => context.journal.getJob(jobId, leaseEpoch)?.state === 'FAILED')).toBe(true);
    expect((await streamLines(context)).at(-1)).toMatchObject({ type: 'session_failed', reason: 'session_error' });
    await started; context.journal.close();
  });

  test('US-004 AC-14: a large first thinking delta closes the run at the stream cap', async () => {
    const context = setup({ streamMaxBytes: 6_000, send: async function* () {
      yield { type: 'thinking_delta', text: 'x'.repeat(2_000) };
    } });
    const { started } = await running(context);
    expect(await eventually(() => context.journal.getJob(jobId, leaseEpoch)?.state === 'COMPLETED')).toBe(true);
    expect(stateEvents(context.journal).at(-1)).toEqual({ to: 'COMPLETED', reason: 'stream_cap' });
    await started; context.journal.close();
  });

  test('US-004 AC-15: starting a run replaces a stale thread event stream', async () => {
    const context = setup();
    await mkdir(context.jobDir, { recursive: true });
    await writeFile(join(context.jobDir, 'thread-events.jsonl'), '{"type":"stale"}\n');
    // The stale file already satisfies `running`'s wait, so the run is started directly: the wait below is for the
    // line the run itself writes, not for a file that was there before it.
    const started = context.run.start('prepare');
    const observed = await waitForStreamLine(context, 'session_started');
    expect(observed?.map((line) => line.type)).toContain('session_started');
    expect(observed?.map((line) => line.type)).not.toContain('stale');
    context.run.halt(); await started; context.journal.close();
  });
});

/**
 * Review-1125 finding 9. A turn's transcript finalizer is held (the session's `send` never returns until the test
 * releases it), so `turnSettled` never resolves on its own. The close has one `threadCloseTimeoutMs` budget for
 * settling that turn and for the session close after it, and it seals the stream when the budget runs out.
 */
describe('ThreadJobRun close budget (review-1125 US-007)', () => {
  const textDelta = (text: string) => ({ type: 'text_delta', sessionId: 'thread-1', turnId: 'turn-1', at: new Date(0).toISOString(), round: 1, text });
  const snapshots = (journal: Journal): number => journal.pendingEvents(jobId, leaseEpoch, 200).filter((event) => event.type === 'snapshot').length;
  const terminalStates = (journal: Journal): Array<{ to: string; reason?: string }> =>
    stateEvents(journal).filter((event) => event.to !== 'RUNNING');

  test('review-1125 US-007 AC-1: a held finalizer does not stop the close from sealing the stream', async () => {
    const gate = deferred();
    let finalized = false;
    const context = setup({ send: async function* () {
      yield textDelta('partial transcript ');
      await gate.promise;
      finalized = true;
      yield completed;
    } });
    const { started } = await running(context);
    try {
      expect(context.run.command('THREAD_CLOSE', {})).toEqual({ result: 'ok' });
      // The close arms its settlement wait off the command's own microtask chain, so the clock waits for it.
      expect(await eventually(() => context.clock.sleepingFor(tuning.threadCloseTimeoutMs))).toBe(true);
      context.clock.advance(tuning.threadCloseTimeoutMs);
      expect(await eventually(() => context.journal.getJob(jobId, leaseEpoch)?.state === 'COMPLETED')).toBe(true);
      // The finalizer is still held: the line went out without it.
      expect(finalized).toBe(false);
      expect((await streamLines(context)).at(-1)).toMatchObject({ type: 'session_closed', reason: 'closed' });
    } finally {
      gate.resolve();
      context.run.halt();
      await started;
      context.journal.close();
    }
  });

  test('review-1125 US-007 AC-2: the close budget marks the row done while the finalizer is still held', async () => {
    const gate = deferred();
    let finalized = false;
    const context = setup({ send: async function* () {
      yield textDelta('partial transcript ');
      await gate.promise;
      finalized = true;
      yield completed;
    } });
    const { started } = await running(context);
    try {
      expect(context.run.command('THREAD_CLOSE', {})).toEqual({ result: 'ok' });
      // The close arms its settlement wait off the command's own microtask chain, so the clock waits for it.
      expect(await eventually(() => context.clock.sleepingFor(tuning.threadCloseTimeoutMs))).toBe(true);
      context.clock.advance(tuning.threadCloseTimeoutMs);
      expect(await eventually(() => context.journal.getJob(jobId, leaseEpoch)?.doneAt != null)).toBe(true);
      expect(finalized).toBe(false);
      expect(terminalStates(context.journal).at(-1)).toEqual({ to: 'COMPLETED', reason: 'closed' });
    } finally {
      gate.resolve();
      context.run.halt();
      await started;
      context.journal.close();
    }
  });

  test('review-1125 US-007 AC-3: heartbeats stop once the close budget seals the run', async () => {
    const gate = deferred();
    const context = setup({ send: async function* () {
      yield textDelta('partial transcript ');
      await gate.promise;
      yield completed;
    } });
    const { started } = await running(context);
    try {
      expect(context.run.command('THREAD_CLOSE', {})).toEqual({ result: 'ok' });
      // The close arms its settlement wait off the command's own microtask chain, so the clock waits for it.
      expect(await eventually(() => context.clock.sleepingFor(tuning.threadCloseTimeoutMs))).toBe(true);
      context.clock.advance(tuning.threadCloseTimeoutMs);
      expect(await eventually(() => context.journal.getJob(jobId, leaseEpoch)?.state === 'COMPLETED')).toBe(true);
      const before = { snapshots: snapshots(context.journal), events: context.journal.pendingEvents(jobId, leaseEpoch, 200).length };
      context.clock.advance(tuning.threadHeartbeatMs * 2);
      await Bun.sleep(25);
      expect({ snapshots: snapshots(context.journal), events: context.journal.pendingEvents(jobId, leaseEpoch, 200).length }).toEqual(before);
    } finally {
      gate.resolve();
      context.run.halt();
      await started;
      context.journal.close();
    }
  });

  test('review-1125 US-007 AC-9: a timely turn\'s final transcript precedes the single close marker', async () => {
    const gate = deferred();
    const context = setup({ send: async function* () {
      yield textDelta('first words ');
      await gate.promise;
      yield textDelta('final transcript');
      yield completed;
    } });
    const { started } = await running(context);
    try {
      expect(context.run.command('THREAD_CLOSE', {})).toEqual({ result: 'ok' });
      gate.resolve();   // the turn settles well inside the budget
      expect(await eventually(() => context.journal.getJob(jobId, leaseEpoch)?.state === 'COMPLETED')).toBe(true);
      const lines = await streamLines(context);
      expect(lines.filter((line) => line.type === 'session_closed')).toHaveLength(1);
      expect(lines.at(-1)?.type).toBe('session_closed');
      const transcript = lines.filter((line) => line.type === 'text_delta').map((line) => line.text).join('');
      expect(transcript).toContain('final transcript');
      // Every transcript line the close kept is written before that one marker.
      const lastTranscript = lines.reduce((last, line, index) => (line.type === 'text_delta' ? index : last), -1);
      expect(lastTranscript).toBeGreaterThan(-1);
      expect(lastTranscript).toBeLessThan(lines.findIndex((line) => line.type === 'session_closed'));
    } finally {
      gate.resolve();
      context.run.halt();
      await started;
      context.journal.close();
    }
  });
});

/**
 * US-003: the run tells its owner when it goes idle, so the supervisor can count idle sessions and the daemon can
 * wake its long poll. The callback fires at the end of `armIdle`, after the idle timer is armed — a listener that
 * reads the run's own `idleSince` already sees it set.
 */
describe('ThreadJobRun idle callback (US-003)', () => {
  test('US-003 AC-1: a run whose turn completes calls its onIdle dependency exactly once', async () => {
    let idles = 0;
    const context = setup({ onIdle: () => { idles += 1; } });
    const { started } = await running(context);
    try {
      expect(await eventually(() => context.run.idleSince !== null)).toBe(true);
      // A second call would have landed by now: the turn is over and nothing else re-arms the timer.
      await Bun.sleep(25);
      expect(idles).toBe(1);
    } finally {
      context.run.halt(); await started; context.journal.close();
    }
  });

  test('US-003 AC-2: the run is already idle inside the onIdle call', async () => {
    const seen: Array<number | null> = [];
    const context = setup({ onIdle: (run) => { seen.push(run.idleSince); } });
    const { started } = await running(context);
    try {
      expect(await eventually(() => seen.length > 0)).toBe(true);
      expect(seen).toHaveLength(1);
      expect(seen[0], 'the listener reads the run that just armed its idle timer').not.toBeNull();
      expect(seen[0]).toEqual(expect.any(Number));
    } finally {
      context.run.halt(); await started; context.journal.close();
    }
  });

  test('US-003 AC-3: a run that is closing when its turn ends does not call onIdle', async () => {
    // The control first: an identical run whose turn ends while it stays open does report its idle, so the 0 below
    // is the closing state and not a callback that never fires.
    let openIdles = 0;
    const open = setup({ onIdle: () => { openIdles += 1; } });
    const openRun = await running(open);
    try {
      expect(await eventually(() => openIdles === 1)).toBe(true);
    } finally {
      open.run.halt(); await openRun.started; open.journal.close();
    }

    const gate = deferred();
    let closingIdles = 0;
    const context = setup({
      send: async function* () { await gate.promise; yield completed; },
      onIdle: () => { closingIdles += 1; },
    });
    const { started } = await running(context);
    try {
      expect(context.run.command('THREAD_CLOSE', {})).toEqual({ result: 'ok' });
      gate.resolve();
      expect(await eventually(() => context.journal.getJob(jobId, leaseEpoch)?.state === 'COMPLETED')).toBe(true);
      expect(closingIdles, 'a closing run arms no idle timer and reports no idle').toBe(0);
    } finally {
      gate.resolve(); context.run.halt(); await started; context.journal.close();
    }
  });

  test('US-003 AC-4: a run without an onIdle dependency still arms its idle timer after a completed turn', async () => {
    const context = setup();
    const { started } = await running(context);
    try {
      expect(await eventually(() => context.run.idleSince !== null)).toBe(true);
      expect(context.run.idleSince).toEqual(expect.any(Number));
    } finally {
      context.run.halt(); await started; context.journal.close();
    }
  });
});
