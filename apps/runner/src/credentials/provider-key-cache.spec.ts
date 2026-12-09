// apps/runner/src/credentials/provider-key-cache.spec.ts
import { describe, expect, test } from 'bun:test';
import type { ProviderKeyError, ProviderKeyGrant, ProviderKeyRequest } from '@nathapp/fleet-protocol';
import { MAX_PROVIDER_KEY_REQUESTS, ProviderKeyCache } from './provider-key-cache';

const T0 = Date.parse('2026-10-01T00:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();
const timing = { refreshMarginMs: 60_000 };
const ask = (providerId = 'openrouter', jobId = 'j1', leaseEpoch = 1): ProviderKeyRequest => ({ jobId, leaseEpoch, providerId });
const grant = (over: Partial<ProviderKeyGrant> = {}): ProviderKeyGrant => ({
  jobId: 'j1', providerId: 'openrouter', key: 'sk-or-1', account: 'koda:global:fleet', fingerprint: '0123456789ab',
  expiresAt: iso(T0 + 600_000), ...over,
});
const denial = (over: Partial<ProviderKeyError> = {}): ProviderKeyError => ({ jobId: 'j1', providerId: 'openrouter', reason: 'none', ...over });
/** The queued requests as an assertion message: a failure names what the cache would send. */
const queued = (cache: ProviderKeyCache): string => `queued provider requests: ${JSON.stringify(cache.requests())}`;

describe('OAuth provider cache', () => {
  for (const served of [false, true]) {
    test(`OAuth AC-${served ? 3 : 2}: sign_in_required settles ${served ? 'a served' : 'a new'} provider distinctly`, async () => {
      const cache = new ProviderKeyCache(timing);
      if (served) {
        cache.want('j1', 1, 'mcp-docs');
        cache.apply(cache.requests(), [grant({ providerId: 'mcp-docs' })], []);
        cache.markServed('j1', 1, 'mcp-docs');
      }
      const wait = cache.want('j1', 1, 'mcp-docs');
      cache.apply(cache.requests(), [], [denial({ providerId: 'mcp-docs', reason: 'sign_in_required' })]);
      expect(await wait.answered).toEqual({ kind: 'denied', reason: 'sign_in_required' });
    });
  }

  test('OAuth AC-4: a refused fingerprint is carried by requests', () => {
    const cache = new ProviderKeyCache(timing);
    cache.want('j1', 1, 'mcp-docs', { refusedFingerprint: 'f1' });
    expect(cache.requests()).toEqual([{ jobId: 'j1', leaseEpoch: 1, providerId: 'mcp-docs', refusedFingerprint: 'f1' }]);
  });

  test('OAuth AC-5: refusing a live fingerprint drops its cached grant immediately', () => {
    const cache = new ProviderKeyCache(timing);
    cache.want('j1', 1, 'mcp-docs');
    cache.apply(cache.requests(), [grant({ providerId: 'mcp-docs', fingerprint: 'f1', expiresAt: iso(T0 + 300_000) })], []);
    cache.want('j1', 1, 'mcp-docs', { refusedFingerprint: 'f1' });
    expect(cache.state('j1', 1, 'mcp-docs', T0)).toEqual({ kind: 'pending' });
  });

  test('OAuth AC-6: a refusal supersedes a queued request and shares its answer', async () => {
    const cache = new ProviderKeyCache(timing);
    const first = cache.want('j1', 1, 'mcp-docs');
    const refused = cache.want('j1', 1, 'mcp-docs', { refusedFingerprint: 'f1' });
    expect(refused.answered).toBe(first.answered);
    expect(cache.requests()).toEqual([{ jobId: 'j1', leaseEpoch: 1, providerId: 'mcp-docs', refusedFingerprint: 'f1' }]);
    cache.apply(cache.requests(), [grant({ providerId: 'mcp-docs', fingerprint: 'f2' })], []);
    expect(await first.answered).toMatchObject({ kind: 'grant', grant: { fingerprint: 'f2' } });
  });
});

describe('OAuth refusal boundaries', () => {
  for (const response of ['grant', 'denial'] as const) {
    test(`F1: an in-flight ${response} cannot answer an upgraded refusal, even after the follow-up is sent`, async () => {
      const cache = new ProviderKeyCache(timing);
      cache.want('j1', 1, 'mcp-docs');
      cache.apply(cache.requests(), [grant({ providerId: 'mcp-docs', fingerprint: 'f1' })], []);
      const first = cache.want('j1', 1, 'mcp-docs');
      const oldRequest = cache.requests();
      let wakes = 0;
      cache.onNeed(() => { wakes += 1; });
      const refused = cache.want('j1', 1, 'mcp-docs', { refusedFingerprint: 'f1' });
      expect(refused.answered).toBe(first.answered);
      const followUp = cache.requests();
      expect(followUp).toEqual([{ jobId: 'j1', leaseEpoch: 1, providerId: 'mcp-docs', refusedFingerprint: 'f1' }]);
      let settled = false;
      void refused.answered.then(() => { settled = true; });
      cache.apply(oldRequest,
        response === 'grant' ? [grant({ providerId: 'mcp-docs', fingerprint: 'f1' })] : [],
        response === 'denial' ? [denial({ providerId: 'mcp-docs', reason: 'sign_in_required' })] : []);
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(cache.state('j1', 1, 'mcp-docs', T0)).toEqual({ kind: 'pending' });
      expect(cache.requests()).toEqual(followUp);
      expect(wakes).toBe(1);
      cache.apply(followUp, [grant({ providerId: 'mcp-docs', key: 'replacement', fingerprint: 'f2' })], []);
      expect(await refused.answered).toMatchObject({ kind: 'grant', grant: { key: 'replacement', fingerprint: 'f2' } });
      // Even a late replay cannot overwrite the replacement after it settled the shared waiters.
      cache.apply(oldRequest, [grant({ providerId: 'mcp-docs', fingerprint: 'f1' })], []);
      expect(cache.state('j1', 1, 'mcp-docs', T0)).toMatchObject({ kind: 'grant', grant: { fingerprint: 'f2' } });
    });
  }

  test('upgrading a queued request drops only the matching grant and clears the refusal on the next generation', async () => {
    const cache = new ProviderKeyCache(timing);
    cache.want('j1', 1, 'mcp-docs');
    cache.apply(cache.requests(), [grant({ providerId: 'mcp-docs', fingerprint: 'f1' })], []);
    const first = cache.want('j1', 1, 'mcp-docs');
    cache.want('j1', 1, 'mcp-docs', { refusedFingerprint: 'other' });
    expect(cache.state('j1', 1, 'mcp-docs', T0)).toMatchObject({ kind: 'grant', grant: { fingerprint: 'f1' } });
    const refused = cache.want('j1', 1, 'mcp-docs', { refusedFingerprint: 'f1' });
    expect(cache.state('j1', 1, 'mcp-docs', T0)).toEqual({ kind: 'pending' });
    expect(refused.answered).toBe(first.answered);
    cache.apply(cache.requests(), [], [denial({ providerId: 'mcp-docs', reason: 'sign_in_required' })]);
    expect(await first.answered).toEqual({ kind: 'denied', reason: 'sign_in_required' });
    cache.want('j1', 1, 'mcp-docs');
    expect(cache.requests()).toEqual([{ jobId: 'j1', leaseEpoch: 1, providerId: 'mcp-docs' }]);
  });
});

describe('ProviderKeyCache requests (US-008)', () => {
  test('AC-6: a wanted provider is requested once for its job and epoch', () => {
    const cache = new ProviderKeyCache(timing);
    expect(cache.requests(), 'a fresh cache must ask for nothing').toEqual([]);
    cache.want('j1', 3, 'openrouter');
    expect(cache.requests(), `after one want: ${queued(cache)}`).toEqual([ask('openrouter', 'j1', 3)]);
    cache.want('j1', 3, 'openrouter');
    expect(cache.requests(), `a repeated want must not duplicate the request: ${queued(cache)}`).toEqual([ask('openrouter', 'j1', 3)]);
  });

  test('a request is sent once per (job, provider): the highest epoch', () => {
    const cache = new ProviderKeyCache(timing);
    cache.want('j1', 1, 'openrouter');
    cache.want('j1', 4, 'openrouter');
    cache.want('j2', 2, 'zai');
    expect(cache.requests(), 'one request per job and provider, at the highest epoch that wants it')
      .toEqual([ask('openrouter', 'j1', 4), ask('zai', 'j2', 2)]);
  });

  test(`at most ${MAX_PROVIDER_KEY_REQUESTS} requests (the server's limit)`, () => {
    const cache = new ProviderKeyCache(timing);
    for (let i = 0; i < 70; i += 1) cache.want(`j${i}`, 1, 'openrouter');
    expect(cache.requests(), `70 wanted jobs must be cut to ${MAX_PROVIDER_KEY_REQUESTS} requests`).toHaveLength(MAX_PROVIDER_KEY_REQUESTS);
  });

  test('want notifies once per new key; the unsubscribe stops it', () => {
    const cache = new ProviderKeyCache(timing);
    let calls = 0;
    const off = cache.onNeed(() => { calls += 1; });
    cache.want('j1', 1, 'openrouter');
    cache.want('j1', 1, 'openrouter');
    cache.want('j1', 1, 'zai');
    expect(calls, 'two new wants notify twice, the repeated one does not').toBe(2);
    off();
    cache.want('j1', 2, 'openrouter');
    expect(calls, 'a listener removed with the unsubscribe must not run').toBe(2);
  });
});

describe('ProviderKeyCache apply (US-008)', () => {
  test('AC-7: a grant becomes a cached grant in epoch milliseconds for its originating request epoch', () => {
    const cache = new ProviderKeyCache(timing);
    cache.want('j1', 2, 'openrouter');
    const requested = cache.requests();
    cache.apply(requested, [grant()], []);
    expect(cache.state('j1', 2, 'openrouter', T0), 'the wire ISO expiry must become epoch milliseconds, with its account').toEqual({
      kind: 'grant', grant: { key: 'sk-or-1', fingerprint: '0123456789ab', expiresAtMs: T0 + 600_000, account: 'koda:global:fleet' },
    });
    expect(cache.requests(), 'an answered request must not be asked for again').toEqual([]);
  });

  test('a grant lands on the epoch that asked, not on another epoch of the same job', () => {
    const cache = new ProviderKeyCache(timing);
    cache.want('j1', 5, 'openrouter');
    cache.apply(cache.requests(), [grant()], []);
    expect(cache.state('j1', 5, 'openrouter', T0), 'the requesting epoch must hold the grant').toMatchObject({ kind: 'grant' });
    expect(cache.state('j1', 6, 'openrouter', T0), 'another epoch of the same job must stay pending').toEqual({ kind: 'pending' });
  });

  test('a grant for a provider that was not requested, or was dropped meanwhile, is ignored', () => {
    const cache = new ProviderKeyCache(timing);
    cache.want('j1', 1, 'openrouter');
    cache.apply([], [grant()], []);
    expect(cache.state('j1', 1, 'openrouter', T0), 'a grant for a request that was never sent must be ignored').toEqual({ kind: 'pending' });
    cache.drop('j1', 1);
    cache.apply([ask()], [grant()], []);
    expect(cache.state('j1', 1, 'openrouter', T0), 'a grant for a dropped job epoch must be ignored').toEqual({ kind: 'pending' });
  });

  test('a grant whose expiresAt cannot be read is not invented, and stays asked for', () => {
    const cache = new ProviderKeyCache(timing);
    cache.want('j1', 1, 'openrouter');
    cache.apply(cache.requests(), [grant({ expiresAt: 'not a time' })], []);
    expect(cache.state('j1', 1, 'openrouter', T0), 'a grant with an unreadable expiry must not be served').toEqual({ kind: 'pending' });
    expect(cache.requests(), 'and it must stay queued for a real answer').toEqual([ask()]);
  });
});

describe('ProviderKeyCache serving window (US-008)', () => {
  test('AC-8: a grant with more than 60 s left is served and not asked for again', () => {
    const cache = new ProviderKeyCache(timing);
    cache.want('j1', 1, 'openrouter');
    cache.apply(cache.requests(), [grant()], []);
    expect(cache.state('j1', 1, 'openrouter', T0 + 600_000 - 60_001), '60 001 ms of lease left is still servable')
      .toMatchObject({ kind: 'grant' });
    expect(cache.requests(), 'a servable grant must queue nothing').toEqual([]);
  });

  test('AC-9: a grant within 60 s of its expiry is not served, so the provider is asked for again', () => {
    const cache = new ProviderKeyCache(timing);
    cache.want('j1', 1, 'openrouter');
    cache.apply(cache.requests(), [grant()], []);
    expect(cache.state('j1', 1, 'openrouter', T0 + 600_000 - 60_000), 'exactly 60 s left is inside the margin, so it is pending')
      .toEqual({ kind: 'pending' });
    cache.want('j1', 1, 'openrouter');
    expect(cache.requests(), 'the pending request must go out again').toEqual([ask()]);
  });

  test('an expired grant is never served', () => {
    const cache = new ProviderKeyCache(timing);
    cache.want('j1', 1, 'openrouter');
    cache.apply(cache.requests(), [grant()], []);
    expect(cache.state('j1', 1, 'openrouter', T0 + 600_000), 'a grant at its expiry is pending, not served').toEqual({ kind: 'pending' });
  });

  test('AC-10: a none for a provider never served to the job is a none', () => {
    const cache = new ProviderKeyCache(timing);
    cache.want('j1', 1, 'openrouter');
    cache.apply(cache.requests(), [], [denial()]);
    expect(cache.state('j1', 1, 'openrouter', T0), 'a provider this job never had must decline').toEqual({ kind: 'denied', reason: 'none' });
  });

  test('AC-11: a none for a provider the job was served before is a revocation', () => {
    const cache = new ProviderKeyCache(timing);
    cache.want('j1', 1, 'openrouter');
    cache.apply(cache.requests(), [grant()], []);
    cache.markServed('j1', 1, 'openrouter');   // the broker returned a successful reply
    const late = T0 + 600_000 - 30_000;   // inside the refresh margin, so the socket asks for a new key
    cache.want('j1', 1, 'openrouter');
    cache.apply(cache.requests(), [], [denial()]);
    expect(cache.state('j1', 1, 'openrouter', late), 'a provider served before must revoke, never decline').toEqual({ kind: 'denied', reason: 'revoked' });
  });

  test('AC-10: sync receipt and state inspection alone do not mark an unused grant served', () => {
    const cache = new ProviderKeyCache(timing);
    cache.want('j1', 1, 'openrouter');
    cache.apply(cache.requests(), [grant()], []);
    expect(cache.state('j1', 1, 'openrouter', T0), 'a live grant is available, but has not been delivered').toMatchObject({ kind: 'grant' });
    cache.want('j1', 1, 'openrouter');
    cache.apply(cache.requests(), [], [denial()]);
    expect(cache.state('j1', 1, 'openrouter', T0 + 600_000), 'an unused grant must not turn a denial into revocation').toEqual({ kind: 'denied', reason: 'none' });
  });

  test('a live grant outranks a denial: a still-valid key keeps serving', () => {
    const cache = new ProviderKeyCache(timing);
    cache.want('j1', 1, 'openrouter');
    cache.apply(cache.requests(), [grant()], []);
    cache.apply([ask()], [], [denial()]);
    expect(cache.state('j1', 1, 'openrouter', T0), 'a denial must not displace a key that still has its lease').toMatchObject({ kind: 'grant' });
  });

  test('a disabled vault or an inactive job is a decline too, and a revocation after a grant', () => {
    const cache = new ProviderKeyCache(timing);
    cache.want('j1', 1, 'openrouter');
    cache.apply(cache.requests(), [], [denial({ reason: 'vault_off' })]);
    expect(cache.state('j1', 1, 'openrouter', T0), 'an initially disabled vault declines').toEqual({ kind: 'denied', reason: 'none' });

    const served = new ProviderKeyCache(timing);
    served.want('j1', 1, 'openrouter');
    served.apply(served.requests(), [grant()], []);
    served.markServed('j1', 1, 'openrouter');
    served.want('j1', 1, 'openrouter');
    served.apply(served.requests(), [], [denial({ reason: 'job_not_active' })]);
    expect(served.state('j1', 1, 'openrouter', T0 + 600_000), 'an inactive job after a grant is a revocation').toEqual({ kind: 'denied', reason: 'revoked' });
  });

  test('an answered denial is not asked for again until the socket asks once more', () => {
    const cache = new ProviderKeyCache(timing);
    cache.want('j1', 1, 'openrouter');
    cache.apply(cache.requests(), [], [denial()]);
    expect(cache.requests(), 'an answered denial must not be re-asked on its own').toEqual([]);
    cache.want('j1', 1, 'openrouter');
    expect(cache.requests(), 'a new socket request asks once more').toEqual([ask()]);
    expect(cache.state('j1', 1, 'openrouter', T0), 'a new want clears the denial and waits').toEqual({ kind: 'pending' });
  });

  test('a grant after a denial clears the denial', () => {
    const cache = new ProviderKeyCache(timing);
    cache.want('j1', 1, 'openrouter');
    cache.apply(cache.requests(), [], [denial({ reason: 'vault_off' })]);
    cache.want('j1', 1, 'openrouter');
    cache.apply(cache.requests(), [grant()], []);
    expect(cache.state('j1', 1, 'openrouter', T0), 'a later grant must serve, whatever the earlier denial').toMatchObject({ kind: 'grant', grant: { key: 'sk-or-1' } });
  });
});

describe('ProviderKeyCache waiters (US-008 D-1, wired by US-009)', () => {
  /** Await a waiter's promise without letting a hang look like a green test. */
  const answerOf = (wait: { answered: Promise<unknown> }, label: string): Promise<unknown> =>
    Promise.race([wait.answered, new Promise<never>((_resolve, reject) => { setTimeout(() => reject(new Error(`${label}: no answer arrived`)), 1_000); })]);

  for (const reason of ['none', 'revoked'] as const) {
    test(`a waiter keeps its own ${reason} however many answers follow`, async () => {
      const cache = new ProviderKeyCache(timing);
      if (reason === 'revoked') {   // a provider the job was served before: the denial is a revocation
        cache.want('j1', 1, 'openrouter');
        cache.apply(cache.requests(), [grant({ key: 'sk-served' })], []);
        cache.markServed('j1', 1, 'openrouter');
      }
      const first = cache.want('j1', 1, 'openrouter');
      cache.apply(cache.requests(), [], [denial()]);
      // Far more later answers than any window could keep: they belong to other requests, never to this waiter.
      for (let i = 0; i < 200; i += 1) {
        cache.want('j1', 1, 'openrouter');
        cache.apply(cache.requests(), [grant({ key: `sk-${i}` })], []);
      }
      expect(await answerOf(first, 'the first waiter'), 'its own answer must never be replaced by a later request\'s grant')
        .toEqual({ kind: 'denied', reason });
    });
  }

  test('a grant answered to a newer request never becomes an older request\'s answer', async () => {
    const cache = new ProviderKeyCache(timing);
    const first = cache.want('j1', 1, 'openrouter');
    cache.apply(cache.requests(), [], [denial()]);
    const second = cache.want('j1', 1, 'openrouter');
    expect(second.generation, 'a new want must ask at a new generation').toBeGreaterThan(first.generation);
    cache.apply(cache.requests(), [grant()], []);
    expect(await answerOf(first, 'the first waiter'), 'the first waiter\'s decline is its own').toEqual({ kind: 'denied', reason: 'none' });
    expect(await answerOf(second, 'the second waiter'), 'the newer waiter gets the grant it asked for').toMatchObject({ kind: 'grant', grant: { key: 'sk-or-1' } });
    expect(cache.state('j1', 1, 'openrouter', T0), 'a plain reader sees the live grant').toMatchObject({ kind: 'grant' });
  });

  test('a denial answered to a newer request never becomes an older request\'s answer', async () => {
    const cache = new ProviderKeyCache(timing);
    const first = cache.want('j1', 1, 'openrouter');
    cache.apply(cache.requests(), [grant()], []);
    cache.markServed('j1', 1, 'openrouter');
    const second = cache.want('j1', 1, 'openrouter');
    cache.apply(cache.requests(), [], [denial()]);
    expect(await answerOf(first, 'the first waiter'), 'the first waiter keeps the key it was handed').toMatchObject({ kind: 'grant', grant: { key: 'sk-or-1' } });
    expect(await answerOf(second, 'the second waiter'), 'the newer waiter reads its own answer').toEqual({ kind: 'denied', reason: 'revoked' });
  });

  test('a want while its request is in flight joins it, so the one answer serves both waiters', async () => {
    const cache = new ProviderKeyCache(timing);
    const first = cache.want('j1', 1, 'openrouter');
    const sent = cache.requests();   // the sync carries generation 1
    const second = cache.want('j1', 1, 'openrouter');   // a later lookup arrives while that sync is out
    expect(second.generation, 'a request already out is not asked for a second time').toBe(first.generation);
    cache.apply(sent, [], [denial()]);
    for (const [label, wait] of [['the first waiter', first], ['the joined waiter', second]] as const) {
      expect(await answerOf(wait, label), `${label} must read the one answer`).toEqual({ kind: 'denied', reason: 'none' });
    }
    expect(cache.requests(), 'an answered request is never queued again on its own').toEqual([]);
  });

  test('a released epoch answers nobody and keeps nothing', async () => {
    const cache = new ProviderKeyCache(timing);
    const first = cache.want('j1', 1, 'openrouter');
    cache.drop('j1', 1);
    cache.apply([ask()], [grant()], []);   // a late answer for the dropped epoch
    expect(cache.state('j1', 1, 'openrouter', T0), 'a dropped epoch holds nothing').toEqual({ kind: 'pending' });
    expect(await Promise.race([answerOf(first, 'the released waiter').then(() => 'answered'), Promise.resolve('pending')]))
      .toBe('pending');   // release ends the wait by cancellation, never by an invented answer
  });
});

describe('ProviderKeyCache drop (US-008 release)', () => {
  test('AC-13: drop forgets the grant, the served set and any queued request of that job epoch', () => {
    const cache = new ProviderKeyCache(timing);
    cache.want('j1', 1, 'openrouter');
    cache.apply(cache.requests(), [grant()], []);
    cache.markServed('j1', 1, 'openrouter');
    cache.drop('j1', 1);
    expect(cache.state('j1', 1, 'openrouter', T0), 'the released epoch must hold nothing').toEqual({ kind: 'pending' });
    expect(cache.requests(), 'nothing of the released epoch may stay queued').toEqual([]);
    // the served set is gone with it: the next `none` is a decline, not a revocation
    cache.want('j1', 1, 'openrouter');
    cache.apply(cache.requests(), [], [denial()]);
    expect(cache.state('j1', 1, 'openrouter', T0), 'the served set went with the drop, so this is a decline')
      .toEqual({ kind: 'denied', reason: 'none' });
  });

  test('drop leaves another epoch of the same job untouched', () => {
    const cache = new ProviderKeyCache(timing);
    cache.want('j1', 1, 'openrouter');
    cache.want('j1', 2, 'openrouter');
    cache.apply([ask('openrouter', 'j1', 1)], [grant()], []);   // the sync that carried epoch 1's request
    cache.apply([ask('openrouter', 'j1', 2)], [grant()], []);   // the one that carried epoch 2's
    cache.drop('j1', 1);
    expect(cache.state('j1', 1, 'openrouter', T0), 'the released epoch is gone').toEqual({ kind: 'pending' });
    expect(cache.state('j1', 2, 'openrouter', T0), 'the other epoch keeps its grant').toMatchObject({ kind: 'grant' });
  });
});
