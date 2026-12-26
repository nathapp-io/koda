import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AssignPayload, FleetCommandOut, RunnerCapabilities, SyncRequest, SyncResponse, ThreadAssign } from '@nathapp/fleet-protocol';
import type { AgentSession } from '@nathapp/nax-agent';
import { normaliseCatalog, type Catalog } from '@nathapp/nax-ai';
import { parseRunnerConfig, resolveHome } from '../../src/config/runner-config';
import { startDaemon, type DaemonHandle, type DaemonOptions } from '../../src/daemon/daemon';
import { HostExecutor, type HostExecutorDeps } from '../../src/executor/host-executor';
import { Journal } from '../../src/journal/journal';
import { createMemoryLogger } from '../../src/logger';
import { ServerClient, type FetchFn } from '../../src/sync/http';
import { SyncLoop, type SyncLoopDeps } from '../../src/sync/sync-loop';
import type { ThreadHostDeps } from '../../src/thread/thread-job-run';
import { FakeExecutor } from '../helpers/fake-executor';
import type { JobRow } from '../../src/journal/types';
import { FakeNaxCli, TIMED_OUT } from '../helpers/fake-nax-cli';
import { isolateGit, makeOrigin } from '../helpers/git-fixture';
import { makeTempDirs } from '../helpers/tmp';
import { waitFor } from '../helpers/wait';

beforeAll(() => isolateGit());

const tmp = makeTempDirs();
afterEach(() => tmp.cleanup());

const threadAssign = (jobId: string): AssignPayload & { thread: ThreadAssign } => {
  const thread: ThreadAssign = {
    threadId: `thread-${jobId}`, action: 'SESSION', feature: 'brainstorm-x', resume: false,
    instructions: 'be helpful', backend: { kind: 'native', model: 'minimax/MiniMax-M3' }, skills: [], initialMessage: null,
  };
  return {
    jobId, command: 'THREAD', repo: { provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: 'file:///repo' },
    ref: 'main', feature: `thread-${jobId}`, planFrom: null, profiles: [], maxCostUsd: '5', bashMode: 'raw',
    approvalTimeoutSec: 600, gitIdentity: { name: 'bot', email: 'bot@example.test' }, thread,
  };
};

const response: SyncResponse = { jobAcks: [], commands: [], gitTokens: [], gitTokenErrors: [], unknownJobIds: [] };

describe('US-005 thread native model catalog', () => {
  const catalog = async (): Promise<Catalog> => normaliseCatalog([{
    id: 'openai-codex', baseUrl: 'https://example.invalid', auth: { kind: 'api-key' }, defaultProtocol: 'openai-completions',
    models: [{ id: 'c', protocol: 'openai-completions', supportsTools: true, pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, thinkingLevels: [] }],
  }]);

  test('AC-1: includes eligible provider catalog models beside configured tiers', async () => {
    const base = await tmp.make('thread-native-catalog');
    await writeFile(join(base, 'config.json'), JSON.stringify({ models: { native: { balanced: 'openai-codex/configured' } } }));
    const report = { credentials: [{ providerId: 'openai-codex', available: true }] } as RunnerCapabilities;
    const models = await (await import('../../src/thread/thread-host')).threadNativeModels(base, () => report, catalog)();
    expect(models.models).toContain('openai-codex/c');
    expect(models.configured).toEqual(['openai-codex/configured']);
  });

  test('AC-2: catalog load rejection retains the configured models', async () => {
    const base = await tmp.make('thread-native-catalog-fallback');
    await writeFile(join(base, 'config.json'), JSON.stringify({ models: { native: { balanced: 'openai-codex/configured' } } }));
    const report = { credentials: [{ providerId: 'openai-codex', available: true }] } as RunnerCapabilities;
    let loaded = false;
    const models = await (await import('../../src/thread/thread-host')).threadNativeModels(base, () => report, async () => { loaded = true; throw new Error('offline'); })();
    expect(loaded).toBe(true);
    expect(models.models).toEqual(models.configured ?? []);
    expect(models.models).toEqual(['openai-codex/configured']);
  });

  test('AC-3: null capability report returns exactly the empty legacy model set', async () => {
    const base = await tmp.make('thread-native-catalog-no-report');
    const models = await (await import('../../src/thread/thread-host')).threadNativeModels(base, () => null, catalog)();
    expect(models).toEqual({ models: [], defaultModel: null });
    expect(models).not.toHaveProperty('configured');
    expect(models).not.toHaveProperty('catalogOverrides');
  });
});

describe('US-007 daemon thread wiring', () => {
  test('US-007 AC-5: activeCountExcluding omits active THREAD jobs and counts active RUN jobs', () => {
    const journal = Journal.open(':memory:');
    try {
      const run: AssignPayload = {
        jobId: 'run-1', command: 'RUN', repo: { provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: 'file:///repo' },
        ref: 'main', feature: 'run', planFrom: null, profiles: [], maxCostUsd: '5', bashMode: 'raw', approvalTimeoutSec: 600,
        gitIdentity: { name: 'bot', email: 'bot@example.test' },
      };
      journal.insertJob({ assign: run, leaseEpoch: 1, repoKey: 'acme/app', jobDir: '/work/run' });
      journal.insertJob({ assign: threadAssign('thread-1'), leaseEpoch: 1, repoKey: 'acme/app', jobDir: '/work/thread' });
      const countExcluding = Reflect.get(journal, 'activeCountExcluding');
      expect(typeof countExcluding).toBe('function');
      if (typeof countExcluding === 'function') expect(Reflect.apply(countExcluding, journal, ['THREAD'])).toBe(1);
    } finally {
      journal.close();
    }
  });

  test('US-007 AC-6: SyncLoop forwards archived thread IDs received from the server', async () => {
    const journal = Journal.open(':memory:');
    const archived: string[][] = [];
    const emptyCaps = null;
    const deps: SyncLoopDeps = {
      client: { sync: async (_request: SyncRequest) => ({ ...response, archivedThreadIds: ['t1'] }) },
      journal, bootId: 'boot', daemonVersion: 'test', freeSlots: () => 2,
      capabilityReport: () => emptyCaps, onCapabilitiesSent: () => undefined,
      handleCommands: async () => [], abandonUnknown: async () => undefined,
      tokenRequests: () => [], onTokens: () => undefined,
      // US-008: the daemon's loop also carries the provider-key cache; here nothing is queued.
      providerRequests: () => [], onProviderKeys: () => undefined,
      onStop: () => undefined,
      log: createMemoryLogger(), sleep: async () => undefined, random: () => 0.5, nowMs: () => 0, minGapMs: 0,
      ...({ onArchivedThreads: (ids: readonly string[]) => archived.push([...ids]) }),
    };
    const loop = new SyncLoop(deps);
    try {
      await loop.syncOnce();
      expect(archived).toEqual([['t1']]);
    } finally {
      loop.stop();
      journal.close();
    }
  });

  test('US-007 AC-10: native model reporting filters configured tiers by latest available credentials', async () => {
    const base = await tmp.make('native-models');
    await writeFile(join(base, 'config.json'), JSON.stringify({ models: { native: { fast: 'minimax/MiniMax-M2.7', balanced: 'zai/glm-5' } } }));
    const caps = {
      credentials: [
        { providerId: 'minimax', available: true },
        { providerId: 'zai', available: false },
      ],
    } as RunnerCapabilities;
    const loaded = await import('../../src/thread/native-models');
    const modulePath = '../../src/thread/thread-host';
    const hostModule = await import(modulePath).catch(() => ({}));
    const makeNativeModels = Reflect.get(hostModule, 'threadNativeModels');
    expect(typeof makeNativeModels).toBe('function');
    if (typeof makeNativeModels === 'function') {
      const nativeModels = Reflect.apply(makeNativeModels, undefined, [base, () => caps, async () => { throw new Error('catalog disabled in fixture'); }]);
      expect(typeof nativeModels).toBe('function');
      if (typeof nativeModels === 'function') {
        const models: unknown = await Reflect.apply(nativeModels, undefined, []);
        expect(typeof models).toBe('object');
        if (typeof models === 'object' && models !== null) expect(Reflect.get(models, 'models')).toEqual(['minimax/MiniMax-M2.7']);
      }
    }
    expect(loaded.readNativeModels).toBeDefined();
  });

  test('US-007 AC-11: native model reporting with no capability report has no models or default', async () => {
    const base = await tmp.make('empty-native-models');
    await mkdir(base, { recursive: true });
    const modulePath = '../../src/thread/thread-host';
    const loaded = await import(modulePath).catch(() => ({}));
    const makeNativeModels = Reflect.get(loaded, 'threadNativeModels');
    expect(typeof makeNativeModels).toBe('function');
    if (typeof makeNativeModels === 'function') {
      const nativeModels = Reflect.apply(makeNativeModels, undefined, [base, () => null]);
      expect(typeof nativeModels).toBe('function');
      if (typeof nativeModels === 'function') {
        const models: unknown = await Reflect.apply(nativeModels, undefined, []);
        expect(models).toEqual({ models: [], defaultModel: null });
      }
    }
  });
});

describe('US-011 daemon thread provider keys wiring', () => {
  const envelope = (data: unknown): Response =>
    new Response(JSON.stringify({ ret: 0, data }), { status: 200, headers: { 'content-type': 'application/json' } });

  /** The daemon's own fetch seam: /me and /sync answer, so the start needs no listening server. */
  const daemonFetch = (): FetchFn => async (url) => {
    if (url.endsWith('/me')) return envelope({ id: 'r1', name: 'box', labels: [], capacity: 2, enabled: true });
    if (url.endsWith('/sync')) return envelope({ jobAcks: [], commands: [], gitTokens: [], gitTokenErrors: [], unknownJobIds: [] });
    return envelope({ content: 'unexpected', isError: true });
  };

  test('US-011: the daemon builds the thread session factory with its own argv, so a session helper is this runner', async () => {
    const base = await tmp.make('thread-provider-keys-wiring');
    const home = resolveHome({}, join(base, 'home'));
    // The unix socket path cap (100 bytes) rules out a child of the sandbox's deep $TMPDIR.
    const socketDir = join(tmpdir(), 'kw');
    const config = parseRunnerConfig({
      serverUrl: 'http://127.0.0.1:9', workspaceRoot: join(base, 'ws'), naxHome: join(base, 'naxhome'),
      jobRetentionDays: 1, socketDir,
    }, {});
    const identity = { runnerId: 'r1', apiKey: 'kr_test', serverUrl: config.serverUrl, name: 'box', enrolledAt: '2026-10-01T00:00:00.000Z' };
    const daemon = await startDaemon({
      home, config, identity, log: createMemoryLogger(), fetchFn: daemonFetch(),
      nax: new FakeNaxCli({ version: '0.83.1' }), selfCommand: ['/k/koda-runner'],
      tuning: { syncMinGapMs: 5, statusPollMs: 5, syncTimeoutMs: 2_000, ackPollMs: 5 }, executorFactory: () => new FakeExecutor(),
    });
    try {
      const deps = Reflect.get(daemon.supervisor, 'deps') as { threads?: { host: ThreadHostDeps } };
      const sessions = deps.threads?.host.sessions;
      expect(sessions).toBeDefined();
      // The factory's own argv is the one `vault enable` writes into nax's config and a thread's exec helper runs.
      expect(Reflect.get(sessions as object, 'self')).toEqual(['/k/koda-runner']);
      // What the daemon's sessions deny to their commands holds the folder its credential sockets are in.
      const options = Reflect.get(sessions as object, 'options') as { privatePaths: () => Promise<readonly string[]> };
      expect(await options.privatePaths()).toContain(await realpath(socketDir));
    } finally {
      await daemon.stop();
      await rm(socketDir, { recursive: true, force: true });
    }
  });
});

describe('US-012 daemon thread images wiring', () => {
  const envelope = (data: unknown): Response =>
    new Response(JSON.stringify({ ret: 0, data }), { status: 200, headers: { 'content-type': 'application/json' } });

  /** The daemon's own fetch seam: /me and /sync answer, so the start needs no listening server. */
  const daemonFetch = (): FetchFn => async (url) => {
    if (url.endsWith('/me')) return envelope({ id: 'r1', name: 'box', labels: [], capacity: 2, enabled: true });
    if (url.endsWith('/sync')) return envelope({ jobAcks: [], commands: [], gitTokens: [], gitTokenErrors: [], unknownJobIds: [] });
    return envelope({ content: 'unexpected', isError: true });
  };

  test('US-012: the thread host image transport reaches ServerClient.getThreadImage with the same arguments', async () => {
    const base = await tmp.make('thread-images-wiring');
    const home = resolveHome({}, join(base, 'home'));
    // The unix socket path cap (100 bytes) rules out a child of the sandbox's deep $TMPDIR.
    const socketDir = join(tmpdir(), 'ki');
    // No capabilities block: the runner asks nax, which is what gives it a thread host at all.
    const config = parseRunnerConfig({
      serverUrl: 'http://127.0.0.1:9', workspaceRoot: join(base, 'ws'), naxHome: join(base, 'naxhome'),
      jobRetentionDays: 1, socketDir,
    }, {});
    const identity = { runnerId: 'r1', apiKey: 'kr_test', serverUrl: config.serverUrl, name: 'box', enrolledAt: '2026-10-01T00:00:00.000Z' };
    const seen: Array<{ jobId: string; leaseEpoch: number; imageId: string; signal?: AbortSignal }> = [];
    const original = ServerClient.prototype.getThreadImage;
    ServerClient.prototype.getThreadImage = async function (args) {
      seen.push(args);
      return new Uint8Array([1, 2, 3]);
    };
    const daemon = await startDaemon({
      home, config, identity, log: createMemoryLogger(), fetchFn: daemonFetch(), nax: new FakeNaxCli({ version: '0.83.1' }),
      tuning: { syncMinGapMs: 5, statusPollMs: 5, syncTimeoutMs: 2_000, ackPollMs: 5 }, executorFactory: () => new FakeExecutor(),
    });
    try {
      const deps = Reflect.get(daemon.supervisor, 'deps') as { threads?: { host: ThreadHostDeps } };
      const fetcher = deps.threads?.host.threadImages;
      expect(typeof fetcher?.fetch).toBe('function');
      if (fetcher === undefined) return;
      const signal = new AbortController().signal;
      const bytes = await fetcher.fetch({ jobId: 'j1', leaseEpoch: 3, imageId: 'img-1', signal });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ jobId: 'j1', leaseEpoch: 3, imageId: 'img-1' });
      expect(seen[0]?.signal).toBe(signal);
      expect(Array.from(bytes)).toEqual([1, 2, 3]);
    } finally {
      ServerClient.prototype.getThreadImage = original;
      await daemon.stop();
      await rm(socketDir, { recursive: true, force: true });
    }
  });

  test('mock-publish: the thread host mock transport reaches ServerClient.getThreadMock with the same arguments', async () => {
    const base = await tmp.make('thread-mocks-wiring');
    const home = resolveHome({}, join(base, 'home'));
    // The unix socket path cap (100 bytes) rules out a child of the sandbox's deep $TMPDIR.
    const socketDir = join(tmpdir(), 'km');
    // No capabilities block: the runner asks nax, which is what gives it a thread host at all.
    const config = parseRunnerConfig({
      serverUrl: 'http://127.0.0.1:9', workspaceRoot: join(base, 'ws'), naxHome: join(base, 'naxhome'),
      jobRetentionDays: 1, socketDir,
    }, {});
    const identity = { runnerId: 'r1', apiKey: 'kr_test', serverUrl: config.serverUrl, name: 'box', enrolledAt: '2026-10-01T00:00:00.000Z' };
    const seen: Array<{ jobId: string; leaseEpoch: number; mockId: string; version: number; signal?: AbortSignal }> = [];
    const original = ServerClient.prototype.getThreadMock;
    ServerClient.prototype.getThreadMock = async function (args) {
      seen.push(args);
      return new Uint8Array([1, 2, 3]);
    };
    const daemon = await startDaemon({
      home, config, identity, log: createMemoryLogger(), fetchFn: daemonFetch(), nax: new FakeNaxCli({ version: '0.83.1' }),
      tuning: { syncMinGapMs: 5, statusPollMs: 5, syncTimeoutMs: 2_000, ackPollMs: 5 }, executorFactory: () => new FakeExecutor(),
    });
    try {
      const deps = Reflect.get(daemon.supervisor, 'deps') as { threads?: { host: ThreadHostDeps } };
      const fetcher = deps.threads?.host.threadMocks;
      expect(typeof fetcher?.fetch).toBe('function');
      if (fetcher === undefined) return;
      const signal = new AbortController().signal;
      const bytes = await fetcher.fetch({ jobId: 'j1', leaseEpoch: 3, mockId: 'mock_1', version: 2, signal });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ jobId: 'j1', leaseEpoch: 3, mockId: 'mock_1', version: 2 });
      expect(seen[0]?.signal).toBe(signal);
      expect(Array.from(bytes)).toEqual([1, 2, 3]);
    } finally {
      ServerClient.prototype.getThreadMock = original;
      await daemon.stop();
      await rm(socketDir, { recursive: true, force: true });
    }
  });
});

describe('US-006 daemon koda tools wiring', () => {
  const emptyEnvelope = (data: unknown, status = 200): Response =>
    new Response(JSON.stringify({ ret: 0, data }), { status, headers: { 'content-type': 'application/json' } });

  /** The daemon's own fetch seam: /me and /sync answer, so the start needs no listening server. */
  const daemonFetch = (): FetchFn => async (url) => {
    if (url.endsWith('/me')) return emptyEnvelope({ id: 'r1', name: 'box', labels: [], capacity: 2, enabled: true });
    if (url.endsWith('/sync')) return emptyEnvelope({ jobAcks: [], commands: [], gitTokens: [], gitTokenErrors: [], unknownJobIds: [] });
    return emptyEnvelope({ content: 'unexpected', isError: true });
  };

  test('US-006 kodaTools AC-13: the thread host caller reaches ServerClient.callKodaTool with the same arguments', async () => {
    const base = await tmp.make('koda-tool-wiring');
    const home = resolveHome({}, join(base, 'home'));
    // A unix socket path is capped at 100 bytes, and a child of this run's scratch root would be over the cap
    // (TMPDIR is deep under the nax sandbox), so the daemon gets the shortest temp directory that still fits.
    const socketDir = join(tmpdir(), 'kw');
    // No capabilities block: the runner asks nax, which is what gives it a thread host at all.
    const config = parseRunnerConfig({
      serverUrl: 'http://127.0.0.1:9', workspaceRoot: join(base, 'ws'), naxHome: join(base, 'naxhome'),
      jobRetentionDays: 1, socketDir,
    }, {});
    const identity = { runnerId: 'r1', apiKey: 'kr_test', serverUrl: config.serverUrl, name: 'box', enrolledAt: '2026-10-01T00:00:00.000Z' };
    const seen: Array<{ jobId: string; leaseEpoch: number; name: string; toolCallId: string; input: unknown; signal?: AbortSignal }> = [];
    const original = ServerClient.prototype.callKodaTool;
    ServerClient.prototype.callKodaTool = async function (args) {
      seen.push(args);
      return { content: 'ticket WEB-1', isError: false };
    };
    const daemon = await startDaemon({
      home, config, identity, log: createMemoryLogger(), fetchFn: daemonFetch(), nax: new FakeNaxCli({ version: '0.83.1' }),
      tuning: { syncMinGapMs: 5, statusPollMs: 5, syncTimeoutMs: 2_000, ackPollMs: 5 }, executorFactory: () => new FakeExecutor(),
    });
    try {
      const deps = Reflect.get(daemon.supervisor, 'deps') as { threads?: { host: ThreadHostDeps } };
      const caller = deps.threads?.host.kodaTools;
      expect(typeof caller?.call).toBe('function');
      if (caller === undefined) return;
      const args = { jobId: 'j1', leaseEpoch: 3, name: 'koda_get_ticket', toolCallId: 'c1', input: { ref: 'WEB-1' }, signal: new AbortController().signal };
      const answer = await caller.call(args);
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ jobId: 'j1', leaseEpoch: 3, name: 'koda_get_ticket', toolCallId: 'c1', input: { ref: 'WEB-1' } });
      expect(seen[0]?.signal).toBe(args.signal);
      expect(answer).toEqual({ content: 'ticket WEB-1', isError: false });
    } finally {
      ServerClient.prototype.callKodaTool = original;
      await daemon.stop();
      await rm(socketDir, { recursive: true, force: true });
    }
  });
});

describe('US-004 daemon thread spec version wiring', () => {
  const envelope = (data: unknown): Response =>
    new Response(JSON.stringify({ ret: 0, data }), { status: 200, headers: { 'content-type': 'application/json' } });

  /** The daemon's own fetch seam: /me and /sync answer, so the start needs no listening server. */
  const daemonFetch = (): FetchFn => async (url) => {
    if (url.endsWith('/me')) return envelope({ id: 'r1', name: 'box', labels: [], capacity: 2, enabled: true });
    if (url.endsWith('/sync')) return envelope({ jobAcks: [], commands: [], gitTokens: [], gitTokenErrors: [], unknownJobIds: [] });
    return envelope({ content: 'unexpected', isError: true });
  };

  test('US-005 AC-3: the thread host refusal report reaches ServerClient with the same arguments', async () => {
    const base = await tmp.make('thread-spec-wiring');
    const home = resolveHome({}, join(base, 'home'));
    // The unix socket path cap (100 bytes) rules out a child of the sandbox's deep $TMPDIR.
    const socketDir = join(tmpdir(), 'ks');
    // No capabilities block: the runner asks nax, which is what gives it a thread host at all.
    const config = parseRunnerConfig({
      serverUrl: 'http://127.0.0.1:9', workspaceRoot: join(base, 'ws'), naxHome: join(base, 'naxhome'),
      jobRetentionDays: 1, socketDir,
    }, {});
    const identity = { runnerId: 'r1', apiKey: 'kr_test', serverUrl: config.serverUrl, name: 'box', enrolledAt: '2026-10-01T00:00:00.000Z' };
    const seen: Array<{ jobId: string; leaseEpoch: number; repoId?: string; sha256: string; content: string }> = [];
    const refusalCalls: Array<{ jobId: string; leaseEpoch: number; repoId?: string; reason: 'too_large' | 'not_text' | 'unreadable'; bytes?: number }> = [];
    const original = ServerClient.prototype.uploadThreadSpecVersion;
    const originalReport = ServerClient.prototype.reportThreadSpecRefusal;
    ServerClient.prototype.reportThreadSpecRefusal = async function (args) {
      refusalCalls.push(args);
      return { ok: true };
    };
    ServerClient.prototype.uploadThreadSpecVersion = async function (args) {
      seen.push(args);
      return { ok: true, version: 1, created: true };
    };
    const daemon = await startDaemon({
      home, config, identity, log: createMemoryLogger(), fetchFn: daemonFetch(), nax: new FakeNaxCli({ version: '0.83.1' }),
      tuning: { syncMinGapMs: 5, statusPollMs: 5, syncTimeoutMs: 2_000, ackPollMs: 5 }, executorFactory: () => new FakeExecutor(),
    });
    try {
      const deps = Reflect.get(daemon.supervisor, 'deps') as { threads?: { host: ThreadHostDeps } };
      const upload = deps.threads?.host.uploadThreadSpecVersion;
      expect(typeof upload).toBe('function');
      if (upload === undefined) return;
      const answer = await upload({ jobId: 'j1', leaseEpoch: 3, repoId: 'r1', sha256: 'a'.repeat(64), content: 'abc' });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ jobId: 'j1', leaseEpoch: 3, repoId: 'r1', sha256: 'a'.repeat(64), content: 'abc' });
      expect(answer).toEqual({ ok: true, version: 1, created: true });
      const report = deps.threads?.host.reportThreadSpecRefusal;
      expect(typeof report).toBe('function');
      await report?.({ jobId: 'j2', leaseEpoch: 4, repoId: 'R2', reason: 'too_large', bytes: 300000 });
      expect(refusalCalls).toEqual([{ jobId: 'j2', leaseEpoch: 4, repoId: 'R2', reason: 'too_large', bytes: 300000 }]);
    } finally {
      ServerClient.prototype.uploadThreadSpecVersion = original;
      ServerClient.prototype.reportThreadSpecRefusal = originalReport;
      await daemon.stop();
      await rm(socketDir, { recursive: true, force: true });
    }
  });
});

/**
 * US-004 AC-5..AC-8: the idle wake through the production seam. `startDaemon` builds the real `SyncLoop` and the
 * real `Supervisor`; only the thread session and the server are fakes. The session's turn is held open until the
 * test releases it, so the run is genuinely in flight while the loop holds its idle long poll, and the server's
 * fetch keeps an idle `/sync` open the way the API's long poll does — retaining the signal the loop aborted it with.
 */
describe('US-004 idle wake through the daemon', () => {
  /** One `/sync` the fake server held open, with the signal the daemon sent and whether it was aborted. */
  interface HeldSync {
    readonly body: SyncRequest;
    readonly signal?: AbortSignal;
    aborted: boolean;
  }

  /**
   * Controlled transport: hold only polls SyncLoop considers abortable (`inflightIdle`), and
   * reject on abort to simulate a wake. Unlike the API, answer housekeeping-only requests
   * immediately so the test never waits on a poll the loop cannot wake.
   */
  function controlledFleet() {
    const syncs: SyncRequest[] = [];
    const held: HeldSync[] = [];
    const queue: FleetCommandOut[] = [];
    const isIdle = (body: SyncRequest): boolean =>
      body.jobs.length === 0 && body.commandAcks.length === 0 && body.tokenRequests.length === 0
      && (body.providerRequests ?? []).length === 0 && body.housekeeping === undefined;
    const envelope = (data: unknown): Response =>
      new Response(JSON.stringify({ ret: 0, data }), { headers: { 'content-type': 'application/json' } });
    const fetchFn: FetchFn = async (url, init) => {
      const target = new URL(url);
      if (target.pathname.endsWith('/me')) return envelope({ id: 'r1', name: 'box', labels: [], capacity: 2, enabled: true });
      if (target.pathname.endsWith('/sync')) {
        const body = JSON.parse(String(init?.body)) as SyncRequest;
        syncs.push(body);
        if (isIdle(body) && queue.length === 0) {
          const entry: HeldSync = { body, signal: init?.signal ?? undefined, aborted: false };
          held.push(entry);
          return await new Promise<Response>((_resolve, reject) => {
            entry.signal?.addEventListener('abort', () => {
              entry.aborted = true;
              reject(Object.assign(new Error('the long poll was aborted'), { name: 'AbortError' }));
            });
          });
        }
        const response: SyncResponse = {
          jobAcks: body.jobs.map((job) => ({ jobId: job.jobId, ackedSeq: job.events.at(-1)?.seq ?? 0 })),
          commands: queue.splice(0),
          gitTokens: body.tokenRequests.map((request) => ({
            jobId: request.jobId, token: 'tok', expiresAt: new Date(Date.now() + 3_600_000).toISOString(), username: 'x-access-token' as const,
          })),
          gitTokenErrors: [], unknownJobIds: [],
        };
        return envelope(response);
      }
      if (target.pathname.includes('/logs/')) {
        const bytes = Buffer.from(await new Response(init?.body).arrayBuffer());
        return envelope({ outcome: target.searchParams.has('final') ? 'complete' : 'appended', size: bytes.length });
      }
      return envelope({});
    };
    return { fetchFn, syncs, held, queue };
  }

  interface ControlledDaemon {
    readonly daemon: DaemonHandle;
    readonly fleet: ReturnType<typeof controlledFleet>;
    /** True once the session's `send` was called; the turn stays open until `release`. */
    readonly turn: { started: boolean; release: () => void };
    readonly socketDir: string;
  }

  /**
   * A started daemon over a real `file://` origin, a scripted nax and a fake session whose turn hangs on a gate.
   * The THREAD ASSIGN is queued before the start, so the first sync delivers it.
   */
  async function controlledDaemon(): Promise<ControlledDaemon> {
    const base = await tmp.make('idle-wake');
    const naxHome = join(base, 'naxhome');
    const workspaceRoot = join(base, 'ws');
    await mkdir(naxHome);
    await mkdir(workspaceRoot);
    await writeFile(join(naxHome, 'config.json'), JSON.stringify({ models: { native: { balanced: 'minimax/MiniMax-M3' } } }));
    const origin = await makeOrigin(base, 'origin', { files: { 'README.md': 'hello\n' } });
    const home = resolveHome({}, join(base, 'home'));
    // The unix socket path cap (100 bytes, socket name included) rules out a long prefix: `sXXXXXX` under TMPDIR.
    const socketDir = await mkdtemp(join(tmpdir(), 's'));
    const config = parseRunnerConfig({ serverUrl: 'http://127.0.0.1:9', workspaceRoot, naxHome, socketDir, jobRetentionDays: 1 }, {});
    const fleet = controlledFleet();
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const turn = { started: false, release: () => release() };
    const session = {
      id: 'session-1', backend: { kind: 'native' }, lastTurn: undefined,
      send: () => {
        turn.started = true;
        return (async function* () {
          await gate;
          yield { type: 'turn_end', status: 'completed' };
        })();
      },
      answer: () => 'accepted', cancel: () => undefined, close: async () => undefined,
    } as unknown as AgentSession;
    const payload = threadAssign('j1');
    fleet.queue.push({
      commandId: 'c1', type: 'ASSIGN', jobId: 'j1', leaseEpoch: 1,
      payload: {
        ...payload, repo: { ...payload.repo, cloneUrl: origin.url },
        thread: { ...payload.thread, initialMessage: { messageId: 'm1', text: 'hi' } },
      },
    });
    const sessions: NonNullable<DaemonOptions['threadSessions']> = { open: async () => ({ ok: true, session, resumed: false }) };
    const daemon = await startDaemon({
      home, config, identity: { runnerId: 'r1', apiKey: 'kr_test', serverUrl: config.serverUrl, name: 'box', enrolledAt: '2026-10-01T00:00:00.000Z' },
      fetchFn: fleet.fetchFn, nax: new FakeNaxCli({ version: '0.86.0', auth: [{ providerId: 'minimax', available: true, stored: null, ambient: true }] }),
      executorFactory: () => new FakeExecutor(), log: createMemoryLogger(),
      selfCommand: [process.execPath, join(import.meta.dir, '../../src/main.ts')],
      tuning: { syncMinGapMs: 5, statusPollMs: 5, ackPollMs: 5, syncTimeoutMs: 8_000, pruneIntervalMs: 600_000 },
      threadSessions: sessions, allowLocalCloneUrls: true,
    });
    return { daemon, fleet, turn, socketDir };
  }

  /** The most recent held idle poll that is still open, if any. */
  const openHeld = (fleet: ReturnType<typeof controlledFleet>): HeldSync | undefined =>
    fleet.held.filter((entry) => !entry.aborted).at(-1);

  test('AC-5, AC-6: a completed turn aborts the held idle poll and the next sync reports idleThreadSessions 1', async () => {
    const f = await controlledDaemon();
    try {
      await waitFor(() => f.turn.started, { timeoutMs: 20_000, message: 'the thread turn never started' });
      await waitFor(() => openHeld(f.fleet) !== undefined, { timeoutMs: 20_000, message: 'the daemon never reached an open idle poll' });
      const held = openHeld(f.fleet);
      expect(held?.body.idleThreadSessions).toBe(0);
      expect(held?.aborted).toBe(false);
      f.turn.release();                       // the turn completes while that poll is in flight
      await waitFor(() => held?.aborted === true, { timeoutMs: 3_000, message: 'the in-flight idle poll was not aborted when the turn completed' });
      expect(held?.signal?.aborted).toBe(true);
      await waitFor(() => f.fleet.syncs.some((body) => body.idleThreadSessions === 1), { timeoutMs: 5_000, message: 'no sync reported the idle session' });
    } finally {
      f.turn.release();
      await f.daemon.stop();
      await rm(f.socketDir, { recursive: true, force: true });
    }
  }, 30_000);

  for (const mode of ['stop', 'crash'] as const) {
    test(`AC-${mode === 'stop' ? '7' : '8'}: ${mode} removes the idle subscription and starts no further sync`, async () => {
      const f = await controlledDaemon();
      try {
        await waitFor(() => f.turn.started, { timeoutMs: 20_000, message: 'the thread turn never started' });
        const listeners = (): Set<() => void> => Reflect.get(f.daemon.supervisor, 'threadIdleListeners') as Set<() => void>;
        await waitFor(() => openHeld(f.fleet) !== undefined, { timeoutMs: 20_000, message: 'no idle poll before shutdown' });
        // Check the real registry, not a callback saved before shutdown: removing an unsubscribe must fail here.
        expect(listeners().size).toBe(1);
        const count = f.fleet.syncs.length;
        if (mode === 'stop') {
          const stopping = f.daemon.stop();
          expect(listeners().size).toBe(0);
          f.turn.release();                     // the outstanding turn settles while the stop drains
          await stopping;
        } else {
          f.daemon.crash();
          expect(listeners().size).toBe(0);
          f.turn.release();                     // a halted turn settles without rearming its idle timer
          await f.daemon.supervisor.idle();
        }
        await Bun.sleep(150);
        expect(f.fleet.syncs.length).toBe(count);
      } finally {
        f.turn.release();
        if (mode === 'stop') await f.daemon.stop(); else f.daemon.crash();
        await f.daemon.supervisor.idle();
        await rm(f.socketDir, { recursive: true, force: true });
      }
    }, 30_000);
  }
});

describe('daemon nax command wiring', () => {
  const envelope = (data: unknown): Response =>
    new Response(JSON.stringify({ ret: 0, data }), { status: 200, headers: { 'content-type': 'application/json' } });

  const daemonFetch = (): FetchFn => async (url) => {
    if (url.endsWith('/me')) return envelope({ id: 'r1', name: 'box', labels: [], capacity: 2, enabled: true });
    return envelope({ jobAcks: [], commands: [], gitTokens: [], gitTokenErrors: [], unknownJobIds: [] });
  };

  test('a static-mode runner asks nax again when the config call for the deny list times out', async () => {
    const base = await tmp.make('static-retry-wiring');
    const socketDir = join(tmpdir(), 'ks');
    const parsed = parseRunnerConfig({
      serverUrl: 'http://127.0.0.1:9', workspaceRoot: join(base, 'ws'), naxHome: join(base, 'naxhome'),
      naxCommand: ['nax'], jobRetentionDays: 1, socketDir,
    }, {});
    const config = { ...parsed, capabilities: {
      agents: ['native'], tools: { git: true, gh: false, glab: false }, executors: [], nax: { version: '0.83.1', protocols: ['native' as const] },
      sandbox: { available: true }, credentials: [], profiles: {},
    } };
    const identity = { runnerId: 'r1', apiKey: 'kr_test', serverUrl: config.serverUrl, name: 'box', enrolledAt: '2026-10-01T00:00:00.000Z' };
    const nax = new FakeNaxCli({ config: { default: TIMED_OUT } });
    let executorDeps: HostExecutorDeps | undefined;
    const daemon = await startDaemon({
      home: resolveHome({}, join(base, 'home')), config, identity, log: createMemoryLogger(), fetchFn: daemonFetch(), nax,
      tuning: { syncMinGapMs: 5, statusPollMs: 5, syncTimeoutMs: 2_000, ackPollMs: 5, jobCheckRetryBackoffMs: 1 },
      hostExecutor: (deps) => { executorDeps = deps; return new HostExecutor(deps); },
    });
    try {
      const job = { assign: { command: 'RUN', profiles: [] } } as unknown as JobRow;
      const verdict = await executorDeps?.jobCheck?.check(job, base);
      expect(verdict).toMatchObject({ ok: false, reason: 'sandbox rules not readable' });
      expect(nax.calls.filter((call) => call.args[0] === 'config')).toHaveLength(3);
    } finally {
      await daemon.stop();
      await rm(socketDir, { recursive: true, force: true });
    }
  });

  test('the probe, the checks and the executor start nax with the neutral Bun configuration', async () => {
    const base = await tmp.make('nax-command-wiring');
    const home = resolveHome({}, join(base, 'home'));
    const socketDir = join(tmpdir(), 'kn');
    const calls = join(base, 'calls.log');
    // A nax that records how Bun started it, then answers as the fake nax.
    const nax = join(base, 'nax.ts');
    await writeFile(nax, `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ flags: process.execArgv, command: process.argv[2] }) + '\\n');
await import(${JSON.stringify(join(import.meta.dir, '..', 'fixtures', 'fake-nax.ts'))});
`);
    const config = parseRunnerConfig({
      serverUrl: 'http://127.0.0.1:9', workspaceRoot: join(base, 'ws'), naxHome: join(base, 'naxhome'),
      naxCommand: [process.execPath, nax], jobRetentionDays: 1, socketDir,
    }, {});
    const identity = { runnerId: 'r1', apiKey: 'kr_test', serverUrl: config.serverUrl, name: 'box', enrolledAt: '2026-10-01T00:00:00.000Z' };
    let executorDeps: HostExecutorDeps | undefined;
    const daemon = await startDaemon({
      home, config, identity, log: createMemoryLogger(), fetchFn: daemonFetch(),
      tuning: { syncMinGapMs: 5, statusPollMs: 5, syncTimeoutMs: 2_000, ackPollMs: 5 },
      hostExecutor: (deps) => { executorDeps = deps; return new HostExecutor(deps); },
    });
    try {
      const flags = ['--config=/dev/null', '--no-env-file'];
      const started = (await readFile(calls, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { flags: string[]; command: string });
      expect(started.map((call) => call.command)).toEqual(expect.arrayContaining(['--version', 'trust']));
      for (const call of started) expect(call.flags).toEqual(flags);
      expect(executorDeps?.config.naxCommand).toEqual([process.execPath, ...flags, nax]);
      expect(executorDeps?.shownNaxCommand).toEqual([process.execPath, nax]);
    } finally {
      await daemon.stop();
      await rm(socketDir, { recursive: true, force: true });
    }
  });
});
