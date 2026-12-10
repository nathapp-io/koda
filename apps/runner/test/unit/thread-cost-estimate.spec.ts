import { afterEach, expect, test } from 'bun:test';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Catalog, Pricing } from '@nathapp/nax-ai';
import type { ThreadAssign } from '@nathapp/fleet-protocol';
import type { AgentSession } from '@nathapp/nax-agent';
import type { CredentialProvider } from '../../src/credentials/broker';
import type { Git } from '../../src/executor/git';
import { Journal } from '../../src/journal/journal';
import { createMemoryLogger } from '../../src/logger';
import { estimateUsageCost } from '../../src/thread/cost-estimate';
import { THREAD_EVENTS_FILE, ThreadJobRun } from '../../src/thread/thread-job-run';
import { assignFor } from '../helpers/assign';
import { manualClock } from '../helpers/manual-clock';
import { waitFor } from '../helpers/wait';

const root = join(import.meta.dir, `.thread-cost-estimate-${crypto.randomUUID()}`);
const home = join(root, 'home');
const workspace = join(root, 'workspace');
const jobId = 'thread-cost-estimate-job';
const threadId = 'thread-cost-estimate';
const epoch = 1;
const stream = join(workspace, '.jobs', jobId, THREAD_EVENTS_FILE);
const tuning = {
  threadIdleMs: 60_000, threadHeartbeatMs: 30_000, threadWakeGapMs: 0, threadSearchTimeoutMs: 1_000,
  threadSkillFetchTimeoutMs: 1_000, logDrainTimeoutMs: 1_000, threadCloseTimeoutMs: 10_000,
  threadRunningAckPollMs: 250, threadRunningAckWaitMs: 0,
};
const rates: Pricing = { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1 };
const catalog: Catalog = { model: (provider, model) => provider === 'openai-codex' && model === 'gpt-6-luna' ? { pricing: rates } : undefined } as Catalog;
const usage = { type: 'usage', round: 1, inputTokens: 24_000, outputTokens: 10, costUsd: 0, costSource: 'unpriced' } as const;

afterEach(async () => rm(root, { recursive: true, force: true }));

interface Options {
  backend?: ThreadAssign['backend'];
  kind?: ThreadAssign['kind'];
  events?: readonly unknown[];
  costCatalog?: () => Promise<Catalog>;
  maxCostUsd?: number;
  initialMessage?: boolean;
  waitForRunning?: boolean;
}

async function runHarness(options: Options = {}) {
  await rm(root, { recursive: true, force: true });
  const thread: ThreadAssign = {
    threadId, kind: options.kind ?? 'WORKSPACE', action: 'SESSION', feature: 'cost-feature', resume: false, instructions: 'test',
    backend: options.backend ?? { kind: 'acp', agent: 'codex', model: 'gpt-6-luna' }, skills: [],
    initialMessage: options.initialMessage === false ? null : { messageId: 'msg-1', text: 'go' },
  };
  const logger = createMemoryLogger();
  const session: AgentSession = {
    id: threadId, backend: { kind: 'native', capabilities: {} }, lastTurn: undefined,
    async *send() {
      for (const event of options.events ?? [usage, { type: 'turn_end', sessionId: threadId, turnId: 'turn-1', at: '2026-01-01T00:00:00.000Z', status: 'completed' }]) yield event as never;
    },
    answer: () => 'accepted', cancel() {}, async close() {},
  };
  const journal = Journal.open(':memory:');
  journal.insertJob({ assign: assignFor('THREAD', { jobId, thread, ...(options.maxCostUsd === undefined ? {} : { maxCostUsd: String(options.maxCostUsd) }) }), leaseEpoch: epoch, repoKey: 'workspace', jobDir: join(workspace, '.jobs', jobId) });
  const clock = manualClock(Date.parse('2026-01-01T00:00:00.000Z'));
  const credentials: CredentialProvider = {
    async acquire() { return { ok: true as const, credentials: { helper: '/unused', binDir: null } }; }, async release() {},
    async serveProviderKeys() { return '/unused'; }, async providerKeyGranted() { return false; }, async providerKey() { return undefined; }, async releaseProviderKeys() {},
  };
  const git = { async run() { return { code: 0, stdout: '', stderr: '' }; }, async ok() { return ''; } } as unknown as Git;
  const logs = { register() {}, wake() {}, async drain() { return 'drained' as const; }, stopJob() {} };
  const deps = {
    journal, log: logger, now: () => new Date(clock.nowMs()), sleep: clock.sleep,
    mutex: { acquire: async () => () => undefined }, logs, tuning,
    host: {
      sessions: { async open() { return { ok: true as const, session, resumed: false }; } },
      credentials, git, homeDir: home, workspaceRoot: workspace,
      ...(options.kind === 'REPO' ? { async prepareWorktree() { return { ok: true as const, worktree: root, tipSha: 'abc123' }; } } : {}),
      async ensureSkills() { return { ok: true as const }; },
      ...(options.costCatalog === undefined ? {} : { costCatalog: options.costCatalog }),
    },
  };
  await mkdir(join(workspace, '.jobs', jobId), { recursive: true });
  const run = new ThreadJobRun(deps, jobId, epoch);
  const starting = run.start('prepare');
  if (options.waitForRunning !== false) {
    await waitFor(() => journal.getJob(jobId, epoch)?.state === 'RUNNING');
    await waitFor(async () => (await presentLines())?.some((line) => line.type === 'turn_end') === true);
  }
  return {
    journal, logger, run, starting,
    async finish() { run.halt(); await starting; journal.close(); },
  };
}

/**
 * The stream's lines, or null while the run is recreating the file. `openStream` removes the stream once the row is
 * RUNNING and appends the start line afterwards, so a read that lands in that window sees a missing or still-empty
 * file; that is "not yet", never a failure. Anything else — a file that exists but holds a line that is not JSON —
 * still throws.
 */
async function presentLines(): Promise<Record<string, unknown>[] | null> {
  let text: string;
  try {
    text = await readFile(stream, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const body = text.trim();
  if (body === '') return null;
  return body.split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function lines(): Promise<Record<string, unknown>[]> {
  const text = await readFile(stream, 'utf8');
  return text.trimEnd().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

test('AC-1, AC-2, AC-3: enriches only unpriced usage and preserves cost payload', async () => {
  const reported = { type: 'usage', round: 2, inputTokens: 5, outputTokens: 2, costUsd: 0.02, costSource: 'reported' };
  const h = await runHarness({ events: [null, usage, reported, { type: 'turn_end', status: 'completed' }], costCatalog: async () => catalog });
  const usageLines = (await lines()).filter((line) => line.type === 'usage');
  expect(usageLines[0]).toMatchObject({ ...usage, estimatedCostUsd: estimateUsageCost(rates, usage) });
  expect(usageLines[1]).toEqual(reported);
  await h.finish();
});

test('REPO and PROJECT starts prepare and apply the estimate', async () => {
  for (const kind of ['REPO', 'WORKSPACE'] as const) {
    const h = await runHarness({ kind, costCatalog: async () => catalog });
    const line = (await lines()).find((entry) => entry.type === 'usage');
    expect(line?.estimatedCostUsd).toBe(estimateUsageCost(rates, usage));
    await h.finish();
  }
});

test('an estimate counts toward the cap and closes the session when it reaches it', async () => {
  // The cap closes the session at the usage line, before the turn ends, so the harness must not wait for turn_end.
  const h = await runHarness({ maxCostUsd: 0.01, costCatalog: async () => catalog, waitForRunning: false });
  expect(estimateUsageCost(rates, usage)).toBeGreaterThan(0.01);
  await waitFor(() => h.journal.getJob(jobId, epoch)?.state === 'COMPLETED');
  const states = h.journal.pendingEvents(jobId, epoch, 100).filter((event) => event.type === 'state').map((event) => event.payload);
  expect(states.at(-1)).toEqual({ to: 'COMPLETED', reason: 'cost_cap' });
  await h.finish();
});

test('an estimate below the cap leaves the session running', async () => {
  const h = await runHarness({ maxCostUsd: 100, costCatalog: async () => catalog });
  expect((await lines()).find((line) => line.type === 'usage')?.estimatedCostUsd).toBeGreaterThan(0);
  expect(h.journal.getJob(jobId, epoch)?.state).toBe('RUNNING');
  expect((await lines()).some((line) => line.type === 'session_closed' && line.reason === 'cost_cap')).toBe(false);
  await h.finish();
});

test('AC-5, AC-6, AC-15: ineligible backends and unpinned ACP skip catalog loading', async () => {
  for (const backend of [
    { kind: 'native', model: 'gpt-6-luna' } as const,
    { kind: 'acp', agent: 'codex' } as const,
    { kind: 'acp', agent: 'claude', model: 'claude-sonnet-5-5' } as const,
    { kind: 'acp', agent: 'cursor', model: 'gpt-6-luna' } as const,
  ]) {
    let calls = 0;
    const h = await runHarness({ backend, costCatalog: async () => { calls += 1; return catalog; } });
    expect(calls).toBe(0);
    expect((await lines()).filter((line) => line.type === 'usage').every((line) => !('estimatedCostUsd' in line))).toBe(true);
    expect(h.logger.lines.filter((line) => line.message.startsWith('thread cost estimate'))).toHaveLength(0);
    await h.finish();
  }
});

test('AC-7, AC-8, AC-9, AC-10: catalog failure still reaches RUNNING and leaves usage unpriced', async () => {
  const h = await runHarness({ costCatalog: async () => { throw new Error('catalog unavailable'); } });
  expect(h.journal.getJob(jobId, epoch)?.state).toBe('RUNNING');
  expect(h.logger.lines.filter((line) => line.message === 'thread cost estimate catalog unavailable')).toHaveLength(1);
  expect((await lines()).filter((line) => line.type === 'usage').every((line) => !('estimatedCostUsd' in line))).toBe(true);
  await h.finish();
});

test('AC-11, AC-12: a model miss leaves both usage lines unpriced and warns once', async () => {
  const h = await runHarness({ events: [usage, { ...usage, round: 2 }, { type: 'turn_end', status: 'completed' }], costCatalog: async () => ({ model: () => undefined } as unknown as Catalog) });
  expect((await lines()).filter((line) => line.type === 'usage')).toHaveLength(2);
  expect((await lines()).filter((line) => line.type === 'usage').every((line) => !('estimatedCostUsd' in line))).toBe(true);
  expect(h.logger.lines.filter((line) => line.message === 'thread cost estimate: model not in catalog')).toHaveLength(1);
  await h.finish();
});

test('AC-13: absent injection uses the bundled catalog', async () => {
  const h = await runHarness();
  expect((await lines()).find((line) => line.type === 'usage')?.estimatedCostUsd).toBeGreaterThan(0);
  await h.finish();
});

test('AC-14: catalog preparation settles before RUNNING', async () => {
  let resolve!: (value: Catalog) => void;
  const delayed = new Promise<Catalog>((done) => { resolve = done; });
  const h = await runHarness({ waitForRunning: false, costCatalog: async () => delayed });
  await new Promise((done) => setTimeout(done, 10));
  expect(h.journal.getJob(jobId, epoch)?.state).not.toBe('RUNNING');
  resolve(catalog);
  await waitFor(() => h.journal.getJob(jobId, epoch)?.state === 'RUNNING');
  await waitFor(async () => (await presentLines())?.some((line) => line.type === 'turn_end') === true);
  await h.finish();
});

test('AC-16, AC-17: claude, cursor and native emit unchanged usage without estimate warnings', async () => {
  for (const backend of [
    { kind: 'native', model: 'gpt-6-luna' } as const,
    { kind: 'acp', agent: 'claude', model: 'claude-sonnet-5-5' } as const,
    { kind: 'acp', agent: 'cursor', model: 'gpt-6-luna' } as const,
  ]) {
    const h = await runHarness({ backend });
    expect((await lines()).find((line) => line.type === 'usage')).toEqual(usage);
    expect(h.logger.lines.filter((line) => line.message.startsWith('thread cost estimate'))).toHaveLength(0);
    await h.finish();
  }
});

test('AC-18: all-zero unpriced usage is not decorated', async () => {
  const h = await runHarness({ events: [{ ...usage, inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0 }, { type: 'turn_end', status: 'completed' }], costCatalog: async () => catalog });
  expect((await lines()).find((line) => line.type === 'usage')).toEqual({ ...usage, inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0 });
  await h.finish();
});

test('AC-19: after catalog failure an accepted input still completes its turn', async () => {
  const h = await runHarness({ initialMessage: false, waitForRunning: false, costCatalog: async () => { throw new Error('offline'); } });
  await waitFor(() => h.journal.getJob(jobId, epoch)?.state === 'RUNNING');
  let accepted = false;
  await waitFor(() => {
    accepted = h.run.command('THREAD_INPUT', { messageId: 'msg-2', text: 'continue' }).result === 'ok';
    return accepted;
  });
  expect(accepted).toBe(true);
  await waitFor(async () => (await presentLines())?.some((line) => line.type === 'turn_end' && line.status === 'completed') === true);
  await h.finish();
});
