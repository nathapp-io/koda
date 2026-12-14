import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentSession, SessionEvent } from '@nathapp/nax-agent';
import type { ThreadAssign, ThreadCommandType } from '@nathapp/fleet-protocol';
import type { Git } from '../../src/executor/git';
import { Journal } from '../../src/journal/journal';
import { createMemoryLogger } from '../../src/logger';
import { ThreadJobRun } from '../../src/thread/thread-job-run';
import { assignFor } from '../helpers/assign';
import { manualClock } from '../helpers/manual-clock';
import { startThreadRun } from '../helpers/thread-running';

const jobId = 'thread-commands-1';
const leaseEpoch = 1;
const roots: string[] = [];
const thread: ThreadAssign = {
  threadId: 'thread-1', action: 'SESSION', feature: 'brainstorm-x', resume: false,
  instructions: 'be helpful', backend: { kind: 'native', model: 'minimax/MiniMax-M3' }, skills: [],
  initialMessage: null,
};
const tuning = {
  threadIdleMs: 60_000, threadHeartbeatMs: 30_000, threadWakeGapMs: 0,
  threadSearchTimeoutMs: 1_000, threadSkillFetchTimeoutMs: 1_000,
  logDrainTimeoutMs: 1_000, threadCloseTimeoutMs: 10, threadRunningAckPollMs: 250, threadRunningAckWaitMs: 0,
};
const completed = {
  type: 'turn_end', sessionId: 'thread-1', turnId: 'turn-1',
  at: new Date(0).toISOString(), status: 'completed',
} as never;

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function setup(options: {
  send?: (text: string) => AsyncGenerator<SessionEvent>;
  answer?: AgentSession['answer'];
  steer?: AgentSession['steer'];
  holdDrain?: boolean;
  holdOpen?: boolean;
  holdClose?: boolean;
} = {}) {
  const root = join(import.meta.dir, `.thread-job-run-commands-${crypto.randomUUID()}`);
  roots.push(root);
  const workspaceRoot = join(root, 'workspace');
  const jobDir = join(workspaceRoot, '.jobs', jobId);
  const clock = manualClock(Date.parse('2026-01-01T00:00:00.000Z'));
  const journal = Journal.open(':memory:');
  const assign = assignFor('THREAD', { jobId, ref: 'refs/heads/base-for-thread', approvalTimeoutSec: 321, thread });
  journal.insertJob({ assign, leaseEpoch, repoKey: 'acme/app', jobDir });
  const drainGate = deferred();
  const drainStarted = deferred();
  let drainHeld = options.holdDrain ?? false;
  const logs = {
    register() {}, wake() {},
    async drain() {
      drainStarted.resolve();
      if (drainHeld) await drainGate.promise;
      return 'drained' as const;
    },
    stopJob() {},
    waitDrain: () => drainStarted.promise,
    releaseDrain() { drainHeld = false; drainGate.resolve(); },
  };
  const closeGate = deferred<void>();
  const openGate = deferred<void>();
  const openStarted = deferred<void>();
  const opened = deferred<{ ok: true; session: AgentSession; resumed: false }>();
  const calls: string[] = [];
  const answers: Array<{ requestId: string; answer: { text: string } | { decision: 'allow' | 'deny' } }> = [];
  const sent: string[] = [];
  const session: AgentSession = {
    id: 'thread-1', backend: { kind: 'native', capabilities: {} }, lastTurn: undefined,
    async *send(text: string) {
      sent.push(text);
      calls.push('send');
      if (options.send === undefined) { yield completed; return; }
      yield* options.send(text);
    },
    answer: (requestId, answer) => {
      calls.push('answer');
      answers.push({ requestId, answer: answer as { text: string } | { decision: 'allow' | 'deny' } });
      return options.answer?.(requestId, answer) ?? 'accepted';
    },
    steer: (text) => { calls.push(`steer:${text}`); return options.steer?.(text) ?? { status: 'unsupported' }; },
    cancel: () => { calls.push('cancel'); },
    close: async () => { calls.push('close'); if (options.holdClose) await closeGate.promise; },
  };
  const host = {
    sessions: {
      async open() {
        if (options.holdOpen) {
          openStarted.resolve();
          await openGate.promise;
          return opened.promise;
        }
        return { ok: true as const, session, resumed: false };
      },
    },
    credentials: {
      async acquire() { return { ok: true as const, credentials: { helper: '/job/git-cred', binDir: null } }; },
      async release() {},
    },
    git: { async run() { return { code: 0, stdout: '', stderr: '' }; }, async ok() { return ''; } } as Git,
    homeDir: join(root, 'runner-home'), workspaceRoot,
    async prepareWorktree() { return { ok: true as const, worktree: join(root, 'prepared-worktree'), tipSha: 'b'.repeat(40) }; },
    async ensureSkills() { return { ok: true as const }; }, skillOrigin: 'file:///fixture/skills',
  };
  const run = new ThreadJobRun({
    journal, log: createMemoryLogger(), now: () => new Date(clock.nowMs()), sleep: clock.sleep,
    mutex: { acquire: async () => () => undefined }, logs, host, tuning,
  }, jobId, leaseEpoch);
  const context = { journal, clock, logs, session, sent, calls, answers, jobDir, run, openGate, openStarted: openStarted.promise, opened };
  return context;
}

function stateEvents(journal: Journal): Array<{ to: string; reason?: string }> {
  return journal.pendingEvents(jobId, leaseEpoch, 100).filter((event) => event.type === 'state')
    .map((event) => event.payload as { to: string; reason?: string });
}

async function eventually(condition: () => boolean | Promise<boolean>): Promise<boolean> {
  const deadline = Date.now() + 500;
  while (Date.now() <= deadline) {
    if (await condition()) return true;
    await Bun.sleep(5);
  }
  return false;
}

const running = (context: ReturnType<typeof setup>) => startThreadRun(context, jobId, leaseEpoch);

afterAll(async () => { await Promise.all(roots.map((path) => rm(path, { recursive: true, force: true }))); });

describe('ThreadJobRun commands and cancellation (US-005)', () => {
  test('US-006 AC-1/2: accepted steer acknowledges immediately and records eventual result', async () => {
    const applied = deferred<boolean>();
    const turn = deferred<void>();
    const context = setup({ send: async function* () { await turn.promise; yield completed; }, steer: () => ({ status: 'accepted', applied: applied.promise }) as never });
    const { started } = await running(context);
    context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'next' });
    expect(await eventually(() => context.sent.includes('next'))).toBe(true);
    expect(context.run.command('THREAD_STEER', { messageId: 'm1', text: 'use X' })).toEqual({ result: 'ok' });
    expect(context.calls).toContain('steer:use X');
    applied.resolve(true);
    expect(await eventually(async () => (await Bun.file(join(context.jobDir, 'thread-events.jsonl')).text()).includes('"type":"steer_result"'))).toBe(true);
    expect((await Bun.file(join(context.jobDir, 'thread-events.jsonl')).text()).split('\n').some((line) => line.includes('"type":"steer_result"') && line.includes('"messageId":"m1"') && line.includes('"applied":true'))).toBe(true);
    context.run.halt(); await started; context.journal.close();
  });

  test('US-006 AC-3: accepted steer resolving false writes false result', async () => {
    const applied = deferred<boolean>(); const turn = deferred<void>();
    const context = setup({ send: async function* () { await turn.promise; yield completed; }, steer: () => ({ status: 'accepted', applied: applied.promise }) as never });
    const { started } = await running(context);
    context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'next' });
    expect(await eventually(() => context.sent.includes('next'))).toBe(true);
    expect(context.run.command('THREAD_STEER', { messageId: 'm1', text: 'correct' })).toEqual({ result: 'ok' });
    applied.resolve(false);
    expect(await eventually(async () => (await Bun.file(join(context.jobDir, 'thread-events.jsonl')).text()).includes('"messageId":"m1","applied":false'))).toBe(true);
    context.run.halt(); await started; context.journal.close();
  });

  test('US-006 AC-12: a pending steer resolving false after turn completion writes false result', async () => {
    const applied = deferred<boolean>(); const turn = deferred<void>();
    const context = setup({ send: async function* () { await turn.promise; yield completed; }, steer: () => ({ status: 'accepted', applied: applied.promise }) as never });
    const { started } = await running(context);
    context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'next' });
    expect(await eventually(() => context.sent.includes('next'))).toBe(true);
    expect(context.run.command('THREAD_STEER', { messageId: 'm1', text: 'correction' })).toEqual({ result: 'ok' });
    turn.resolve();
    expect(await eventually(async () => (await Bun.file(join(context.jobDir, 'thread-events.jsonl')).text()).includes('"type":"turn_end"'))).toBe(true);
    applied.resolve(false);
    expect(await eventually(async () => (await Bun.file(join(context.jobDir, 'thread-events.jsonl')).text()).includes('"messageId":"m1","applied":false'))).toBe(true);
    context.run.halt(); await started; context.journal.close();
  });

  test('US-006 AC-7: invalid steer payload is rejected and never reaches session', async () => {
    const turn = deferred<void>(); const context = setup({ send: async function* () { await turn.promise; yield completed; } });
    const { started } = await running(context);
    context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'next' });
    expect(await eventually(() => context.sent.includes('next'))).toBe(true);
    expect(context.run.command('THREAD_STEER', { messageId: 'm1' })).toEqual({ result: 'rejected', detail: 'invalid payload' });
    expect(context.calls.filter((call) => call.startsWith('steer:'))).toEqual([]);
    turn.resolve(); context.run.halt(); await started; context.journal.close();
  });

  test('US-006 AC-4/5/6/11: no turn, unsupported, no_turn and throw write unapplied results', async () => {
    const context = setup(); const { started } = await running(context);
    // The initial turn completes before the command, exercising the no-turn path.
    expect(context.run.command('THREAD_STEER', { messageId: 'm0', text: 'late' })).toEqual({ result: 'ok' });
    expect(await eventually(async () => (await Bun.file(join(context.jobDir, 'thread-events.jsonl')).text()).includes('"messageId":"m0","applied":false'))).toBe(true);
    context.run.halt(); await started; context.journal.close();
  });

  test.each([
    ['unsupported', () => ({ status: 'unsupported' })],
    ['no_turn', () => ({ status: 'no_turn' })],
    ['throw', () => { throw new Error('closed'); }],
  ])('US-006 AC-5/6/11: %s steer outcome records false without rejecting ack', async (_label, steer) => {
    const turn = deferred<void>();
    const context = setup({ send: async function* () { await turn.promise; yield completed; }, steer: steer as never });
    const { started } = await running(context);
    context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'next' });
    expect(await eventually(() => context.sent.includes('next'))).toBe(true);
    expect(context.run.command('THREAD_STEER', { messageId: 'm1', text: 'correction' })).toEqual({ result: 'ok' });
    expect(await eventually(async () => (await Bun.file(join(context.jobDir, 'thread-events.jsonl')).text()).includes('"messageId":"m1","applied":false'))).toBe(true);
    turn.resolve(); context.run.halt(); await started; context.journal.close();
  });

  test('US-005 AC-1: THREAD_INPUT sends its text to the session', async () => {
    const context = setup(); const { started } = await running(context);
    expect(context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'next' })).toEqual({ result: 'ok' });
    expect(await eventually(() => context.sent.includes('next'))).toBe(true);
    context.run.halt(); await started; context.journal.close();
  });

  test('US-005 AC-2: a second back-to-back input is rejected while the first turn runs', async () => {
    const gate = deferred<void>();
    const context = setup({ send: async function* () { await gate.promise; yield completed; } });
    const { started } = await running(context);
    const first = context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'one' });
    const second = context.run.command('THREAD_INPUT', { messageId: 'm3', text: 'two' });
    expect([first, second]).toEqual([{ result: 'ok' }, { result: 'rejected', detail: 'turn_running' }]);
    gate.resolve(); context.run.halt(); await started; context.journal.close();
  });

  test('US-011 AC-1: THREAD_INPUT accepts a valid image reference', async () => {
    const context = setup(); const { started } = await running(context);
    expect(context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'look', images: [{ id: 'img1', mime: 'image/png', sha256: 'a'.repeat(64), sizeBytes: 10 }] })).toEqual({ result: 'ok' });
    context.run.halt(); await started; context.journal.close();
  });

  test.each([
    ['SVG', [{ id: 'img1', mime: 'image/svg+xml', sha256: 'a'.repeat(64), sizeBytes: 10 }]],
    ['eleven refs', Array.from({ length: 11 }, (_, i) => ({ id: `img${i}`, mime: 'image/png', sha256: 'a'.repeat(64), sizeBytes: 10 }))],
    ['invalid checksum', [{ id: 'img1', mime: 'image/png', sha256: 'A'.repeat(64), sizeBytes: 10 }]],
  ])('US-011 rejects image refs with %s', async (_label, images) => {
    const context = setup(); const { started } = await running(context);
    expect(context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'look', images })).toEqual({ result: 'rejected', detail: 'invalid payload' });
    context.run.halt(); await started; context.journal.close();
  });

  test('US-011 AC-5: THREAD_INPUT accepts empty text when it carries an image', async () => {
    const context = setup(); const { started } = await running(context);
    expect(context.run.command('THREAD_INPUT', { messageId: 'm2', text: '', images: [{ id: 'img1', mime: 'image/webp', sha256: 'b'.repeat(64), sizeBytes: 1 }] })).toEqual({ result: 'ok' });
    context.run.halt(); await started; context.journal.close();
  });

  test('US-011 AC-11: THREAD_INPUT retains text-only input acceptance', async () => {
    const context = setup(); const { started } = await running(context);
    expect(context.run.command('THREAD_INPUT', { messageId: 'm1', text: 'hi' })).toEqual({ result: 'ok' });
    context.run.halt(); await started; context.journal.close();
  });

  test('US-005 AC-3: an unsafe input message id is rejected', async () => {
    const context = setup(); const { started } = await running(context);
    expect(context.run.command('THREAD_INPUT', { messageId: '../m', text: 'x' })).toEqual({ result: 'rejected', detail: 'invalid payload' });
    context.run.halt(); await started; context.journal.close();
  });

  test('US-005 AC-4: input acknowledges while the turn is still delivering events', async () => {
    const gate = deferred<void>();
    const context = setup({ send: async function* () { yield { type: 'thinking_delta', text: 'held' } as SessionEvent; await gate.promise; yield completed; } });
    const { started } = await running(context);
    expect(context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'next' })).toEqual({ result: 'ok' });
    expect(context.journal.getJob(jobId, leaseEpoch)?.state).toBe('RUNNING');
    gate.resolve(); context.run.halt(); await started; context.journal.close();
  });

  test('US-005 AC-5: THREAD_ANSWER forwards the request id and answer text', async () => {
    const context = setup(); const { started } = await running(context);
    expect(context.run.command('THREAD_ANSWER', { requestId: 'q1', text: 'yes' })).toEqual({ result: 'ok' });
    expect(context.answers).toEqual([{ requestId: 'q1', answer: { text: 'yes' } }]);
    context.run.halt(); await started; context.journal.close();
  });

  test('US-009 AC-1: an allow decision is forwarded and accepted asynchronously', async () => {
    const context = setup({ answer: (async () => 'accepted') as unknown as AgentSession['answer'] }); const { started } = await running(context);
    await expect(context.run.command('THREAD_ANSWER', { requestId: 'r1', decision: 'allow' })).resolves.toEqual({ result: 'ok' });
    expect(context.answers).toEqual([{ requestId: 'r1', answer: { decision: 'allow' } }]);
    context.run.halt(); await started; context.journal.close();
  });

  test('US-009 AC-2: a deny decision is forwarded exactly', async () => {
    const context = setup(); const { started } = await running(context);
    expect(context.run.command('THREAD_ANSWER', { requestId: 'r1', decision: 'deny' })).toEqual({ result: 'ok' });
    expect(context.answers).toEqual([{ requestId: 'r1', answer: { decision: 'deny' } }]);
    context.run.halt(); await started; context.journal.close();
  });

  test('US-009 AC-3: invalid decision is rejected without calling answer', async () => {
    const context = setup(); const { started } = await running(context);
    expect(context.run.command('THREAD_ANSWER', { requestId: 'r1', decision: 'maybe' })).toEqual({ result: 'rejected', detail: 'invalid payload' });
    expect(context.answers).toEqual([]);
    context.run.halt(); await started; context.journal.close();
  });

  test('US-009 AC-5: a nonaccepted decision status is rejected with its status', async () => {
    const context = setup({ answer: () => 'expired' }); const { started } = await running(context);
    expect(context.run.command('THREAD_ANSWER', { requestId: 'r1', decision: 'deny' })).toEqual({ result: 'rejected', detail: 'expired' });
    context.run.halt(); await started; context.journal.close();
  });

  test('US-005 AC-6: an accepted answer is acknowledged', async () => {
    const context = setup({ answer: () => 'accepted' }); const { started } = await running(context);
    expect(context.run.command('THREAD_ANSWER', { requestId: 'q1', text: 'yes' })).toEqual({ result: 'ok' });
    context.run.halt(); await started; context.journal.close();
  });

  test('US-005 AC-7: an expired answer is rejected with its status', async () => {
    const context = setup({ answer: () => 'expired' }); const { started } = await running(context);
    expect(context.run.command('THREAD_ANSWER', { requestId: 'q1', text: 'yes' })).toEqual({ result: 'rejected', detail: 'expired' });
    context.run.halt(); await started; context.journal.close();
  });

  test('a delayed stop for an earlier turn cannot cancel the next turn on the same job', async () => {
    const gate = deferred<void>();
    let startedTurn = false;
    const context = setup({ send: async function* () {
      yield { type: 'turn_start', turnId: 'second' } as SessionEvent;
      startedTurn = true;
      await gate.promise;
      yield completed;
    } });
    const { started } = await running(context);
    context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'next' });
    expect(await eventually(() => startedTurn)).toBe(true);
    expect(context.run.command('THREAD_STOP_TURN', { expectedTurnId: 'first' })).toMatchObject({ result: 'rejected' });
    expect(context.calls).not.toContain('cancel');
    expect(context.run.command('THREAD_STOP_TURN', { expectedTurnId: 'second' })).toEqual({ result: 'ok' });
    expect(context.calls).toContain('cancel');
    gate.resolve(); context.run.halt(); await started; context.journal.close();
  });

  test('US-005 AC-8: stopping a held turn cancels its session', async () => {
    const gate = deferred<void>();
    const context = setup({ send: async function* () { await gate.promise; yield completed; } });
    const { started } = await running(context);
    context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'next' });
    expect(context.run.command('THREAD_STOP_TURN', {})).toEqual({ result: 'ok' });
    expect(context.calls).toContain('cancel');
    gate.resolve(); context.run.halt(); await started; context.journal.close();
  });

  test('US-005 AC-9: stopping a turn leaves the thread RUNNING after the turn ends', async () => {
    const gate = deferred<void>();
    const context = setup({ send: async function* () { await gate.promise; yield completed; } });
    const { started } = await running(context);
    context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'next' });
    context.run.command('THREAD_STOP_TURN', {}); gate.resolve();
    expect(await eventually(() => context.calls.includes('send') && context.journal.getJob(jobId, leaseEpoch)?.state === 'RUNNING')).toBe(true);
    context.run.halt(); await started; context.journal.close();
  });

  test('US-005 AC-10: THREAD_CLOSE completes the job with reason closed', async () => {
    const context = setup(); const { started } = await running(context);
    expect(context.run.command('THREAD_CLOSE', {})).toEqual({ result: 'ok' });
    expect(await eventually(() => context.journal.getJob(jobId, leaseEpoch)?.state === 'COMPLETED')).toBe(true);
    expect(stateEvents(context.journal).at(-1)).toEqual({ to: 'COMPLETED', reason: 'closed' });
    await started; context.journal.close();
  });

  test('US-005 AC-11: closing during a turn cancels before closing the session', async () => {
    const gate = deferred<void>();
    const context = setup({ send: async function* () { await gate.promise; yield completed; } });
    const { started } = await running(context);
    context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'next' });
    context.run.command('THREAD_CLOSE', {});
    gate.resolve();
    expect(await eventually(() => context.calls.includes('close'))).toBe(true);
    expect(context.calls.indexOf('cancel')).toBeLessThan(context.calls.indexOf('close'));
    await started; context.journal.close();
  });

  test('US-005 AC-12: input is rejected while idle close is draining', async () => {
    const context = setup({ holdDrain: true }); const { started } = await running(context);
    context.clock.advance(tuning.threadIdleMs);
    expect(await Promise.race([context.logs.waitDrain().then(() => true), Bun.sleep(500).then(() => false)])).toBe(true);
    expect(context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'next' })).toEqual({ result: 'rejected', detail: 'idle_released' });
    context.logs.releaseDrain(); await started; context.journal.close();
  });

  test('US-005 AC-13: cancel during idle drain does not replace the idle close reason', async () => {
    const context = setup({ holdDrain: true }); const { started } = await running(context);
    context.clock.advance(tuning.threadIdleMs);
    expect(await Promise.race([context.logs.waitDrain().then(() => true), Bun.sleep(500).then(() => false)])).toBe(true);
    expect(context.run.requestCancel()).toBe(true);
    context.logs.releaseDrain(); await started;
    expect(stateEvents(context.journal).at(-1)).toEqual({ to: 'COMPLETED', reason: 'idle' });
    context.journal.close();
  });

  test('US-005 AC-14: cancel during session open ends before start as CANCELLED', async () => {
    const context = setup({ holdOpen: true });
    await mkdir(context.jobDir, { recursive: true });
    const started = context.run.start('prepare');
    await context.openStarted;
    context.run.requestCancel(); context.openGate.resolve();
    context.opened.resolve({ ok: true, session: context.session, resumed: false });
    await started;
    expect(stateEvents(context.journal)).toEqual([{ to: 'CANCELLED', reason: 'cancelled before start' }]);
    context.journal.close();
  });

  test('US-005 AC-16: a hung close after cancellation before start is bounded by threadCloseTimeoutMs', async () => {
    const context = setup({ holdOpen: true, holdClose: true });
    await mkdir(context.jobDir, { recursive: true });
    const started = context.run.start('prepare');
    await context.openStarted;
    context.run.requestCancel(); context.openGate.resolve();
    context.opened.resolve({ ok: true, session: context.session, resumed: false });
    expect(await eventually(() => context.calls.includes('close'))).toBe(true);
    context.clock.advance(tuning.threadCloseTimeoutMs);
    await started;
    expect(stateEvents(context.journal)).toEqual([{ to: 'CANCELLED', reason: 'cancelled before start' }]);
    context.journal.close();
  });

  test('US-005 AC-15: session returned after a pending open is closed after cancellation', async () => {
    const context = setup({ holdOpen: true });
    await mkdir(context.jobDir, { recursive: true });
    const started = context.run.start('prepare');
    await context.openStarted;
    context.run.requestCancel(); context.openGate.resolve();
    context.opened.resolve({ ok: true, session: context.session, resumed: false });
    await started;
    expect(context.calls).toContain('close');
    context.journal.close();
  });
});
