import { describe, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MaskedValueRequest } from '@nathapp/fleet-protocol';
import { assignFor } from '../../test/helpers/assign';
import { within } from '../../test/helpers/deadline';
import { Journal } from '../journal/journal';
import { CredentialBroker, PROVIDER_KEY_WAIT_MS } from './broker';
import { MaskedValueCache, secretReplyOf } from './masked-value-cache';
import { TokenCache } from './token-cache';

const VALUE = 'sentinel-masked-value';
const value = (name = 'API_KEY', given: string = VALUE, jobId = 'j1') => ({ jobId, name, value: given });
const ask = (name = 'API_KEY', leaseEpoch = 1, jobId = 'j1'): MaskedValueRequest => ({ jobId, leaseEpoch, name });

/** One want, carried by a sync, then answered with `values`. */
async function answered(values: ReturnType<typeof value>[]) {
  const cache = new MaskedValueCache();
  const wait = cache.want('j1', 1, 'API_KEY');
  cache.apply(cache.requests(), values, [], [], true);
  return within(wait, 'the masked value');
}

describe('MaskedValueCache', () => {
  test('asks once per job, lease epoch and name, and wakes the listener once per request', () => {
    const cache = new MaskedValueCache();
    let woken = 0;
    cache.onNeed(() => { woken += 1; });
    const first = cache.want('j1', 1, 'API_KEY');
    expect(cache.want('j1', 1, 'API_KEY')).toBe(first);
    void cache.want('j1', 1, 'OTHER');
    expect(woken).toBe(2);
    expect(cache.requests()).toEqual([ask(), ask('OTHER')]);
  });

  test('hands the value to the waiter and keeps neither it nor the request', async () => {
    const cache = new MaskedValueCache();
    const wait = cache.want('j1', 1, 'API_KEY');
    cache.apply(cache.requests(), [value()], [], [], true);
    expect(await wait).toEqual({ ok: true, value: VALUE });
    expect(cache.requests()).toEqual([]);
    const held = JSON.stringify(cache, (_key, part: unknown) => (part instanceof Map ? [...part] : part));
    expect(held).toContain('"queue"');
    expect(held).not.toContain(VALUE);
  });

  test('a second want after an answer asks again', async () => {
    const cache = new MaskedValueCache();
    void cache.want('j1', 1, 'API_KEY');
    cache.apply(cache.requests(), [value()], [], [], true);
    void cache.want('j1', 1, 'API_KEY');
    expect(cache.requests()).toEqual([ask()]);
  });

  test('an answer does not settle a want the sync did not carry', async () => {
    const cache = new MaskedValueCache();
    const first = cache.want('j1', 1, 'API_KEY');
    const carried = cache.requests();
    const late = cache.want('j1', 1, 'API_KEY');
    cache.apply(carried, [value()], [], [], true);
    expect(await first).toEqual({ ok: true, value: VALUE });
    expect(late).not.toBe(first);
    expect(cache.requests()).toEqual([ask()]);
  });

  test('only the highest lease epoch of a job asks', () => {
    const cache = new MaskedValueCache();
    void cache.want('j1', 1, 'OLD');
    void cache.want('j1', 2, 'API_KEY');
    void cache.want('j1', 2, 'OTHER');
    expect(cache.requests()).toEqual([ask('API_KEY', 2), ask('OTHER', 2)]);
  });

  test('at most 64 requests go out per sync; the rest wait for the next one', () => {
    const cache = new MaskedValueCache();
    const names = Array.from({ length: 70 }, (_, index) => `N_${index}`);
    for (const name of names) void cache.want('j1', 1, name);
    const first = cache.requests();
    expect(first.map((r) => r.name)).toEqual(names.slice(0, 64));
    cache.apply(first, first.map((r) => value(r.name)), [], [], true);
    expect(cache.requests().map((r) => r.name)).toEqual(names.slice(64));
  });

  test.each(['job_not_active', 'not_eligible', 'store_unavailable', 'not_usable'] as const)('passes on the refusal %s', async (reason) => {
    const cache = new MaskedValueCache();
    const wait = cache.want('j1', 1, 'API_KEY');
    cache.apply(cache.requests(), [], [{ jobId: 'j1', name: 'API_KEY', reason }], [], true);
    expect(await wait).toEqual({ ok: false, reason });
  });

  test('a reason this runner does not know is unavailable', async () => {
    const cache = new MaskedValueCache();
    const wait = cache.want('j1', 1, 'API_KEY');
    cache.apply(cache.requests(), [], [{ jobId: 'j1', name: 'API_KEY', reason: 'brand_new' as never }], [], true);
    expect(await wait).toEqual({ ok: false, reason: 'unavailable' });
  });

  test('an unknown job is job_not_active', async () => {
    const cache = new MaskedValueCache();
    const wait = cache.want('j1', 1, 'API_KEY');
    cache.apply(cache.requests(), [], [], ['j1'], false);
    expect(await wait).toEqual({ ok: false, reason: 'job_not_active' });
  });

  test('an API that answers neither field is unavailable', async () => {
    const cache = new MaskedValueCache();
    const wait = cache.want('j1', 1, 'API_KEY');
    cache.apply(cache.requests(), [], [], [], false);
    expect(await wait).toEqual({ ok: false, reason: 'unavailable' });
  });

  test('fields that hold nothing for a request leave it for the next sync', () => {
    const cache = new MaskedValueCache();
    void cache.want('j1', 1, 'API_KEY');
    cache.apply(cache.requests(), [value('OTHER'), value('API_KEY', VALUE, 'j2')], [], [], true);
    expect(cache.requests()).toEqual([ask()]);
  });

  test('accepts printable values of 1 to 8192 characters', async () => {
    for (const given of ['a', ' ~', 'x'.repeat(8_192)]) {
      expect(await answered([value('API_KEY', given)])).toEqual({ ok: true, value: given });
    }
  });

  test.each([
    ['empty', ''], ['too long', 'x'.repeat(8_193)], ['two lines', 'a\nb'], ['a trailing newline', 'a\n'],
    ['not ASCII', 'caf\u00e9'], ['a NUL', 'a\u0000'], ['not a string', 7 as unknown as string],
  ])('a value that is %s is not_usable', async (_label, given) => {
    expect(await answered([value('API_KEY', given)])).toEqual({ ok: false, reason: 'not_usable' });
  });

  test('withdraw forgets a request once nobody waits on it', () => {
    const cache = new MaskedValueCache();
    const wait = cache.want('j1', 1, 'API_KEY');
    void cache.want('j1', 1, 'API_KEY');
    cache.withdraw('j1', 1, 'API_KEY', wait);
    expect(cache.requests()).toEqual([ask()]);
    cache.withdraw('j1', 1, 'API_KEY', wait);
    expect(cache.requests()).toEqual([]);
  });

  test('drop ends every waiter of that job epoch and no other', async () => {
    const cache = new MaskedValueCache();
    const first = cache.want('j1', 1, 'API_KEY');
    const second = cache.want('j1', 1, 'OTHER');
    void cache.want('j2', 1, 'API_KEY');
    cache.drop('j1', 1);
    expect(await first).toEqual({ ok: false, reason: 'cancelled' });
    expect(await second).toEqual({ ok: false, reason: 'cancelled' });
    expect(cache.requests()).toEqual([ask('API_KEY', 1, 'j2')]);
  });
});

describe('secretReplyOf', () => {
  test('a value is passed on; an ineligible or ended job is none; everything else is error', () => {
    expect(secretReplyOf({ ok: true, value: VALUE })).toEqual({ ok: true, value: VALUE });
    for (const reason of ['not_eligible', 'job_not_active'] as const) {
      expect(secretReplyOf({ ok: false, reason })).toEqual({ ok: false, reason: 'none' });
    }
    for (const reason of ['store_unavailable', 'not_usable', 'timeout', 'cancelled', 'unavailable'] as const) {
      expect(secretReplyOf({ ok: false, reason })).toEqual({ ok: false, reason: 'error' });
    }
  });
});

const T0 = Date.parse('2026-10-01T00:00:00.000Z');

/** A broker on a clock the test moves: `sleep` yields a microtask and then jumps the clock, so a wait costs no time. */
function world(options: { cache?: MaskedValueCache | null; sleep?: (ms: number) => Promise<void>; providerKeyWaitMs?: number } = {}) {
  const clock = { now: T0 };
  const cache = options.cache === undefined ? new MaskedValueCache() : options.cache;
  const broker = new CredentialBroker({
    tokens: new TokenCache({ refreshMarginMs: 240_000, cooldownMs: 30_000 }),
    ...(cache ? { maskedValues: cache } : {}),
    socketDir: join(tmpdir(), 'mv-broker'), runnerId: 'r1', selfCommand: ['/k/koda-runner'], uid: process.getuid?.() ?? 0,
    nowMs: () => clock.now, sleep: options.sleep ?? (async (ms: number) => { await Promise.resolve(); clock.now += ms; }),
    timing: {
      waitMs: 120_000, serveWaitMs: 2_000, pollMs: 300,
      ...(options.providerKeyWaitMs === undefined ? {} : { providerKeyWaitMs: options.providerKeyWaitMs }),
    },
  });
  const journal = Journal.open(':memory:');
  const job = journal.insertJob({ assign: assignFor('RUN', { jobId: 'j1' }), leaseEpoch: 1, repoKey: 'acme/app', jobDir: join(tmpdir(), 'mv-jobs', 'j1') }).row;
  return { clock, cache: cache as MaskedValueCache, broker, job };
}
const held = () => new Promise<void>(() => undefined);

describe('CredentialBroker.maskedValue', () => {
  test('returns what the sync answered', async () => {
    const w = world({ sleep: held });
    const pending = w.broker.maskedValue(w.job, 'API_KEY');
    w.cache.apply(w.cache.requests(), [value()], [], [], true);
    expect(await within(pending, 'masked value')).toEqual({ ok: true, value: VALUE });
  });

  test.each([[undefined, PROVIDER_KEY_WAIT_MS], [2_000, 2_000]])('waits as long as for a model key (%p)', async (configured, expected) => {
    const w = world({ providerKeyWaitMs: configured });
    expect(await w.broker.maskedValue(w.job, 'API_KEY')).toEqual({ ok: false, reason: 'timeout' });
    expect(w.clock.now - T0).toBe(expected);
    expect(w.cache.requests()).toEqual([]);
  });

  test('a cancelled job stops waiting and withdraws the request', async () => {
    const w = world();
    let cancelled = false;
    const pending = w.broker.maskedValue(w.job, 'API_KEY', () => cancelled);
    cancelled = true;
    expect(await pending).toEqual({ ok: false, reason: 'cancelled' });
    expect(w.cache.requests()).toEqual([]);
  });

  test('releasing the job epoch ends every waiter, leaves no request and refuses the next one at once', async () => {
    const w = world({ sleep: held });
    const first = w.broker.maskedValue(w.job, 'API_KEY');
    const second = w.broker.maskedValue(w.job, 'OTHER');
    await w.broker.releaseProviderKeys(w.job);
    expect(await within(first, 'released wait')).toEqual({ ok: false, reason: 'cancelled' });
    expect(await within(second, 'released wait')).toEqual({ ok: false, reason: 'cancelled' });
    expect(await within(w.broker.maskedValue(w.job, 'API_KEY'), 'released epoch')).toEqual({ ok: false, reason: 'cancelled' });
    expect(w.cache.requests()).toEqual([]);
  });

  test('a closing broker answers cancelled, to a wait in progress and to a new one', async () => {
    const w = world();
    const pending = w.broker.maskedValue(w.job, 'API_KEY');
    await w.broker.closeAll();
    expect(await pending).toEqual({ ok: false, reason: 'cancelled' });
    expect(await w.broker.maskedValue(w.job, 'API_KEY')).toEqual({ ok: false, reason: 'cancelled' });
    expect(w.cache.requests()).toEqual([]);
  });

  test('a broker with no cache has nothing to ask', async () => {
    const w = world({ cache: null });
    expect(await w.broker.maskedValue(w.job, 'API_KEY')).toEqual({ ok: false, reason: 'unavailable' });
  });
});
