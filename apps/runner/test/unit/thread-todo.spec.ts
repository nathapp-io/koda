import { afterEach, expect, test } from 'bun:test';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { ThreadAssign } from '@nathapp/fleet-protocol';
import { createFileTranscriptStore, nativeBackend, type AgentSession, type CreateAgentSessionOptions, type NativeBackendOptions } from '@nathapp/nax-agent';
import type { AcpBackendOptions } from '@nathapp/nax-agent-acp/client';
import type { CredentialProvider } from '../../src/credentials/broker';
import type { Git } from '../../src/executor/git';
import { Journal } from '../../src/journal/journal';
import { createMemoryLogger } from '../../src/logger';
import { ThreadSessionFactory, type SessionMcp } from '../../src/thread/session-factory';
import { THREAD_EVENTS_FILE, ThreadJobRun } from '../../src/thread/thread-job-run';
import { assignFor } from '../helpers/assign';
import { manualClock } from '../helpers/manual-clock';
import { waitFor } from '../helpers/wait';

const root = join(import.meta.dir, `.thread-todo-${crypto.randomUUID()}`);
const home = join(root, 'home');
const workspace = join(root, 'workspace');
const jobId = 'thread-todo-job';
const threadId = 'thread-todo';
const epoch = 1;
const stream = join(workspace, '.jobs', jobId, THREAD_EVENTS_FILE);
const tuning = {
  threadIdleMs: 60_000, threadHeartbeatMs: 30_000, threadWakeGapMs: 0, threadSearchTimeoutMs: 1_000,
  threadSkillFetchTimeoutMs: 1_000, logDrainTimeoutMs: 1_000, threadCloseTimeoutMs: 10_000,
  threadRunningAckPollMs: 250, threadRunningAckWaitMs: 0,
};

afterEach(async () => rm(root, { recursive: true, force: true }));

function factoryHarness() {
  const native: NativeBackendOptions[] = [];
  const acp: AcpBackendOptions[] = [];
  const session: AgentSession = { id: threadId, backend: { kind: 'native', capabilities: {} }, lastTurn: undefined, async *send() {}, answer: () => 'accepted', cancel() {}, async close() {} };
  const sentinel = { kind: 'acp:codex' as const, open: async () => { throw new Error('unused'); } };
  const agent = {
    createAgentSession: async (_: CreateAgentSessionOptions) => session,
    resumeAgentSession: async (_id: string, _: CreateAgentSessionOptions) => session,
    nativeBackend: (options: NativeBackendOptions) => { native.push(options); return nativeBackend(options); },
    acpBackend: (options: AcpBackendOptions) => { acp.push(options); return sentinel; },
    createFileTranscriptStore,
  };
  const factory = new ThreadSessionFactory({ privatePaths: async () => [], homeDir: home, naxHome: join(home, 'nax'), nativeModels: async () => ({ models: ['m/x'], defaultModel: 'm/x' }), agent });
  const input = (backend: ThreadAssign['backend']) => factory.open({ jobId, thread: assignThread({ backend }), worktree: root, tools: [], approvalTimeoutSec: 60 });
  return { native, acp, input };
}

function assignThread(overrides: Partial<ThreadAssign> = {}): ThreadAssign {
  return {
    threadId, action: 'SESSION', feature: 'todo-feature', resume: false, instructions: 'test',
    backend: { kind: 'native', model: 'm/x' }, skills: [], initialMessage: null, ...overrides,
  };
}

test('AC-1: native session factory enables todo on nativeBackend', async () => {
  const h = factoryHarness();
  await h.input({ kind: 'native', model: 'm/x' });
  expect(h.native[0]).toHaveProperty('todo', true);
});

test('AC-2: ACP session factory does not pass a todo option', async () => {
  const h = factoryHarness();
  await h.input({ kind: 'acp', agent: 'codex' });
  expect(h.acp).toHaveLength(1);
  expect(h.acp[0]).not.toHaveProperty('todo');
});

interface RunOptions {
  resumed?: boolean;
  todos?: AgentSession['todos'];
  event?: boolean;
}

async function runHarness(options: RunOptions = {}) {
  const thread = assignThread({ kind: 'WORKSPACE', initialMessage: options.event ? { messageId: 'msg-1', text: 'go' } : null });
  const session: AgentSession = {
    id: threadId, backend: { kind: 'native', capabilities: {} }, lastTurn: undefined,
    async *send() {
      if (options.event) yield { type: 'todo_list', source: 'tool', items: [{ text: 'during turn', status: 'pending' }], sessionId: threadId, turnId: 'turn-1', at: '2026-01-01T00:00:00.000Z' } as never;
      yield { type: 'turn_end', sessionId: threadId, turnId: 'turn-1', at: '2026-01-01T00:00:00.000Z', status: 'completed' } as never;
    },
    answer: () => 'accepted', cancel() {}, async close() {},
    ...(options.todos === undefined ? {} : { todos: options.todos }),
  };
  const journal = Journal.open(':memory:');
  journal.insertJob({ assign: assignFor('THREAD', { jobId, thread }), leaseEpoch: epoch, repoKey: 'workspace', jobDir: join(workspace, '.jobs', jobId) });
  const clock = manualClock(Date.parse('2026-01-01T00:00:00.000Z'));
  const credentials: CredentialProvider = {
    async acquire() { return { ok: true as const, credentials: { helper: '/unused', binDir: null } }; }, async release() {},
    async serveProviderKeys() { return '/unused'; }, async providerKeyGranted() { return false; }, async providerKey() { return undefined; }, async releaseProviderKeys() {},
  };
  const git = { async run() { return { code: 0, stdout: '', stderr: '' }; }, async ok() { return ''; } } as unknown as Git;
  const logs = { register() {}, wake() {}, async drain() { return 'drained' as const; }, stopJob() {} };
  const mcp: SessionMcp = { status: { servers: [], withheld: [] }, close: async () => undefined };
  const deps = {
    journal, log: createMemoryLogger(), now: () => new Date(clock.nowMs()), sleep: clock.sleep,
    mutex: { acquire: async () => () => undefined }, logs, tuning,
    host: {
      sessions: { async open() { return { ok: true as const, session, resumed: options.resumed ?? false, mcp }; } },
      credentials, git, homeDir: home, workspaceRoot: workspace,
      async ensureSkills() { return { ok: true as const }; },
    },
  };
  await mkdir(join(workspace, '.jobs', jobId), { recursive: true });
  const run = new ThreadJobRun(deps, jobId, epoch);
  const starting = run.start('prepare');
  await waitFor(() => journal.getJob(jobId, epoch)?.state === 'RUNNING');
  await waitFor(async () => {
    try { return (await readFile(stream, 'utf8')).includes('mcp_status') || (await readFile(stream, 'utf8')).includes('session_started'); }
    catch { return false; }
  });
  if (options.event) {
    await waitFor(async () => (await lines()).some((line) => line.type === 'todo_list' && line.turnId === 'turn-1'));
  }
  return {
    journal, run,
    async finish() { run.halt(); await starting; journal.close(); },
  };
}

async function lines(): Promise<Record<string, unknown>[]> {
  const text = await readFile(stream, 'utf8');
  return text.trimEnd().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

const restored = [{ text: 'Fix the parser', status: 'in_progress' as const }];

test('AC-3, AC-4: resumed native todos are written after session and MCP status with ISO timestamp', async () => {
  const h = await runHarness({ resumed: true, todos: () => restored });
  const events = await lines();
  const started = events.findIndex((line) => line.type === 'session_started');
  const mcp = events.findIndex((line) => line.type === 'mcp_status');
  const todoIndex = events.findIndex((line) => line.type === 'todo_list');
  expect(events[todoIndex]).toMatchObject({ type: 'todo_list', source: 'tool', items: restored });
  const timestamp = events[todoIndex]?.at;
  expect(typeof timestamp).toBe('string');
  expect(new Date(timestamp as string).toISOString()).toBe('2026-01-01T00:00:00.000Z');
  expect(todoIndex).toBeGreaterThan(started);
  expect(todoIndex).toBeGreaterThan(mcp);
  await h.finish();
});

test('AC-5: new session emits exactly one empty todo list after MCP status despite session todos', async () => {
  const h = await runHarness({ resumed: false, todos: () => restored });
  const events = await lines();
  const todos = events.map((line, index) => ({ line, index })).filter(({ line }) => line.type === 'todo_list');
  expect(todos).toHaveLength(1);
  expect(todos[0]?.line).toMatchObject({ type: 'todo_list', source: 'tool', items: [], at: expect.any(String) });
  expect(todos[0]?.index).toBeGreaterThan(events.findIndex((line) => line.type === 'mcp_status'));
  await h.finish();
});

test('AC-6: resumed session with an empty todo list writes no todo_list line', async () => {
  const h = await runHarness({ resumed: true, todos: () => [] });
  expect((await lines()).some((line) => line.type === 'todo_list')).toBe(false);
  await h.finish();
});

test('AC-7: resumed session without todos writes no line and reaches RUNNING', async () => {
  const h = await runHarness({ resumed: true });
  expect(h.journal.getJob(jobId, epoch)?.state).toBe('RUNNING');
  expect((await lines()).some((line) => line.type === 'todo_list')).toBe(false);
  await h.finish();
});

test('AC-8: resumed session whose todos throws writes no line and reaches RUNNING', async () => {
  const h = await runHarness({ resumed: true, todos: () => { throw new Error('reader failed'); } });
  expect(h.journal.getJob(jobId, epoch)?.state).toBe('RUNNING');
  expect((await lines()).some((line) => line.type === 'todo_list')).toBe(false);
  await h.finish();
});

test('AC-9: todo_list event emitted during a turn is preserved unchanged', async () => {
  const h = await runHarness({ event: true });
  expect((await lines()).filter((line) => line.type === 'todo_list').at(-1)).toEqual({
    type: 'todo_list', source: 'tool', items: [{ text: 'during turn', status: 'pending' }],
    sessionId: threadId, turnId: 'turn-1', at: '2026-01-01T00:00:00.000Z',
  });
  await h.finish();
});
