// apps/runner/src/credentials/token-cache.spec.ts
import { describe, expect, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GitToken } from '@nathapp/fleet-protocol';
import { assignFor } from '../../test/helpers/assign';
import { Journal } from '../journal/journal';
import { CredentialBroker } from './broker';
import { CredentialServer } from './cred-server';
import { MAX_TOKEN_REQUESTS, TokenCache } from './token-cache';

const T0 = Date.parse('2026-10-01T00:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();
const timing = { refreshMarginMs: 240_000, cooldownMs: 30_000 };
const tok = (jobId: string, expiresAt: string, token = 'ghs_1'): GitToken => ({ jobId, token, expiresAt, username: 'x-access-token' });

describe('TokenCache requests (D81)', () => {
  test('a wanted job with no token is requested; an unwanted one never is', () => {
    const cache = new TokenCache(timing);
    expect(cache.requests(T0)).toEqual([]);
    cache.want('j1', 1);
    expect(cache.requests(T0)).toEqual([{ jobId: 'j1', leaseEpoch: 1 }]);
  });
  test('a fresh token is not requested again; one within 240 s of expiry is', () => {
    const cache = new TokenCache(timing);
    cache.want('j1', 1);
    cache.apply([{ jobId: 'j1', leaseEpoch: 1 }], [tok('j1', iso(T0 + 3_600_000))], [], T0);
    expect(cache.requests(T0)).toEqual([]);
    expect(cache.requests(T0 + 3_600_000 - 240_001)).toEqual([]);
    expect(cache.requests(T0 + 3_600_000 - 240_000)).toEqual([{ jobId: 'j1', leaseEpoch: 1 }]);
  });
  test('one request per job id, the highest wanted epoch', () => {
    const cache = new TokenCache(timing);
    cache.want('j1', 1);
    cache.want('j1', 2);
    cache.want('j2', 1);
    expect(cache.requests(T0)).toEqual([{ jobId: 'j1', leaseEpoch: 2 }, { jobId: 'j2', leaseEpoch: 1 }]);
  });
  test(`at most ${MAX_TOKEN_REQUESTS} requests (the sync limit)`, () => {
    const cache = new TokenCache(timing);
    for (let i = 0; i < 70; i += 1) cache.want(`j${i}`, 1);
    expect(cache.requests(T0)).toHaveLength(MAX_TOKEN_REQUESTS);
  });
});

describe('TokenCache apply (D81, D82)', () => {
  test('a token lands on the epoch the request asked for, not on another epoch of the same job', () => {
    const cache = new TokenCache(timing);
    cache.want('j1', 1);
    cache.want('j1', 2);
    cache.apply([{ jobId: 'j1', leaseEpoch: 2 }], [tok('j1', iso(T0 + 3_600_000))], [], T0);
    expect(cache.state('j1', 2, T0)).toMatchObject({ kind: 'token', token: { token: 'ghs_1', username: 'x-access-token' } });
    expect(cache.state('j1', 1, T0)).toEqual({ kind: 'pending' });
  });
  test('a token for a job that was not requested, or was dropped meanwhile, is ignored', () => {
    const cache = new TokenCache(timing);
    cache.want('j1', 1);
    cache.apply([], [tok('j1', iso(T0 + 3_600_000))], [], T0);
    expect(cache.state('j1', 1, T0)).toEqual({ kind: 'pending' });
    cache.drop('j1', 1);
    cache.apply([{ jobId: 'j1', leaseEpoch: 1 }], [tok('j1', iso(T0 + 3_600_000))], [], T0);
    expect(cache.wanted('j1', 1)).toBe(false);
    expect(cache.state('j1', 1, T0)).toEqual({ kind: 'pending' });
  });
  test('a refresh that returns the same token (still inside the margin) cools the job down for 30 s', () => {
    const cache = new TokenCache(timing);
    cache.want('j1', 1);
    const exp = iso(T0 + 600_000);   // fresh when it first arrives: no cool-down
    cache.apply([{ jobId: 'j1', leaseEpoch: 1 }], [tok('j1', exp)], [], T0);
    const refresh = T0 + 400_000;    // now inside the margin, so the job asks again ...
    expect(cache.requests(refresh)).toEqual([{ jobId: 'j1', leaseEpoch: 1 }]);
    cache.apply([{ jobId: 'j1', leaseEpoch: 1 }], [tok('j1', exp)], [], refresh);   // ... and gets the same token back
    expect(cache.requests(refresh + 29_999)).toEqual([]);
    expect(cache.requests(refresh + 30_000)).toEqual([{ jobId: 'j1', leaseEpoch: 1 }]);
  });
  test('Review focus 1: a token that arrives already inside the margin is served but not asked for again at once', () => {
    const cache = new TokenCache(timing);
    cache.want('j1', 1);
    cache.apply([{ jobId: 'j1', leaseEpoch: 1 }], [tok('j1', iso(T0 + 60_000))], [], T0);
    expect(cache.state('j1', 1, T0)).toMatchObject({ kind: 'token' });
    expect(cache.requests(T0 + 1)).toEqual([]);
    expect(cache.requests(T0 + 30_000)).toEqual([{ jobId: 'j1', leaseEpoch: 1 }]);
  });
  test('an expired token is not served', () => {
    const cache = new TokenCache(timing);
    cache.want('j1', 1);
    cache.apply([{ jobId: 'j1', leaseEpoch: 1 }], [tok('j1', iso(T0 + 1_000))], [], T0);
    expect(cache.state('j1', 1, T0 + 1_000)).toEqual({ kind: 'pending' });
  });
  test('an error with no token is the state; with a live token the token still serves (D82); both cool down', () => {
    const cache = new TokenCache(timing);
    cache.want('j1', 1);
    cache.apply([{ jobId: 'j1', leaseEpoch: 1 }], [], [{ jobId: 'j1', reason: 'app_not_installed' }], T0);
    expect(cache.state('j1', 1, T0)).toEqual({ kind: 'error', reason: 'app_not_installed' });
    expect(cache.requests(T0 + 1)).toEqual([]);
    cache.want('j2', 1);
    cache.apply([{ jobId: 'j2', leaseEpoch: 1 }], [tok('j2', iso(T0 + 100_000))], [], T0);
    cache.apply([{ jobId: 'j2', leaseEpoch: 1 }], [], [{ jobId: 'j2', reason: 'provider_error' }], T0 + 30_000);
    expect(cache.state('j2', 1, T0 + 30_000)).toMatchObject({ kind: 'token' });
    expect(cache.state('j2', 1, T0 + 100_000)).toEqual({ kind: 'error', reason: 'provider_error' });
  });
  test('a new token clears an earlier error', () => {
    const cache = new TokenCache(timing);
    cache.want('j1', 1);
    cache.apply([{ jobId: 'j1', leaseEpoch: 1 }], [], [{ jobId: 'j1', reason: 'provider_error' }], T0);
    cache.apply([{ jobId: 'j1', leaseEpoch: 1 }], [tok('j1', iso(T0 + 3_600_000))], [], T0 + 30_000);
    expect(cache.state('j1', 1, T0 + 30_000)).toMatchObject({ kind: 'token' });
  });
});

describe('TokenCache want, drop and listeners', () => {
  test('want notifies once per new key; the unsubscribe stops it', () => {
    const cache = new TokenCache(timing);
    let calls = 0;
    const off = cache.onNeed(() => { calls += 1; });
    cache.want('j1', 1);
    cache.want('j1', 1);
    cache.want('j1', 2);
    expect(calls).toBe(2);
    off();
    cache.want('j2', 1);
    expect(calls).toBe(2);
  });
  test('drop forgets the token and the want', () => {
    const cache = new TokenCache(timing);
    cache.want('j1', 1);
    cache.apply([{ jobId: 'j1', leaseEpoch: 1 }], [tok('j1', iso(T0 + 3_600_000))], [], T0);
    cache.drop('j1', 1);
    expect(cache.wanted('j1', 1)).toBe(false);
    expect(cache.state('j1', 1, T0)).toEqual({ kind: 'pending' });
    expect(cache.requests(T0)).toEqual([]);
  });
});

describe('fresh token demand (US-009)', () => {
  const freshTiming = { refreshMarginMs: 300_000, cooldownMs: 30_000 };
  const expiresIn = (minutes: number) => iso(T0 + minutes * 60_000);

  test('AC-1: requests a fresh token when a live token is below the requested minimum', () => {
    const cache = new TokenCache(freshTiming);
    cache.want('j1', 1);
    cache.apply([{ jobId: 'j1', leaseEpoch: 1 }], [tok('j1', expiresIn(40))], [], T0);
    cache.requireFresh('j1', 1, 3_000_000);
    expect(cache.requests(T0)).toEqual([{ jobId: 'j1', leaseEpoch: 1, fresh: true }]);
  });
  test('AC-2: no request is needed at the requested minimum', () => {
    const cache = new TokenCache(freshTiming);
    cache.want('j1', 1);
    cache.apply([{ jobId: 'j1', leaseEpoch: 1 }], [tok('j1', expiresIn(55))], [], T0);
    cache.requireFresh('j1', 1, 3_000_000);
    expect(cache.requests(T0)).toEqual([]);
  });
  test('AC-3 and AC-4: normal refresh boundary is unchanged and carries no fresh flag', () => {
    const cache = new TokenCache(freshTiming);
    cache.want('j1', 1);
    cache.apply([{ jobId: 'j1', leaseEpoch: 1 }], [tok('j1', expiresIn(40))], [], T0);
    expect(cache.requests(T0)).toEqual([]);
    cache.apply([{ jobId: 'j1', leaseEpoch: 1 }], [tok('j1', iso(T0 + 3 * 60_000))], [], T0 - 30_000);
    expect(cache.requests(T0)).toEqual([{ jobId: 'j1', leaseEpoch: 1 }]);
  });
  test('AC-5 through AC-8: fresh apply serves the token; a short fresh result cools down then retries fresh', () => {
    const cache = new TokenCache(freshTiming);
    cache.want('j1', 1);
    cache.requireFresh('j1', 1, 3_000_000);
    const request = cache.requests(T0);
    cache.apply(request, [tok('j1', expiresIn(59))], [], T0);
    expect(cache.state('j1', 1, T0)).toMatchObject({ kind: 'token', token: { token: 'ghs_1' } });
    expect(cache.requests(T0)).toEqual([]);

    const short = new TokenCache(freshTiming);
    short.want('j1', 1);
    short.requireFresh('j1', 1, 3_000_000);
    short.apply(short.requests(T0), [tok('j1', expiresIn(40))], [], T0);
    expect(short.requests(T0 + 1)).toEqual([]);
    expect(short.requests(T0 + freshTiming.cooldownMs + 1)).toEqual([{ jobId: 'j1', leaseEpoch: 1, fresh: true }]);
  });
  test('AC-9 and AC-10: fresh demand creates a wanted entry and asks for a fresh token', () => {
    const cache = new TokenCache(freshTiming);
    cache.requireFresh('j1', 1, 3_000_000);
    expect(cache.wanted('j1', 1)).toBe(true);
    expect(cache.requests(T0)).toEqual([{ jobId: 'j1', leaseEpoch: 1, fresh: true }]);
  });
  test('AC-11 and AC-12: demand notifies listeners and zero clears the minimum', () => {
    const cache = new TokenCache(freshTiming);
    let calls = 0;
    cache.onNeed(() => { calls += 1; });
    cache.requireFresh('j1', 1, 3_000_000);
    expect(calls).toBe(1);
    cache.apply(cache.requests(T0), [tok('j1', expiresIn(40))], [], T0);
    cache.requireFresh('j1', 1, 0);
    expect(cache.requests(T0)).toEqual([]);
  });
  test('AC-13 through AC-15: error remains inspectable with a live token and is cleared by fresh demand', () => {
    const cache = new TokenCache(freshTiming);
    cache.want('j1', 1);
    cache.apply([{ jobId: 'j1', leaseEpoch: 1 }], [tok('j1', expiresIn(40))], [], T0);
    cache.apply([{ jobId: 'j1', leaseEpoch: 1 }], [], [{ jobId: 'j1', reason: 'default_branch_unprotected' }], T0);
    expect(cache.error('j1', 1)).toBe('default_branch_unprotected');
    expect(cache.state('j1', 1, T0)).toMatchObject({ kind: 'token' });
    cache.requireFresh('j1', 1, 3_000_000);
    expect(cache.error('j1', 1)).toBeNull();
  });
});

describe('AGENT default token (fleet-agent-job US-007)', () => {
  test('AC-12: a granted token with no repoId lands on an AGENT job\'s default request', async () => {
    // The socket path must stay under the 100-byte sun_path limit, and a nax sandbox's $TMPDIR is already deep:
    // the shortest possible mkdtemp name keeps this spec runnable in both places.
    const socketDir = await mkdtemp(join(tmpdir(), 'x'));
    const listen = spyOn(CredentialServer, 'listen').mockImplementation(async (path) => ({ path, close: async () => undefined }) as CredentialServer);
    const journal = Journal.open(':memory:');
    try {
      // An AGENT job acquires its credentials exactly as REVIEW does: one default, repo-less socket per epoch.
      const job = journal.insertJob({
        assign: assignFor('AGENT', { agent: { name: 'spec-reviewer', task: 'Review' } }), leaseEpoch: 3, repoKey: 'acme/app', jobDir: join(socketDir, 'job'),
      }).row;
      const cache = new TokenCache(timing);
      const broker = new CredentialBroker({
        tokens: cache, socketDir, runnerId: 'run', selfCommand: ['runner'], nowMs: () => T0,
        sleep: async () => undefined, timing: { waitMs: 10, serveWaitMs: 10, pollMs: 1 },
      });
      expect(await broker.acquire(job, { wait: false })).toMatchObject({ ok: true });
      expect(cache.requests(T0)).toEqual([{ jobId: job.jobId, leaseEpoch: 3 }]);
      expect(cache.requests(T0)[0]).not.toHaveProperty('repoId');
      cache.apply(cache.requests(T0), [tok(job.jobId, iso(T0 + 3_600_000))], [], T0);
      expect(cache.state(job.jobId, 3, T0)).toEqual({
        kind: 'token', token: { token: 'ghs_1', username: 'x-access-token', expiresAt: iso(T0 + 3_600_000) },
      });
      expect(cache.requests(T0)).toEqual([]);
      expect(broker.currentToken(job)).toBe('ghs_1');
      await broker.closeAll();
    } finally {
      listen.mockRestore();
      journal.close();
      await rm(socketDir, { recursive: true, force: true });
    }
  });

  test('a grant carrying a repoId does not answer an AGENT job\'s default request', () => {
    const cache = new TokenCache(timing);
    cache.want('j1', 3);
    cache.apply([{ jobId: 'j1', leaseEpoch: 3 }], [{ ...tok('j1', iso(T0 + 3_600_000)), repoId: 'r1' }], [], T0);
    expect(cache.state('j1', 3, T0)).toEqual({ kind: 'pending' });
    expect(cache.requests(T0)).toEqual([{ jobId: 'j1', leaseEpoch: 3 }]);
  });
});

describe('project code tokens', () => {
  test('project code AC-5: job and repository requests coexist without an undefined key', () => {
    const c = new TokenCache(timing);
    c.want('j1', 1); c.want('j1', 1, 'r1');
    expect(c.requests(T0)).toEqual([{ jobId: 'j1', leaseEpoch: 1 }, { jobId: 'j1', leaseEpoch: 1, repoId: 'r1' }]);
    expect(c.requests(T0)[0]).not.toHaveProperty('repoId');
  });
  test('project code AC-6: prioritizes job tokens then first-wanted repositories; overflow waits', () => {
    const c = new TokenCache(timing);
    for (let i = 0; i < 70; i++) c.want('j1', 1, `r${i}`);
    c.want('j1', 1);
    const requests = c.requests(T0);
    expect(requests).toEqual([{ jobId: 'j1', leaseEpoch: 1 }, ...Array.from({ length: 63 }, (_, i) => ({ jobId: 'j1', leaseEpoch: 1, repoId: `r${i}` }))]);
    c.apply(requests, requests.map((r) => ({ ...tok(r.jobId, iso(T0 + 3_600_000)), ...(r.repoId === undefined ? {} : { repoId: r.repoId }) })), [], T0);
    expect(c.requests(T0).map((r) => r.repoId)).toEqual(['r63', 'r64', 'r65', 'r66', 'r67', 'r68', 'r69']);
  });
  test('project code AC-7: applies repository token only to the requested repository and epoch', () => {
    const c = new TokenCache(timing);
    c.want('j1', 1); c.want('j1', 1, 'r1');
    c.apply(c.requests(T0), [{ ...tok('j1', iso(T0 + 3_600_000)), repoId: 'r1' }], [], T0);
    expect(c.state('j1', 1, T0, 'r1').kind).toBe('token');
    expect(c.state('j1', 1, T0)).toEqual({ kind: 'pending' });
  });
  test('project code AC-8: applies and drops repository error without touching job token demand', () => {
    const c = new TokenCache(timing);
    c.want('j1', 1); c.want('j1', 1, 'r1');
    c.apply(c.requests(T0), [], [{ jobId: 'j1', repoId: 'r1', reason: 'repo_not_assigned' }], T0);
    expect(c.state('j1', 1, T0, 'r1')).toEqual({ kind: 'error', reason: 'repo_not_assigned' });
    c.drop('j1', 1, 'r1');
    expect(c.wanted('j1', 1, 'r1')).toBe(false);
    expect(c.wanted('j1', 1)).toBe(true);
  });
  test('project code: highest epoch is independent per repository, stale and unsolicited replies ignored', () => {
    const c = new TokenCache(timing);
    c.want('j1', 1, 'r1'); c.want('j1', 1, 'r2'); c.want('j1', 2, 'r1'); c.want('j1', 1);
    const requests = c.requests(T0);
    expect(requests).toEqual([{ jobId: 'j1', leaseEpoch: 1 }, { jobId: 'j1', leaseEpoch: 2, repoId: 'r1' }, { jobId: 'j1', leaseEpoch: 1, repoId: 'r2' }]);
    c.apply(requests, ['r1', 'r2', 'r3'].map((repoId) => ({ ...tok('j1', iso(T0 + 3_600_000)), repoId })), [], T0);
    expect(c.state('j1', 1, T0, 'r1').kind).toBe('pending');
    expect(c.state('j1', 2, T0, 'r1').kind).toBe('token');
    expect(c.state('j1', 1, T0, 'r2').kind).toBe('token');
    expect(c.wanted('j1', 1, 'r3')).toBe(false);
  });
});

describe('TokenCache requirePush (missions)', () => {
  test('drops the read token and asks for one that can push from then on', () => {
    const cache = new TokenCache(timing);
    cache.want('j1', 1);
    cache.apply(cache.requests(T0), [tok('j1', iso(T0 + 3_600_000), 'read')], [], T0);
    cache.requirePush('j1', 1);
    expect(cache.state('j1', 1, T0)).toEqual({ kind: 'pending' });
    expect(cache.requests(T0)).toEqual([{ jobId: 'j1', leaseEpoch: 1, push: true }]);
    cache.apply(cache.requests(T0), [tok('j1', iso(T0 + 3_600_000), 'write')], [], T0);
    expect(cache.state('j1', 1, T0)).toMatchObject({ kind: 'token', token: { token: 'write' } });
    // A refresh still asks for push.
    expect(cache.requests(T0 + 3_600_000)).toEqual([{ jobId: 'j1', leaseEpoch: 1, push: true }]);
  });

  test('the answer to a read request that was on its way is not taken as the push token, nor its error', () => {
    const cache = new TokenCache(timing);
    cache.want('j1', 1);
    const sent = cache.requests(T0);
    cache.requirePush('j1', 1);
    cache.apply(sent, [tok('j1', iso(T0 + 3_600_000), 'read')], [], T0);
    cache.apply(sent, [], [{ jobId: 'j1', reason: 'job_not_active' }], T0);
    expect(cache.state('j1', 1, T0)).toEqual({ kind: 'pending' });
    expect(cache.requests(T0)).toEqual([{ jobId: 'j1', leaseEpoch: 1, push: true }]);
  });

  test('tells the sync loop, and a drop forgets the push token', () => {
    const cache = new TokenCache(timing);
    let asked = 0;
    cache.onNeed(() => { asked += 1; });
    cache.requirePush('j1', 1);
    expect(asked).toBe(1);
    cache.drop('j1', 1);
    expect(cache.requests(T0)).toEqual([]);
  });
});

describe('CredentialBroker pushToken (missions)', () => {
  test('closes the job socket and drops its token file and shims, then serves the push on a new one', async () => {
    const socketDir = await mkdtemp(join(tmpdir(), 'kp-'));
    try {
      const assign = assignFor('PHASE', { repo: { provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: 'https://github.com/acme/app.git' } });
      const job = Journal.open(':memory:').insertJob({ assign, leaseEpoch: 1, repoKey: 'acme/app', jobDir: join(socketDir, 'job') }).row;
      const cache = new TokenCache(timing);
      const broker = new CredentialBroker({
        tokens: cache, socketDir, runnerId: 'run', selfCommand: ['runner'], nowMs: () => T0,
        sleep: async () => { cache.apply(cache.requests(T0), [tok(job.jobId, iso(T0 + 3_600_000), 'write')], [], T0); },
        timing: { waitMs: 10, serveWaitMs: 10, pollMs: 1 },
      });
      await broker.acquire(job, { wait: false });
      const forge = await broker.forgeTokens.write(job, 'read');
      const before = (await readdir(socketDir)).filter((name) => name.includes('.sock'));
      expect(before).toHaveLength(2);   // the socket and its token file
      expect(existsSync(join(job.jobDir, 'bin', 'gh'))).toBe(true);

      const granted = await broker.pushToken(job);
      if (!granted.ok) throw new Error(granted.reason);
      const after = (await readdir(socketDir)).filter((name) => name.includes('.sock'));
      expect(after).toHaveLength(2);
      expect(after.filter((name) => before.includes(name))).toEqual([]);
      expect(existsSync(forge)).toBe(false);
      expect(existsSync(join(job.jobDir, 'bin'))).toBe(false);
      const sock = after.find((name) => name.endsWith('.sock')) ?? 'none';
      expect(granted.helper).toContain(join(socketDir, sock));
      expect(broker.currentToken(job)).toBe('write');

      await broker.release(job);
      expect((await readdir(socketDir)).filter((name) => name.includes('.sock'))).toEqual([]);
      await broker.closeAll();
    } finally {
      await rm(socketDir, { recursive: true, force: true });
    }
  });
});
