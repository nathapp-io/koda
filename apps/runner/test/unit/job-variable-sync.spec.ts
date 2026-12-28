// apps/runner/test/unit/job-variable-sync.spec.ts
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FleetCommandOut, SyncRequest, SyncResponse } from '@nathapp/fleet-protocol';
import { parseRunnerConfig, resolveHome } from '../../src/config/runner-config';
import type { CredentialBroker } from '../../src/credentials/broker';
import { startDaemon } from '../../src/daemon/daemon';
import { createGit } from '../../src/executor/git';
import { HostExecutor, type HostExecutorDeps } from '../../src/executor/host-executor';
import type { SpawnNaxOptions } from '../../src/executor/nax-process';
import { Journal } from '../../src/journal/journal';
import { createMemoryLogger } from '../../src/logger';
import type { FetchFn } from '../../src/sync/http';
import { assignFor } from '../helpers/assign';
import { within } from '../helpers/deadline';
import { FakeExecutor } from '../helpers/fake-executor';
import { isolateGit, makeOrigin } from '../helpers/git-fixture';
import { NO_APPROVALS } from '../helpers/no-approvals';
import { makeTempDirs } from '../helpers/tmp';
import { waitFor } from '../helpers/wait';

const tmp = makeTempDirs();
beforeAll(() => isolateGit());
afterAll(() => tmp.cleanup());

const SENTINEL = 'sentinel-job-variable-value';
const empty: SyncResponse = { jobAcks: [], commands: [], gitTokens: [], gitTokenErrors: [], unknownJobIds: [] };
const envelope = (data: unknown): Response =>
  new Response(JSON.stringify({ ret: 0, data }), { status: 200, headers: { 'content-type': 'application/json' } });

/** A daemon over a fake fetch that answers variable requests with `answer`; its broker is what an executor would use. */
async function withDaemon(
  answer: (request: SyncRequest) => Partial<SyncResponse>,
  body: (world: { broker: CredentialBroker; syncs: SyncRequest[]; log: ReturnType<typeof createMemoryLogger> }) => Promise<void>,
  hostExecutor?: (deps: HostExecutorDeps) => HostExecutor,
) {
  const syncs: SyncRequest[] = [];
  const fetchFn: FetchFn = async (url, init) => {
    if (url.endsWith('/me')) return envelope({ id: 'r1', name: 'box', labels: [], capacity: 2, enabled: true });
    if (!url.endsWith('/sync')) return new Response('nope', { status: 404 });
    const request = JSON.parse(String(init?.body)) as SyncRequest;
    syncs.push(request);
    if (!request.variableRequests) await Bun.sleep(10);
    return envelope({ ...empty, ...(request.variableRequests ? answer(request) : {}) });
  };
  const base = await tmp.make('job-variables');
  const config = parseRunnerConfig({
    serverUrl: 'https://runner.test', workspaceRoot: join(base, 'ws'), naxHome: join(base, 'naxhome'), jobRetentionDays: 1,
    socketDir: join(tmpdir(), `kjv-${process.pid}`),
    capabilities: { nax: { version: '0.83.1', protocols: ['native'] }, sandbox: { available: true }, tools: { git: true, gh: true, glab: false }, executors: ['host'] },
  }, {});
  const identity = { runnerId: 'r1', apiKey: 'kr_test', serverUrl: config.serverUrl, name: 'box', enrolledAt: '2026-10-01T00:00:00.000Z' };
  const log = createMemoryLogger();
  let broker: CredentialBroker | null = null;
  const daemon = await startDaemon({
    home: resolveHome({}, join(base, 'home')), config, identity, fetchFn, log,
    tuning: { syncMinGapMs: 5, syncTimeoutMs: 2_000, tokenPollMs: 5 },
    ...(hostExecutor === undefined
      ? { executorFactory: (given: CredentialBroker) => { broker = given; return new FakeExecutor(); } }
      : { hostExecutor: (deps: HostExecutorDeps) => { broker = deps.credentials as CredentialBroker; return hostExecutor(deps); } }),
  });
  try {
    if (!broker) throw new Error('the daemon built no broker');
    await body({ broker, syncs, log });
  } finally {
    await daemon.stop();
  }
}

const jobRow = () => Journal.open(':memory:')
  .insertJob({ assign: assignFor('RUN', { jobId: 'j1' }), leaseEpoch: 4, repoKey: 'acme/app', jobDir: join(tmpdir(), 'jv-job') }).row;

describe('job variables through the daemon', () => {
  test('an ask for masked names goes out as one and gets names and hosts', async () => {
    const masked = [{ name: 'A_KEY', hosts: ['api.example.com'] }];
    await withDaemon(
      () => ({ jobVariables: [{ jobId: 'j1', variables: [], masked }], jobVariableErrors: [] }),
      async ({ broker, syncs }) => {
        expect(await within(broker.jobVariables(jobRow(), undefined, true), 'masked names')).toEqual({ ok: true, variables: {}, masked });
        expect(syncs.flatMap((request) => request.variableRequests ?? [])).toContainEqual({ jobId: 'j1', leaseEpoch: 4, masked: true });
      },
    );
  });

  test('the executor is told what the runner last reported it can do', async () => {
    let given: HostExecutorDeps | undefined;
    await withDaemon(
      () => ({}),
      async () => { expect(given?.capabilities?.()?.nax.version).toBe('0.83.1'); },
      (deps) => { given = deps; return new HostExecutor(deps); },
    );
  });

  test('the broker asks over sync and gets the grant; no value reaches a log line', async () => {
    await withDaemon(
      () => ({ jobVariables: [{ jobId: 'j1', variables: [{ name: 'API_TOKEN', value: SENTINEL }] }], jobVariableErrors: [] }),
      async ({ broker, syncs, log }) => {
        const answer = await within(broker.jobVariables(jobRow()), 'job variables');
        expect(answer).toEqual({ ok: true, variables: { API_TOKEN: SENTINEL } });
        expect(syncs.flatMap((s) => s.variableRequests ?? [])).toEqual([{ jobId: 'j1', leaseEpoch: 4 }]);
        expect(JSON.stringify(log.lines)).not.toContain(SENTINEL);
      },
    );
  });

  test('a refusal is logged with the job id and reason; an invalid answer logs no value', async () => {
    let asks = 0;
    await withDaemon(
      () => {
        asks += 1;
        return asks === 1
          ? { jobVariables: [], jobVariableErrors: [{ jobId: 'j1', reason: 'store_unavailable' }] }
          : { jobVariables: [{ jobId: 'j1', variables: [{ name: 'PATH', value: SENTINEL }] }], jobVariableErrors: [] };
      },
      async ({ broker, log }) => {
        expect(await within(broker.jobVariables(jobRow()), 'refusal')).toEqual({ ok: false, reason: 'job variables: secret store unavailable', code: 'store_unavailable' });
        expect(await within(broker.jobVariables(jobRow()), 'invalid')).toEqual({ ok: false, reason: 'job variables: invalid answer' });
        expect(log.lines).toContainEqual({ level: 'warn', message: 'job variables refused', fields: { jobId: 'j1', reason: 'store_unavailable' } });
        expect(JSON.stringify(log.lines)).not.toContain(SENTINEL);
      },
    );
  });

  test('an API without the feature answers neither key: the job gets no variables', async () => {
    await withDaemon(() => ({}), async ({ broker }) => {
      expect(await within(broker.jobVariables(jobRow()), 'older API')).toEqual({ ok: true, variables: {} });
    });
  });
});

describe('a new job variable request wakes the sync loop', () => {
  test('an idle poll that would stay open is ended and the request goes out at once', async () => {
    // Every sync without a variable request is held until the daemon aborts it.
    const held = (signal: AbortSignal | null | undefined): Promise<Response> =>
      new Promise((_resolve, reject) => { signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }); });
    const syncs: SyncRequest[] = [];
    const fetchFn: FetchFn = async (url, init) => {
      if (url.endsWith('/me')) return envelope({ id: 'r1', name: 'box', labels: [], capacity: 2, enabled: true });
      if (!url.endsWith('/sync')) return new Response('nope', { status: 404 });
      const request = JSON.parse(String(init?.body)) as SyncRequest;
      syncs.push(request);
      // The daemon does not abort a request with its disk report, and the server answers one at once (#800).
      if (!request.variableRequests && request.housekeeping) return envelope(empty);
      if (!request.variableRequests) return held(init?.signal);
      return envelope({ ...empty, jobVariables: [{ jobId: 'j1', variables: [] }], jobVariableErrors: [] });
    };
    const base = await tmp.make('jv-wake');
    const config = parseRunnerConfig({
      serverUrl: 'https://runner.test', workspaceRoot: join(base, 'ws'), naxHome: join(base, 'naxhome'), jobRetentionDays: 1,
      socketDir: join(tmpdir(), `kjw-${process.pid}`),
      capabilities: { nax: { version: '0.83.1', protocols: ['native'] }, sandbox: { available: true }, tools: { git: true, gh: true, glab: false }, executors: ['host'] },
    }, {});
    const identity = { runnerId: 'r1', apiKey: 'kr_test', serverUrl: config.serverUrl, name: 'box', enrolledAt: '2026-10-01T00:00:00.000Z' };
    let broker: CredentialBroker | null = null;
    const daemon = await startDaemon({
      home: resolveHome({}, join(base, 'home')), config, identity, fetchFn, log: createMemoryLogger(),
      tuning: { syncMinGapMs: 5, syncTimeoutMs: 60_000, tokenPollMs: 5 },
      executorFactory: (given) => { broker = given; return new FakeExecutor(); },
    });
    try {
      if (!broker) throw new Error('the daemon built no broker');
      await waitFor(() => syncs.length === 1);
      const answer = await within((broker as CredentialBroker).jobVariables(jobRow()), 'job variables without waiting for the poll', 2_000);
      expect(answer).toEqual({ ok: true, variables: {} });
    } finally {
      await daemon.stop();
    }
  }, 15_000);
});

describe('a job variable reaches the nax the daemon starts', () => {
  const shortDirs: string[] = [];
  afterAll(async () => { await Promise.all(shortDirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

  /** One runner home and a `file://` origin; `start` boots a daemon whose real executor only records its nax starts. */
  async function runner() {
    const base = await tmp.make('jv-e2e');
    const socketDir = await mkdtemp(join(tmpdir(), 'x'));
    shortDirs.push(socketDir);
    const prd = JSON.stringify({ branchName: 'feat/feat', userStories: [{ id: 'S-1' }] });
    const origin = await makeOrigin(base, 'origin', { files: { '.nax/features/feat/prd.json': prd } });
    const config = parseRunnerConfig({
      serverUrl: 'https://runner.test', workspaceRoot: join(base, 'ws'), naxHome: join(base, 'naxhome'), jobRetentionDays: 1, socketDir,
      capabilities: { nax: { version: '0.83.1', protocols: ['native'] }, sandbox: { available: true }, tools: { git: true, gh: true, glab: false }, executors: ['host'] },
    }, {});
    const identity = { runnerId: 'r1', apiKey: 'kr_test', serverUrl: config.serverUrl, name: 'box', enrolledAt: '2026-10-01T00:00:00.000Z' };
    const assign: FleetCommandOut = {
      commandId: 'c1', type: 'ASSIGN', jobId: 'j1', leaseEpoch: 1,
      payload: assignFor('RUN', { repo: { provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: origin.url } }),
    };
    const world = { syncs: [] as SyncRequest[], queue: [assign], grant: true, spawns: [] as SpawnNaxOptions[] };
    const fetchFn: FetchFn = async (url, init) => {
      if (url.endsWith('/me')) return envelope({ id: 'r1', name: 'box', labels: [], capacity: 2, enabled: true });
      if (!url.endsWith('/sync')) return new Response('nope', { status: 404 });
      const request = JSON.parse(String(init?.body)) as SyncRequest;
      world.syncs.push(request);
      await Bun.sleep(5);
      const grant = world.grant && request.variableRequests
        ? { jobVariables: [{ jobId: 'j1', variables: [{ name: 'APP_SETTING', value: SENTINEL }] }], jobVariableErrors: [] }
        : { jobVariables: [], jobVariableErrors: [] };
      return envelope({ ...empty, commands: world.queue.splice(0), ...grant });
    };
    const log = createMemoryLogger();
    const start = () => startDaemon({
      home: resolveHome({}, join(base, 'home')), config, identity, fetchFn, log, allowLocalCloneUrls: true,
      tuning: { syncMinGapMs: 5, syncTimeoutMs: 2_000, tokenPollMs: 5, statusPollMs: 5 },
      executorFactory: (broker) => new HostExecutor({ privatePaths: async () => [],
        config, git: createGit(), log, nowMs: () => Date.now(), sleep: async () => undefined, credentials: broker,
        approvals: NO_APPROVALS, allowLocalCloneUrls: true,
        processInfo: { start: async () => null, command: async () => null },
        // A pid no process has: the run sees it gone at its first look and finishes.
        spawnNax: (_argv, options) => { world.spawns.push(options); return { pid: 2_147_483_000, pgid: 2_147_483_000 }; },
      }),
    });
    return { world, log, start };
  }
  const asks = (syncs: SyncRequest[]) => syncs.flatMap((sync) => sync.variableRequests ?? []);

  test('the API grants a RUN its variable and the recorded child environment has it', async () => {
    const r = await runner();
    const daemon = await r.start();
    try {
      await waitFor(() => r.world.spawns.length === 1, { timeoutMs: 15_000 });
      expect(r.world.spawns[0]?.env['APP_SETTING']).toBe(SENTINEL);
      expect(asks(r.world.syncs)[0]).toEqual({ jobId: 'j1', leaseEpoch: 1, masked: true });
      expect(JSON.stringify(r.log.lines)).not.toContain(SENTINEL);
    } finally {
      await daemon.stop();
    }
  }, 30_000);

  test('a restart while the job waits for its variables asks again', async () => {
    const r = await runner();
    r.world.grant = false;
    const first = await r.start();
    try {
      await waitFor(() => asks(r.world.syncs).length >= 1, { timeoutMs: 15_000 });
    } finally {
      await first.stop();
    }
    expect(r.world.spawns).toEqual([]);
    const before = r.world.syncs.length;
    r.world.grant = true;
    r.world.queue.push({ commandId: 'c2', type: 'READOPT', jobId: 'j1', leaseEpoch: 1, payload: {} });   // the API sees a new boot
    const second = await r.start();
    try {
      await waitFor(() => r.world.spawns.length === 1, { timeoutMs: 15_000 });
      expect(asks(r.world.syncs.slice(before))[0]).toEqual({ jobId: 'j1', leaseEpoch: 1, masked: true });
      expect(r.world.spawns[0]?.env['APP_SETTING']).toBe(SENTINEL);
    } finally {
      await second.stop();
    }
  }, 30_000);
});
