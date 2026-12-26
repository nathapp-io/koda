import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Supervisor, SupervisorDeps } from '../../src/supervisor/supervisor';
import * as threadPrune from '../../src/thread/thread-prune';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgentSession, createFileTranscriptStore, nativeBackend, resumeAgentSession, type AgentSession } from '@nathapp/nax-agent';
import { ThreadSessionFactory } from '../../src/thread/session-factory';
import type { AssignPayload, DoneWorktree, FleetCommandOut, SyncRequest, SyncResponse, ThreadAssign } from '@nathapp/fleet-protocol';
import { parseRunnerConfig, resolveHome } from '../../src/config/runner-config';
import { startDaemon, type DaemonHandle, type DaemonOptions } from '../../src/daemon/daemon';
import { Journal } from '../../src/journal/journal';
import { createMemoryLogger } from '../../src/logger';
import type { FetchFn } from '../../src/sync/http';
import { FakeExecutor } from '../helpers/fake-executor';
import { FakeNaxCli } from '../helpers/fake-nax-cli';
import { isolateGit, makeOrigin } from '../helpers/git-fixture';
import { makeTempDirs } from '../helpers/tmp';
import { waitFor } from '../helpers/wait';

beforeAll(() => isolateGit());
const tmp = makeTempDirs();
const socketDirs: string[] = [];
afterAll(async () => {
  await Promise.all([tmp.cleanup(), ...socketDirs.map((path) => rm(path, { recursive: true, force: true }))]);
});

/**
 * Fleet S5a US-007 integration: `startDaemon` in nax mode over an injected fetch (never a listening server),
 * a real `file://` clone, a fake session factory and a fake nax. `socketDir` is a fresh directory directly under
 * `tmpdir()`: the runner refuses a socket path longer than a unix `sun_path`, and a deeper per-test directory
 * under a long TMPDIR would cross that bound.
 */
const makeSocketDir = (): Promise<string> => mkdtemp(`${tmpdir()}/`);

interface FakeFleet {
  readonly fetchFn: FetchFn;
  readonly syncs: SyncRequest[];
  readonly logPuts: Array<{ path: string; body: string }>;
  readonly queue: FleetCommandOut[];
  archivedThreadIds: string[] | undefined;
  doneWorktrees: DoneWorktree[] | undefined;
  /** Branch fix B4: pages served one per sync, cycling, the way the API's `doneOfferedAt` rotation walks them. */
  doneWorktreePages: DoneWorktree[][] | undefined;
  doneWorktreePage: number;
}

function fakeFleet(): FakeFleet {
  const fleet = { syncs: [], logPuts: [], queue: [], archivedThreadIds: undefined, doneWorktrees: undefined, doneWorktreePages: undefined, doneWorktreePage: 0 } as unknown as FakeFleet;
  const fetchFn: FetchFn = async (url, init) => {
    const target = new URL(url);
    const envelope = (data: unknown) => new Response(JSON.stringify({ ret: 0, data }));
    if (target.pathname.endsWith('/me')) return envelope({ id: 'r1', name: 'box', labels: [], capacity: 2, enabled: true });
    if (target.pathname.endsWith('/sync')) {
      const body = JSON.parse(String(init?.body)) as SyncRequest;
      fleet.syncs.push(body);
      const tokens = body.tokenRequests.map((request) => ({
        jobId: request.jobId, token: 'tok', expiresAt: new Date(Date.now() + 3_600_000).toISOString(), username: 'x-access-token' as const,
      }));
      const commands = fleet.queue.splice(0);
      const page = fleet.doneWorktreePages === undefined
        ? undefined
        : fleet.doneWorktreePages[fleet.doneWorktreePage++ % fleet.doneWorktreePages.length];
      const doneWorktrees = page ?? fleet.doneWorktrees;
      const response: SyncResponse = {
        jobAcks: body.jobs.map((job) => ({ jobId: job.jobId, ackedSeq: job.events.at(-1)?.seq ?? 0 })),
        commands, gitTokens: tokens, gitTokenErrors: [], unknownJobIds: [],
        providerKeyErrors: body.providerRequests?.map(({ jobId, providerId }) => ({ jobId, providerId, reason: 'vault_off' })),
        ...(fleet.archivedThreadIds === undefined ? {} : { archivedThreadIds: fleet.archivedThreadIds }),
        ...(doneWorktrees === undefined ? {} : { doneWorktrees }),
      };
      return envelope(response);
    }
    if (target.pathname.includes('/logs/')) {
      const bytes = Buffer.from(await new Response(init?.body).arrayBuffer());
      fleet.logPuts.push({ path: target.pathname, body: bytes.toString('utf8') });
      return envelope({ outcome: target.searchParams.has('final') ? 'complete' : 'appended', size: bytes.length });
    }
    return envelope({});
  };
  return Object.assign(fleet, { fetchFn });
}

function threadAssign(jobId: string, over: Partial<ThreadAssign> = {}): AssignPayload {
  return {
    jobId, command: 'THREAD',
    repo: { provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: 'file:///placeholder' },
    ref: 'main', feature: 'thread-job', planFrom: null, profiles: [], maxCostUsd: '5', bashMode: 'raw', approvalTimeoutSec: 600,
    gitIdentity: { name: 'koda-fleet[bot]', email: 'koda-fleet[bot]@users.noreply.github.com' },
    thread: {
      threadId: 't1', action: 'SESSION', feature: 'brainstorm-x', resume: false, instructions: 'be helpful',
      backend: { kind: 'native', model: 'minimax/MiniMax-M3' }, skills: [], initialMessage: { messageId: 'm1', text: 'hi' }, ...over,
    },
  };
}

/** A scripted session: the first turn completes at once, so the run goes RUNNING and stays there. */
function fakeSession(): AgentSession {
  return {
    id: 'session-1', backend: { kind: 'native' }, lastTurn: undefined,
    // `send` answers an async iterable directly, as nax-agent's session does.
    send: () => (async function* () { yield { type: 'turn_end', status: 'completed' }; })(),
    answer: () => 'accepted', cancel: () => undefined, close: async () => undefined,
  } as unknown as AgentSession;
}

async function fixture() {
  const base = await tmp.make('daemon-thread');
  const naxHome = join(base, 'naxhome');
  const workspaceRoot = join(base, 'ws');
  await mkdir(naxHome);
  await mkdir(workspaceRoot);
  await writeFile(join(naxHome, 'config.json'), JSON.stringify({ models: { native: { balanced: 'minimax/MiniMax-M3' } } }));
  const origin = await makeOrigin(base, 'origin', { files: { 'README.md': 'hello\n' } });
  const home = resolveHome({}, join(base, 'home'));
  const socketDir = await makeSocketDir();
  socketDirs.push(socketDir);
  const config = parseRunnerConfig({ serverUrl: 'http://127.0.0.1:9', workspaceRoot, naxHome, socketDir, jobRetentionDays: 1 }, {});
  const fleet = fakeFleet();
  const executor = new FakeExecutor();
  const sessions: NonNullable<DaemonOptions['threadSessions']> = { open: async () => ({ ok: true, session: fakeSession(), resumed: false }) };
  const start = (over: Partial<DaemonOptions> = {}): Promise<DaemonHandle> => startDaemon({
    home, config, identity: { runnerId: 'r1', apiKey: 'kr_test', serverUrl: config.serverUrl, name: 'box', enrolledAt: '2026-10-01T00:00:00.000Z' },
    fetchFn: fleet.fetchFn, nax: new FakeNaxCli({ version: '0.86.0', auth: [{ providerId: 'minimax', available: true, stored: null, ambient: true }] }),
    executorFactory: () => executor, log: createMemoryLogger(),
    selfCommand: [process.execPath, join(import.meta.dir, '../../src/main.ts')],
    tuning: { syncMinGapMs: 10, statusPollMs: 10, pruneIntervalMs: 50 },
    threadSessions: sessions,
    // review-1118 US-001: this fixture's origin is a `file://` path, so the thread clone needs the test-only policy.
    allowLocalCloneUrls: true,
    ...over,
  });
  /** A THREAD assign for the fixture's own `file://` clone: no network leaves the machine. */
  const assign = (jobId: string, over: Partial<ThreadAssign> = {}): AssignPayload => {
    const payload = threadAssign(jobId, over);
    return { ...payload, repo: { ...payload.repo, cloneUrl: origin.url } };
  };
  /** A row the daemon finds already live: it counts as an active THREAD job without a session in memory. */
  const seedRunningThread = async (over: Partial<ThreadAssign> = {}): Promise<void> => {
    await mkdir(home.dir, { recursive: true });
    const payload = assign('seed', over);
    const journal = Journal.open(home.journalPath);
    journal.insertJob({ assign: payload, leaseEpoch: 1, repoKey: 'acme/app', jobDir: join(workspaceRoot, '.jobs', payload.jobId) });
    journal.updateJob(payload.jobId, 1, { state: 'RUNNING' });
    journal.close();
  };
  const daemon = (over: Partial<DaemonOptions> = {}): Promise<DaemonHandle> => start(over);
  return { home, config, fleet, daemon, assign, seedRunningThread };
}

describe('project code daemon prune', () => {
  test('AC-13: active THREAD job ids and the Supervisor mutex reach mirror prune', async () => {
    const mirrorPrune = await import('../../src/thread/project-code/mirror-prune');
    const calls: Parameters<typeof mirrorPrune.pruneProjectCode>[0][] = [];
    const pruneSpy = spyOn(mirrorPrune, 'pruneProjectCode').mockImplementation(async (input) => { calls.push(input); });
    const f = await fixture();
    await f.seedRunningThread();
    const journal = Journal.open(f.home.journalPath);
    const payload = f.assign('j1');
    journal.insertJob({ assign: payload, leaseEpoch: 1, repoKey: 'acme/app', jobDir: join(f.config.workspaceRoot, '.jobs', 'j1') });
    journal.insertJob({ assign: { ...f.assign('run1'), command: 'RUN', thread: undefined }, leaseEpoch: 1, repoKey: 'acme/app', jobDir: join(f.config.workspaceRoot, '.jobs', 'run1') });
    journal.close();
    let daemon: DaemonHandle | undefined;
    try {
      daemon = await f.daemon({ tuning: { pruneIntervalMs: 60000, projectCodeMirrorTtlMs: 1234 } });
      expect(calls.length).toBeGreaterThan(0);
      expect(calls[0].activeJobIds).toEqual(new Set(['seed', 'j1']));
      expect(calls[0].ttlMs).toBe(1234);
      expect(calls[0].homeDir).toBe(f.home.dir);
      const deps = (daemon.supervisor as unknown as { deps: SupervisorDeps }).deps;
      expect(calls[0].mutex).toBe(deps.mutex);
      // Review B1: the snapshot `activeJobIds` is a value taken before the sweep, so a job assigned while the sweep
      // runs is missing from it; `currentActiveJobIds` is the live read the prune takes under each mirror's mutex.
      expect(calls[0].currentActiveJobIds).toBeFunction();
      const late = Journal.open(f.home.journalPath);
      late.insertJob({ assign: f.assign('late1'), leaseEpoch: 1, repoKey: 'acme/app', jobDir: join(f.config.workspaceRoot, '.jobs', 'late1') });
      late.close();
      expect(calls[0].currentActiveJobIds?.().has('late1')).toBe(true);
      expect(calls[0].activeJobIds.has('late1')).toBe(false);
    } finally {
      await daemon?.stop();
      pruneSpy.mockRestore();
    }
  });

  test('AC-14: mirror prune failure warns and does not prevent thread prune', async () => {
    const mirrorPrune = await import('../../src/thread/project-code/mirror-prune');
    const pruneSpy = spyOn(mirrorPrune, 'pruneProjectCode').mockRejectedValue(new Error('broken mirror'));
    const threadsSpy = spyOn(threadPrune, 'pruneThreads').mockResolvedValue({ removed: [] });
    const f = await fixture();
    const log = createMemoryLogger();
    let daemon: DaemonHandle | undefined;
    try {
      daemon = await f.daemon({ log, tuning: { pruneIntervalMs: 60000 } });
      expect(pruneSpy).toHaveBeenCalled();
      expect(threadsSpy).toHaveBeenCalled();
      expect(log.lines.some((entry) => entry.level === 'warn' && entry.message === 'project code prune failed')).toBe(true);
    } finally {
      await daemon?.stop();
      pruneSpy.mockRestore();
      threadsSpy.mockRestore();
    }
  });
});

describe('US-008 daemon housekeeping wiring', () => {
  test('AC-14: doneWorktrees from a sync is the list the next prune receives, and an absent field keeps it', async () => {
    const f = await fixture();
    const seen: Array<readonly DoneWorktree[]> = [];
    const spy = spyOn(threadPrune, 'pruneThreads').mockImplementation(async (input) => {
      seen.push(input.doneWorktrees);
      return { removed: [] };
    });
    const first: DoneWorktree[] = [{ threadId: 't1', repoId: 'r1', feature: 'feat1', headSha: 'abc' }];
    f.fleet.doneWorktrees = first;
    let daemon: DaemonHandle | undefined;
    try {
      daemon = await f.daemon({ tuning: { syncMinGapMs: 5, statusPollMs: 5, pruneIntervalMs: 40 } });
      await waitFor(() => seen.some((list) => list.length === 1 && list[0]?.threadId === 't1'), { timeoutMs: 10_000 });

      f.fleet.doneWorktrees = undefined;
      const mark = seen.length;
      await waitFor(() => seen.length >= mark + 3, { timeoutMs: 10_000 });
      expect(seen.slice(mark).every((list) => list.length === 1 && list[0]?.threadId === 't1')).toBe(true);

      // Branch fix B4: the daemon merges each sync's list into the worktrees the next pass evaluates, so the
      // worktree offered first is still evaluated beside the one offered later (see the B4 tests below).
      const second: DoneWorktree[] = [{ threadId: 't2', repoId: 'r2', feature: 'feat2' }];
      f.fleet.doneWorktrees = second;
      await waitFor(
        () => seen.some((list) => list.some((entry) => entry.threadId === 't2') && list.some((entry) => entry.threadId === 't1')),
        { timeoutMs: 10_000, message: 'a prune pass never received the worktree the later sync offered beside the first one' },
      );
    } finally {
      await daemon?.stop();
      spy.mockRestore();
    }
  });

  test('B4: pages the API rotates between two prune passes are all held, so the pass evaluates every one', async () => {
    const f = await fixture();
    const seen: Array<readonly DoneWorktree[]> = [];
    const spy = spyOn(threadPrune, 'pruneThreads').mockImplementation(async (input) => {
      seen.push(input.doneWorktrees);
      return { removed: [] };
    });
    // One page per sync, cycling: what `doneWorktreesFor` answers after it stamps the page it just served.
    f.fleet.doneWorktreePages = [
      [{ threadId: 't1', repoId: 'r1', feature: 'f1' }],
      [{ threadId: 't2', repoId: 'r2', feature: 'f2' }],
      [{ threadId: 't3', repoId: 'r3', feature: 'f3' }],
    ];
    const offered = ['t1', 't2', 't3'];
    let daemon: DaemonHandle | undefined;
    try {
      daemon = await f.daemon({ tuning: { syncMinGapMs: 5, statusPollMs: 5, pruneIntervalMs: 40 } });
      await waitFor(
        () => seen.some((list) => offered.every((id) => list.some((entry) => entry.threadId === id))),
        { timeoutMs: 10_000, message: 'a prune pass never evaluated every page the syncs between passes carried' },
      );
    } finally {
      await daemon?.stop();
      spy.mockRestore();
    }
  });

  test('D-1: multiple pages arriving during a blocked prune survive for the next pass', async () => {
    const f = await fixture();
    const seen: Array<readonly DoneWorktree[]> = [];
    let release = (): void => undefined;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    let entered = false;
    const spy = spyOn(threadPrune, 'pruneThreads').mockImplementation(async (input) => {
      seen.push(input.doneWorktrees);
      if (!entered && input.doneWorktrees.length > 0) {
        entered = true;
        await blocked;
      }
      return { removed: [] };
    });
    f.fleet.doneWorktrees = [{ threadId: 'A', repoId: 'r1', feature: 'a' }];
    let daemon: DaemonHandle | undefined;
    try {
      daemon = await f.daemon({ tuning: { syncMinGapMs: 5, pruneIntervalMs: 40 } });
      await waitFor(() => entered, { timeoutMs: 10_000 });
      for (const id of ['B', 'C']) {
        f.fleet.doneWorktrees = [{ threadId: id, repoId: 'r1', feature: id.toLowerCase() }];
        const syncCount = f.fleet.syncs.length;
        await waitFor(() => f.fleet.syncs.length > syncCount + 1, { timeoutMs: 10_000 });
      }
      // No more offers: neither B nor C may depend on being offered again.
      f.fleet.doneWorktrees = undefined;
      release();
      await waitFor(() => seen.some((list) => ['B', 'C'].every((id) => list.some((w) => w.threadId === id))),
        { timeoutMs: 2_000, message: 'an unevaluated page was lost when the blocked pass finished' });
    } finally {
      release();
      await daemon?.stop();
      spy.mockRestore();
    }
  });

  test('D-2: retained offers are revalidated even after an explicit empty sync list', async () => {
    const f = await fixture();
    const offer: DoneWorktree = { threadId: 'T', repoId: 'R', feature: 'old', headSha: 'abc' };
    let eligible = true;
    const checks: Array<{ body: unknown; headers: RequestInit['headers'] }> = [];
    const results: Array<boolean | undefined> = [];
    const spy = spyOn(threadPrune, 'pruneThreads').mockImplementation(async (input) => {
      for (const candidate of input.doneWorktrees) results.push(await input.confirmDoneWorktree?.(candidate));
      return { removed: [] };
    });
    const fetchFn: FetchFn = async (url, init) => {
      if (url.endsWith('/worktrees/check-done')) {
        checks.push({ body: JSON.parse(String(init?.body)), headers: init?.headers });
        return new Response(JSON.stringify({ ret: 0, data: { eligible } }));
      }
      return f.fleet.fetchFn(url, init);
    };
    f.fleet.doneWorktrees = [offer];
    let daemon: DaemonHandle | undefined;
    try {
      daemon = await f.daemon({ fetchFn, tuning: { syncMinGapMs: 5, pruneIntervalMs: 100 } });
      await waitFor(() => results.length > 0, { timeoutMs: 10_000 });
      expect(results[0]).toBe(true);
      // A new PR or flow makes the old page stale before the next daily pass.
      eligible = false;
      f.fleet.doneWorktrees = [];
      const syncs = f.fleet.syncs.length;
      await waitFor(() => f.fleet.syncs.length > syncs + 1, { timeoutMs: 10_000 });
      await waitFor(() => results.includes(false), { timeoutMs: 2_000 });
      expect(checks.length).toBeGreaterThanOrEqual(2);
      expect(checks.map((check) => check.body)).toEqual(checks.map(() => offer));
      for (const check of checks) expect(check.headers).toMatchObject({ authorization: 'Bearer kr_test' });
    } finally {
      await daemon?.stop();
      spy.mockRestore();
    }
  });

  test('B4: a worktree the API stops listing leaves the retained list; one still listed stays offered', async () => {
    const f = await fixture();
    const seen: Array<readonly DoneWorktree[]> = [];
    const gone = { threadId: 't1', repoId: 'r1', reason: 'pr_done' as const };
    const unsafe: DoneWorktree = { threadId: 't2', repoId: 'r2', feature: 'f2' };
    let reported = false;
    const spy = spyOn(threadPrune, 'pruneThreads').mockImplementation(async (input) => {
      seen.push(input.doneWorktrees);
      // The first pass that receives the offer removes t1's worktree (t2's is unsafe, so it is kept), as the
      // worktree phase does — and the API then stops listing the removed row.
      if (!reported && input.doneWorktrees.length > 0) {
        reported = true;
        input.onRemoved?.([gone]);
        f.fleet.doneWorktrees = [unsafe];
        return { removed: [gone] };
      }
      return { removed: [] };
    });
    f.fleet.doneWorktrees = [{ threadId: 't1', repoId: 'r1', feature: 'f1' }, unsafe];
    let daemon: DaemonHandle | undefined;
    try {
      daemon = await f.daemon({ tuning: { syncMinGapMs: 5, statusPollMs: 5, pruneIntervalMs: 40 } });
      await waitFor(
        () => seen.some((list) => !list.some((entry) => entry.threadId === 't1')
          && list.some((entry) => entry.threadId === 't2')),
        { timeoutMs: 10_000, message: 'the removed worktree never left the retained list' },
      );
    } finally {
      await daemon?.stop();
      spy.mockRestore();
    }
  });

  test('branch review H1: a start that fails after the startup prune began aborts that pass and waits for it before the journal closes', async () => {
    const f = await fixture();
    let sawSignal: AbortSignal | undefined;
    let settled = false;
    const spy = spyOn(threadPrune, 'pruneThreads').mockImplementation(async (input) => {
      sawSignal = input.signal;
      // The real pass returns at once on an aborted signal; an abort that landed first must not leave this waiting.
      if (input.signal?.aborted !== true) {
        await new Promise<void>((resolve) => { input.signal?.addEventListener('abort', () => resolve(), { once: true }); });
      }
      settled = true;
      return { removed: [] };
    });
    try {
      await expect(f.daemon({ executorFactory: () => { throw new Error('executor refused'); } })).rejects.toThrow('executor refused');
      expect(sawSignal?.aborted).toBe(true);
      expect(settled).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  test('#702 R-M1: stop() aborts the prune pass in flight and does not wait for it to finish its walk', async () => {
    const f = await fixture();
    let sawSignal: AbortSignal | undefined;
    const spy = spyOn(threadPrune, 'pruneThreads').mockImplementation(async (input) => {
      sawSignal = input.signal;
      // A pass that would run for ever unless its signal stops it.
      await new Promise<void>((resolve) => { input.signal?.addEventListener('abort', () => resolve(), { once: true }); });
      return { removed: [] };
    });
    let daemon: DaemonHandle | undefined;
    try {
      daemon = await f.daemon({ tuning: { syncMinGapMs: 5, statusPollMs: 5, pruneIntervalMs: 600_000 } });
      await waitFor(() => sawSignal !== undefined, { timeoutMs: 10_000 });
      await daemon.stop();
      expect(sawSignal?.aborted).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  test('review R-M1: a slow startup prune does not hold back the first sync; its removals and disk measurement ride a later sync and settle after 2xx', async () => {
    const f = await fixture();
    const removal = { threadId: 't1', repoId: 'r1', reason: 'idle' as const };
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    // Branch fix B2: the daemon records what the worktree phase hands to `onRemoved`, so a later phase of the pass
    // failing cannot lose a removal that already happened.
    const spy = spyOn(threadPrune, 'pruneThreads').mockImplementation(async (input) => {
      await gate;
      input.onRemoved?.([removal]);
      return { removed: [removal] };
    });
    let daemon: DaemonHandle | undefined;
    try {
      daemon = await f.daemon({ tuning: { syncMinGapMs: 5, statusPollMs: 5, pruneIntervalMs: 600_000 } });
      await waitFor(() => f.fleet.syncs.length >= 1, { timeoutMs: 10_000, message: 'the first sync waited for the startup prune' });
      expect(f.fleet.syncs[0]).not.toHaveProperty('housekeeping');

      release();
      // The removal is recorded as the worktree phase reports it and the disk measurement only after the walk, so a
      // sync in between can carry the removal alone: each is waited for on its own.
      const carries = (test: (sync: (typeof f.fleet.syncs)[number]) => boolean): number => f.fleet.syncs.findIndex(test);
      await waitFor(() => carries((sync) => (sync.housekeeping?.removedWorktrees ?? []).length > 0) >= 0
        && carries((sync) => sync.housekeeping?.diskUsage !== undefined) >= 0, { timeoutMs: 10_000 });
      const withRemoval = carries((sync) => (sync.housekeeping?.removedWorktrees ?? []).length > 0);
      const withDisk = carries((sync) => sync.housekeeping?.diskUsage !== undefined);
      expect(f.fleet.syncs[withRemoval].housekeeping?.removedWorktrees).toEqual([removal]);
      expect(f.fleet.syncs[withDisk].housekeeping?.diskUsage).toMatchObject({ threadsBytes: expect.any(Number), workspaceBytes: expect.any(Number) });
      // Settled after 2xx: once both have ridden a sync, a later sync carries no housekeeping.
      const last = Math.max(withRemoval, withDisk);
      await waitFor(() => f.fleet.syncs.length >= last + 2, { timeoutMs: 10_000 });
      expect(f.fleet.syncs[last + 1]).not.toHaveProperty('housekeeping');
    } finally {
      release();
      await daemon?.stop();
      spy.mockRestore();
    }
  });
});

/**
 * `ThreadJobRun` writes RUNNING before its stream exists, and a command that lands in that window is rejected
 * `session_not_ready` (src/thread/thread-job-run.ts `command`; see `ready()` in supervisor-thread-jobs.spec.ts, where
 * RUNNING alone is not command readiness). The server re-sends such a close, so this does the same instead of assuming
 * the first attempt is on time — a loaded CI box otherwise leaves the run RUNNING over a close that arrived too early.
 */
async function closeThread(supervisor: Supervisor, jobId: string): Promise<void> {
  await waitFor(async () => {
    const ack = await supervisor.threadCommand({ commandId: 'c', type: 'THREAD_CLOSE', jobId, leaseEpoch: 1, payload: {} });
    return ack.result === 'ok';
  }, { intervalMs: 5, message: 'the thread run never accepted its THREAD_CLOSE (session_not_ready until the timeout)' });
}

describe('startDaemon thread wiring (US-007)', () => {
  for (const retire of ['stop', 'crash'] as const) {
    test(`a timed-out thread retains the home through backend cleanup on ${retire}`, async () => {
      const f = await fixture();
      let release!: () => void;
      const pendingWrite = new Promise<void>((resolve) => { release = resolve; });
      let closing = false;
      const sessions = new ThreadSessionFactory({ privatePaths: async () => [],
        homeDir: f.home.dir, naxHome: f.config.naxHome,
        nativeModels: async () => ({ defaultModel: 'openai/gpt-5', models: ['openai/gpt-5'] }),
        agent: { createAgentSession, createFileTranscriptStore, resumeAgentSession, nativeBackend: (opts) => {
          const backend = nativeBackend(opts);
          return { ...backend, open: async (ctx) => {
            const handle = await backend.open(ctx);
            let close: Promise<void> | undefined;
            return { ...handle, close: () => {
              closing = true;
              close ??= pendingWrite.then(async () => {
                await writeFile(join(ctx.workdir, 'retired.txt'), 'finished');
                await handle.close();
              });
              return close;
            } };
          } };
        } },
      });
      const daemon = await f.daemon({ threadSessions: sessions, tuning: { syncMinGapMs: 10, threadCloseTimeoutMs: 10 } });
      try {
        f.fleet.queue.push({ commandId: 'a', type: 'ASSIGN', jobId: 'j1', leaseEpoch: 1,
          payload: f.assign('j1', { kind: 'WORKSPACE', initialMessage: null, backend: { kind: 'native', model: 'openai/gpt-5' } }) });
        await waitFor(() => daemon.journal.getJob('j1', 1)?.state === 'RUNNING');
        await closeThread(daemon.supervisor, 'j1');
        await waitFor(() => closing && daemon.journal.getJob('j1', 1)?.state === 'COMPLETED');
        void daemon[retire]();
        await expect(f.daemon()).rejects.toMatchObject({ kind: 'occupied' });
        release();
        await daemon.stop();
        const successor = await f.daemon();
        await successor.stop();
      } finally {
        release();
        await daemon.stop();
      }
    }, 15000);
  }
  test('project code AC-14: thread host uses the daemon CredentialBroker for repository tokens', async () => {
    const f = await fixture();
    const daemon = await f.daemon({ tuning: { projectCodeFetchTimeoutMs: 4321 } });
    try {
      const deps = (daemon.supervisor as unknown as { deps: SupervisorDeps }).deps;
      expect(deps.threads?.host.repoCredentials).toBeDefined();
      expect(deps.threads?.host.repoCredentials as unknown).toBe(deps.threads?.host.credentials);
      expect(deps.threads?.tuning.projectCodeFetchTimeoutMs).toBe(4321);
    } finally { await daemon.stop(); }
  });
  test('AC-1: nax mode configures nax-agent credentials once, for the runner\'s nax home', async () => {
    const f = await fixture();
    const calls: Array<{ configDir(): string }> = [];
    const daemon = await f.daemon({ configureCredentials: (config) => { calls.push(config); } });
    try {
      expect(calls).toHaveLength(1);
      expect(calls[0].configDir()).toBe(f.config.naxHome);
    } finally {
      await daemon.stop();
    }
  });

  test('AC-2: the first sync reports the available native thread backend', async () => {
    const f = await fixture();
    const daemon = await f.daemon();
    try {
      await waitFor(() => f.fleet.syncs.length >= 1);
      expect(f.fleet.syncs[0].capabilities?.threadBackends).toEqual({ native: ['minimax/MiniMax-M3'], acp: [] });
    } finally {
      await daemon.stop();
    }
  });

  test('AC-12: the first sync speaks protocol 4', async () => {
    const f = await fixture();
    const daemon = await f.daemon();
    try {
      await waitFor(() => f.fleet.syncs.length >= 1);
      expect(f.fleet.syncs[0].protocolVersion).toBe(4);
    } finally {
      await daemon.stop();
    }
  });

  test('AC-3: a THREAD ASSIGN reaches the server as a thread log stream that starts with session_started', async () => {
    const f = await fixture();
    const daemon = await f.daemon();
    try {
      await waitFor(() => f.fleet.syncs.length >= 1);
      f.fleet.queue.push({ commandId: 'c1', type: 'ASSIGN', jobId: 'j1', leaseEpoch: 1, payload: f.assign('j1') });
      await waitFor(() => f.fleet.logPuts.some((put) => put.path.endsWith('/jobs/j1/logs/thread')), { timeoutMs: 20_000 });
      const put = f.fleet.logPuts.find((entry) => entry.path.endsWith('/jobs/j1/logs/thread'));
      expect(JSON.parse(put?.body.split('\n')[0] ?? '{}').type).toBe('session_started');
      expect(daemon.journal.getJob('j1', 1)?.state).toBe('RUNNING');
    } finally {
      await daemon.stop();
    }
  });

  test('AC-4: a RUNNING THREAD job consumes no nax slot', async () => {
    const f = await fixture();
    await f.seedRunningThread();
    const daemon = await f.daemon();
    try {
      await waitFor(() => f.fleet.syncs.length >= 1);
      expect(f.fleet.syncs[0].freeSlots).toBe(2);
    } finally {
      await daemon.stop();
    }
  });

  test('AC-7: the prune pass removes an archived thread directory', async () => {
    const f = await fixture();
    await mkdir(join(f.home.dir, 'threads', 't9'), { recursive: true });
    const daemon = await f.daemon();
    try {
      await waitFor(() => f.fleet.syncs.length >= 1);
      f.fleet.archivedThreadIds = ['t9'];
      await waitFor(() => !existsSync(join(f.home.dir, 'threads', 't9')), { timeoutMs: 10_000 });
    } finally {
      await daemon.stop();
    }
  });

  test('AC-8: the prune pass keeps an archived thread that is still running', async () => {
    const f = await fixture();
    await f.seedRunningThread({ threadId: 't1' });
    await mkdir(join(f.home.dir, 'threads', 't1'), { recursive: true });
    const daemon = await f.daemon();
    try {
      await waitFor(() => f.fleet.syncs.length >= 1);
      f.fleet.archivedThreadIds = ['t1'];
      await waitFor(() => f.fleet.syncs.length >= 2);
      await Bun.sleep(200);   // at least one prune interval with the archived list in hand
      expect(existsSync(join(f.home.dir, 'threads', 't1'))).toBe(true);
    } finally {
      await daemon.stop();
    }
  });

  test('AC-9: the prune pass removes a skill snapshot older than thirty days', async () => {
    const f = await fixture();
    const snapshot = join(f.home.dir, 'skills', 's1', 'a'.repeat(40));
    await mkdir(snapshot, { recursive: true });
    const old = new Date(Date.now() - 31 * 86_400_000);
    await utimes(snapshot, old, old);
    const daemon = await f.daemon();
    try {
      await waitFor(() => !existsSync(snapshot), { timeoutMs: 10_000 });
    } finally {
      await daemon.stop();
    }
  });
});
