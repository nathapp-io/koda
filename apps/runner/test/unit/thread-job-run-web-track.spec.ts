import { afterAll, describe, expect, test } from 'bun:test';
import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentSession, SessionEvent } from '@nathapp/nax-agent';
import { createWebExposure } from '@nathapp/nax-agent/web';
import type { ThreadAssign, ThreadWebAssign } from '@nathapp/fleet-protocol';
import type { Git } from '../../src/executor/git';
import { Journal } from '../../src/journal/journal';
import { createMemoryLogger } from '../../src/logger';
import { threadTranscriptDir } from '../../src/thread/thread-paths';
import { ThreadJobRun } from '../../src/thread/thread-job-run';
import { WEB_EXPOSURE_FILE, type ThreadExposureStore } from '../../src/thread/web/exposure-store';
import type { ThreadSearchStatus } from '../../src/thread/web/session-web';
import { assignFor } from '../helpers/assign';
import { manualClock } from '../helpers/manual-clock';
import { startThreadRun } from '../helpers/thread-running';
import { waitFor } from '../helpers/wait';

const jobId = 'thread-web-track-1';
const leaseEpoch = 1;
const threadId = 'thread-w1';
const roots: string[] = [];
const tuning = {
  threadIdleMs: 60_000, threadHeartbeatMs: 30_000, threadWakeGapMs: 0,
  threadSearchTimeoutMs: 1_000, threadSkillFetchTimeoutMs: 1_000,
  logDrainTimeoutMs: 1_000, threadCloseTimeoutMs: 10_000, threadRunningAckPollMs: 250, threadRunningAckWaitMs: 0,
};
const completed = {
  type: 'turn_end', sessionId: threadId, turnId: 'turn-1',
  at: new Date(0).toISOString(), status: 'completed',
} as never;

/** One `send` as the session saw it: the text, and the exposure's seen URLs at that moment. */
interface SentTurn {
  readonly text: string;
  readonly seenUrls: readonly string[];
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

interface SetupOptions {
  /** The ASSIGN's `web` block. */
  web?: ThreadWebAssign;
  /** What `sessions.open` resolves as its web pieces; omitted, the open resolves no web at all. */
  webOpened?: { search: ThreadSearchStatus };
  initialMessage?: { messageId: string; text: string } | null;
  /** An exposure store the test controls; production's own is created when omitted. */
  store?: ThreadExposureStore;
  /** The session's own steer answer; omitted, the backend answers `unsupported` like an ACP agent. */
  steer?: AgentSession['steer'];
  /** A turn that stays running until `releaseTurn()`: what a steer needs to be taken instead of refused. */
  holdTurn?: boolean;
}

function setup(options: SetupOptions = {}) {
  const root = join(import.meta.dir, `.thread-job-run-web-track-${crypto.randomUUID()}`);
  roots.push(root);
  const homeDir = join(root, 'runner-home');
  const workspaceRoot = join(root, 'workspace');
  const jobDir = join(workspaceRoot, '.jobs', jobId);
  const worktree = join(root, 'prepared-worktree');
  const clock = manualClock(Date.parse('2026-01-01T00:00:00.000Z'));
  const journal = Journal.open(':memory:');
  // The exposure one session owns: the test keeps it to change it and to read it at send time.
  const exposure = createWebExposure();
  const thread: ThreadAssign = {
    threadId, action: 'SESSION', kind: 'REPO', feature: `thread-${threadId}`, resume: false,
    instructions: 'be helpful', backend: { kind: 'native', model: 'minimax/MiniMax-M3' }, skills: [],
    initialMessage: options.initialMessage ?? null,
    ...(options.web === undefined ? {} : { web: options.web }),
  };
  journal.insertJob({ assign: assignFor('THREAD', { jobId, thread }), leaseEpoch, repoKey: 'acme/app', jobDir });
  const sent: SentTurn[] = [];
  const turnGate = deferred();
  const session: AgentSession = {
    id: threadId, backend: { kind: 'native', capabilities: {} }, lastTurn: undefined,
    async *send(text: string) {
      sent.push({ text, seenUrls: [...exposure.snapshot().seenUrls] });
      if (options.holdTurn === true) await turnGate.promise;
      yield completed as SessionEvent;
    },
    // branch fix B6 (US-006 AC-8): the steer a native session answers when the test asks for one.
    ...(options.steer === undefined ? {} : { steer: options.steer }),
    answer: () => 'accepted', cancel: () => undefined, close: async () => undefined,
  };
  const host = {
    sessions: {
      async open() {
        return {
          ok: true as const, session, resumed: false,
          ...(options.webOpened === undefined ? {} : { web: { exposure, search: options.webOpened.search } }),
        };
      },
    },
    credentials: {
      async acquire() { return { ok: true as const, credentials: { helper: '/job/git-cred', binDir: null } }; },
      async release() {},
    },
    git: { async run() { return { code: 0, stdout: '', stderr: '' }; }, async ok() { return ''; } } as Git,
    homeDir, workspaceRoot,
    async prepareWorktree() { return { ok: true as const, worktree, tipSha: 'b'.repeat(40) }; },
    async ensureSkills() { return { ok: true as const }; }, skillOrigin: 'file:///fixture/skills',
    ...(options.store === undefined ? {} : { exposureStore: () => options.store as ThreadExposureStore }),
  };
  const logs = {
    register() {}, wake() {},
    async drain() { return 'drained' as const; },
    stopJob() {},
  };
  const run = new ThreadJobRun({
    journal, log: createMemoryLogger(), now: () => new Date(clock.nowMs()), sleep: clock.sleep,
    mutex: { acquire: async () => () => undefined }, logs, host, tuning,
  }, jobId, leaseEpoch);
  return {
    root, homeDir, journal, clock, exposure, sent, jobDir, run,
    /** Ends the held turn, so the run can finish after a test that kept it running. */
    releaseTurn: (): void => turnGate.resolve(),
    /** The one file a thread's exposure lives in, as the ACs name it. */
    exposurePath: join(threadTranscriptDir(homeDir, threadId), WEB_EXPOSURE_FILE),
  };
}

type Context = ReturnType<typeof setup>;

/** A run that reached RUNNING with its stream open, so `sessions.open` resolved and the session is live. */
const running = (context: Context) => startThreadRun(context, jobId, leaseEpoch);

/** The stored exposure, or null when the file is not there (or not a snapshot yet). */
async function storedExposure(path: string): Promise<{ exposedAt: string | null; seenUrls: string[] } | null> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  return JSON.parse(text) as { exposedAt: string | null; seenUrls: string[] };
}

/** Waits until the stored snapshot's seen URLs include `url`; fails the test when it never does. */
function waitForSeen(context: Context, url: string): Promise<void> {
  return waitFor(async () => (await storedExposure(context.exposurePath))?.seenUrls.includes(url) === true, {
    message: `web-exposure.json never recorded ${url}`,
  });
}

/** Every `web-exposure.json` under `dir`: "records no URL anywhere" is a claim about the whole tree. */
async function exposureFilesUnder(dir: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (current: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;   // a directory that does not exist has no exposure file in it
    }
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.name === WEB_EXPOSURE_FILE) found.push(path);
    }
  };
  await walk(dir);
  return found;
}

/** The job-log warnings the run wrote, as the person in the thread reads them. */
function lifecycleWarnings(journal: Journal): string[] {
  const messages: string[] = [];
  for (const event of journal.pendingEvents(jobId, leaseEpoch, 200)) {
    if (event.type !== 'lifecycle') continue;
    const payload = event.payload as { level?: unknown; message?: unknown };
    if (payload.level === 'warn' && typeof payload.message === 'string') messages.push(payload.message);
  }
  return messages;
}

/** The warnings a thread without a search key is told about, whatever else the run logged. */
function searchWarnings(journal: Journal): string[] {
  return lifecycleWarnings(journal).filter((message) => message.startsWith('web search off'));
}

afterAll(async () => { await Promise.all(roots.map((path) => rm(path, { recursive: true, force: true }))); });

describe('ThreadJobRun web exposure tracking (US-011)', () => {
  test('AC-1: an exposure change after a web open writes web-exposure.json under the thread transcript dir', async () => {
    const context = setup({ web: { search: { backend: 'tavily' } }, webOpened: { search: 'on' } });
    const { started } = await running(context);
    try {
      // Nothing is written before the exposure changes: the persistence follows the session, it does not invent one.
      expect(await storedExposure(context.exposurePath)).toBeNull();
      context.exposure.markExposed(new Date('2026-02-01T00:00:00.000Z'));
      await waitFor(async () => (await storedExposure(context.exposurePath))?.exposedAt === '2026-02-01T00:00:00.000Z', {
        message: 'web-exposure.json never carried the exposure change',
      });
      // The file the run wrote is the one under the thread's transcript directory: discovered here, not assumed.
      expect(await exposureFilesUnder(context.root)).toEqual([
        join(threadTranscriptDir(context.homeDir, threadId), WEB_EXPOSURE_FILE),
      ]);
    } finally {
      context.run.halt(); await started; context.journal.close();
    }
  });

  test('AC-2: an initial message\'s URL is seen when session.send is called', async () => {
    const context = setup({
      web: { search: { backend: 'tavily' } }, webOpened: { search: 'on' },
      initialMessage: { messageId: 'm1', text: 'see https://example.com/a' },
    });
    const { started } = await running(context);
    try {
      await waitFor(() => context.sent.length === 1, { message: 'the initial turn was never sent' });
      expect(context.sent[0]?.text).toBe('see https://example.com/a');
      expect(context.sent[0]?.seenUrls).toContain('https://example.com/a');
      // And the send path persisted it, so the record survives the session.
      await waitForSeen(context, 'https://example.com/a');
    } finally {
      context.run.halt(); await started; context.journal.close();
    }
  });

  test('AC-3: a THREAD_INPUT URL is seen when its send is called', async () => {
    const context = setup({ web: { search: { backend: 'tavily' } }, webOpened: { search: 'on' } });
    const { started } = await running(context);
    try {
      expect(context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'read https://example.com/b' })).toEqual({ result: 'ok' });
      await waitFor(() => context.sent.length === 1, { message: 'the input turn was never sent' });
      expect(context.sent[0]?.text).toBe('read https://example.com/b');
      expect(context.sent[0]?.seenUrls).toContain('https://example.com/b');
    } finally {
      context.run.halt(); await started; context.journal.close();
    }
  });

  test('AC-4: a session opened without web sends its turn and records no URL anywhere', async () => {
    const context = setup({ initialMessage: { messageId: 'm1', text: 'see https://example.com/a' } });
    const { started } = await running(context);
    try {
      await waitFor(() => context.sent.length === 1, { message: 'the initial turn was never sent' });
      expect(context.sent[0]).toEqual({ text: 'see https://example.com/a', seenUrls: [] });
      // A second turn is the same path, and still records nothing: the run holds no exposure to record into.
      expect(context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'read https://example.com/b' })).toEqual({ result: 'ok' });
      await waitFor(() => context.sent.length === 2, { message: 'the input turn was never sent' });
      expect(context.sent[1]).toEqual({ text: 'read https://example.com/b', seenUrls: [] });
      // Neither the thread's transcript directory nor anything else holds an exposure file.
      expect(await exposureFilesUnder(context.root)).toEqual([]);
    } finally {
      context.run.halt(); await started; context.journal.close();
    }
  });

  test('AC-5: a no_key search for tavily writes the missing-key warning exactly once', async () => {
    const context = setup({ web: { search: { backend: 'tavily' } }, webOpened: { search: 'no_key' } });
    const { started } = await running(context);
    try {
      expect(searchWarnings(context.journal)).toEqual([
        'web search off: add a "tavily" key to the koda vault for this project',
      ]);
    } finally {
      context.run.halt(); await started; context.journal.close();
    }
  });

  test('AC-6: a thread whose search is on writes no missing-key warning', async () => {
    const context = setup({ web: { search: { backend: 'tavily' } }, webOpened: { search: 'on' } });
    const { started } = await running(context);
    try {
      expect(searchWarnings(context.journal)).toEqual([]);
      // The same session's exposure is tracked, so this fixture did go through the web path the warning rides on.
      context.exposure.recordUrls(['https://example.com/a']);
      await waitForSeen(context, 'https://example.com/a');
    } finally {
      context.run.halt(); await started; context.journal.close();
    }
  });

  test('AC-7: a thread whose search is off writes no missing-key warning', async () => {
    const context = setup({ web: {}, webOpened: { search: 'off' } });
    const { started } = await running(context);
    try {
      expect(searchWarnings(context.journal)).toEqual([]);
      context.exposure.recordUrls(['https://example.com/a']);
      await waitForSeen(context, 'https://example.com/a');
    } finally {
      context.run.halt(); await started; context.journal.close();
    }
  });

  test('AC-8: an exposure change after the session closes writes nothing', async () => {
    const context = setup({ web: { search: { backend: 'tavily' } }, webOpened: { search: 'on' } });
    const { started } = await running(context);
    try {
      context.exposure.recordUrls(['https://example.com/a']);
      await waitForSeen(context, 'https://example.com/a');
      const before = await readFile(context.exposurePath, 'utf8');
      expect(context.run.command('THREAD_CLOSE', {})).toEqual({ result: 'ok' });
      await waitFor(() => context.journal.getJob(jobId, leaseEpoch)?.state === 'COMPLETED', {
        message: 'the closed session never completed its job',
      });
      await started;
      context.exposure.recordUrls(['https://example.com/c']);
      // The write path is asynchronous: give it every chance to write the URL that must not be written.
      await Bun.sleep(100);
      expect(await readFile(context.exposurePath, 'utf8')).toBe(before);
      expect((await storedExposure(context.exposurePath))?.seenUrls).toEqual(['https://example.com/a']);
    } finally {
      context.run.halt(); await started; context.journal.close();
    }
  });

  /**
   * Fix round 1, F1. The store here holds its `stop()` open, which is how a queued snapshot behaves when the daemon is
   * going away mid-write. `halt` is synchronous, so it cannot await the flush itself — but the run must not be
   * considered stopped while that snapshot is still pending, or a later session reads a thread that was exposed as
   * unexposed.
   */
  test('F1: a halted run does not end while the exposure flush is still pending', async () => {
    const gate = deferred();
    let stops = 0;
    const store: ThreadExposureStore = {
      async load() { return undefined; },
      persist() {
        return {
          async flush() {},
          async stop() { stops += 1; await gate.promise; },
        };
      },
    };
    const context = setup({ web: { search: { backend: 'tavily' } }, webOpened: { search: 'on' }, store });
    const { started } = await running(context);
    let ended = false;
    void started.then(() => { ended = true; });
    try {
      context.run.halt();
      await waitFor(() => stops === 1, { message: 'the halt never stopped the exposure persistence' });
      // A dropped flush promise lets `start` resolve here, with the last snapshot still queued and unwritten.
      await Bun.sleep(50);
      expect(ended).toBe(false);
    } finally {
      gate.resolve();
      await started;
      context.journal.close();
    }
    expect(ended).toBe(true);
  });

  /**
   * branch fix B6 (US-006 AC-8): a steered message's text is a message like any other, so the URLs it names must be
   * recorded before the running turn could read them. The steer is the one path this file did not cover.
   */
  test('B6/AC-8: an accepted steer records the URLs its text names', async () => {
    const context = setup({
      web: { search: { backend: 'tavily' } }, webOpened: { search: 'on' }, holdTurn: true,
      steer: () => ({ status: 'accepted' as const, steerId: 's1', applied: Promise.resolve(true) }),
    });
    const { started } = await running(context);
    try {
      expect(context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'start the turn' })).toEqual({ result: 'ok' });
      await waitFor(() => context.sent.length === 1, { message: 'the input turn was never sent' });
      // The turn is still running, so the steer is taken rather than answered `applied: false`.
      expect(context.run.command('THREAD_STEER', { messageId: 'm1', text: 'also read https://example.com/a' })).toEqual({ result: 'ok' });
      await waitForSeen(context, 'https://example.com/a');
    } finally {
      context.releaseTurn();
      context.run.halt(); await started; context.journal.close();
    }
  });
});
