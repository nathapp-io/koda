import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { THREAD_STREAM_LIMITS, type ThreadAssign } from '@nathapp/fleet-protocol';
import type { AgentSession } from '@nathapp/nax-agent';
import { expandMcpMentions } from '@nathapp/nax-agent/mcp';
import { createWebExposure, extractWebUrls } from '@nathapp/nax-agent/web';
import { setDiagnosticLocalPaths } from '../../src/diagnostics';
import type { ThreadWebOpened } from '../../src/thread/web/thread-web-run';
import type { SessionMcpComposer } from '../../src/thread/session-factory';
import type { CredentialProvider } from '../../src/credentials/broker';
import type { Git, GitOptions, GitResult } from '../../src/executor/git';
import { Journal } from '../../src/journal/journal';
import type { JobRow } from '../../src/journal/types';
import { createMemoryLogger } from '../../src/logger';
import type { RepoMcp } from '../../src/thread/mcp/repo-mcp';
import type { CollectedMcpCatalog, ThreadMcpInput, ThreadMcpStatus } from '../../src/thread/mcp/session-mcp';
import type { SessionMcp } from '../../src/thread/session-factory';
import { THREAD_EVENTS_FILE, ThreadJobRun } from '../../src/thread/thread-job-run';
import { ThreadEventWriter } from '../../src/thread/thread-event-writer';
import { assignFor } from '../helpers/assign';
import { manualClock } from '../helpers/manual-clock';
import { waitFor } from '../helpers/wait';

/**
 * thread-mcp US-015 — the job run's half of MCP: the input both open paths hand `sessions.open`, the warnings it
 * forwards, the bounded `mcp_status` line the stream carries right after `session_started`, and the pool close on
 * every path that ends the session.
 *
 * `readRepoMcp` is the injected seam and the session opener is the run's own seam, so nothing here touches a
 * repository, a network or a real pool.
 */

const root = join(import.meta.dir, `.thread-job-run-mcp-${crypto.randomUUID()}`);
const homeDir = join(root, 'runner-home');
const workspaceRoot = join(root, 'workspace');
const jobId = 'thread-job-m1';
const threadId = 'thread-m1';
const leaseEpoch = 1;
const SOCKET = '/run/provider-keys.sock';
/** The worktree the seam prepares: the directory a REPO thread's repository config is read from. */
const WORKTREE = join(root, 'wt');
const BASE_REF = 'main';
const streamPath = join(workspaceRoot, '.jobs', jobId, THREAD_EVENTS_FILE);
const tuning = {
  threadIdleMs: 60_000, threadHeartbeatMs: 30_000, threadWakeGapMs: 0,
  threadSearchTimeoutMs: 1_000, threadSkillFetchTimeoutMs: 1_000,
  logDrainTimeoutMs: 1_000, threadCloseTimeoutMs: 10_000, threadRunningAckPollMs: 250, threadRunningAckWaitMs: 0,
};

const session: AgentSession = {
  id: threadId, backend: { kind: 'native', capabilities: {} }, lastTurn: undefined,
  async *send() { yield { type: 'turn_end', sessionId: threadId, turnId: 'turn-1', at: new Date(0).toISOString(), status: 'completed' } as never; },
  answer: () => 'accepted', cancel: () => undefined, close: async () => undefined,
};

/** The project's MCP block an ASSIGN carries; distinctive so an assertion cannot pass on a default. */
const PROJECT_MCP: NonNullable<ThreadAssign['mcp']> = {
  servers: [{
    id: 'docs', url: 'https://mcp.example.com/mcp', headers: {}, tokenHeader: 'Authorization', tokenScheme: 'bearer',
    allowedTools: null, timeoutMs: 30_000, instructions: null, approvedTools: {}, readOnlyTools: [],
  }],
  privateHosts: [],
};

/** What the injected `readRepoMcp` answers: one repo server, no warning. */
const REPO_MCP: RepoMcp = {
  servers: { graph: { url: 'https://graph.example.com/mcp', args: [], env: {}, stages: ['*'], timeoutMs: 30_000, enabled: true } },
  lock: undefined,
  unlocked: [],
  warnings: [],
};

/** The status a session's pool reports; distinctive so AC-10 cannot pass on an empty default. */
const MCP_STATUS: ThreadMcpStatus = {
  servers: [{ id: 'docs', source: 'project', transport: 'http', state: 'attached' }],
  withheld: [{
    serverId: 'docs', source: 'project', name: 'search', reason: 'absent-from-lock',
    schemaHash: '0123456789abcdef', description: 'search the docs',
  }],
};

function threadFor(options: {
  kind?: 'REPO' | 'PROJECT' | 'WORKSPACE';
  mcp?: ThreadAssign['mcp'];
  acp?: boolean;
  initialMessage?: ThreadAssign['initialMessage'];
}): ThreadAssign {
  const kind = options.kind;
  return {
    threadId, action: 'SESSION', ...(kind === undefined ? {} : { kind }), feature: `thread-${threadId}`, resume: false,
    instructions: 'be helpful', backend: options.acp === true ? { kind: 'acp', agent: 'codex' } : { kind: 'native', model: 'minimax/MiniMax-M3' },
    skills: [], initialMessage: options.initialMessage ?? null,
    ...(options.mcp === undefined ? {} : { mcp: options.mcp }),
    ...(kind === 'PROJECT'
      ? { projectRepos: [{ repoId: 'r1', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: 'https://github.com/acme/app.git' }] }
      : {}),
  };
}

interface SetupOptions {
  kind?: 'REPO' | 'PROJECT' | 'WORKSPACE';
  mcp?: ThreadAssign['mcp'];
  /** What the injected repository reader answers. */
  repoMcp?: RepoMcp;
  /** Make the injected repository reader throw instead of answering. */
  repoMcpThrows?: boolean;
  /** The broker's answer to `granted('mcp-<id>')`. */
  granted?: boolean;
  /** Whether the opened session carries an MCP pool. */
  sessionMcp?: 'ok' | 'none';
  catalog?: readonly CollectedMcpCatalog[];
  composer?: SessionMcpComposer;
  acp?: boolean;
  /** The ASSIGN's initial message: the turn a REPO or PROJECT run starts by itself. */
  initialMessage?: ThreadAssign['initialMessage'];
  /** What the open resolves as its web pieces; omitted, the open carries no web and the run tracks no exposure. */
  web?: ThreadWebOpened;
  /** Make the opened session's `close()` throw synchronously instead of answering a promise. */
  sessionCloseThrows?: boolean;
  /** Hold `sessions.open` until the test releases it, so a halt can land inside the open. */
  holdOpen?: boolean;
}

function setup(options: SetupOptions = {}) {
  const thread = threadFor(options);
  const journal = Journal.open(':memory:');
  journal.insertJob({ assign: assignFor('THREAD', { jobId, thread }), leaseEpoch, repoKey: 'acme/app', jobDir: join(workspaceRoot, '.jobs', jobId) });
  const state: { open?: Record<string, unknown>; streamRegistered?: boolean; sent: string[]; steers: string[] } = { sent: [], steers: [] };
  const repoReads: Array<{ git: Git; repoDir: string; baseRef: string }> = [];
  const grantedCalls: string[] = [];
  const keyCalls: string[] = [];
  const mcpCloses = { count: 0 };
  let releaseOpen: () => void = () => undefined;
  const openGate = options.holdOpen === true
    ? new Promise<void>((resolve) => { releaseOpen = resolve; })
    : Promise.resolve();
  const mcp = { status: MCP_STATUS, close: async () => { mcpCloses.count += 1; }, ...(options.catalog === undefined ? {} : { catalog: options.catalog }), ...(options.composer === undefined ? {} : { composer: options.composer }) } as SessionMcp;
  // A close that throws before it returns a promise is the case a `.catch()` chained onto the call cannot see.
  const openedSession: AgentSession = {
    ...session,
    async *send(text: string) {
      state.sent.push(text);
      yield { type: 'turn_start', sessionId: threadId, turnId: 'turn-1', at: new Date(0).toISOString(), metadata: {} } as never;
      yield { type: 'turn_end', sessionId: threadId, turnId: 'turn-1', at: new Date(0).toISOString(), status: 'completed' } as never;
    },
    // US-013: a native session that takes a steer, recording the text it was handed.
    steer(text: string) {
      state.steers.push(text);
      return { status: 'accepted' as const, steerId: 'steer-1', applied: Promise.resolve(true) };
    },
    ...(options.sessionCloseThrows === true ? { close: () => { throw new Error('session close exploded'); } } : {}),
  };
  const run = async (args: readonly string[], gitOptions: GitOptions): Promise<GitResult> => {
    void args;
    void gitOptions;
    return { code: 0, stdout: '', stderr: '' };
  };
  const git: Git = { run, async ok(args, gitOptions) { return (await run(args, gitOptions)).stdout; } };
  const credentials: CredentialProvider = {
    async acquire() { return { ok: true as const, credentials: { helper: '/job/git-cred', binDir: null } }; },
    async release() {},
    async serveProviderKeys() { return SOCKET; },
    async providerKeyGranted(_job: JobRow, providerId: string) { grantedCalls.push(providerId); return options.granted ?? true; },
    async providerKey(job, providerId) { void job; keyCalls.push(providerId); return 'k1'; },
    async releaseProviderKeys() {},
  };
  const host = {
    sessions: {
      async open(input: Record<string, unknown>) {
        state.open = input;
        await openGate;
        return {
          ok: true as const, session: openedSession, resumed: false,
          ...(options.sessionMcp === 'none' ? {} : { mcp }),
          ...(options.web === undefined ? {} : { web: options.web }),
        };
      },
    },
    credentials,
    git,
    homeDir, workspaceRoot,
    async prepareWorktree() { return { ok: true as const, worktree: WORKTREE, tipSha: 'b'.repeat(40) }; },
    async ensureSkills() { return { ok: true as const }; },
    async readRepoMcp(input: { git: Git; repoDir: string; baseRef: string }) {
      repoReads.push({ git: input.git, repoDir: input.repoDir, baseRef: input.baseRef });
      if (options.repoMcpThrows === true) throw new Error('git refused');
      return options.repoMcp ?? REPO_MCP;
    },
  };
  const log = createMemoryLogger();
  const logs = { register() { state.streamRegistered = true; }, wake() {}, async drain() { return 'drained' as const; }, stopJob() {} };
  const clock = manualClock(Date.parse('2026-01-01T00:00:00.000Z'));
  const deps = {
    journal, log, now: () => new Date(clock.nowMs()), sleep: clock.sleep,
    mutex: { acquire: async () => () => undefined }, logs, host, tuning,
  };
  return {
    journal, log, state, repoReads, grantedCalls, keyCalls, git, clock,
    mcpCloses: () => mcpCloses.count,
    releaseOpen: () => { releaseOpen(); },
    run: new ThreadJobRun(deps, jobId, leaseEpoch),
  };
}

type Context = ReturnType<typeof setup>;

/** Every line the run wrote to the stream file, parsed. */
async function streamLines(): Promise<Record<string, unknown>[]> {
  const content = await readFile(streamPath, 'utf8');
  return content.trimEnd().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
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

/** A promise a test resolves when it wants the waiting side to go on. */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** A run that reached RUNNING with its stream registered, so `sessions.open` has been called and answered. */
async function running(options: SetupOptions = {}) {
  const context = setup(options);
  await mkdir(join(workspaceRoot, '.jobs', jobId), { recursive: true });
  const starting = context.run.start('prepare');
  await waitFor(() => context.journal.getJob(jobId, leaseEpoch)?.state === 'RUNNING' && context.state.streamRegistered === true);
  return {
    ...context,
    mcpInput: () => context.state.open?.['mcp'] as ThreadMcpInput | undefined,
    finish: async () => { context.run.halt(); await starting; context.journal.close(); },
  };
}

type RunningContext = Awaited<ReturnType<typeof running>>;

afterEach(async () => {
  setDiagnosticLocalPaths(undefined);
  await rm(root, { recursive: true, force: true });
});

describe('ThreadJobRun MCP input at open (US-015)', () => {
  test('AC-1: a REPO thread reads the repository MCP config from its worktree at the ASSIGN ref', async () => {
    const ctx = await running({ kind: 'REPO' });
    expect(ctx.repoReads).toHaveLength(1);
    expect(ctx.repoReads[0]?.repoDir).toBe(WORKTREE);
    expect(ctx.repoReads[0]?.baseRef).toBe(BASE_REF);
    expect(ctx.repoReads[0]?.git).toBe(ctx.git);
    await ctx.finish();
  });

  test('AC-2: the open carries an mcp input whose repo is the readRepoMcp result', async () => {
    const ctx = await running({ kind: 'REPO' });
    expect(ctx.mcpInput()?.repo).toBe(REPO_MCP);
    await ctx.finish();
  });

  test('AC-3: the open carries an mcp input whose project is thread.mcp', async () => {
    const ctx = await running({ kind: 'REPO', mcp: PROJECT_MCP });
    // The block travels through the journal with the ASSIGN, so it is deep-equal to what the API sent and nothing here
    // re-derived it (the input's project is the ASSIGN's own value, not a rebuilt copy).
    expect(ctx.mcpInput()?.project).toEqual(PROJECT_MCP);
    // The repo half travels beside it, never instead of it.
    expect(ctx.mcpInput()?.repo).toBe(REPO_MCP);
    await ctx.finish();
  });

  test('AC-4: a PROJECT thread never reads the repository MCP config', async () => {
    const ctx = await running({ kind: 'PROJECT', mcp: PROJECT_MCP });
    expect(ctx.repoReads).toHaveLength(0);
    expect(ctx.mcpInput()?.project).toEqual(PROJECT_MCP);
    // Positive control: the same harness DOES record a read for a REPO thread, so the zero above is the kind.
    const repo = await running({ kind: 'REPO', mcp: PROJECT_MCP });
    expect(repo.repoReads).toHaveLength(1);
    await repo.finish();
    await ctx.finish();
  });

  test('AC-5: tokens("docs") answers the broker key for mcp-docs when that provider is granted', async () => {
    const ctx = await running({ kind: 'REPO', mcp: PROJECT_MCP, granted: true });
    expect(await ctx.mcpInput()?.tokens('docs')).toBe('k1');
    expect(ctx.grantedCalls).toEqual(['mcp-docs']);
    expect(ctx.keyCalls).toEqual(['mcp-docs']);
    await ctx.finish();
  });

  test('AC-6: tokens("docs") answers undefined when the provider is not granted', async () => {
    const ctx = await running({ kind: 'REPO', mcp: PROJECT_MCP, granted: false });
    expect(await ctx.mcpInput()?.tokens('docs')).toBeUndefined();
    expect(ctx.grantedCalls).toEqual(['mcp-docs']);
    await ctx.finish();
  });

  test('AC-7: an ungranted provider never reaches the broker key lookup', async () => {
    const ctx = await running({ kind: 'REPO', mcp: PROJECT_MCP, granted: false });
    await ctx.mcpInput()?.tokens('docs');
    expect(ctx.keyCalls).toHaveLength(0);
    // Positive control: the same harness DOES ask the broker when the provider is granted.
    const granted = await running({ kind: 'REPO', mcp: PROJECT_MCP, granted: true });
    await granted.mcpInput()?.tokens('docs');
    expect(granted.keyCalls).toEqual(['mcp-docs']);
    await granted.finish();
    await ctx.finish();
  });

  test('AC-8: a warning passed to the mcp input warn reaches the job log as a lifecycle warn', async () => {
    const ctx: RunningContext = await running({ kind: 'REPO', mcp: PROJECT_MCP });
    ctx.mcpInput()?.warn('MCP: server docs is defined by the repository; the project server is skipped');
    expect(lifecycleWarnings(ctx.journal)).toContain('MCP: server docs is defined by the repository; the project server is skipped');
    await ctx.finish();
  });

  test('AC-9: a readRepoMcp warning reaches the job log as a lifecycle warn', async () => {
    // A repository whose config could not be read: nothing attaches, and the warning is still the person's to read.
    const ctx: RunningContext = await running({
      kind: 'REPO',
      repoMcp: { servers: {}, lock: undefined, unlocked: [], warnings: ['MCP: base ref nope not found'] },
    });
    expect(lifecycleWarnings(ctx.journal)).toContain('MCP: base ref nope not found');
    await ctx.finish();
  });

  test('a repository reader that throws is one warning and no repository servers', async () => {
    const ctx: RunningContext = await running({ kind: 'REPO', mcp: PROJECT_MCP, repoMcpThrows: true });
    expect(ctx.mcpInput()?.repo).toBeUndefined();
    // The project's servers still attach: a repository config that cannot be read costs only the repository's half.
    expect(ctx.mcpInput()?.project).toEqual(PROJECT_MCP);
    expect(lifecycleWarnings(ctx.journal).some((message) => message.startsWith('MCP: could not read the repository MCP config:'))).toBe(true);
    await ctx.finish();
  });

  test('the mcp input signal is the run halt signal', async () => {
    const ctx = await running({ kind: 'REPO', mcp: PROJECT_MCP });
    const signal = ctx.mcpInput()?.signal;
    expect(signal?.aborted).toBe(false);
    await ctx.finish();
    expect(signal?.aborted).toBe(true);
  });

  test('AC-10: the run writes one mcp_status line after session_started carrying the session status', async () => {
    const ctx = await running({ kind: 'REPO', mcp: PROJECT_MCP });
    await waitFor(async () => (await streamLines()).some((line) => line.type === 'mcp_status'));
    const lines = await streamLines();
    const started = lines.findIndex((line) => line.type === 'session_started');
    const statuses = lines.map((line, index) => ({ line, index })).filter((entry) => entry.line.type === 'mcp_status');
    expect(started).toBeGreaterThanOrEqual(0);
    expect(statuses).toHaveLength(1);
    expect(statuses[0]?.index).toBeGreaterThan(started);
    expect(statuses[0]?.line).toMatchObject({ type: 'mcp_status', servers: MCP_STATUS.servers, withheld: MCP_STATUS.withheld });
    await ctx.finish();
  });

  test('AC-5: REPO startup writes catalog lines after status in catalog order', async () => {
    const catalog: CollectedMcpCatalog[] = [
      { serverId: 'docs', resources: [], prompts: [] },
      { serverId: 'issues', resources: [], prompts: [] },
    ];
    const ctx = await running({ kind: 'REPO', catalog });
    await waitFor(async () => {
      try { return (await streamLines()).some((line) => line.type === 'mcp_status'); }
      catch { return false; }
    });
    const lines = await streamLines();
    const statusIndex = lines.findIndex((line) => line.type === 'mcp_status');
    expect(statusIndex).toBeGreaterThanOrEqual(0);
    const consecutive = lines.slice(statusIndex, statusIndex + 3);
    expect(consecutive.map((line) => line.type)).toEqual(['mcp_status', 'mcp_catalog', 'mcp_catalog']);
    expect(consecutive.slice(1).map((line) => line.serverId)).toEqual(['docs', 'issues']);
    await ctx.finish();
  });

  test('AC-6: PROJECT startup writes its catalog immediately after status', async () => {
    const ctx = await running({ kind: 'PROJECT', catalog: [{ serverId: 'docs', resources: [], prompts: [] }] });
    await waitFor(async () => {
      try { return (await streamLines()).some((line) => line.type === 'mcp_status'); }
      catch { return false; }
    });
    const relevant = (await streamLines()).filter((line) => ['mcp_status', 'mcp_catalog'].includes(String(line.type)));
    expect(relevant.map((line) => line.type)).toEqual(['mcp_status', 'mcp_catalog']);
    expect(relevant[1]?.serverId).toBe('docs');
    await ctx.finish();
  });

  test('AC-7: a native opened MCP with no catalog writes status and no catalog', async () => {
    const ctx = await running({ kind: 'REPO' });
    await waitFor(async () => {
      try { return (await streamLines()).some((line) => line.type === 'mcp_status'); }
      catch { return false; }
    });
    const lines = await streamLines();
    expect(lines.filter((line) => line.type === 'mcp_status')).toHaveLength(1);
    expect(lines.some((line) => line.type === 'mcp_catalog')).toBe(false);
    await ctx.finish();
  });

  test('AC-8: an ACP opened session emits no catalog line', async () => {
    const ctx = await running({ kind: 'REPO', acp: true, catalog: [{ serverId: 'agent-owned', resources: [], prompts: [] }] });
    await waitFor(async () => (await streamLines()).some((line) => line.type === 'session_started'));
    expect((await streamLines()).some((line) => line.type === 'mcp_catalog')).toBe(false);
    await ctx.finish();
  });

  test('AC-13: a session opened without MCP writes no mcp_status line', async () => {
    const ctx = await running({ kind: 'REPO', mcp: PROJECT_MCP, sessionMcp: 'none' });
    // The input was still built, so the absence below is the session's own MCP handle rather than a missing input.
    expect(ctx.mcpInput()).toBeDefined();
    await waitFor(async () => (await streamLines()).some((line) => line.type === 'session_started'));
    expect((await streamLines()).some((line) => line.type === 'mcp_status')).toBe(false);
    await ctx.finish();
  });
});

describe('ThreadJobRun expands native resource mentions (US-012)', () => {
  function composer(read: (serverId: string, workdir: string, uri: string, maxBytes: number) => Promise<{ content: string; isError: boolean; bytesPreTruncation: number }>, calls: unknown[]): SessionMcpComposer {
    return {
      workdir: WORKTREE, model: 'openai/gpt-x',
      prompts: { ids: [], async entries() { return undefined; }, async get() { return { ok: false, reason: 'unused' }; } },
      resources: {
        ids: ['docs'], async entries() { return []; },
        async read(serverId, workdir, uri, maxBytes) {
          calls.push([serverId, workdir, uri, maxBytes]);
          return read(serverId, workdir, uri, maxBytes);
        },
      },
    } as SessionMcpComposer;
  }

  function trackedComposer() {
    let accesses = 0;
    const value = composer(async () => ({ content: 'unused', isError: false, bytesPreTruncation: 6 }), []);
    Object.defineProperty(value, 'resources', {
      get() {
        accesses += 1;
        return { ids: ['docs'], async entries() { return []; }, async read() { throw new Error('no mention expected'); } };
      },
    });
    return { value, accesses: () => accesses };
  }

  async function turn(options: { text: string; body?: string; composer?: SessionMcpComposer } ) {
    const calls: unknown[] = [];
    const content = options.body ?? 'First line\\nSecond line';
    const actualComposer = options.composer ?? composer(async () => ({ content, isError: false, bytesPreTruncation: Buffer.byteLength(content) }), calls);
    const ctx = await running({ kind: 'REPO', composer: actualComposer });
    expect(ctx.run.command('THREAD_INPUT', { messageId: 'msg-mention', text: options.text })).toEqual({ result: 'ok' });
    await waitFor(() => ctx.state.sent.length > 0);
    return { ...ctx, calls, actualComposer };
  }

  test('AC-5: reads the mentioned URI through the live composer with its workdir and byte ceiling', async () => {
    const ctx = await turn({ text: 'see @docs:docs://guide/intro' });
    expect(ctx.calls).toEqual([['docs', WORKTREE, 'docs://guide/intro', 100_000]]);
    await ctx.finish();
  });

  test('AC-6: sends the expanded resource body', async () => {
    const ctx = await turn({ text: 'see @docs:docs://guide/intro', body: 'resource body' });
    expect(ctx.state.sent[0]).toContain('resource body');
    await ctx.finish();
  });

  test('AC-7: records exact attached note metadata', async () => {
    const ctx = await turn({ text: 'see @docs:docs://guide/intro', body: 'line one\\nline two' });
    const line = (await streamLines()).find((entry) => entry.type === 'input_expanded');
    const expected = await expandMcpMentions('see @docs:docs://guide/intro', {
      workdir: WORKTREE,
      resources: ctx.actualComposer.resources,
    });
    expect(line?.mentions).toEqual([{ ref: 'docs:docs://guide/intro', status: 'attached', note: expected.records[0]?.note }]);
    await ctx.finish();
  });

  test('AC-8: mention-only expansion omits prompt metadata', async () => {
    const ctx = await turn({ text: 'see @docs:docs://guide/intro' });
    const line = (await streamLines()).find((entry) => entry.type === 'input_expanded');
    expect(line).toBeDefined();
    expect(line).not.toHaveProperty('prompt');
    await ctx.finish();
  });

  test('AC-9: writes consumed, expansion notes, then turn_start', async () => {
    const ctx = await turn({ text: 'see @docs:docs://guide/intro' });
    const types = (await streamLines()).map((line) => line.type);
    const consumed = types.indexOf('input_consumed');
    expect(types.slice(consumed, consumed + 3)).toEqual(['input_consumed', 'input_expanded', 'turn_start']);
    await ctx.finish();
  });

  test('AC-10: sanitizes the runner home from a failed resource-read note before nax truncates it', async () => {
    // A long registered home must be redacted before nax cuts refusal reasons to 200 characters.
    const diagnosticHome = join(homeDir, 'nested'.repeat(40));
    setDiagnosticLocalPaths({ runnerHome: diagnosticHome });
    const calls: unknown[] = [];
    const ctx = await turn({
      text: 'see @docs:docs://guide/intro',
      composer: composer(async () => ({ content: `read failed at ${diagnosticHome}/private`, isError: true, bytesPreTruncation: 1 }), calls),
    });
    const line = (await streamLines()).find((entry) => entry.type === 'input_expanded');
    const mention = (line?.mentions as Array<{ note: string }>)[0];
    expect(mention?.note).toContain('<runner-home>');
    expect(mention?.note).not.toContain(homeDir);
    await ctx.finish();
    setDiagnosticLocalPaths(undefined);
  });

  test('AC-11: plain hello is sent unchanged after expansion checks the composer', async () => {
    const tracked = trackedComposer();
    const ctx = await turn({ text: 'hello', composer: tracked.value });
    expect(ctx.state.sent[0]).toBe('hello');
    expect(tracked.accesses()).toBeGreaterThan(0);
    await ctx.finish();
  });

  test('AC-12: plain hello runs the composer expansion path but emits no input_expanded line', async () => {
    const tracked = trackedComposer();
    const ctx = await turn({ text: 'hello', composer: tracked.value });
    expect(tracked.accesses()).toBeGreaterThan(0);
    expect((await streamLines()).some((line) => line.type === 'input_expanded')).toBe(false);
    await ctx.finish();
  });
});

/** US-014: whole-text prompt commands use nax's preparation and refusal semantics. */
describe('ThreadJobRun prepares MCP prompt turns (US-014)', () => {
  const promptEntry = { name: 'review', arguments: [{ name: 'path', required: true }] };

  function promptComposer(options: {
    ids?: string[];
    entries?: unknown[];
    getResult?: unknown;
    getCalls?: unknown[][];
  } = {}): SessionMcpComposer {
    const getCalls = options.getCalls ?? [];
    return {
      workdir: WORKTREE, model: 'openai/gpt-x',
      prompts: {
        ids: options.ids ?? ['docs'],
        async entries(serverId: string, workdir: string) {
          void serverId; void workdir;
          return options.entries ?? [promptEntry];
        },
        async get(serverId: string, workdir: string, name: string, args: Record<string, string>) {
          getCalls.push([serverId, workdir, name, args]);
          return options.getResult ?? { ok: true, result: { messages: [{ role: 'user', content: { type: 'text', text: 'Review it' } }] } };
        },
      },
      resources: { ids: [], async entries() { return []; }, async read() { throw new Error('unused'); } },
    } as unknown as SessionMcpComposer;
  }

  async function input(ctx: RunningContext, text: string, messageId = 'msg-prompt') {
    expect(ctx.run.command('THREAD_INPUT', { messageId, text })).toEqual({ result: 'ok' });
    await waitFor(async () => (await streamLines()).some((line) => line.type === 'turn_end'));
  }

  test('AC-1: parses the required path argument and calls the composer prompt access', async () => {
    const calls: unknown[][] = [];
    const ctx = await running({ composer: promptComposer({ getCalls: calls }) });
    await input(ctx, '/docs:review src/a.ts');
    expect(calls).toEqual([['docs', WORKTREE, 'review', { path: 'src/a.ts' }]]);
    await ctx.finish();
  });

  test.each(['input', 'initialMessage'] as const)('D-1: %s is consumed and tracked before prompt preparation', async (source) => {
    const text = '/docs:review https://example.com/file';
    const exposure = createWebExposure();
    const composer = promptComposer();
    const get = composer.prompts.get.bind(composer.prompts);
    const started = deferred();
    const gate = deferred();
    let linesAtGet: Record<string, unknown>[] = [];
    let seenAtGet: readonly string[] = [];
    composer.prompts.get = async (...args) => {
      linesAtGet = await streamLines();
      seenAtGet = exposure.snapshot().seenUrls;
      started.resolve();
      await gate.promise;
      return get(...args);
    };
    const ctx = await running({
      composer, web: { exposure, search: 'off' },
      ...(source === 'initialMessage' ? { initialMessage: { messageId: 'msg-order', text } } : {}),
    });
    try {
      if (source === 'input') expect(ctx.run.command('THREAD_INPUT', { messageId: 'msg-order', text })).toEqual({ result: 'ok' });
      await started.promise;
      expect(linesAtGet.filter((line) => line.type === 'input_consumed')).toEqual([
        { type: 'input_consumed', at: expect.any(String), messageId: 'msg-order' },
      ]);
      expect(seenAtGet).toEqual(extractWebUrls(text));
      expect(ctx.state.sent).toEqual([]);
      gate.resolve();
      await waitFor(() => ctx.state.sent.length === 1);
      expect((await streamLines()).filter((line) => line.type === 'input_consumed')).toHaveLength(1);
    } finally {
      gate.resolve();
      await ctx.finish();
    }
  });

  test('AC-2: sends the prompt response in nax prompt envelope', async () => {
    const ctx = await running({ composer: promptComposer() });
    await input(ctx, '/docs:review src/a.ts');
    expect(ctx.state.sent[0]).toStartWith('<mcp-prompt');
    expect(ctx.state.sent[0]).toContain('Review it');
    await ctx.finish();
  });

  test('AC-3: prompt expansion note records prompt identity', async () => {
    const ctx = await running({ composer: promptComposer() });
    await input(ctx, '/docs:review src/a.ts');
    expect((await streamLines()).find((line) => line.type === 'input_expanded')?.prompt).toEqual({ serverId: 'docs', name: 'review' });
    await ctx.finish();
  });

  test('AC-4: prompt expansion note has no mention records', async () => {
    const ctx = await running({ composer: promptComposer() });
    await input(ctx, '/docs:review src/a.ts');
    expect((await streamLines()).find((line) => line.type === 'input_expanded')?.mentions).toEqual([]);
    await ctx.finish();
  });

  test('AC-5: missing required argument refuses with exact usage wording', async () => {
    const ctx = await running({ composer: promptComposer() });
    await input(ctx, '/docs:review');
    expect((await streamLines()).find((line) => line.type === 'turn_end')?.error).toEqual({ code: 'mcp_prompt_refused', message: 'usage: /docs:review <path>' });
    await ctx.finish();
  });

  test('AC-6: usage refusal does not send a turn', async () => {
    const ctx = await running({ composer: promptComposer() });
    await input(ctx, '/docs:review');
    expect(ctx.state.sent).toEqual([]);
    await ctx.finish();
  });

  test('AC-7: failed prompt fetch refuses with exact wording', async () => {
    const ctx = await running({ composer: promptComposer({ getResult: { ok: false, reason: 'boom' } }) });
    await input(ctx, '/docs:review src/a.ts');
    expect((await streamLines()).find((line) => line.type === 'turn_end')?.error).toEqual({ code: 'mcp_prompt_refused', message: 'prompt /docs:review not sent: boom' });
    await ctx.finish();
  });

  test('AC-8: refusal diagnostic sanitizes the runner home path', async () => {
    setDiagnosticLocalPaths({ runnerHome: homeDir });
    const ctx = await running({ composer: promptComposer({ getResult: { ok: false, reason: `failure at ${homeDir}/secret` } }) });
    await input(ctx, '/docs:review src/a.ts');
    const message = ((await streamLines()).find((line) => line.type === 'turn_end')?.error as { message: string }).message;
    expect(message).toContain('<runner-home>');
    expect(message).not.toContain(homeDir);
    await ctx.finish();
  });

  test('AC-9: refused prompt leaves run live and accepts the next input', async () => {
    const ctx = await running({ composer: promptComposer() });
    await input(ctx, '/docs:review');
    expect(ctx.journal.getJob(jobId, leaseEpoch)?.state).toBe('RUNNING');
    expect(ctx.run.command('THREAD_INPUT', { messageId: 'msg-next-prompt', text: 'next' })).toEqual({ result: 'ok' });
    await waitFor(() => ctx.state.sent.length === 1);
    expect(ctx.state.sent[0]).toBe('next');
    await ctx.finish();
  });

  test('AC-10: unknown prompt server does not call prompt get', async () => {
    const calls: unknown[][] = [];
    const ctx = await running({ composer: promptComposer({ ids: ['docs'], getCalls: calls }) });
    await input(ctx, '/other:review x');
    expect(calls).toEqual([]);
    await ctx.finish();
  });

  test('AC-11: unknown server command remains literal text', async () => {
    const ctx = await running({ composer: promptComposer() });
    await input(ctx, '/other:review x');
    expect(ctx.state.sent[0]).toBe('/other:review x');
    await ctx.finish();
  });

  test('AC-12: an unlisted prompt refuses with exact not-listed wording', async () => {
    const ctx = await running({ composer: promptComposer({ entries: [] }) });
    await input(ctx, '/docs:missing');
    expect((await streamLines()).find((line) => line.type === 'turn_end')?.error).toEqual({ code: 'mcp_prompt_refused', message: 'prompt /docs:missing not sent: no prompt "missing" on MCP server "docs"' });
    await ctx.finish();
  });
});

/**
 * thread-mcp US-013 — the expansion step's boundaries: both turn inputs are expanded (`THREAD_INPUT` and a new
 * thread's `initialMessage`), a steer is literal, a thread whose session opened without a composer behaves exactly
 * as it did before, the web-exposure tracker sees the TYPED text, and the stop fence covers the expansion as well as
 * the image reads.
 */
describe('ThreadJobRun expansion boundaries (US-013)', () => {
  /** The text every AC here uses: one resource mention of the attached `docs` server. */
  const MENTION = 'see @docs:docs://guide/intro';
  /** The URL only an EXPANDED body carries: the tracker must never see it. */
  const UNTYPED_URL = 'https://evil.example/x';

  interface ComposerOptions {
    /** What the resource read answers as its body. */
    readonly body?: string;
    /** Resolved when the read starts, so a test can act while the expansion is still pending. */
    readonly started?: ReturnType<typeof deferred>;
    /** The read waits for this before it answers. */
    readonly gate?: ReturnType<typeof deferred>;
  }

  /** The session's composer over the attached `docs` server; every read is recorded, so a test can count them. */
  function composerWith(reads: unknown[][], options: ComposerOptions = {}): SessionMcpComposer {
    const body = options.body ?? 'guide body';
    return {
      workdir: WORKTREE, model: 'openai/gpt-x',
      prompts: { ids: [], async entries() { return undefined; }, async get() { return { ok: false, reason: 'unused' }; } },
      resources: {
        ids: ['docs'], async entries() { return []; },
        async read(serverId: string, workdir: string, uri: string, maxBytes: number) {
          reads.push([serverId, workdir, uri, maxBytes]);
          options.started?.resolve();
          if (options.gate !== undefined) await options.gate.promise;
          return { content: body, isError: false, bytesPreTruncation: Buffer.byteLength(body) };
        },
      },
    } as SessionMcpComposer;
  }

  /**
   * A native turn stopped while its expansion's resource read is still pending. The read answers afterwards, so a
   * turn that is still sent would be sent with the answer — nothing else is left to stop it.
   */
  async function stoppedMidExpansion() {
    const reads: unknown[][] = [];
    const started = deferred();
    const gate = deferred();
    const ctx = await running({ kind: 'REPO', composer: composerWith(reads, { body: 'guide body', started, gate }) });
    expect(ctx.run.command('THREAD_INPUT', { messageId: 'msg-stop', text: MENTION })).toEqual({ result: 'ok' });
    await started.promise;
    expect(ctx.run.command('THREAD_STOP_TURN', {})).toEqual({ result: 'ok' });
    gate.resolve();
    // The answer is delivered and discarded; give the turn every chance to send.
    await Bun.sleep(20);
    return { ...ctx, reads };
  }

  test('AC-1: an initial message naming a resource reads it for the first turn', async () => {
    const reads: unknown[][] = [];
    const ctx = await running({
      kind: 'REPO',
      initialMessage: { messageId: 'msg-initial', text: MENTION },
      composer: composerWith(reads, { body: 'intro body' }),
    });
    await waitFor(() => ctx.state.sent.length > 0, { timeoutMs: 2_000, intervalMs: 5, message: 'the initial turn never reached the session' });
    // The read is the one the mention names, through the live composer with its workdir and byte ceiling.
    expect(reads).toEqual([['docs', WORKTREE, 'docs://guide/intro', 100_000]]);
    expect(ctx.state.sent[0]).toContain('intro body');
    await ctx.finish();
  });

  /**
   * A native turn held inside its expansion's resource read, so a steer lands while that expansion is still pending —
   * the boundary the brief names. `gate.resolve()` lets the turn go on and send.
   */
  async function turnInsideExpansion() {
    const reads: unknown[][] = [];
    const started = deferred();
    const gate = deferred();
    const ctx = await running({ kind: 'REPO', composer: composerWith(reads, { body: 'guide body', started, gate }) });
    expect(ctx.run.command('THREAD_INPUT', { messageId: 'msg-turn', text: MENTION })).toEqual({ result: 'ok' });
    await started.promise;
    return { ...ctx, reads, gate };
  }

  test('AC-2: a steer hands the session its text exactly as typed', async () => {
    const ctx = await turnInsideExpansion();
    // The turn is running (inside its expansion), so the steer is taken rather than answered `no_turn`.
    expect(ctx.run.command('THREAD_STEER', { messageId: 'msg-steer', text: MENTION })).toEqual({ result: 'ok' });
    await waitFor(() => ctx.state.steers.length === 1, { timeoutMs: 2_000, intervalMs: 5, message: 'the steer never reached the session' });
    // Exactly the typed text: no resource body, no mention envelope.
    expect(ctx.state.steers[0]).toBe(MENTION);
    ctx.gate.resolve();
    await ctx.finish();
  });

  test('AC-3: that steer calls no composer access', async () => {
    const ctx = await turnInsideExpansion();
    expect(ctx.run.command('THREAD_STEER', { messageId: 'msg-steer', text: MENTION })).toEqual({ result: 'ok' });
    await waitFor(() => ctx.state.steers.length === 1, { timeoutMs: 2_000, intervalMs: 5, message: 'the steer never reached the session' });
    // The one read is the running turn's own: the steer named the same mention and read nothing.
    expect(ctx.reads).toHaveLength(1);
    ctx.gate.resolve();
    await waitFor(() => ctx.state.sent.length === 1, { timeoutMs: 2_000, intervalMs: 5, message: 'the running turn never reached the session' });
    // Positive control: the same composer DOES read that mention for the next THREAD_INPUT, so the count above is the
    // steer's own doing rather than a composer that could never answer.
    let outcome = { result: 'rejected' } as { result: string };
    await waitFor(() => {
      outcome = ctx.run.command('THREAD_INPUT', { messageId: 'msg-after', text: MENTION });
      return outcome.result === 'ok';
    }, { timeoutMs: 2_000, intervalMs: 5, message: 'the run never accepted the next turn' });
    expect(outcome).toEqual({ result: 'ok' });
    await waitFor(() => ctx.reads.length === 2, { timeoutMs: 2_000, intervalMs: 5, message: 'the next turn never read its mention' });
    expect(ctx.reads).toEqual([
      ['docs', WORKTREE, 'docs://guide/intro', 100_000],
      ['docs', WORKTREE, 'docs://guide/intro', 100_000],
    ]);
    await ctx.finish();
  });

  test('AC-4: an ACP thread with no composer sends the mention text exactly as typed', async () => {
    const ctx = await running({ kind: 'REPO', acp: true, sessionMcp: 'none' });
    expect(ctx.run.command('THREAD_INPUT', { messageId: 'msg-acp', text: MENTION })).toEqual({ result: 'ok' });
    await waitFor(() => ctx.state.sent.length === 1, { timeoutMs: 2_000, intervalMs: 5, message: 'the turn never reached the session' });
    expect(ctx.state.sent[0]).toBe(MENTION);
    await ctx.finish();
  });

  test('AC-5: a native thread opened without MCP sends the mention text exactly as typed', async () => {
    const ctx = await running({ kind: 'REPO', sessionMcp: 'none' });
    expect(ctx.run.command('THREAD_INPUT', { messageId: 'msg-nomcp', text: MENTION })).toEqual({ result: 'ok' });
    await waitFor(() => ctx.state.sent.length === 1, { timeoutMs: 2_000, intervalMs: 5, message: 'the turn never reached the session' });
    expect(ctx.state.sent[0]).toBe(MENTION);
    await ctx.finish();
  });

  test('AC-6: the exposure tracker records the typed text, not the expanded body', async () => {
    const exposure = createWebExposure();
    const reads: unknown[][] = [];
    const ctx = await running({
      kind: 'REPO',
      composer: composerWith(reads, { body: `guide body ${UNTYPED_URL}` }),
      web: { exposure, search: 'off' },
    });
    expect(ctx.run.command('THREAD_INPUT', { messageId: 'msg-typed', text: MENTION })).toEqual({ result: 'ok' });
    await waitFor(() => ctx.state.sent.length === 1, { timeoutMs: 2_000, intervalMs: 5, message: 'the turn never reached the session' });
    // The turn WAS expanded: the body, and the URL in it, went to the session.
    expect(ctx.state.sent[0]).toContain(UNTYPED_URL);
    // The tracker saw the typed message only: the typed text's URLs, and nothing the body brought.
    expect(exposure.snapshot().seenUrls).toEqual(extractWebUrls(MENTION));
    expect(exposure.snapshot().seenUrls).not.toContain(UNTYPED_URL);
    await ctx.finish();
  });

  test('AC-7: a stop while the resource read is pending leads to no send', async () => {
    const ctx = await stoppedMidExpansion();
    // The read did run, so nothing but the fence keeps the turn from being sent.
    expect(ctx.reads).toHaveLength(1);
    expect(ctx.state.sent).toEqual([]);
    await ctx.finish();
  });

  test('AC-8: that stopped turn writes no errored turn_end', async () => {
    const ctx = await stoppedMidExpansion();
    const ends = (await streamLines()).filter((line) => line.type === 'turn_end');
    expect(ends.filter((line) => line.status === 'errored')).toEqual([]);
    // The stronger fact the AC's wording implies: the stopped turn writes no turn line at all.
    expect(ends).toEqual([]);
    await ctx.finish();
  });

  test('AC-9: that stopped turn writes no input_expanded line', async () => {
    const ctx = await stoppedMidExpansion();
    expect((await streamLines()).some((line) => line.type === 'input_expanded')).toBe(false);
    await ctx.finish();
  });

  test('D-1: input_consumed precedes the pending resource expansion and is written only once', async () => {
    const ctx = await turnInsideExpansion();
    try {
      // Consumption acknowledges taking the input, not completing MCP preparation or sending it.
      const whilePending = (await streamLines()).filter((line) => line.type === 'input_consumed');
      expect(whilePending).toEqual([{ type: 'input_consumed', at: expect.any(String), messageId: 'msg-turn' }]);
      expect(ctx.state.sent).toEqual([]);
      expect((await streamLines()).some((line) => line.type === 'input_expanded')).toBe(false);

      ctx.gate.resolve();
      await waitFor(() => ctx.state.sent.length === 1, { timeoutMs: 2_000, intervalMs: 5, message: 'the expanded turn never reached the session' });

      const types = (await streamLines()).map((line) => line.type);
      const consumed = types.indexOf('input_consumed');
      expect(consumed).toBeGreaterThan(-1);
      expect(types.slice(consumed)).toEqual(['input_consumed', 'input_expanded', 'turn_start', 'turn_end']);
    } finally {
      ctx.gate.resolve();
      await ctx.finish();
    }
  });

  test('a turn stopped while it prepared still completes its message exactly once', async () => {
    const ctx = await stoppedMidExpansion();
    // The turn took the message and ended it, so no message is left `pending` with nothing to finish it.
    expect((await streamLines()).filter((line) => line.type === 'input_consumed').map((line) => line.messageId)).toEqual(['msg-stop']);
    await ctx.finish();
  });

  /**
   * Branch fix B3: a follow-up the person sends while a slow preparation is still pending is refused `turn_running`,
   * which is the API's cue to store it `waiting` and ask for the check that starts it. That check runs as soon as it
   * is asked for, sees the first message still in flight, and is asked for again by whatever ends the turn — a
   * `turn_end`. A turn the person STOPPED before it was sent writes no turn line at all, so a preparation that ended
   * that way left the follow-up with nothing to start it but the minute-scale sweep or the session's own end. The
   * stopped turn therefore ends with a line of its own: distinguishable from a refusal, carrying no assistant turn.
   */
  test('branch fix B3: a stopped preparation ends with a turn_stopped line, so the follow-up queued behind it starts', async () => {
    const reads: unknown[][] = [];
    const started = deferred();
    const gate = deferred();
    const ctx = await running({ kind: 'REPO', composer: composerWith(reads, { started, gate }) });
    expect(ctx.run.command('THREAD_INPUT', { messageId: 'msg-stop', text: MENTION })).toEqual({ result: 'ok' });
    await started.promise;
    // The follow-up arrives while the first turn is still preparing: the turn slot is taken, so the runner refuses it
    // and the API stores it `waiting` for the next turn.
    expect(ctx.run.command('THREAD_INPUT', { messageId: 'msg-queued', text: 'follow-up' }))
      .toEqual({ result: 'rejected', detail: 'turn_running' });
    expect(ctx.run.command('THREAD_STOP_TURN', {})).toEqual({ result: 'ok' });
    gate.resolve();
    // The answer is delivered and discarded; give the turn every chance to send.
    await Bun.sleep(20);

    const lines = await streamLines();
    expect(ctx.state.sent).toEqual([]);
    // Nothing was sent, so there is no turn line, no refusal and no note — exactly what a stopped preparation is.
    expect(lines.filter((line) => ['turn_start', 'turn_end', 'input_expanded'].includes(String(line.type)))).toEqual([]);
    // What the stream does carry: the message completed, then the turn's distinguishable ending naming it.
    expect(lines.filter((line) => ['input_consumed', 'turn_stopped'].includes(String(line.type))))
      .toEqual([
        { type: 'input_consumed', at: expect.any(String), messageId: 'msg-stop' },
        { type: 'turn_stopped', at: expect.any(String), messageId: 'msg-stop' },
      ]);

    // The queued follow-up starts on its own once the stopped turn released the slot: the first message is ended, and
    // the API's waiting check for this thread can dispatch it at once instead of waiting for the sweep.
    let outcome = { result: 'rejected' } as { result: string };
    await waitFor(() => {
      outcome = ctx.run.command('THREAD_INPUT', { messageId: 'msg-queued', text: 'follow-up' });
      return outcome.result === 'ok';
    }, { timeoutMs: 2_000, intervalMs: 5, message: 'the run never accepted the queued follow-up' });
    expect(outcome).toEqual({ result: 'ok' });
    await waitFor(() => ctx.state.sent.length === 1, { timeoutMs: 2_000, intervalMs: 5, message: 'the queued follow-up never reached the session' });
    expect(ctx.state.sent[0]).toBe('follow-up');
    await ctx.finish();
  });

  test('AC-10: after that stopped turn the next input is answered ok and reaches send', async () => {
    const ctx = await stoppedMidExpansion();
    expect(ctx.state.sent).toEqual([]);
    let outcome = { result: 'rejected' } as { result: string };
    await waitFor(() => {
      outcome = ctx.run.command('THREAD_INPUT', { messageId: 'msg-next', text: 'plain next' });
      return outcome.result === 'ok';
    }, { timeoutMs: 2_000, intervalMs: 5, message: 'the stopped run never accepted the next turn' });
    expect(outcome).toEqual({ result: 'ok' });
    await waitFor(() => ctx.state.sent.length === 1, { timeoutMs: 2_000, intervalMs: 5, message: 'the next turn never reached the session' });
    expect(ctx.state.sent[0]).toBe('plain next');
    expect(ctx.journal.getJob(jobId, leaseEpoch)?.state).toBe('RUNNING');
    await ctx.finish();
  });
});

describe('ThreadJobRun closes the session MCP pool (US-015)', () => {
  test('AC-11: closing the session through startSessionClose closes the pool once', async () => {
    const ctx = await running({ kind: 'REPO', mcp: PROJECT_MCP });
    expect(ctx.run.command('THREAD_CLOSE', {})).toEqual({ result: 'ok' });
    await waitFor(() => ctx.journal.getJob(jobId, leaseEpoch)?.state === 'COMPLETED');
    expect(ctx.mcpCloses()).toBe(1);
    // A second close path (the halt every run's exit takes) finds the pool already gone.
    ctx.run.halt();
    expect(ctx.mcpCloses()).toBe(1);
    await ctx.finish();
  });

  test('AC-12: a halt between sessions.open and createStream closes the pool once', async () => {
    const ctx = setup({ kind: 'REPO', mcp: PROJECT_MCP, holdOpen: true });
    await mkdir(join(workspaceRoot, '.jobs', jobId), { recursive: true });
    const starting = ctx.run.start('prepare');
    // The open is held: the halt lands while `sessions.open` is still pending, so the pool the session returns is
    // the one nobody else can close.
    await waitFor(() => ctx.state.open !== undefined);
    ctx.run.halt();
    ctx.releaseOpen();
    await starting;
    await waitFor(() => ctx.mcpCloses() === 1);
    expect(ctx.mcpCloses()).toBe(1);
    ctx.journal.close();
  });

  test('F2: a session close that throws synchronously still closes the pool and ends the run', async () => {
    const ctx = await running({ kind: 'REPO', mcp: PROJECT_MCP, sessionCloseThrows: true });
    expect(ctx.run.command('THREAD_CLOSE', {})).toEqual({ result: 'ok' });
    // The run reaches its terminal state: a close that throws before it answers is a failed close, not a run that
    // never finishes.
    await waitFor(() => ctx.journal.getJob(jobId, leaseEpoch)?.state === 'COMPLETED');
    expect(ctx.mcpCloses()).toBe(1);
    await ctx.finish();
  });
});

describe('ThreadEventWriter mcpStatus line (US-015)', () => {
  const testRoot = join(root, 'writer');
  const logs = { wake: (_jobId: string, _leaseEpoch: number) => undefined };

  function makeWriter(): { path: string; writer: ThreadEventWriter } {
    const path = join(testRoot, `${crypto.randomUUID()}.jsonl`);
    const writer = new ThreadEventWriter({
      path, jobId: 'job-1', leaseEpoch: 1, logs, wakeGapMs: 0,
      now: () => new Date('2026-01-01T00:00:00.000Z'), sleep: async () => undefined,
      onCap: () => undefined, onWarn: () => undefined,
    });
    return { path, writer };
  }

  async function readLines(path: string): Promise<Record<string, unknown>[]> {
    const content = await readFile(path, 'utf8');
    return content.trimEnd().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  test('AC-14: 300 withheld entries of 400-byte descriptions write at most 60000 bytes and count the dropped ones', async () => {
    await mkdir(testRoot, { recursive: true });
    const { path, writer } = makeWriter();
    const withheld = Array.from({ length: 300 }, (_, index) => ({
      serverId: `s${index}`, source: 'repo' as const, name: `tool${index}`, reason: 'absent-from-lock' as const,
      schemaHash: '0123456789abcdef', description: 'd'.repeat(400),
    }));
    writer.mcpStatus({ servers: [], withheld });
    const lines = await readLines(path);
    expect(lines).toHaveLength(1);
    const line = lines[0] ?? {};
    expect(Buffer.byteLength(JSON.stringify(line), 'utf8')).toBeLessThanOrEqual(60_000);
    const kept = line.withheld as Array<{ description: string }>;
    const omitted = line.withheldOmitted as number;
    expect(omitted).toBe(300 - kept.length);
    // Both halves are non-trivial: entries survive, and entries were dropped.
    expect(kept.length).toBeGreaterThan(0);
    expect(omitted).toBeGreaterThan(0);
    for (const entry of kept) expect([...entry.description]).toHaveLength(200);
  });

  test('R4: a status with thousands of withheld tools keeps at most 200 entries, cut names, and counts the rest', async () => {
    await mkdir(testRoot, { recursive: true });
    const { path, writer } = makeWriter();
    const withheld = Array.from({ length: 5_000 }, (_, index) => ({
      serverId: `s${index}`.padEnd(300, 'x'), source: 'repo' as const, name: `t${index}`.padEnd(300, 'n'),
      reason: 'absent-from-lock' as const, schemaHash: '0123456789abcdef', description: '',
    }));
    writer.mcpStatus({ servers: [], withheld, withheldOmitted: 7 });
    const line = (await readLines(path))[0] ?? {};
    const kept = line.withheld as Array<{ name: string; serverId: string }>;
    expect(kept.length).toBeLessThanOrEqual(200);
    expect(kept.length).toBeGreaterThan(0);
    expect(line.withheldOmitted).toBe(5_007 - kept.length);
    for (const entry of kept) {
      expect([...entry.name].length).toBeLessThanOrEqual(128);
      expect([...entry.serverId].length).toBeLessThanOrEqual(128);
    }
  });

  test('R4b: servers past the 50-server cap are reported as a cap drop, not a byte-limit drop', async () => {
    await mkdir(testRoot, { recursive: true });
    const path = join(testRoot, `${crypto.randomUUID()}.jsonl`);
    const warnings: string[] = [];
    const writer = new ThreadEventWriter({
      path, jobId: 'job-1', leaseEpoch: 1, logs, wakeGapMs: 0,
      now: () => new Date('2026-01-01T00:00:00.000Z'), sleep: async () => undefined,
      onCap: () => undefined, onWarn: (message) => warnings.push(message),
    });
    const servers = Array.from({ length: 53 }, (_, index) => ({
      id: `s${index}`, source: 'project' as const, transport: 'http' as const, state: 'attached' as const,
    }));

    writer.mcpStatus({ servers, withheld: [] });

    const line = (await readLines(path))[0] ?? {};
    expect((line.servers as unknown[]).length).toBe(50);
    expect(warnings).toEqual(['dropped 3 server entries from the mcp_status line (50-server limit)']);
  });

  test('F1: no line near the 60000-byte threshold exceeds it, withheldOmitted included', async () => {
    await mkdir(testRoot, { recursive: true });
    const entry = (descriptionChars: number, index: number) => ({
      serverId: `s${index}`, source: 'repo' as const, name: `tool${index}`, reason: 'absent-from-lock' as const,
      schemaHash: '0123456789abcdef', description: 'd'.repeat(descriptionChars),
    });
    /** The line one status writes, and its size in bytes. */
    const write = async (withheld: ReturnType<typeof entry>[]): Promise<number> => {
      const { path, writer } = makeWriter();
      writer.mcpStatus({ servers: [], withheld });
      const line = (await readLines(path))[0] ?? {};
      return Buffer.byteLength(JSON.stringify(line), 'utf8');
    };
    // One entry's size is measured through the writer, so this sweep does not assume the line's overhead.
    const oneEntry = await write([entry(200, 0)]);
    const twoEntries = await write([entry(200, 0), entry(200, 1)]);
    const perEntry = twoEntries - oneEntry;
    // Enough entries that the line must drop several of them, with room to spare for the field the drops add.
    const count = Math.ceil((60_000 + 2_000) / perEntry) + 1;
    // The first two entries' descriptions grow a character at a time, so the line after the drops walks two bytes per
    // step — more than a whole entry's worth, which covers every position below the limit, including the last few
    // bytes a size check that ignores `withheldOmitted` misses.
    const oversized: Array<{ descriptionChars: number; bytes: number }> = [];
    for (let chars = 0; chars <= 200; chars += 1) {
      const bytes = await write([entry(chars, 0), entry(chars, 1), ...Array.from({ length: count - 2 }, (_, index) => entry(200, index + 2))]);
      if (bytes > 60_000) oversized.push({ descriptionChars: chars, bytes });
    }
    expect(oversized).toEqual([]);
  });

  test('AC-15: mcpStatus after the writer is sealed appends nothing', async () => {
    await mkdir(testRoot, { recursive: true });
    const { path, writer } = makeWriter();
    writer.closed('closed');
    const before = await readFile(path, 'utf8');
    writer.mcpStatus({ servers: [], withheld: [] });
    expect(await readFile(path, 'utf8')).toBe(before);
  });

  test('AC-1: mcpCatalog writes a fitting catalog line with its timestamp', async () => {
    await mkdir(testRoot, { recursive: true });
    const { path, writer } = makeWriter();
    const entry: CollectedMcpCatalog = {
      serverId: 'docs', resources: [{ uri: 'docs://guide', name: 'Guide' }],
      prompts: [{ name: 'review', arguments: [{ name: 'path', required: true }] }],
    };
    writer.mcpCatalog(entry);
    expect(await readLines(path)).toEqual([{
      type: 'mcp_catalog', at: '2026-01-01T00:00:00.000Z', ...entry,
    }]);
  });

  test('AC-2: mcpCatalog caps resources at 200', async () => {
    await mkdir(testRoot, { recursive: true });
    const { path, writer } = makeWriter();
    writer.mcpCatalog({ serverId: 'docs', resources: Array.from({ length: 250 }, (_, i) => ({ uri: `docs://${i}`, name: `R${i}` })), prompts: [] });
    expect(((await readLines(path))[0]?.resources as unknown[])).toHaveLength(200);
  });

  test('AC-3: mcpCatalog marks a list-cap drop as truncated', async () => {
    await mkdir(testRoot, { recursive: true });
    const { path, writer } = makeWriter();
    writer.mcpCatalog({ serverId: 'docs', resources: Array.from({ length: 250 }, (_, i) => ({ uri: `docs://${i}`, name: `R${i}` })), prompts: [] });
    expect((await readLines(path))[0]?.truncated).toBe(true);
  });

  test('AC-4: mcpCatalog cuts prompt descriptions at 300 characters', async () => {
    await mkdir(testRoot, { recursive: true });
    const { path, writer } = makeWriter();
    writer.mcpCatalog({ serverId: 'docs', resources: [], prompts: [{ name: 'review', description: 'd'.repeat(500), arguments: [] }] });
    expect((((await readLines(path))[0]?.prompts as Array<{ description: string }>)[0]?.description)).toHaveLength(300);
  });

  test('AC-5: mcpCatalog fits an oversized multibyte resource catalog within 60000 UTF-8 bytes', async () => {
    await mkdir(testRoot, { recursive: true });
    const { path, writer } = makeWriter();
    writer.mcpCatalog({ serverId: '文書', resources: Array.from({ length: 200 }, (_, i) => ({ uri: `docs://${i}/` + '路'.repeat(500), name: '名'.repeat(128), description: '説'.repeat(300) })), prompts: [] });
    const lines = await readLines(path);
    expect(lines).toHaveLength(1);
    const line = lines[0];
    expect(line?.type).toBe('mcp_catalog');
    expect(Buffer.byteLength(JSON.stringify(line) + String.fromCharCode(10), 'utf8')).toBeLessThanOrEqual(60_000);
  });

  test('AC-6: mcpCatalog drops resources from the end and marks byte truncation', async () => {
    await mkdir(testRoot, { recursive: true });
    const { path, writer } = makeWriter();
    const resources = Array.from({ length: 200 }, (_, i) => ({ uri: `docs://${i}/` + '路'.repeat(500), name: '名'.repeat(128), description: '説'.repeat(300) }));
    writer.mcpCatalog({ serverId: 'docs', resources, prompts: [] });
    const line = (await readLines(path))[0] ?? {};
    expect((line.resources as unknown[]).length).toBeLessThan(resources.length);
    expect(line.truncated).toBe(true);
  });

  test('AC-7: mcpCatalog bounds an oversized prompts-only catalog by dropping prompts', async () => {
    await mkdir(testRoot, { recursive: true });
    const { path, writer } = makeWriter();
    const prompts = Array.from({ length: 100 }, (_, i) => ({
      name: `prompt-${i}`, description: '説'.repeat(300),
      arguments: Array.from({ length: 16 }, (__, j) => ({ name: `argument-${j}-` + '名'.repeat(120), description: '説'.repeat(300), required: true })),
    }));
    writer.mcpCatalog({ serverId: 'docs', resources: [], prompts });
    const line = (await readLines(path))[0] ?? {};
    expect(Buffer.byteLength(JSON.stringify(line) + String.fromCharCode(10), 'utf8')).toBeLessThanOrEqual(60_000);
    expect((line.prompts as unknown[]).length).toBeLessThan(prompts.length);
  });

  test('AC-1: inputExpanded writes one exact line with timestamp, message id and mentions', async () => {
    await mkdir(testRoot, { recursive: true });
    const { path, writer } = makeWriter();
    writer.inputExpanded({ messageId: 'msg_1', mentions: [{ ref: 'docs:docs://guide', status: 'attached', note: '12 lines' }] });
    expect(await readLines(path)).toEqual([{
      type: 'input_expanded', at: '2026-01-01T00:00:00.000Z', messageId: 'msg_1',
      mentions: [{ ref: 'docs:docs://guide', status: 'attached', note: '12 lines' }],
    }]);
  });

  test('AC-2: inputExpanded caps mentions at 50', async () => {
    await mkdir(testRoot, { recursive: true });
    const { path, writer } = makeWriter();
    writer.inputExpanded({ messageId: 'msg_1', mentions: Array.from({ length: 60 }, (_, i) => ({ ref: `s:${i}`, status: 'attached', note: 'ok' })) });
    expect(((await readLines(path))[0]?.mentions as unknown[])).toHaveLength(50);
  });

  test('AC-3: inputExpanded caps each mention note at 300 characters', async () => {
    await mkdir(testRoot, { recursive: true });
    const { path, writer } = makeWriter();
    writer.inputExpanded({ messageId: 'msg_1', mentions: [{ ref: 'docs:uri', status: 'attached', note: 'n'.repeat(500) }] });
    expect((((await readLines(path))[0]?.mentions as Array<{ note: string }>)[0]?.note)).toHaveLength(300);
  });

  test('AC-4: inputExpanded caps each mention ref at 1200 characters', async () => {
    await mkdir(testRoot, { recursive: true });
    const { path, writer } = makeWriter();
    writer.inputExpanded({ messageId: 'msg_1', mentions: [{ ref: 'r'.repeat(1500), status: 'attached', note: 'ok' }] });
    expect((((await readLines(path))[0]?.mentions as Array<{ ref: string }>)[0]?.ref)).toHaveLength(1200);
  });

  test('F1: inputExpanded drops trailing mentions until the JSONL line fits the protocol byte limit', async () => {
    await mkdir(testRoot, { recursive: true });
    const { path, writer } = makeWriter();
    writer.inputExpanded({
      messageId: 'msg_1',
      mentions: Array.from({ length: 50 }, (_, index) => ({
        ref: `s:${index}:` + 'r'.repeat(1200), status: 'attached', note: 'n'.repeat(300),
      })),
    });
    const line = (await readLines(path))[0] ?? {};
    expect(Buffer.byteLength(`${JSON.stringify(line)}\n`, 'utf8')).toBeLessThanOrEqual(THREAD_STREAM_LIMITS.lineMaxBytes);
    expect((line.mentions as unknown[]).length).toBeLessThan(50);
    expect(line.messageId).toBe('msg_1');
  });

  test('AC-13: inputExpanded on a sealed writer appends nothing', async () => {
    await mkdir(testRoot, { recursive: true });
    const { path, writer } = makeWriter();
    writer.closed('closed');
    const before = await readFile(path, 'utf8');
    writer.inputExpanded({ messageId: 'msg_1', mentions: [] });
    expect(await readFile(path, 'utf8')).toBe(before);
  });

  test('AC-8: mcpCatalog on a sealed writer appends nothing', async () => {
    await mkdir(testRoot, { recursive: true });
    const { path, writer } = makeWriter();
    writer.closed('closed');
    const before = await readFile(path, 'utf8');
    writer.mcpCatalog({ serverId: 'docs', resources: [], prompts: [] });
    expect(await readFile(path, 'utf8')).toBe(before);
  });

  // Review B7: the servers alone can exceed the budget — a dropped repository or project server carries its
  // connect error as the reason, and one multibyte reason is hundreds of bytes. A line over the cap is parsed as
  // nothing at all, so the writer bounds that half too and says so.
  test('B7: a servers-only status whose reasons are long multibyte text stays under 60000 bytes', async () => {
    await mkdir(testRoot, { recursive: true });
    const path = join(testRoot, `${crypto.randomUUID()}.jsonl`);
    const warnings: string[] = [];
    const writer = new ThreadEventWriter({
      path, jobId: 'job-1', leaseEpoch: 1, logs, wakeGapMs: 0,
      now: () => new Date('2026-01-01T00:00:00.000Z'), sleep: async () => undefined,
      onCap: () => undefined, onWarn: (message) => warnings.push(message),
    });
    const servers = Array.from({ length: 300 }, (_, index) => ({
      id: `server-${index}`, source: 'project' as const, transport: 'http' as const, state: 'dropped' as const,
      reason: '连接失败：'.repeat(200),
    }));

    writer.mcpStatus({ servers, withheld: [] });

    const lines = await readLines(path);
    expect(lines).toHaveLength(1);
    const line = lines[0] ?? {};
    expect(Buffer.byteLength(JSON.stringify(line), 'utf8')).toBeLessThanOrEqual(60_000);
    const kept = line.servers as Array<{ id: string; reason: string }>;
    // Both halves are non-trivial: servers survive, servers were dropped, and every kept reason is cut to 300.
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(servers.length);
    for (const entry of kept) expect([...entry.reason]).toHaveLength(300);
    // The 50-server cap (pre-release review) drops first; the byte limit then drops what still does not fit.
    const byteDropped = 50 - kept.length;
    expect(warnings).toEqual([
      `dropped ${servers.length - 50} server entries from the mcp_status line (50-server limit)`,
      ...(byteDropped > 0 ? [`dropped ${byteDropped} server entries from the mcp_status line (60000-byte limit)`] : []),
    ]);
    // The head of the list is what survives: the first server a person needs is the one that is named.
    expect(kept[0]?.id).toBe('server-0');
  });
});
