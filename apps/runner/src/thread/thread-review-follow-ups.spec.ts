import { afterAll, describe, expect, test } from 'bun:test';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentSession, SessionEvent } from '@nathapp/nax-agent';
import type { Pricing, RawProvider } from '@nathapp/nax-ai';
import type { ThreadAssign } from '@nathapp/fleet-protocol';
import type { Git } from '../executor/git';
import { Journal } from '../journal/journal';
import { createMemoryLogger } from '../logger';
import { assignFor } from '../../test/helpers/assign';
import { manualClock } from '../../test/helpers/manual-clock';
import { startThreadRun } from '../../test/helpers/thread-running';
import { estimateUsageCost, loadBundledCatalog } from './cost-estimate';
import { ThreadJobRun } from './thread-job-run';

/** A loader answer: the catalog normalises an empty provider list into a usable, model-less catalog. */
const noProviders = async (): Promise<readonly RawProvider[]> => [];

describe('US-014 COST-BUG-5: a rejected bundled catalog load is retried', () => {
  test('AC-1: a load that rejects once resolves on the next call', async () => {
    let attempts = 0;
    const load = async (): Promise<readonly RawProvider[]> => {
      attempts += 1;
      if (attempts === 1) throw new Error('catalog unavailable');
      return [];
    };
    await expect(loadBundledCatalog(load)).rejects.toThrow('catalog unavailable');
    const catalog = await loadBundledCatalog(load);
    expect(typeof catalog.model).toBe('function');
    expect(attempts).toBe(2);
  });

  test('AC-2: two calls after a successful load load once', async () => {
    let attempts = 0;
    const load = async (): Promise<readonly RawProvider[]> => {
      attempts += 1;
      return [];
    };
    const first = await loadBundledCatalog(load);
    const second = await loadBundledCatalog(load);
    expect(attempts).toBe(1);
    expect(second).toBe(first);
  });

  test('the default loader keeps answering one shared catalog', async () => {
    expect(await loadBundledCatalog()).toBe(await loadBundledCatalog());
    expect(typeof (await loadBundledCatalog(noProviders)).model).toBe('function');
  });
});

describe('US-014 COST-BUG-1: cached tokens are a disjoint count', () => {
  test('AC-3: input and cache-read tokens are priced as disjoint counts', () => {
    const rates: Pricing = { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 };
    // 1000 * 2 / 1e6 + 9000 * 0.5 / 1e6 = 0.002 + 0.0045, never 1000 - 9000 at the input rate.
    expect(estimateUsageCost(rates, { inputTokens: 1000, outputTokens: 0, cacheRead: 9000 })).toBeCloseTo(0.0065, 10);
  });
});

const jobId = 'thread-review-follow-ups-1';
const leaseEpoch = 1;
const roots: string[] = [];
const thread: ThreadAssign = {
  threadId: 'thread-1', action: 'SESSION', feature: 'review-follow-ups', resume: false,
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

/** A thread run whose one turn is a session and whose steer answers as the test says. */
function setup(steer: AgentSession['steer']) {
  const root = join(import.meta.dir, `.thread-review-follow-ups-${crypto.randomUUID()}`);
  roots.push(root);
  const workspaceRoot = join(root, 'workspace');
  const jobDir = join(workspaceRoot, '.jobs', jobId);
  const turn = deferred();
  const clock = manualClock(Date.parse('2026-01-01T00:00:00.000Z'));
  const journal = Journal.open(':memory:');
  journal.insertJob({ assign: assignFor('THREAD', { jobId, thread }), leaseEpoch, repoKey: 'acme/app', jobDir });
  const sent: string[] = [];
  const session: AgentSession = {
    id: 'thread-1', backend: { kind: 'native', capabilities: {} }, lastTurn: undefined,
    async *send(text: string) {
      sent.push(text);
      await turn.promise;
      yield completed as SessionEvent;
    },
    answer: () => 'accepted', steer, cancel: () => undefined, close: async () => undefined,
  };
  const host = {
    sessions: { async open() { return { ok: true as const, session, resumed: false }; } },
    credentials: {
      async acquire() { return { ok: true as const, credentials: { helper: '/job/git-cred', binDir: null } }; },
      async release() {},
    },
    git: { async run() { return { code: 0, stdout: '', stderr: '' }; }, async ok() { return ''; } } as Git,
    homeDir: join(root, 'runner-home'), workspaceRoot,
    async prepareWorktree() { return { ok: true as const, worktree: join(root, 'prepared-worktree'), tipSha: 'b'.repeat(40) }; },
    async ensureSkills() { return { ok: true as const }; }, skillOrigin: 'file:///fixture/skills',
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
  return { journal, jobDir, run, sent, endTurn: (): void => turn.resolve() };
}

type Context = ReturnType<typeof setup>;

const running = (context: Context) => startThreadRun(context, jobId, leaseEpoch);

/** Every `steer_result` line of the stream, in the order the writer wrote them. */
async function steerLines(context: Context): Promise<Array<{ messageId: string; applied: boolean }>> {
  const text = await readFile(join(context.jobDir, 'thread-events.jsonl'), 'utf8').catch(() => '');
  return text.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line['type'] === 'steer_result')
    .map((line) => ({ messageId: String(line['messageId']), applied: line['applied'] === true }));
}

/** Polls until `condition` holds, so a stream the writer appends to asynchronously is read after the line lands. */
async function waitUntil(condition: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!(await condition()) && Date.now() <= deadline) await Bun.sleep(5);
}

afterAll(async () => { await Promise.all(roots.map((path) => rm(path, { recursive: true, force: true }))); });

describe('US-014 STEER-ENH-1: a steer left unsettled by its turn is reported once', () => {
  test('AC-4: a turn that ends with an unsettled steer reports it unapplied once', async () => {
    // A session whose `applied` never settles: nothing but the turn's own end can report this steer.
    const context = setup(() => ({ status: 'accepted', steerId: 's1', applied: new Promise<boolean>(() => undefined) }) as never);
    const { started } = await running(context);
    expect(context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'next' })).toEqual({ result: 'ok' });
    await waitUntil(() => context.sent.includes('next'));
    expect(context.run.command('THREAD_STEER', { messageId: 'm1', text: 'also this' })).toEqual({ result: 'ok' });
    const wanted = async () => (await steerLines(context)).filter((line) => line.messageId === 'm1');
    // The turn is still running: the steer is pending and the stream carries no verdict yet.
    expect(await wanted()).toEqual([]);
    context.endTurn();
    await waitUntil(async () => (await wanted()).length > 0);
    expect(await wanted()).toEqual([{ messageId: 'm1', applied: false }]);
    context.run.halt(); await started; context.journal.close();
  });

  test('AC-5: a steer that resolved true is not reported a second time when the turn ends', async () => {
    const applied = deferred<boolean>();
    const accepted = (): never => ({ status: 'accepted', steerId: 's1', applied: applied.promise }) as never;
    // The second steer never settles, so the turn's own end is what reports it: that report is what proves the
    // turn-end path ran, and m1's single `applied: true` line then proves the path did not duplicate it.
    const unsettled = (): never => ({ status: 'accepted', steerId: 's2', applied: new Promise<boolean>(() => undefined) }) as never;
    const context = setup(((text: string) => (text === 'also this' ? accepted() : unsettled())) as AgentSession['steer']);
    const { started } = await running(context);
    expect(context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'next' })).toEqual({ result: 'ok' });
    await waitUntil(() => context.sent.includes('next'));
    const lines = async (messageId: string) => (await steerLines(context)).filter((line) => line.messageId === messageId);
    expect(context.run.command('THREAD_STEER', { messageId: 'm1', text: 'also this' })).toEqual({ result: 'ok' });
    applied.resolve(true);
    await waitUntil(async () => (await lines('m1')).length > 0);
    expect(await lines('m1')).toEqual([{ messageId: 'm1', applied: true }]);
    expect(context.run.command('THREAD_STEER', { messageId: 'm3', text: 'and this' })).toEqual({ result: 'ok' });
    context.endTurn();
    await waitUntil(async () => (await lines('m3')).length > 0);
    expect(await lines('m3')).toEqual([{ messageId: 'm3', applied: false }]);
    // The turn's ending must not add a second verdict for a steer that already settled.
    expect(await lines('m1')).toEqual([{ messageId: 'm1', applied: true }]);
    context.run.halt(); await started; context.journal.close();
  });

  test('a settlement after the turn ended does not duplicate the verdict the ending wrote', async () => {
    const applied = deferred<boolean>();
    const context = setup(() => ({ status: 'accepted', steerId: 's1', applied: applied.promise }) as never);
    const { started } = await running(context);
    expect(context.run.command('THREAD_INPUT', { messageId: 'm2', text: 'next' })).toEqual({ result: 'ok' });
    await waitUntil(() => context.sent.includes('next'));
    const wanted = async () => (await steerLines(context)).filter((line) => line.messageId === 'm1');
    expect(context.run.command('THREAD_STEER', { messageId: 'm1', text: 'also this' })).toEqual({ result: 'ok' });
    context.endTurn();
    await waitUntil(async () => (await wanted()).length > 0);
    applied.resolve(false);
    await Bun.sleep(50);
    expect(await wanted()).toEqual([{ messageId: 'm1', applied: false }]);
    context.run.halt(); await started; context.journal.close();
  });
});
