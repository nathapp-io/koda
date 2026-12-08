import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { ThreadAssign, ThreadImageRef } from '@nathapp/fleet-protocol';
import type { AgentSession, SendInput, SessionEvent } from '@nathapp/nax-agent';
import type { Git } from '../../src/executor/git';
import { Journal } from '../../src/journal/journal';
import { createMemoryLogger } from '../../src/logger';
import { THREAD_EVENTS_FILE, ThreadJobRun } from '../../src/thread/thread-job-run';
import {
  IMAGES_CHECKSUM_MISMATCH_REASON, IMAGES_FETCH_FAILED_REASON, IMAGES_UNSUPPORTED_REASON,
} from '../../src/thread/images/thread-images';
import { assignFor } from '../helpers/assign';
import { manualClock } from '../helpers/manual-clock';
import { startThreadRun } from '../helpers/thread-running';
import { waitFor } from '../helpers/wait';

const jobId = 'thread-images-1';
const leaseEpoch = 4;
const roots: string[] = [];

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 4, 5, 6]);
const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

const tuning = {
  threadIdleMs: 60_000, threadHeartbeatMs: 30_000, threadWakeGapMs: 0,
  threadSearchTimeoutMs: 1_000, threadSkillFetchTimeoutMs: 1_000,
  logDrainTimeoutMs: 1_000, threadCloseTimeoutMs: 1_000, threadRunningAckPollMs: 250, threadRunningAckWaitMs: 0,
};
const completed = {
  type: 'turn_end', sessionId: 'thread-1', turnId: 'turn-1', at: new Date(0).toISOString(), status: 'completed',
} as SessionEvent;

function ref(id: string, mime: string, bytes: Uint8Array, sha = sha256(bytes)): ThreadImageRef {
  return { id, mime, sha256: sha, sizeBytes: bytes.byteLength };
}

interface SentCall { readonly text: string; readonly argCount: number; readonly input: SendInput | undefined }

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function setup(options: {
  /** What `session.acceptsImages()` answers; `hasAcceptsImages: false` opens a session without the method. */
  acceptsImages?: boolean;
  hasAcceptsImages?: boolean;
  /** Holds `acceptsImages()` open, so a test can stop the run while that answer is pending (fix round 1, F1). */
  holdAcceptsImages?: boolean;
  /** The bytes the image transport answers per image id; an id it does not know rejects, as a 404 read does. */
  bytes?: Record<string, Uint8Array>;
  /** Every fetch rejects, as a lease or transport refusal does. */
  fetchRejects?: boolean;
  /** Holds every fetch open until `fetchGate.resolve()`, so a test can stop the turn during the read (B3). */
  holdFetch?: boolean;
  initialImages?: ThreadImageRef[];
  initialText?: string;
  composer?: import('../../src/thread/session-factory').SessionMcpComposer;
} = {}) {
  const root = join(import.meta.dir, `.thread-job-run-images-${crypto.randomUUID()}`);
  roots.push(root);
  const homeDir = join(root, 'runner-home');
  const workspaceRoot = join(root, 'workspace');
  const jobDir = join(workspaceRoot, '.jobs', jobId);
  const clock = manualClock(Date.parse('2026-01-01T00:00:00.000Z'));
  const journal = Journal.open(':memory:');
  const thread: ThreadAssign = {
    threadId: 'thread-1', action: 'SESSION', feature: 'brainstorm-x', resume: false,
    instructions: 'be helpful', backend: { kind: 'native', model: 'minimax/MiniMax-M3' }, skills: [],
    initialMessage: options.initialImages === undefined && options.initialText === undefined
      ? null
      : { messageId: 'm1', text: options.initialText ?? 'hi', images: options.initialImages },
  };
  const assign = assignFor('THREAD', { jobId, ref: 'refs/heads/base-for-thread', approvalTimeoutSec: 321, thread });
  journal.insertJob({ assign, leaseEpoch, repoKey: 'acme/app', jobDir });

  const sent: SentCall[] = [];
  const fetches: Array<{ jobId: string; leaseEpoch: number; imageId: string }> = [];
  /** The signal each read carried: the turn's own, fanned in with the run's (B3). */
  const signals: AbortSignal[] = [];
  const fetchStarted = deferred();
  const fetchGate = deferred();
  const acceptsStarted = deferred();
  const acceptsGate = deferred();
  let acceptsCalls = 0;
  const session: AgentSession = {
    id: 'thread-1', backend: { kind: 'native', capabilities: {} }, lastTurn: undefined,
    async *send(...args: [message: string, input?: SendInput]) {
      sent.push({ text: args[0], argCount: args.length, input: args[1] });
      yield completed;
    },
    ...(options.hasAcceptsImages === false ? {} : {
      acceptsImages: async () => {
        acceptsCalls += 1;
        if (options.holdAcceptsImages === true) {
          acceptsStarted.resolve();
          await acceptsGate.promise;
        }
        return options.acceptsImages ?? true;
      },
    }),
    answer: () => 'accepted', cancel: () => undefined, close: async () => undefined,
  };
  const host = {
    sessions: { async open() { return { ok: true as const, session, resumed: false, ...(options.composer === undefined ? {} : { mcp: { status: { servers: [], withheld: [] }, close: async () => undefined, composer: options.composer } }) }; } },
    credentials: {
      async acquire() { return { ok: true as const, credentials: { helper: '/job/git-cred', binDir: null } }; },
      async release() {},
    },
    git: { async run() { return { code: 0, stdout: '', stderr: '' }; }, async ok() { return ''; } } as Git,
    homeDir, workspaceRoot,
    async prepareWorktree() { return { ok: true as const, worktree: join(root, 'prepared-worktree'), tipSha: 'b'.repeat(40) }; },
    async ensureSkills() { return { ok: true as const }; }, skillOrigin: 'file:///fixture/skills',
    threadImages: {
      async fetch(args: { jobId: string; leaseEpoch: number; imageId: string; signal?: AbortSignal }): Promise<Uint8Array> {
        fetches.push({ jobId: args.jobId, leaseEpoch: args.leaseEpoch, imageId: args.imageId });
        if (args.signal !== undefined) signals.push(args.signal);
        if (options.holdFetch === true) {
          fetchStarted.resolve();
          await fetchGate.promise;
        }
        if (options.fetchRejects === true) throw new Error('threadNotFound');
        const bytes = options.bytes?.[args.imageId];
        if (bytes === undefined) throw new Error('threadNotFound');
        return bytes;
      },
    },
  };
  const run = new ThreadJobRun({
    journal, log: createMemoryLogger(), now: () => new Date(clock.nowMs()), sleep: clock.sleep,
    mutex: { acquire: async () => () => undefined },
    logs: { register() {}, wake() {}, async drain() { return 'drained' as const; }, stopJob() {} },
    host, tuning,
  }, jobId, leaseEpoch);
  return {
    journal, clock, jobDir, run, sent, fetches, signals,
    acceptsStarted: acceptsStarted.promise, acceptsGate, acceptsCalls: () => acceptsCalls,
    fetchStarted: fetchStarted.promise, fetchGate,
  };
}

type Context = ReturnType<typeof setup>;

async function running(context: Context): Promise<{ started: Promise<void> }> {
  await mkdir(context.jobDir, { recursive: true });
  return startThreadRun(context, jobId, leaseEpoch);
}

/**
 * The stream's lines, or null while the run is recreating the file. `openStream` removes the stream and appends the
 * start line afterwards, so a read that lands in that window sees a missing or still-empty file; that is "not yet",
 * never a failure. Anything else — a file that exists but holds a line that is not JSON — still throws.
 */
async function streamLines(context: Context): Promise<Array<Record<string, unknown>> | null> {
  let text: string;
  try {
    text = await readFile(join(context.jobDir, THREAD_EVENTS_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const body = text.trim();
  if (body === '') return null;
  return body.split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** Waits until the stream carries a line of `type`, polling past the recreation window. */
async function linesWith(context: Context, type: string, timeoutMs = 2_000): Promise<Array<Record<string, unknown>>> {
  let found: Array<Record<string, unknown>> | null = null;
  await waitFor(async () => {
    const lines = await streamLines(context);
    found = lines !== null && lines.some((line) => line.type === type) ? lines : null;
    return found !== null;
  }, { timeoutMs, intervalMs: 5, message: `thread stream never carried a ${type} line` });
  return found ?? [];
}

afterAll(async () => { await Promise.all(roots.map((path) => rm(path, { recursive: true, force: true }))); });

describe('ThreadJobRun prompt images and initial prompt (US-015)', () => {
  function promptComposer(get: (started?: () => void) => Promise<unknown>, calls: unknown[][] = []): import('../../src/thread/session-factory').SessionMcpComposer {
    return {
      model: 'openai/gpt-x', workdir: '/work',
      prompts: { ids: ['docs'], async entries() { return [{ name: 'review', arguments: [{ name: 'path', required: true }] }]; }, async get(...args: [string, string, string, Record<string, string>]) { calls.push(args); return get(); } },
      resources: { ids: [], async entries() { return []; }, async read() { throw new Error('unused'); } },
    } as unknown as import('../../src/thread/session-factory').SessionMcpComposer;
  }

  test('US-015 AC-1: ASSIGN initial prompt asks access for its prompt name', async () => {
    const calls: unknown[][] = [];
    const composer = promptComposer(async () => ({ ok: true, result: { messages: [{ role: 'user', content: { type: 'text', text: 'review body' } }] } }), calls);
    const ctx = setup({ composer, initialText: '/docs:review src/a.ts' });
    const { started } = await running(ctx);
    try {
      await waitFor(() => calls.length > 0, { timeoutMs: 2_000, intervalMs: 5 });
      expect(calls[0]?.[2]).toBe('review');
    } finally { ctx.run.halt(); await started; ctx.journal.close(); }
  });

  test('US-015 AC-2-3: sends attached image before prompt image', async () => {
    const attached = [ref('img-1', 'image/png', PNG)];
    const promptData = base64(GIF);
    const composer = promptComposer(async () => ({ ok: true, result: { messages: [{ role: 'user', content: { type: 'text', text: 'review' } }, { role: 'user', content: { type: 'image', mimeType: 'image/gif', data: promptData } }] } }));
    const ctx = setup({ composer, bytes: { 'img-1': PNG } });
    const { started } = await running(ctx);
    try {
      ctx.run.command('THREAD_INPUT', { messageId: 'prompt-images', text: '/docs:review src/a.ts', images: attached });
      await waitFor(() => ctx.sent.length > 0, { timeoutMs: 2_000, intervalMs: 5 });
      expect(ctx.sent[0]?.input?.images).toHaveLength(2);
      expect(ctx.sent[0]?.input?.images?.[0]).toEqual({ mimeType: 'image/png', data: base64(PNG) });
      expect(ctx.sent[0]?.input?.images?.[1]).toEqual({ mimeType: 'image/gif', data: promptData });
    } finally { ctx.run.halt(); await started; ctx.journal.close(); }
  });

  test('US-015 AC-4-6: invalid combined images refuse with prefix and do not send', async () => {
    const refs = Array.from({ length: 10 }, (_, i) => ref(`img-${i}`, 'image/png', PNG));
    const composer = promptComposer(async () => ({ ok: true, result: { messages: [{ role: 'user', content: { type: 'text', text: 'review' } }, { role: 'user', content: { type: 'image', mimeType: 'image/gif', data: base64(GIF) } }] } }));
    const bytes = Object.fromEntries(refs.map((image) => [image.id, PNG]));
    const ctx = setup({ composer, bytes });
    const { started } = await running(ctx);
    try {
      ctx.run.command('THREAD_INPUT', { messageId: 'prompt-too-many', text: '/docs:review src/a.ts', images: refs });
      const lines = await linesWith(ctx, 'turn_end');
      const end = lines.find((line) => line.type === 'turn_end');
      expect((end?.error as { code?: string }).code).toBe('images_refused');
      expect((end?.error as { message?: string }).message?.startsWith('images not sent: ')).toBe(true);
      expect(ctx.sent).toEqual([]);
    } finally { ctx.run.halt(); await started; ctx.journal.close(); }
  });

  test('US-015 AC-7-9: stop while prompt get is pending discards expansion and refusal', async () => {
    const gate = deferred(); const startedGet = deferred();
    const composer = promptComposer(async () => { startedGet.resolve(); await gate.promise; return { ok: false, reason: 'boom' }; });
    const ctx = setup({ composer }); const { started } = await running(ctx);
    try {
      ctx.run.command('THREAD_INPUT', { messageId: 'prompt-stop', text: '/docs:review src/a.ts' });
      await startedGet.promise;
      ctx.run.command('THREAD_STOP_TURN', {}); gate.resolve(); await Bun.sleep(30);
      const lines = (await streamLines(ctx)) ?? [];
      expect(ctx.sent).toEqual([]);
      expect(lines.some((line) => line.type === 'input_expanded' && line.messageId === 'prompt-stop')).toBe(false);
      expect(lines.some((line) => line.type === 'turn_end' && line.status === 'errored')).toBe(false);
    } finally { ctx.run.halt(); await started; ctx.journal.close(); }
  });
});

describe('ThreadJobRun images on the turn (US-012)', () => {
  test('US-012 AC-4: a THREAD_INPUT with two images fetches each one and sends them with the text', async () => {
    const context = setup({ bytes: { 'img-1': PNG, 'img-2': GIF } });
    const { started } = await running(context);
    try {
      const images = [ref('img-1', 'image/png', PNG), ref('img-2', 'image/gif', GIF)];
      expect(context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'look', images })).toEqual({ result: 'ok' });
      await waitFor(() => context.sent.length > 0, { timeoutMs: 2_000, intervalMs: 5, message: 'the turn never reached the session' });
      expect(context.fetches).toEqual([
        { jobId, leaseEpoch, imageId: 'img-1' },
        { jobId, leaseEpoch, imageId: 'img-2' },
      ]);
      expect(context.sent.length).toBe(1);
      expect(context.sent[0]?.text).toBe('look');
      expect(context.sent[0]?.argCount).toBe(2);
      expect(context.sent[0]?.input).toEqual({ images: [
        { mimeType: 'image/png', data: base64(PNG) },
        { mimeType: 'image/gif', data: base64(GIF) },
      ] });
    } finally {
      context.run.halt(); await started; context.journal.close();
    }
  });

  test('US-012 AC-5: a THREAD_INPUT without images sends its text with no second argument and fetches nothing', async () => {
    const context = setup();
    const { started } = await running(context);
    try {
      expect(context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'plain' })).toEqual({ result: 'ok' });
      await waitFor(() => context.sent.length > 0, { timeoutMs: 2_000, intervalMs: 5, message: 'the turn never reached the session' });
      expect(context.sent.length).toBe(1);
      expect(context.sent[0]?.text).toBe('plain');
      expect(context.sent[0]?.argCount).toBe(1);
      expect(context.fetches).toEqual([]);
    } finally {
      context.run.halt(); await started; context.journal.close();
    }
  });

  test('US-012 AC-6: a model that does not read images neither fetches them nor sends the turn', async () => {
    const context = setup({ acceptsImages: false, bytes: { 'img-1': PNG } });
    const { started } = await running(context);
    try {
      expect(context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'look', images: [ref('img-1', 'image/png', PNG)] })).toEqual({ result: 'ok' });
      await linesWith(context, 'turn_end');
      expect(context.fetches).toEqual([]);
      expect(context.sent).toEqual([]);
    } finally {
      context.run.halt(); await started; context.journal.close();
    }
  });

  test('US-012 AC-7: a refused turn writes turn_start then an errored turn_end naming the model reason', async () => {
    const context = setup({ acceptsImages: false, bytes: { 'img-1': PNG } });
    const { started } = await running(context);
    try {
      context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'look', images: [ref('img-1', 'image/png', PNG)] });
      const lines = await linesWith(context, 'turn_end');
      const startIndex = lines.findIndex((line) => line.type === 'turn_start');
      const endIndex = lines.findIndex((line) => line.type === 'turn_end');
      expect(startIndex).toBeGreaterThan(-1);
      expect(endIndex).toBeGreaterThan(startIndex);
      const start = lines[startIndex] ?? {};
      const end = lines[endIndex] ?? {};
      expect(start.turnId).toEqual(expect.any(String));
      expect(end.turnId).toBe(start.turnId as string);
      expect((start.turnId as string).length).toBeLessThanOrEqual(128);
      expect(end).toMatchObject({
        status: 'errored', costUsd: 0, output: '',
        usage: { inputTokens: 0, outputTokens: 0 },
        error: { code: 'images_refused', message: 'This model does not read images; pick a model that does or resend without them.' },
      });
      expect(IMAGES_UNSUPPORTED_REASON).toBe('This model does not read images; pick a model that does or resend without them.');
    } finally {
      context.run.halt(); await started; context.journal.close();
    }
  });

  test('US-012 AC-8: a session with no acceptsImages method is refused exactly as a false answer is', async () => {
    const context = setup({ hasAcceptsImages: false, bytes: { 'img-1': PNG } });
    const { started } = await running(context);
    try {
      context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'look', images: [ref('img-1', 'image/png', PNG)] });
      const lines = await linesWith(context, 'turn_end');
      expect(context.fetches).toEqual([]);
      expect(context.sent).toEqual([]);
      expect(lines.find((line) => line.type === 'turn_start')?.turnId).toBe(lines.find((line) => line.type === 'turn_end')?.turnId as string);
      expect(lines.find((line) => line.type === 'turn_end')).toMatchObject({
        status: 'errored', costUsd: 0,
        error: { message: 'This model does not read images; pick a model that does or resend without them.' },
      });
    } finally {
      context.run.halt(); await started; context.journal.close();
    }
  });

  test('US-012 AC-9: after a refused turn the run stays RUNNING and accepts a text-only turn', async () => {
    const context = setup({ acceptsImages: false, bytes: { 'img-1': PNG } });
    const { started } = await running(context);
    try {
      context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'look', images: [ref('img-1', 'image/png', PNG)] });
      await linesWith(context, 'turn_end');
      expect(context.journal.getJob(jobId, leaseEpoch)?.state).toBe('RUNNING');
      // The refusal releases the turn slot; the next input is accepted once it has.
      let outcome = { result: 'rejected' };
      await waitFor(() => {
        outcome = context.run.command('THREAD_INPUT', { messageId: 'm3', text: 'no images' });
        return outcome.result === 'ok';
      }, { timeoutMs: 2_000, intervalMs: 5, message: 'the refused run never accepted the next turn' });
      expect(outcome).toEqual({ result: 'ok' });
      await waitFor(() => context.sent.length === 1, { timeoutMs: 2_000, intervalMs: 5, message: 'the text-only turn never reached the session' });
      expect(context.sent[0]?.text).toBe('no images');
      expect(context.sent[0]?.argCount).toBe(1);
      expect(context.journal.getJob(jobId, leaseEpoch)?.state).toBe('RUNNING');
    } finally {
      context.run.halt(); await started; context.journal.close();
    }
  });

  test('US-012 AC-10: a rejected image fetch writes the fetch refusal and never sends the turn', async () => {
    const context = setup({ fetchRejects: true });
    const { started } = await running(context);
    try {
      context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'look', images: [ref('img-1', 'image/png', PNG)] });
      const lines = await linesWith(context, 'turn_end');
      expect(context.sent).toEqual([]);
      expect(lines.find((line) => line.type === 'turn_end')).toMatchObject({
        status: 'errored', costUsd: 0,
        error: { code: 'images_refused', message: 'An image could not be fetched; resend the message.' },
      });
      expect(IMAGES_FETCH_FAILED_REASON).toBe('An image could not be fetched; resend the message.');
    } finally {
      context.run.halt(); await started; context.journal.close();
    }
  });

  test('US-012 AC-11: start sends the initial message with its image', async () => {
    const image = ref('img-1', 'image/png', PNG);
    const context = setup({ bytes: { 'img-1': PNG }, initialImages: [image] });
    const { started } = await running(context);
    try {
      await waitFor(() => context.sent.length > 0, { timeoutMs: 2_000, intervalMs: 5, message: 'the initial turn never reached the session' });
      expect(context.fetches).toEqual([{ jobId, leaseEpoch, imageId: 'img-1' }]);
      expect(context.sent[0]?.text).toBe('hi');
      expect(context.sent[0]?.argCount).toBe(2);
      expect(context.sent[0]?.input).toEqual({ images: [{ mimeType: 'image/png', data: base64(PNG) }] });
    } finally {
      context.run.halt(); await started; context.journal.close();
    }
  });

  test('US-012 AC-12: input_consumed for the message precedes the refused turn_start', async () => {
    const context = setup({ acceptsImages: false, bytes: { 'img-1': PNG } });
    const { started } = await running(context);
    try {
      context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'look', images: [ref('img-1', 'image/png', PNG)] });
      const lines = await linesWith(context, 'turn_end');
      const consumed = lines.findIndex((line) => line.type === 'input_consumed' && line.messageId === 'm2');
      const start = lines.findIndex((line) => line.type === 'turn_start');
      expect(consumed).toBeGreaterThan(-1);
      expect(start).toBeGreaterThan(consumed);
    } finally {
      context.run.halt(); await started; context.journal.close();
    }
  });

  test('US-012 AC-13: bytes that do not match ref.sha256 write the checksum refusal without sending the turn', async () => {
    const context = setup({ bytes: { 'img-1': GIF } });
    const { started } = await running(context);
    try {
      context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'look', images: [ref('img-1', 'image/png', PNG)] });
      const lines = await linesWith(context, 'turn_end');
      expect(context.fetches).toEqual([{ jobId, leaseEpoch, imageId: 'img-1' }]);
      expect(context.sent).toEqual([]);
      expect(lines.find((line) => line.type === 'turn_end')).toMatchObject({
        status: 'errored', costUsd: 0,
        error: { code: 'images_refused', message: 'An image did not match its checksum; resend the message.' },
      });
      expect(IMAGES_CHECKSUM_MISMATCH_REASON).toBe('An image did not match its checksum; resend the message.');
    } finally {
      context.run.halt(); await started; context.journal.close();
    }
  });
});

/**
 * B3: `THREAD_STOP_TURN` used to cancel only at the session, which has no turn yet while the images are being read.
 * The preparation then completed, `accepting()` was still true, and the turn was sent anyway — the stop was lost.
 */
describe('ThreadJobRun images stop with the turn (B3)', () => {
  test('B3: a stop during the image read aborts the read and never sends the turn', async () => {
    const context = setup({ holdFetch: true, bytes: { 'img-1': PNG } });
    const { started } = await running(context);
    try {
      const images = [ref('img-1', 'image/png', PNG)];
      expect(context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'look', images })).toEqual({ result: 'ok' });
      // The turn is inside the read; the person stops it right there.
      await context.fetchStarted;
      expect(context.run.command('THREAD_STOP_TURN', {})).toEqual({ result: 'ok' });
      // The read carries the turn's lifetime, so the stop reaches the fetch itself.
      expect(context.signals).toHaveLength(1);
      expect(context.signals[0]?.aborted).toBe(true);

      context.fetchGate.resolve();
      await Bun.sleep(20);

      // Nothing is sent and no turn line is written: the person asked for no turn.
      expect(context.sent).toEqual([]);
      const lines = (await streamLines(context)) ?? [];
      expect(lines.filter((line) => line.type === 'turn_start' || line.type === 'turn_end')).toEqual([]);
      expect(context.journal.getJob(jobId, leaseEpoch)?.state).toBe('RUNNING');
    } finally {
      context.run.halt(); await started; context.journal.close();
    }
  });

  test('B3: after a stopped turn the session stays open and takes the next input', async () => {
    const context = setup({ holdFetch: true, bytes: { 'img-1': PNG } });
    const { started } = await running(context);
    try {
      context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'look', images: [ref('img-1', 'image/png', PNG)] });
      await context.fetchStarted;
      context.run.command('THREAD_STOP_TURN', {});
      context.fetchGate.resolve();

      // The turn slot is free again, and the next turn is a plain text one that the session sends.
      let outcome = { result: 'rejected' };
      await waitFor(() => {
        outcome = context.run.command('THREAD_INPUT', { messageId: 'm3', text: 'no images' });
        return outcome.result === 'ok';
      }, { timeoutMs: 2_000, intervalMs: 5, message: 'the stopped run never accepted the next turn' });
      expect(outcome).toEqual({ result: 'ok' });
      await waitFor(() => context.sent.length === 1, { timeoutMs: 2_000, intervalMs: 5, message: 'the text-only turn never reached the session' });
      expect(context.sent[0]?.text).toBe('no images');
      expect(context.sent[0]?.argCount).toBe(1);
      expect(context.journal.getJob(jobId, leaseEpoch)?.state).toBe('RUNNING');
    } finally {
      context.run.halt(); await started; context.journal.close();
    }
  });
});

/**
 * Fix round 1 (F1): the accepting fence used to be checked only after the whole plan, so a run that stopped while
 * `acceptsImages()` was pending still read every image and only then discarded the turn.
 */
describe('ThreadJobRun images stop with the run (US-012 fix round 1)', () => {
  test('US-012 F1: a halt while acceptsImages is pending fetches nothing and writes no turn lines', async () => {
    const context = setup({ holdAcceptsImages: true, bytes: { 'img-1': PNG } });
    const { started } = await running(context);
    context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'look', images: [ref('img-1', 'image/png', PNG)] });
    // The turn is inside acceptsImages; the daemon stops right there and the answer arrives after the stop.
    await context.acceptsStarted;
    context.run.halt();
    context.acceptsGate.resolve();
    await started;
    // The turn had its answer, so nothing but the fence keeps it from reading: give a fetch every chance to happen.
    await Bun.sleep(20);
    expect(context.acceptsCalls()).toBeGreaterThan(0);
    expect(context.fetches).toEqual([]);
    expect(context.sent).toEqual([]);
    const lines = (await streamLines(context)) ?? [];
    expect(lines.filter((line) => line.type === 'turn_start' || line.type === 'turn_end')).toEqual([]);
    context.journal.close();
  });
});
