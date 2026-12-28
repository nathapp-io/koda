// apps/runner/test/unit/masked-value-socket.spec.ts
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SyncRequest, SyncResponse } from '@nathapp/fleet-protocol';
import { isNaxSandboxed } from '../helpers/test-environment';
import { parseRunnerConfig, resolveHome } from '../../src/config/runner-config';
import { CredentialBroker } from '../../src/credentials/broker';
import { serveProviderRequests, type RequestSocket } from '../../src/credentials/cred-server';
import { MaskedValueCache, secretReplyOf } from '../../src/credentials/masked-value-cache';
import { PROVIDER_CRED_SOCKET_ENV, requestSecret, runProviderCred, type ProviderCredIo } from '../../src/credentials/provider-cred';
import { TokenCache } from '../../src/credentials/token-cache';
import { startDaemon } from '../../src/daemon/daemon';
import { addMasksToJobProfile, jobProfilePath, readProfileMaskedNames, removeMasksFromJobProfile, writeJobProfile } from '../../src/executor/job-profile';
import { Journal } from '../../src/journal/journal';
import type { JobRow } from '../../src/journal/types';
import { createMemoryLogger } from '../../src/logger';
import type { FetchFn } from '../../src/sync/http';
import { SyncLoop, type SyncLoopDeps } from '../../src/sync/sync-loop';
import { assignFor } from '../helpers/assign';
import { within } from '../helpers/deadline';
import { FakeExecutor } from '../helpers/fake-executor';
import { waitFor } from '../helpers/wait';

const uid = process.getuid?.() ?? 0;
const VALUE = 'sentinel-masked-value';
const EMPTY: SyncResponse = { jobAcks: [], commands: [], gitTokens: [], gitTokenErrors: [], unknownJobIds: [] };
const GRANTED: SyncResponse = { ...EMPTY, maskedValues: [{ jobId: 'j1', name: 'API_KEY', value: VALUE }], maskedValueErrors: [] };
const dirs: string[] = [];
const journals: Journal[] = [];
const brokers: CredentialBroker[] = [];
afterAll(async () => {
  await Promise.all(brokers.splice(0).map((broker) => broker.closeAll()));
  for (const journal of journals.splice(0)) journal.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** The profile koda writes for job `j1`, with `names` masked; none leaves it as written before any mask. */
async function writeProfile(naxHome: string, names: readonly string[]): Promise<void> {
  await writeJobProfile(naxHome, 'j1', '/out', 'p', { denyRead: [], allowWrite: [], sandbox: true });
  if (names.length === 0) return;
  const maskedEnv = names.map((name) => ({ name, injectHosts: ['api.example.com'] }));
  await addMasksToJobProfile(naxHome, 'j1', { allowedDomains: ['api.example.com'], maskedEnv });
}

/** A real broker over a real cache and the real sync loop, answered by a scripted client: no network, no database. */
async function world(dir?: string) {
  const home = dir ?? await mkdtemp(join(tmpdir(), 'mv-sock-'));
  dirs.push(home);
  const naxHome = join(home, 'naxhome');
  if (dir === undefined) await writeProfile(naxHome, ['API_KEY']);
  const cache = new MaskedValueCache();
  const broker = new CredentialBroker({
    tokens: new TokenCache({ refreshMarginMs: 240_000, cooldownMs: 30_000 }),
    maskedValues: cache, socketDir: join(home, 's'), runnerId: 'r1', selfCommand: ['/k/koda-runner'],
    nowMs: () => Date.now(), sleep: (ms) => Bun.sleep(ms),
    timing: { waitMs: 2_000, serveWaitMs: 2_000, pollMs: 10, providerKeyWaitMs: 2_000 }, uid,
    maskedNames: (jobId) => readProfileMaskedNames(naxHome, jobId),
  });
  brokers.push(broker);
  const journal = Journal.open(':memory:');
  journals.push(journal);
  const row: JobRow = journal.insertJob({ assign: assignFor('RUN', { jobId: 'j1' }), leaseEpoch: 1, repoKey: 'o/n', jobDir: join(home, '.jobs', 'j1') }).row;
  const syncs: SyncRequest[] = [];
  const log = createMemoryLogger();
  const deps: SyncLoopDeps = {
    client: { sync: async (request: SyncRequest) => { syncs.push(request); return GRANTED; } },
    journal, bootId: 'boot', daemonVersion: 'test', freeSlots: () => 1,
    capabilityReport: () => null, onCapabilitiesSent: () => undefined,
    handleCommands: async () => [], abandonUnknown: async () => undefined,
    tokenRequests: () => [], onTokens: () => undefined, onStop: () => undefined,
    log, sleep: async () => undefined, random: () => 0.5, nowMs: () => Date.now(), minGapMs: 0,
    maskedValueRequests: () => cache.requests(),
    onMaskedValues: (requested, values, errors, unknownJobIds, keysPresent) =>
      cache.apply(requested, values, errors, unknownJobIds, keysPresent),
  };
  return { home, naxHome, cache, broker, row, syncs, log, loop: new SyncLoop(deps) };
}

/** nax asking the helper for `API_KEY`, with the helper's one socket call made over the job's real socket. */
function helper(socket: string) {
  const out: string[] = [];
  const err: string[] = [];
  const io: ProviderCredIo = {
    readStdin: async () => JSON.stringify({ version: 1, secret: 'API_KEY' }),
    write: (text) => { out.push(text); },
    warn: (line) => { err.push(line); },
    env: { [PROVIDER_CRED_SOCKET_ENV]: socket },
    request: async () => ({ ok: false, reason: 'unavailable' }),
    requestSecret: (path, name) => requestSecret(path, name),
  };
  return { out, err, io };
}

async function askOnce(w: Awaited<ReturnType<typeof world>>, path: string) {
  const x = helper(path);
  const answer = runProviderCred(['get'], x.io);
  await waitFor(() => w.cache.requests().length > 0, { message: 'the helper never queued a masked value request' });
  await within(w.loop.syncOnce(), 'the sync that answered the request');
  return { code: await within(answer, 'the helper\'s answer'), out: x.out.join(''), err: x.err };
}

const ANSWERED = { code: 0, out: `{"version":1,"kind":"api-key","key":"${VALUE}"}\n`, err: [] };

// The nax sandbox withholds real Unix socket binding.
describe.skipIf(isNaxSandboxed())('a named secret over the job\'s socket', () => {
  test('nothing is remembered: a second request is a second sync request', async () => {
    const w = await world();
    const path = await within(w.broker.serveProviderKeys(w.row), 'the socket listen');
    expect(await askOnce(w, path)).toEqual(ANSWERED);
    expect(await askOnce(w, path)).toEqual(ANSWERED);
    const asked = w.syncs.map((sync) => sync.maskedValueRequests);
    expect(asked).toEqual([[{ jobId: 'j1', leaseEpoch: 1, name: 'API_KEY' }], [{ jobId: 'j1', leaseEpoch: 1, name: 'API_KEY' }]]);
    expect(JSON.stringify(w.log.lines)).not.toContain(VALUE);
    w.loop.stop();
  });

  test('a new broker for the same job and epoch answers nax\'s next request', async () => {
    const first = await world();
    const path = await within(first.broker.serveProviderKeys(first.row), 'the socket listen');
    expect(await askOnce(first, path)).toEqual(ANSWERED);
    await first.broker.closeAll();
    first.loop.stop();
    const second = await world(first.home);
    expect(await within(second.broker.serveProviderKeys(second.row), 'the second listen')).toBe(path);
    expect(await askOnce(second, path)).toEqual(ANSWERED);
    second.loop.stop();
  });
});

describe.skipIf(isNaxSandboxed())('which names the socket answers', () => {
  const NONE = { ok: false, reason: 'none' } as const;
  const served = async () => {
    const w = await world();
    const path = await within(w.broker.serveProviderKeys(w.row), 'the socket listen');
    return { w, path, ask: (name: string) => within(requestSecret(path, name), `the answer for ${name}`) };
  };
  const unasked = (w: Awaited<ReturnType<typeof world>>): void => {
    expect(w.cache.requests()).toEqual([]);
    expect(w.syncs).toEqual([]);
    w.loop.stop();
  };

  test('a name the profile does not list is none, and the API is not asked', async () => {
    const { w, ask } = await served();
    expect(await ask('OTHER_KEY')).toEqual(NONE);
    unasked(w);
  });

  test.each([
    ['there is no profile', (path: string) => rm(path)],
    ['the profile has no masks', (path: string) => writeFile(path, JSON.stringify({ execution: { sandbox: {} } }))],
    ['the profile is not JSON', (path: string) => writeFile(path, '{"execution"')],
    ['the profile is null', (path: string) => writeFile(path, 'null')],
    ['the masks are no list', (path: string) => writeFile(path, JSON.stringify({ execution: { sandbox: { credentials: { maskedEnv: 'API_KEY' } } } }))],
    ['a mask has no name', (path: string) => writeFile(path, JSON.stringify({ execution: { sandbox: { credentials: { maskedEnv: [{ name: 'API_KEY' }, {}] } } } }))],
  ])('every name is none when %s', async (_name, spoil) => {
    const { w, ask } = await served();
    await spoil(jobProfilePath(w.naxHome, 'j1'));
    expect(await ask('API_KEY')).toEqual(NONE);
    unasked(w);
  });

  test('a profile that cannot be read is none', async () => {
    const { w, ask } = await served();
    const path = jobProfilePath(w.naxHome, 'j1');
    await rm(path);
    await mkdir(path);
    expect(await ask('API_KEY')).toEqual(NONE);
    unasked(w);
  });

  test('the profile is read for every request: once its masks are gone, the name is none', async () => {
    const { w, path, ask } = await served();
    expect(await askOnce(w, path)).toEqual(ANSWERED);
    await removeMasksFromJobProfile(w.naxHome, 'j1');
    expect(await ask('API_KEY')).toEqual(NONE);
    expect(w.syncs).toHaveLength(1);
    w.loop.stop();
  });

  test('a broker with no way to know the masked names answers none', async () => {
    const w = await world();
    const bare = new CredentialBroker({
      tokens: new TokenCache({ refreshMarginMs: 240_000, cooldownMs: 30_000 }), maskedValues: w.cache,
      socketDir: join(w.home, 'b'), runnerId: 'r1', selfCommand: ['/k/koda-runner'], nowMs: () => Date.now(),
      sleep: (ms) => Bun.sleep(ms), timing: { waitMs: 2_000, serveWaitMs: 2_000, pollMs: 10, providerKeyWaitMs: 2_000 }, uid,
    });
    brokers.push(bare);
    const path = await within(bare.serveProviderKeys(w.row), 'the socket listen');
    expect(await within(requestSecret(path, 'API_KEY'), 'the answer')).toEqual(NONE);
    unasked(w);
  });
});

describe('release during a wait', () => {
  test('answers error and leaves no request', async () => {
    const w = await world();
    const token = 'ab'.repeat(32);
    const written: string[] = [];
    let send: (chunk: string) => void = () => undefined;
    const socket: RequestSocket = {
      setEncoding: () => undefined,
      on: (event, listener) => { if (event === 'data') send = listener; },
      end: (reply) => { written.push(reply); },
    };
    serveProviderRequests(
      socket, token,
      async () => ({ ok: false, reason: 'none' }),
      async (name) => secretReplyOf(await w.broker.maskedValue(w.row, name)),
    );
    send(`${token} secret API_KEY\n`);
    expect(w.cache.requests()).toHaveLength(1);
    await w.broker.releaseProviderKeys(w.row);
    await waitFor(() => written.length > 0, { message: 'the waiting request was never answered' });
    expect(written).toEqual(['{"ok":false,"reason":"error"}\n']);
    expect(w.cache.requests()).toEqual([]);
    w.loop.stop();
  });
});

describe('masked values through the daemon', () => {
  const envelope = (data: unknown): Response =>
    new Response(JSON.stringify({ ret: 0, data }), { status: 200, headers: { 'content-type': 'application/json' } });
  // Every sync with nothing to ask for or report is held until the daemon aborts it: only a woken loop can send a request.
  const held = (signal: AbortSignal | null | undefined): Promise<Response> =>
    new Promise((_resolve, reject) => { signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }); });

  test('a want wakes the idle poll, gets its value, and an API that answers neither field is unavailable', async () => {
    const syncs: SyncRequest[] = [];
    let answer: SyncResponse = GRANTED;
    const fetchFn: FetchFn = async (url, init) => {
      if (url.endsWith('/me')) return envelope({ id: 'r1', name: 'box', labels: [], capacity: 2, enabled: true });
      if (!url.endsWith('/sync')) return new Response('nope', { status: 404 });
      const request = JSON.parse(String(init?.body)) as SyncRequest;
      syncs.push(request);
      if (request.maskedValueRequests) return envelope(answer);
      // The daemon does not abort a request with its disk report, and the server answers one at once (#800).
      return request.housekeeping ? envelope(EMPTY) : held(init?.signal);
    };
    const base = await mkdtemp(join(tmpdir(), 'mv-d-'));
    dirs.push(base);
    const config = parseRunnerConfig({
      serverUrl: 'https://runner.test', workspaceRoot: join(base, 'ws'), naxHome: join(base, 'naxhome'), jobRetentionDays: 1,
      socketDir: join(base, 's'),
      capabilities: { nax: { version: '0.83.1', protocols: ['native'] }, sandbox: { available: true }, tools: { git: true, gh: true, glab: false }, executors: ['host'] },
    }, {});
    const identity = { runnerId: 'r1', apiKey: 'kr_test', serverUrl: config.serverUrl, name: 'box', enrolledAt: '2026-10-01T00:00:00.000Z' };
    const log = createMemoryLogger();
    let broker: CredentialBroker | null = null;
    const daemon = await startDaemon({
      home: resolveHome({}, join(base, 'home')), config, identity, fetchFn, log,
      tuning: { syncMinGapMs: 5, syncTimeoutMs: 60_000, tokenPollMs: 5 },
      executorFactory: (given) => { broker = given; return new FakeExecutor(); },
    });
    const journal = Journal.open(':memory:');
    journals.push(journal);
    const row = journal.insertJob({ assign: assignFor('RUN', { jobId: 'j1' }), leaseEpoch: 4, repoKey: 'acme/app', jobDir: join(base, 'job') }).row;
    try {
      if (!broker) throw new Error('the daemon built no broker');
      const given: CredentialBroker = broker;
      await waitFor(() => syncs.length === 1);
      expect(await within(given.maskedValue(row, 'API_KEY'), 'a masked value', 2_000)).toEqual({ ok: true, value: VALUE });
      answer = { ...EMPTY, maskedValues: [], maskedValueErrors: [{ jobId: 'j1', name: 'API_KEY', reason: 'store_unavailable' }] };
      expect(await within(given.maskedValue(row, 'API_KEY'), 'a refusal', 2_000)).toEqual({ ok: false, reason: 'store_unavailable' });
      answer = EMPTY;
      expect(await within(given.maskedValue(row, 'API_KEY'), 'an older API', 2_000)).toEqual({ ok: false, reason: 'unavailable' });
      expect(syncs.flatMap((sync) => sync.maskedValueRequests ?? [])[0]).toEqual({ jobId: 'j1', leaseEpoch: 4, name: 'API_KEY' });
      if (!isNaxSandboxed()) {   // the daemon's own reader of the job profile gates its socket
        await writeProfile(join(base, 'naxhome'), ['API_KEY']);
        answer = GRANTED;
        const path = await within(given.serveProviderKeys(row), 'the socket listen');
        expect(await within(requestSecret(path, 'API_KEY'), 'a listed name')).toEqual({ ok: true, value: VALUE });
        expect(await within(requestSecret(path, 'OTHER_KEY'), 'an unlisted name')).toEqual({ ok: false, reason: 'none' });
      }
      expect(log.lines).toContainEqual({ level: 'warn', message: 'masked value refused', fields: { jobId: 'j1', reason: 'store_unavailable' } });
      expect(JSON.stringify(log.lines)).not.toContain(VALUE);
    } finally {
      await daemon.stop();
    }
  }, 15_000);
});
