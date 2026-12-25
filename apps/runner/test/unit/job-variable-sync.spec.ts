// apps/runner/test/unit/job-variable-sync.spec.ts
import { afterAll, describe, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SyncRequest, SyncResponse } from '@nathapp/fleet-protocol';
import { parseRunnerConfig, resolveHome } from '../../src/config/runner-config';
import type { CredentialBroker } from '../../src/credentials/broker';
import { startDaemon } from '../../src/daemon/daemon';
import { Journal } from '../../src/journal/journal';
import { createMemoryLogger } from '../../src/logger';
import type { FetchFn } from '../../src/sync/http';
import { assignFor } from '../helpers/assign';
import { within } from '../helpers/deadline';
import { FakeExecutor } from '../helpers/fake-executor';
import { makeTempDirs } from '../helpers/tmp';

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());

const SENTINEL = 'sentinel-job-variable-value';
const empty: SyncResponse = { jobAcks: [], commands: [], gitTokens: [], gitTokenErrors: [], unknownJobIds: [] };
const envelope = (data: unknown): Response =>
  new Response(JSON.stringify({ ret: 0, data }), { status: 200, headers: { 'content-type': 'application/json' } });

/** A daemon over a fake fetch that answers variable requests with `answer`; its broker is what an executor would use. */
async function withDaemon(
  answer: (request: SyncRequest) => Partial<SyncResponse>,
  body: (world: { broker: CredentialBroker; syncs: SyncRequest[]; log: ReturnType<typeof createMemoryLogger> }) => Promise<void>,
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
    executorFactory: (given) => { broker = given; return new FakeExecutor(); },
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
        expect(await within(broker.jobVariables(jobRow()), 'refusal')).toEqual({ ok: false, reason: 'job variables: secret store unavailable' });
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
