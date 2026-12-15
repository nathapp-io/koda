import { afterEach, describe, expect, mock, test } from 'bun:test';
import type { AgentSession } from '@nathapp/nax-agent';
import type { FleetCommandOut, ThreadAssign } from '@nathapp/fleet-protocol';
import { join } from 'node:path';
import { readFile, rm } from 'node:fs/promises';
import { Journal } from '../../src/journal/journal';
import { createMemoryLogger } from '../../src/logger';
import { CommandHandler } from '../../src/supervisor/command-handler';
import { RepoMutex } from '../../src/supervisor/repo-mutex';
import { Supervisor } from '../../src/supervisor/supervisor';
import { ThreadJobRun } from '../../src/thread/thread-job-run';
import { assignFor } from '../helpers/assign';
import { FakeExecutor } from '../helpers/fake-executor';
import { NO_LOG_SHIPPING } from '../helpers/fake-log-shipping';
import { manualClock } from '../helpers/manual-clock';
import { within } from '../helpers/deadline';
import { waitFor } from '../helpers/wait';

/** RUNNING precedes asynchronous stream creation. Probe readiness without consuming a command or starting a turn. */
async function ready(b: ReturnType<typeof setup>, jobId = 'j1'): Promise<void> {
  await waitFor(async () => {
    if (b.journal.getJob(jobId, 1)?.state !== 'RUNNING') return false;
    const probe = await b.supervisor.threadCommand(cmd('THREAD_INPUT', 'readiness-probe', jobId));
    return probe.detail === 'invalid payload';
  }, { timeoutMs: 1_500, intervalMs: 5, message: 'thread fixture never became command-ready (RUNNING with an open stream)' });
}

const idle = (supervisor: Supervisor): Promise<void> => within(supervisor.idle(), 'thread supervisor never became idle');

const roots: string[] = [];
const supervisors: Supervisor[] = [];
const thread: ThreadAssign = {
  threadId: 'thread-1', action: 'SESSION', feature: 'brainstorm-x', resume: false,
  instructions: 'be helpful', backend: { kind: 'native', model: 'minimax/MiniMax-M3' }, skills: [],
  initialMessage: null,
};
const tuning = {
  threadIdleMs: 60_000, threadHeartbeatMs: 30_000, threadWakeGapMs: 0,
  threadSearchTimeoutMs: 1_000, threadSkillFetchTimeoutMs: 1_000,
  logDrainTimeoutMs: 1_000, threadCloseTimeoutMs: 10_000, threadRunningAckPollMs: 250, threadRunningAckWaitMs: 0,
};

function session(overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id: 'thread-1', backend: { kind: 'native', capabilities: {} }, lastTurn: undefined,
    async *send() { yield { type: 'turn_end', sessionId: 'thread-1', turnId: 'turn-1', at: new Date(0).toISOString(), status: 'completed' } as never; },
    answer: () => 'accepted', cancel: () => undefined, close: async () => undefined, ...overrides,
  };
}

function setup(options: { withThreads?: boolean; liveSession?: AgentSession; sessionFactory?: () => AgentSession; initialMessage?: ThreadAssign['initialMessage'] } = {}) {
  const time = manualClock(Date.parse('2026-10-01T00:00:00.000Z'));
  const now = (): Date => new Date(time.nowMs());
  const root = join(import.meta.dir, `.supervisor-thread-${crypto.randomUUID()}`);
  roots.push(root);
  const workspaceRoot = join(root, 'workspace');
  const journal = Journal.open(':memory:', now);
  const ex = new FakeExecutor();
  const mutex = new RepoMutex();
  const credentials = { acquire: mock(async () => ({ ok: true as const, credentials: { helper: '/job/git-cred', binDir: null } })), release: mock(async () => undefined) };
  let opened: AgentSession | undefined;
  const host = {
    sessions: { open: async () => { opened = options.sessionFactory?.() ?? options.liveSession ?? session(); return { ok: true as const, session: opened, resumed: false }; } },
    credentials, git: { run: async () => ({ code: 0, stdout: '', stderr: '' }), ok: async () => '' } as never,
    homeDir: join(root, 'home'), workspaceRoot,
    prepareWorktree: async () => ({ ok: true as const, worktree: join(root, 'worktree'), tipSha: 'a'.repeat(40) }),
    ensureSkills: async () => ({ ok: true as const }), skillOrigin: 'file:///fixture',
  };
  const log = createMemoryLogger();
  const deps = {
    journal, executor: ex, mutex, log, now, sleep: time.sleep,
    uploader: { upload: async () => ({ kind: 'ok' as const }) },
    tuning: { statusPollMs: 2_000, killGraceMs: 30_000, ackPollMs: 250, uploadAckWaitMs: 0, logDrainTimeoutMs: 1_000 },
    readoptHeartbeatMs: 120_000, logs: NO_LOG_SHIPPING,
    ...(options.withThreads === false ? {} : { threads: { host, tuning } }),
  };
  const supervisor = new Supervisor(deps);
  supervisors.push(supervisor);
  const commandHandler = new CommandHandler({ journal, supervisor, workspaceRoot, log: deps.log, now, approvals: { answer: async () => ({ result: 'ok' }) } });
  const handler = {
    handle: (commands: readonly FleetCommandOut[]) => within(commandHandler.handle(commands),
      `thread commands did not finish: ${commands.map((command) => `${command.type}(${command.commandId})`).join(', ')}`),
  };
  const addThread = (jobId = 'j1', epoch = 1) => journal.insertJob({
    assign: assignFor('THREAD', { jobId, feature: `thread-${jobId}`, thread: { ...thread, initialMessage: options.initialMessage ?? thread.initialMessage } }),
    leaseEpoch: epoch, repoKey: 'acme/app', jobDir: join(workspaceRoot, '.jobs', jobId),
  }).row;
  return { time, root, workspaceRoot, journal, ex, mutex, credentials, host, log, supervisor, handler, addThread, get opened() { return opened; } };
}

const assignCommand = (commandId = 'assign-1', jobId = 'j1'): FleetCommandOut => ({
  commandId, type: 'ASSIGN', jobId, leaseEpoch: 1, payload: assignFor('THREAD', { jobId, feature: `thread-${jobId}`, thread }),
});
const cmd = (type: FleetCommandOut['type'], commandId: string, jobId = 'j1', payload: FleetCommandOut['payload'] = {}): FleetCommandOut => ({ commandId, type, jobId, leaseEpoch: 1, payload });
const states = (b: ReturnType<typeof setup>, jobId = 'j1') => b.journal.pendingEvents(jobId, 1, 100).filter((event) => event.type === 'state').map((event) => (event.payload as { to: string; reason?: string }));

/**
 * branch fix B6: the lines the run wrote to its thread stream — the file the API ingests. A run that has not opened its
 * stream yet reads as no lines, which is what `waitFor` retries.
 */
async function threadLines(b: ReturnType<typeof setup>): Promise<Array<Record<string, unknown>>> {
  let text: string;
  try {
    text = await readFile(join(b.workspaceRoot, '.jobs', 'j1', 'thread-events.jsonl'), 'utf8');
  } catch {
    return [];
  }
  return text.split('\n').filter((line) => line.trim().length > 0).map((line) => JSON.parse(line) as Record<string, unknown>);
}

afterEach(async () => {
  for (const supervisor of supervisors.splice(0)) { supervisor.shutdown(); await idle(supervisor); }
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('US-006 Supervisor and CommandHandler THREAD routing', () => {
  test('the running fixture waits for command readiness, not just the RUNNING row', async () => {
    const b = setup();
    // The steps before RUNNING include the thread's stored exposure and the worktree's `git remote -v` (US-010), so
    // they no longer resolve in microtasks alone. The pre-stream window is still observable, and its own journal
    // notification is where it is caught: the RUNNING row is written before the stream exists.
    let early: Promise<{ result: string; detail?: string }> | undefined;
    b.journal.onWrite(() => {
      if (early !== undefined || b.journal.getJob('j1', 1)?.state !== 'RUNNING') return;
      early = b.supervisor.threadCommand(cmd('THREAD_INPUT', 'probe-early'));
    });
    await b.handler.handle([assignCommand()]);
    await waitFor(() => early !== undefined, { timeoutMs: 1_500, intervalMs: 5, message: 'the RUNNING write was never observed' });
    expect(await early, 'RUNNING alone must not be mistaken for command readiness').toMatchObject({ detail: 'session_not_ready' });
    await ready(b);
    const probe = await b.supervisor.threadCommand(cmd('THREAD_INPUT', 'probe-ready'));
    expect(probe, 'the ready fixture must have a writer; an empty input must reach payload validation').toMatchObject({ detail: 'invalid payload' });
  });

  test('pressure releases only the oldest idle thread and ignores repeated hints', async () => {
    const b = setup();
    await b.handler.handle([assignCommand()]);
    await ready(b);
    b.time.advance(100);
    b.supervisor.releaseIdleThread(2);
    await b.handler.handle([assignCommand('assign-2', 'j2')]);
    await waitFor(async () => (await b.supervisor.threadCommand(cmd('THREAD_INPUT', 'probe', 'j2'))).detail === 'invalid payload',
      { timeoutMs: 1_500, intervalMs: 5, message: 'second session never opened' });
    expect(states(b)).toEqual([{ to: 'RUNNING' }]);
    b.supervisor.releaseIdleThread(2);
    b.supervisor.releaseIdleThread(2);
    await waitFor(() => states(b).at(-1)?.to === 'COMPLETED',
      { timeoutMs: 1_500, intervalMs: 5, message: 'oldest idle session never closed' });
    expect(states(b).at(-1)?.reason).toBe('idle');
    expect(states(b, 'j2')).toEqual([{ to: 'RUNNING' }]);
  });

  test('US-006 AC-1: THREAD ASSIGN starts the assigned row', async () => {
    const b = setup();
    await b.handler.handle([assignCommand()]);
    await ready(b);
    expect(b.journal.getJob('j1', 1)?.state).toBe('RUNNING');
    expect(b.ex.calls).toEqual([]);
    await within(b.supervisor.abandon('j1', 1), 'abandon j1 epoch 1'); await idle(b.supervisor);
  });

  test('US-006 AC-2: THREAD ASSIGN without a thread host fails backend_unavailable', async () => {
    const b = setup({ withThreads: false });
    await b.handler.handle([assignCommand()]);
    expect(states(b)).toEqual([{ to: 'FAILED', reason: 'backend_unavailable' }]);
  });

  test('US-006 AC-9: THREAD_STEER routes to matching run and persists its ack for replay', async () => {
    const b = setup(); await b.handler.handle([assignCommand()]); await ready(b);
    const command = cmd('THREAD_STEER', 'steer-1', 'j1', { messageId: 'm1', text: 'use X' });
    expect(await b.handler.handle([command])).toMatchObject([{ commandId: 'steer-1', leaseEpoch: 1, result: 'ok' }]);
    expect(b.journal.getCommand('steer-1')).toMatchObject({ jobId: 'j1', leaseEpoch: 1, type: 'THREAD_STEER', result: 'ok' });
    expect(await b.handler.handle([command])).toMatchObject([{ commandId: 'steer-1', result: 'ok' }]);
    await within(b.supervisor.abandon('j1', 1), 'abandon j1 epoch 1'); await idle(b.supervisor);
  });

  /**
   * branch fix B6 (US-006 AC-1/AC-2/AC-9): the routing test above proves the ack and its journal row, not that the
   * command reached a running turn. This one routes through a live fake session with a turn in flight: the steer call
   * itself, its eventual verdict on the thread stream, and a replay that must not steer twice.
   */
  test('B6/AC-9: an accepted steer reaches the running turn once and its verdict lands on the thread stream', async () => {
    const steer = mock((text: string) => ({ status: 'accepted' as const, steerId: 's1', applied: Promise.resolve(true) }));
    // A turn that never ends: `turnRunning` is what makes the run take a steer instead of answering `applied: false`.
    const holding = session({ steer, async *send() { await new Promise<void>(() => undefined); yield undefined as never; } });
    const b = setup({ liveSession: holding });
    await b.handler.handle([assignCommand()]); await ready(b);
    await b.handler.handle([cmd('THREAD_INPUT', 'input-before-steer', 'j1', { messageId: 'm2', text: 'next' })]);

    const command = cmd('THREAD_STEER', 'steer-1', 'j1', { messageId: 'm1', text: 'use X' });
    expect(await b.handler.handle([command])).toMatchObject([{ commandId: 'steer-1', leaseEpoch: 1, result: 'ok' }]);
    expect(b.journal.getCommand('steer-1')).toMatchObject({ jobId: 'j1', leaseEpoch: 1, type: 'THREAD_STEER', result: 'ok' });
    expect(steer.mock.calls.map(([text]) => text)).toEqual(['use X']);

    let verdict: Record<string, unknown> | undefined;
    await waitFor(async () => {
      verdict = (await threadLines(b)).find((line) => line.type === 'steer_result');
      return verdict !== undefined;
    }, { timeoutMs: 1_500, intervalMs: 5, message: 'the thread stream never carried the steer verdict' });
    expect(verdict).toMatchObject({ messageId: 'm1', applied: true });

    // A replay answers from the journal and never steers the turn again.
    expect(await b.handler.handle([command])).toMatchObject([{ commandId: 'steer-1', result: 'ok' }]);
    expect(steer).toHaveBeenCalledTimes(1);
    await within(b.supervisor.abandon('j1', 1), 'abandon j1 epoch 1'); await idle(b.supervisor);
  });

  test('US-006 AC-3: input to a running thread is acknowledged ok', async () => {
    const b = setup(); await b.handler.handle([assignCommand()]);
    await ready(b);
    expect(await b.handler.handle([cmd('THREAD_INPUT', 'input-1', 'j1', { messageId: 'm2', text: 'next' })])).toMatchObject([{ result: 'ok' }]);
    await within(b.supervisor.abandon('j1', 1), 'abandon j1 epoch 1'); await idle(b.supervisor);
  });

  test('US-006 AC-4: replayed input command sends its text only once', async () => {
    let sends = 0;
    const s = session({ async *send() { sends += 1; await new Promise<void>(() => undefined); yield undefined as never; } });
    const b = setup({ liveSession: s }); await b.handler.handle([assignCommand()]);
    await ready(b);
    const input = cmd('THREAD_INPUT', 'same-input', 'j1', { messageId: 'm2', text: 'once' });
    await b.handler.handle([input]); await b.handler.handle([input]);
    expect(sends).toBe(1);
    await within(b.supervisor.abandon('j1', 1), 'abandon j1 epoch 1'); await idle(b.supervisor);
  });

  test('US-006 AC-5: input for an unassigned job is rejected', async () => {
    const b = setup();
    expect(await b.handler.handle([cmd('THREAD_INPUT', 'ghost-input', 'ghost', { messageId: 'm1', text: 'hi' })])).toEqual([
      { commandId: 'ghost-input', leaseEpoch: 1, result: 'rejected', detail: 'does not hold job' },
    ]);
  });

  test('US-006 AC-6: input after THREAD_CLOSE and idle is rejected', async () => {
    const b = setup(); await b.handler.handle([assignCommand()]);
    await ready(b);
    await b.handler.handle([cmd('THREAD_CLOSE', 'close-1')]);
    await idle(b.supervisor);
    const inputAck = await b.handler.handle([cmd('THREAD_INPUT', 'after-close', 'j1', { messageId: 'm2', text: 'late' })]);
    expect(inputAck).toEqual([
      { commandId: 'after-close', leaseEpoch: 1, result: 'rejected', detail: 'does not hold job' },
    ]);
  });

  test('US-006 AC-7: CANCEL closes a running thread through UPLOADING to CANCELLED', async () => {
    const b = setup(); await b.handler.handle([assignCommand()]);
    await ready(b);
    await b.handler.handle([cmd('CANCEL', 'cancel-1')]); await idle(b.supervisor);
    expect(states(b).map((event) => event.to)).toEqual(['RUNNING', 'UPLOADING', 'CANCELLED']);
    expect(b.ex.calls).toEqual([]);
  });

  test('US-006 AC-8: abandoning a running thread resolves while the repository mutex is held', async () => {
    const b = setup(); const held = await b.mutex.acquire('acme/app');
    const row = b.addThread(); b.journal.updateJob(row.jobId, 1, { state: 'RUNNING' });
    b.supervisor.begin(row, 'prepare');
    const outcome = await Promise.race([b.handler.handle([cmd('ABANDON', 'abandon-1')]).then(() => 'resolved'), Bun.sleep(100).then(() => 'blocked')]);
    held();
    expect(outcome).toBe('resolved');
    await idle(b.supervisor);
  });

  test('US-006 AC-9: abandoning a live thread removes its journal row', async () => {
    const b = setup(); await b.handler.handle([assignCommand()]);
    await ready(b);
    await b.handler.handle([cmd('ABANDON', 'abandon-2')]);
    expect(b.journal.getJob('j1', 1)).toBeNull();
    expect(b.ex.calls).toEqual([]);
    await idle(b.supervisor);
  });

  test('US-006 AC-10: abandon bounds a never-resolving session close by the configured timeout', async () => {
    const close = mock(async () => new Promise<void>(() => undefined));
    const b = setup({ liveSession: session({ close }) });
    await b.handler.handle([assignCommand()]); await ready(b);
    const abandoning = b.handler.handle([cmd('ABANDON', 'abandon-timeout')]);
    await waitFor(() => close.mock.calls.length === 1 && b.time.sleepingFor(tuning.threadCloseTimeoutMs), {
      timeoutMs: 1_500, intervalMs: 5, message: 'abandon never armed its session-close deadline',
    });
    b.time.advance(tuning.threadCloseTimeoutMs);
    await abandoning;
    expect(close).toHaveBeenCalledTimes(1);
    expect(b.journal.getJob('j1', 1)).toBeNull();
  });

  test('US-006 AC-11: abandoning a thread releases credentials for its row', async () => {
    const b = setup(); await b.handler.handle([assignCommand()]); await ready(b);
    const row = b.journal.getJob('j1', 1);
    await b.handler.handle([cmd('ABANDON', 'abandon-release')]);
    expect(b.credentials.release).toHaveBeenCalledWith(row);
  });

  test('US-006 AC-12: an abandoned held turn cannot append later journal events', async () => {
    let releaseTurn: (() => void) | undefined;
    let turnEnded = false;
    const held = session({ async *send() {
      try {
        await new Promise<void>((resolve) => { releaseTurn = resolve; });
        yield { type: 'turn_end', status: 'completed' } as never;
      } finally { turnEnded = true; }
    } });
    const b = setup({ liveSession: held }); await b.handler.handle([assignCommand()]); await ready(b);
    const inputAck = await b.handler.handle([cmd('THREAD_INPUT', 'held-input', 'j1', { messageId: 'm2', text: 'held' })]);
    expect(inputAck, `the held input must be accepted before abandon: ${JSON.stringify(inputAck)}`).toMatchObject([{ result: 'ok' }]);
    await waitFor(() => releaseTurn !== undefined, {
      timeoutMs: 1_500, intervalMs: 5, message: 'the accepted input never entered the held session turn',
    });
    expect(releaseTurn, 'the held turn must be started before abandoning it').toBeDefined();
    await b.handler.handle([cmd('ABANDON', 'abandon-held')]); releaseTurn?.(); await idle(b.supervisor);
    await waitFor(() => turnEnded, { timeoutMs: 1_500, intervalMs: 5, message: 'the abandoned turn never finished after being released' });
    expect(b.journal.pendingEvents('j1', 1, 100), 'a resumed abandoned turn must not recreate journal events').toEqual([]);
  });

  test('US-006 AC-13: abandoning a thread row without an in-memory run does not wait for the repository mutex', async () => {
    const b = setup(); const held = await b.mutex.acquire('acme/app');
    const row = b.addThread('orphan'); b.journal.updateJob(row.jobId, 1, { state: 'RUNNING' });
    const outcome = await Promise.race([b.handler.handle([cmd('ABANDON', 'orphan-abandon', 'orphan')]).then(() => 'resolved'), Bun.sleep(100).then(() => 'blocked')]);
    expect(outcome).toBe('resolved');
    held();
    expect(b.journal.getJob('orphan', 1)).toBeNull();
  });

  test('US-006 AC-14: READOPT of a running thread without its session is rejected with restart detail', async () => {
    const b = setup(); const row = b.addThread(); b.journal.updateJob(row.jobId, 1, { state: 'RUNNING' });
    expect(await b.handler.handle([cmd('READOPT', 'readopt-thread')])).toEqual([
      { commandId: 'readopt-thread', leaseEpoch: 1, result: 'rejected', detail: 'thread session ended by a runner restart' },
    ]);
  });

  test('US-006 AC-15: READOPT of a running thread does not reap, clean or kill through FakeExecutor', async () => {
    const b = setup(); const row = b.addThread(); b.journal.updateJob(row.jobId, 1, { state: 'RUNNING' });
    await b.handler.handle([cmd('READOPT', 'readopt-no-reap')]);
    expect(b.ex.calls).toEqual([]);
    expect(b.ex.killed).toEqual([]);
  });
});

const turnEnd = { type: 'turn_end', sessionId: 'thread-1', turnId: 'turn-1', at: new Date(0).toISOString(), status: 'completed' };

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/**
 * A run placed in the supervisor's own map. US-003 AC-6 needs one run that reports an armed `idleSince` and
 * `isClosing` at the same time, and a real `ThreadJobRun` never does: its `idleSince` getter answers null the moment
 * it closes. The state is set on an instance of the real prototype, because the supervisor keeps only the runs its
 * `instanceof ThreadJobRun` filter recognises.
 */
function runReporting(state: { idleSince: number | null; isClosing: boolean }): ThreadJobRun {
  const run = Object.create(ThreadJobRun.prototype) as ThreadJobRun;
  Object.defineProperties(run, {
    idleSince: { value: state.idleSince, configurable: true },
    isClosing: { value: state.isClosing, configurable: true },
    halt: { value: () => undefined, configurable: true },
    abandon: { value: async () => undefined, configurable: true },
  });
  return run;
}

const runsOf = (supervisor: Supervisor): Map<string, ThreadJobRun> =>
  (supervisor as unknown as { runs: Map<string, ThreadJobRun> }).runs;

describe('US-003 idle thread session count and idle listeners', () => {
  test('US-003 AC-5: idleThreadSessions counts the thread runs that are idle and not closing', async () => {
    const gate = deferred();
    let turnEntered = false;
    let opened = 0;
    const b = setup({ sessionFactory: () => {
      opened += 1;
      // The third session holds its turn open, so that run's idle timer is not armed: it is the one with a null
      // `idleSince`. The other two arm their idle timer as they open (no initial message).
      return opened < 3 ? session() : session({ async *send() { turnEntered = true; await gate.promise; yield turnEnd as never; } });
    } });
    try {
      for (const jobId of ['j1', 'j2', 'j3']) {
        await b.handler.handle([assignCommand(`assign-${jobId}`, jobId)]);
        await ready(b, jobId);
      }
      const idles = (jobId: string): number | null => {
        const run = runsOf(b.supervisor).get(`${jobId}:1`);
        return run?.idleSince ?? null;
      };
      expect([idles('j1'), idles('j2')], 'two runs must already be idle before the count means anything')
        .toEqual([expect.any(Number), expect.any(Number)]);
      await b.handler.handle([cmd('THREAD_INPUT', 'input-j3', 'j3', { messageId: 'm1', text: 'hold the turn' })]);
      await waitFor(() => turnEntered, { timeoutMs: 1_500, intervalMs: 5, message: 'the third session never started its turn' });
      expect(idles('j3'), 'a run with a turn in flight has no idle timer').toBeNull();
      expect(b.supervisor.idleThreadSessions()).toBe(2);
    } finally {
      gate.resolve();
    }
  });

  test('US-003 AC-6: a closing run is not counted even when it reports an idleSince', () => {
    const b = setup();
    // The same double counts while it is not closing, so the 0 below is the closing condition and not a run the
    // supervisor failed to recognise.
    runsOf(b.supervisor).set('j1:1', runReporting({ idleSince: 1_000, isClosing: false }));
    expect(b.supervisor.idleThreadSessions()).toBe(1);
    runsOf(b.supervisor).set('j1:1', runReporting({ idleSince: 1_000, isClosing: true }));
    expect(b.supervisor.idleThreadSessions()).toBe(0);
  });

  test('US-003 AC-7: idleThreadSessions is 0 for a supervisor holding no thread runs', () => {
    expect(setup().supervisor.idleThreadSessions()).toBe(0);
  });

  test('US-003 AC-8: a listener registered with onThreadIdle is called when a started run becomes idle', async () => {
    const b = setup();
    let idles = 0;
    const unsubscribe = b.supervisor.onThreadIdle(() => { idles += 1; });
    await b.handler.handle([assignCommand()]);
    await ready(b);
    await waitFor(() => idles === 1, { timeoutMs: 1_500, intervalMs: 5, message: 'the idle listener never fired' });
    expect(idles).toBe(1);
    unsubscribe();
  });

  test('US-003 AC-9: a listener removed through its unsubscribe is not called when a run becomes idle', async () => {
    const b = setup();
    let removed = 0;
    let kept = 0;
    const unsubscribe = b.supervisor.onThreadIdle(() => { removed += 1; });
    b.supervisor.onThreadIdle(() => { kept += 1; });
    unsubscribe();
    await b.handler.handle([assignCommand()]);
    await ready(b);
    // The kept listener proves the idle event fired; only then does the removed one's silence mean anything.
    await waitFor(() => kept === 1, { timeoutMs: 1_500, intervalMs: 5, message: 'the kept listener never fired' });
    await Bun.sleep(25);
    expect(kept).toBe(1);
    expect(removed).toBe(0);
  });

  test('US-003 AC-10: when the first of two listeners throws, the second is still called for the same event', async () => {
    const b = setup();
    const called: string[] = [];
    b.supervisor.onThreadIdle(() => { called.push('first'); throw new Error('listener boom'); });
    b.supervisor.onThreadIdle(() => { called.push('second'); });
    await b.handler.handle([assignCommand()]);
    await ready(b);
    await waitFor(() => called.includes('second'), { timeoutMs: 1_500, intervalMs: 5, message: 'the second listener never fired' });
    expect(called).toEqual(['first', 'second']);
  });

  test('US-003 AC-11: a throwing listener is reported through the supervisor log.warn', async () => {
    const b = setup();
    b.supervisor.onThreadIdle(() => { throw new Error('listener boom'); });
    await b.handler.handle([assignCommand()]);
    await ready(b);
    await waitFor(() => b.log.lines.some((line) => line.level === 'warn' && line.message === 'thread idle listener failed'),
      { timeoutMs: 1_500, intervalMs: 5, message: 'the throwing listener was never reported' });
    const reported = b.log.lines.filter((line) => line.level === 'warn' && line.message === 'thread idle listener failed');
    expect(reported).toHaveLength(1);
    expect(reported[0].fields).toMatchObject({ error: 'listener boom' });
  });
});
