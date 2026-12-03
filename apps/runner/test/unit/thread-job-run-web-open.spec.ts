import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProviderKeyGrant, ThreadAssign } from '@nathapp/fleet-protocol';
import type { AgentSession } from '@nathapp/nax-agent';
import { CredentialBroker, type CredentialProvider } from '../../src/credentials/broker';
import { ProviderKeyCache } from '../../src/credentials/provider-key-cache';
import { TokenCache } from '../../src/credentials/token-cache';
import type { Git, GitOptions, GitResult } from '../../src/executor/git';
import { Journal } from '../../src/journal/journal';
import type { JobRow } from '../../src/journal/types';
import { createMemoryLogger } from '../../src/logger';
import type { ThreadProviderKeys, ThreadWebInput } from '../../src/thread/session-factory';
import { ThreadJobRun } from '../../src/thread/thread-job-run';
import { webExposurePathFor } from '../../src/thread/web/exposure-store';
import { assignFor } from '../helpers/assign';
import { manualClock } from '../helpers/manual-clock';
import { waitFor } from '../helpers/wait';

const root = join(import.meta.dir, `.thread-job-run-web-open-${crypto.randomUUID()}`);
const homeDir = join(root, 'runner-home');
const workspaceRoot = join(root, 'workspace');
const jobId = 'thread-job-w1';
const threadId = 'thread-w1';
const leaseEpoch = 1;
const SOCKET = '/run/provider-keys.sock';
/** The worktree the seam prepares; `git remote -v` is answered for it. */
const WORKTREE = join(root, 'wt');
const EXPOSED_AT = '2026-12-01T00:00:00.000Z';
const REMOTES = ['origin\tgit@github.com:acme/app.git (fetch)', 'origin\tgit@github.com:acme/app.git (push)', ''].join('\n');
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

function threadFor(options: { kind?: 'REPO' | 'PROJECT'; web?: ThreadAssign['web'] }): ThreadAssign {
  const kind = options.kind;
  return {
    threadId, action: 'SESSION', ...(kind === undefined ? {} : { kind }), feature: `thread-${threadId}`, resume: false,
    instructions: 'be helpful', backend: { kind: 'native', model: 'minimax/MiniMax-M3' },
    skills: [], initialMessage: null,
    ...(options.web === undefined ? {} : { web: options.web }),
    ...(kind === 'PROJECT'
      ? { projectRepos: [{ repoId: 'r1', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: 'https://github.com/acme/app.git' }] }
      : {}),
  };
}

interface SetupOptions {
  kind?: 'REPO' | 'PROJECT';
  web?: ThreadAssign['web'];
  /** What `git remote -v` answers; an Error makes the call fail. */
  remotes?: string | Error;
}

function setup(options: SetupOptions = {}) {
  const thread = threadFor(options);
  const journal = Journal.open(':memory:');
  journal.insertJob({ assign: assignFor('THREAD', { jobId, thread }), leaseEpoch, repoKey: 'acme/app', jobDir: join(workspaceRoot, '.jobs', jobId) });
  const state: { open?: Record<string, unknown>; streamRegistered?: boolean } = {};
  const gitCalls: Array<{ args: readonly string[]; cwd: string }> = [];
  const keyCalls: Array<{ job: JobRow; providerId: string }> = [];
  const remotes = options.remotes ?? REMOTES;
  const run = async (args: readonly string[], gitOptions: GitOptions): Promise<GitResult> => {
    gitCalls.push({ args: [...args], cwd: gitOptions.cwd });
    if (remotes instanceof Error) throw remotes;
    return { code: 0, stdout: remotes, stderr: '' };
  };
  const git: Git = { run, async ok(args, gitOptions) { return (await run(args, gitOptions)).stdout; } };
  const credentials: CredentialProvider = {
    async acquire() { return { ok: true as const, credentials: { helper: '/job/git-cred', binDir: null } }; },
    async release() {},
    async serveProviderKeys() { return SOCKET; },
    async providerKeyGranted() { return true; },
    async providerKey(job, providerId) { keyCalls.push({ job, providerId }); return 'k1'; },
    async releaseProviderKeys() {},
  };
  const host = {
    sessions: {
      async open(input: Record<string, unknown>) {
        state.open = input;
        return { ok: true as const, session, resumed: false };
      },
    },
    credentials,
    git,
    homeDir, workspaceRoot,
    async prepareWorktree() { return { ok: true as const, worktree: WORKTREE, tipSha: 'b'.repeat(40) }; },
    async ensureSkills() { return { ok: true as const }; },
    // thread-mcp US-015: this spec is about the web input, so the repository's MCP read is stubbed out — the
    // `git remote -v` call asserted below stays the only git call this harness makes on the worktree.
    async readRepoMcp() { return { servers: {}, lock: undefined, unlocked: [], warnings: [] }; },
  };
  const log = createMemoryLogger();
  const logs = { register() { state.streamRegistered = true; }, wake() {}, async drain() { return 'drained' as const; }, stopJob() {} };
  const clock = manualClock(Date.parse('2026-01-01T00:00:00.000Z'));
  const deps = {
    journal, log, now: () => new Date(clock.nowMs()), sleep: clock.sleep,
    mutex: { acquire: async () => () => undefined }, logs, host, tuning,
  };
  return { journal, log, state, gitCalls, keyCalls, run: new ThreadJobRun(deps, jobId, leaseEpoch) };
}

/** A run that reached RUNNING with its stream registered, so `sessions.open` has been called. */
async function running(options: SetupOptions = {}) {
  const context = setup(options);
  await mkdir(join(workspaceRoot, '.jobs', jobId), { recursive: true });
  const starting = context.run.start('prepare');
  await waitFor(() => context.journal.getJob(jobId, leaseEpoch)?.state === 'RUNNING' && context.state.streamRegistered === true);
  return {
    ...context,
    web: () => context.state.open?.['web'] as ThreadWebInput | undefined,
    key: () => (context.state.open?.['providerKeys'] as ThreadProviderKeys | undefined)?.key,
    finish: async () => { context.run.halt(); await starting; context.journal.close(); },
  };
}

type RunningContext = Awaited<ReturnType<typeof running>>;

/** The thread's stored exposure, as the runner wrote it, for the tests that start from an exposed thread. */
async function expose(over: { exposedAt: string | null } = { exposedAt: EXPOSED_AT }): Promise<void> {
  const path = webExposurePathFor(homeDir, threadId);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, `${JSON.stringify({ exposedAt: over.exposedAt, seenUrls: [], searches: 0 })}\n`);
}

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('ThreadJobRun web input at open (US-010)', () => {
  test('AC-3: a REPO thread opens with the hosts of its worktree git remotes', async () => {
    const ctx = await running({ kind: 'REPO', web: {} });
    expect(ctx.web()?.remoteHosts).toEqual(['github.com']);
    expect(ctx.gitCalls).toEqual([{ args: ['remote', '-v'], cwd: WORKTREE }]);
    await ctx.finish();
  });

  test('AC-4: a PROJECT thread opens with its project repositories\' clone hosts', async () => {
    const ctx = await running({ kind: 'PROJECT', web: {} });
    expect(ctx.web()?.remoteHosts).toEqual(['github.com']);
    await ctx.finish();
  });

  test('AC-5: the stored exposure reaches the open as its snapshot', async () => {
    await expose();
    const ctx = await running({ kind: 'REPO', web: {} });
    expect(ctx.web()?.snapshot?.exposedAt).toBe(EXPOSED_AT);
    await ctx.finish();
  });

  test('AC-6: a thread with no web and no stored exposure opens with no web input', async () => {
    const ctx = await running({ kind: 'REPO' });
    expect(ctx.state.open).not.toHaveProperty('web');
    await ctx.finish();
  });

  test('AC-7: an exposed thread with no assigned web still opens with a web input', async () => {
    await expose();
    const ctx = await running({ kind: 'REPO' });
    expect(ctx.web()).toBeDefined();
    expect(ctx.web()?.snapshot?.exposedAt).toBe(EXPOSED_AT);
    await ctx.finish();
  });

  test('AC-11: a failing git remote read is one operator warning', async () => {
    const ctx: RunningContext = await running({ kind: 'REPO', web: {}, remotes: new Error('fatal: not a git repository') });
    const warns = ctx.log.lines.filter((line) => line.level === 'warn');
    expect(warns, `warns: ${JSON.stringify(warns)}`).toHaveLength(1);
    expect(warns[0]?.message).toContain('git remotes');
    await ctx.finish();
  });

  test('AC-12: a failing git remote read opens the thread with no remote hosts', async () => {
    const ctx = await running({ kind: 'REPO', web: {}, remotes: new Error('fatal: not a git repository') });
    expect(ctx.web()?.remoteHosts).toEqual([]);
    await ctx.finish();
  });
});

describe('ThreadJobRun provider key lookup (US-010)', () => {
  test('AC-8: the open\'s key function asks the broker for the provider and the job row', async () => {
    const ctx = await running({ kind: 'REPO', web: {} });
    expect(await ctx.key()?.('tavily')).toBe('k1');
    expect(ctx.keyCalls).toHaveLength(1);
    expect(ctx.keyCalls[0]?.providerId).toBe('tavily');
    expect(ctx.keyCalls[0]?.job.jobId).toBe(jobId);
    expect(ctx.keyCalls[0]?.job.leaseEpoch).toBe(leaseEpoch);
    await ctx.finish();
  });

  test('AC-9: after a halt the key function resolves undefined', async () => {
    const ctx = await running({ kind: 'REPO', web: {} });
    const key = ctx.key();
    // Before the halt the same function serves the key, so the refusal below is the halt and not a missing closure.
    expect(await key?.('tavily')).toBe('k1');
    await ctx.finish();
    expect(await key?.('tavily')).toBeUndefined();
  });

  test('AC-10: after a halt the key function asks the broker nothing', async () => {
    const ctx = await running({ kind: 'REPO', web: {} });
    const key = ctx.key();
    expect(await key?.('tavily')).toBe('k1');
    expect(ctx.keyCalls).toHaveLength(1);
    await ctx.finish();
    await key?.('tavily');
    expect(ctx.keyCalls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The broker's own key lookup: the search backend asks for a key lazily, once per search.
// ---------------------------------------------------------------------------------------------------------------

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

/** A real broker over a real cache on a clock the test moves, as the provider-key specs build one. */
function brokerWorld() {
  const clock = { now: T0 };
  const cache = new ProviderKeyCache({ refreshMarginMs: 60_000 });
  const broker = new CredentialBroker({
    tokens: new TokenCache({ refreshMarginMs: 240_000, cooldownMs: 30_000 }),
    providerKeys: cache, socketDir: join(root, 'sockets'), runnerId: 'r1', selfCommand: ['/k/koda-runner'],
    nowMs: () => clock.now,
    // Yields a microtask first (so a test can answer the request it queued), then moves the clock by the poll interval.
    sleep: async (ms: number) => { await Promise.resolve(); clock.now += ms; },
    timing: { waitMs: 2_000, serveWaitMs: 2_000, pollMs: 250, providerKeyWaitMs: 5_000 },
  });
  const journal = Journal.open(':memory:');
  const row = journal.insertJob({
    assign: assignFor('THREAD', { jobId, thread: threadFor({ kind: 'REPO', web: {} }) }),
    leaseEpoch, repoKey: 'acme/app', jobDir: join(workspaceRoot, '.jobs', jobId),
  }).row;
  const grant = (expiresAtMs: number): ProviderKeyGrant => ({
    jobId, providerId: 'tavily', key: 'k1', account: 'koda:global:fleet', fingerprint: '0123456789ab', expiresAt: iso(expiresAtMs),
  });
  return { clock, cache, broker, journal, row, grant };
}

describe('CredentialBroker.providerKey (US-010)', () => {
  test('AC-1: a granted key resolves as the search key', async () => {
    const w = brokerWorld();
    try {
      const pending = w.broker.providerKey(w.row, 'tavily');
      w.cache.apply(w.cache.requests(), [w.grant(T0 + 600_000)], []);
      expect(await pending).toBe('k1');
    } finally {
      w.journal.close();
    }
  });

  test('AC-2: a revoked provider resolves no key', async () => {
    const w = brokerWorld();
    try {
      // A key was served for this job, so the later denial is a revocation rather than a decline.
      const served = w.broker.providerKey(w.row, 'tavily');
      w.cache.apply(w.cache.requests(), [w.grant(T0 + 70_000)], []);
      expect(await served).toBe('k1');
      // The lease has run into the refresh margin: the next lookup revalidates and the server denies it.
      w.clock.now = T0 + 20_000;
      const revoked = w.broker.providerKey(w.row, 'tavily');
      w.cache.apply(w.cache.requests(), [], [{ jobId, providerId: 'tavily', reason: 'none' }]);
      expect(await revoked).toBeUndefined();
    } finally {
      w.journal.close();
    }
  });
});
