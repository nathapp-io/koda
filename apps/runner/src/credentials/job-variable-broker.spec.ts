// apps/runner/src/credentials/job-variable-broker.spec.ts
import { describe, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assignFor } from '../../test/helpers/assign';
import { within } from '../../test/helpers/deadline';
import { Journal } from '../journal/journal';
import { CredentialBroker } from './broker';
import { JobVariableCache } from './job-variable-cache';
import { TokenCache } from './token-cache';

const T0 = Date.parse('2026-10-01T00:00:00.000Z');

/** A broker on a clock the test moves: `sleep` yields a microtask and then jumps the clock, so a wait costs no time. */
function world(options: { cache?: JobVariableCache | null; sleep?: (ms: number) => Promise<void> } = {}) {
  const clock = { now: T0 };
  const cache = options.cache === undefined ? new JobVariableCache() : options.cache;
  const broker = new CredentialBroker({
    tokens: new TokenCache({ refreshMarginMs: 240_000, cooldownMs: 30_000 }),
    ...(cache ? { jobVariables: cache } : {}),
    socketDir: join(tmpdir(), 'jv-broker'), runnerId: 'r1', selfCommand: ['/k/koda-runner'], uid: process.getuid?.() ?? 0,
    nowMs: () => clock.now, sleep: options.sleep ?? (async (ms: number) => { await Promise.resolve(); clock.now += ms; }),
    timing: { waitMs: 2_000, serveWaitMs: 2_000, pollMs: 300 },
  });
  const journal = Journal.open(':memory:');
  const job = journal.insertJob({ assign: assignFor('RUN', { jobId: 'j1' }), leaseEpoch: 1, repoKey: 'acme/app', jobDir: join(tmpdir(), 'jv-jobs', 'j1') }).row;
  return { clock, cache: cache as JobVariableCache, broker, job };
}
const held = () => new Promise<void>(() => undefined);
const answerWith = (cache: JobVariableCache) =>
  cache.apply(cache.requests(), [{ jobId: 'j1', variables: [{ name: 'A', value: '1' }] }], [], [], true);

describe('CredentialBroker.jobVariables', () => {
  test('returns what the sync answered', async () => {
    const w = world({ sleep: held });
    const pending = w.broker.jobVariables(w.job);
    answerWith(w.cache);
    expect(await within(pending, 'job variables')).toEqual({ ok: true, variables: { A: '1' } });
  });

  test('times out at the broker wait and withdraws the request', async () => {
    const w = world();
    expect(await w.broker.jobVariables(w.job)).toEqual({ ok: false, reason: 'job variables: timeout' });
    expect(w.clock.now - T0).toBe(2_000);
    expect(w.cache.requests()).toEqual([]);
  });

  test('a cancelled job stops waiting and withdraws the request', async () => {
    const w = world();
    let cancelled = false;
    const pending = w.broker.jobVariables(w.job, () => cancelled);
    cancelled = true;
    expect(await pending).toEqual({ ok: false, reason: 'cancelled' });
    expect(w.cache.requests()).toEqual([]);
  });

  test('one caller giving up does not take the shared request from another', async () => {
    const w = world({ sleep: async () => { await Bun.sleep(1); } });
    let cancelled = false;
    const gone = w.broker.jobVariables(w.job, () => cancelled);
    const staying = w.broker.jobVariables(w.job);
    cancelled = true;
    expect(await gone).toEqual({ ok: false, reason: 'cancelled' });
    answerWith(w.cache);
    expect(await within(staying, 'the remaining wait')).toEqual({ ok: true, variables: { A: '1' } });
  });

  test('a released job epoch is answered job ended and queues no request', async () => {
    const w = world({ sleep: held });
    await w.broker.releaseProviderKeys(w.job);
    expect(await within(w.broker.jobVariables(w.job), 'released epoch')).toEqual({ ok: false, reason: 'job variables: job ended' });
    expect(w.cache.requests()).toEqual([]);
  });

  test('a closing broker answers cancelled, to a wait in progress and to a new one', async () => {
    const w = world();
    const pending = w.broker.jobVariables(w.job);
    await w.broker.closeAll();
    expect(await pending).toEqual({ ok: false, reason: 'cancelled' });
    expect(await w.broker.jobVariables(w.job)).toEqual({ ok: false, reason: 'cancelled' });
    expect(w.cache.requests()).toEqual([]);
  });

  test('releasing the job epoch ends the wait and leaves nothing queued', async () => {
    const w = world({ sleep: held });
    const pending = w.broker.jobVariables(w.job);
    await w.broker.releaseProviderKeys(w.job);
    expect(await within(pending, 'released wait')).toEqual({ ok: false, reason: 'job variables: job ended' });
    expect(w.cache.requests()).toEqual([]);
  });

  test('a broker with no cache answers with no variables', async () => {
    const w = world({ cache: null });
    expect(await w.broker.jobVariables(w.job)).toEqual({ ok: true, variables: {} });
  });
});
