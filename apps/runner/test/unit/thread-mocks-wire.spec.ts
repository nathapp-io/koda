import { describe, expect, test } from 'bun:test';
import { THREAD_STREAM_LIMITS, type FleetCommandOut, type ThreadAssign, type ThreadMockSet } from '@nathapp/fleet-protocol';
import { parseAssign } from '../../src/supervisor/assign-parser';
import { ServerClient, ServerError, type FetchFn } from '../../src/sync/http';
import { ThreadLivePublish, type ThreadPublishRequest } from '../../src/thread/thread-live-publish';
import { publishedLineFits } from '../../src/thread/thread-published-line';
import { assignFor } from '../helpers/assign';

const SHA = 'b'.repeat(64);
const set: ThreadMockSet = { sha256: SHA, mocks: [{ id: 'mock_1', slug: 'inbox', version: 2, sha256: SHA, bytes: 4 }] };

const thread: ThreadAssign = {
  threadId: 'thread1', action: 'PUBLISH', feature: 'feat', resume: false, instructions: '',
  backend: { kind: 'native' }, skills: [], initialMessage: null,
};
const command = (over: Record<string, unknown>): FleetCommandOut => ({
  commandId: 'c1', type: 'ASSIGN', jobId: 'j1', leaseEpoch: 1,
  payload: { ...assignFor('THREAD', { thread }), thread: { ...thread, ...over } } as never,
});

describe('the assign block', () => {
  test('keeps a valid mock set, without unknown keys', () => {
    const parsed = parseAssign(command({ mocks: { ...set, extra: true } }));
    if (!parsed.ok) throw new Error(parsed.detail);
    expect(parsed.assign.thread?.mocks).toEqual(set);
  });

  test('leaves mocks absent when the assign has none', () => {
    const parsed = parseAssign(command({}));
    if (!parsed.ok) throw new Error(parsed.detail);
    expect(Object.hasOwn(parsed.assign.thread ?? {}, 'mocks')).toBe(false);
  });

  test.each([null, {}, { sha256: SHA, mocks: [{ ...set.mocks[0], slug: '../x' }] }])('refuses the malformed set %j', (mocks) => {
    expect(parseAssign(command({ mocks }))).toEqual({ ok: false, detail: 'invalid thread mocks' });
  });

  test('refuses a set on a job that does not publish', () => {
    expect(parseAssign(command({ action: 'DISCARD', mocks: set }))).toEqual({ ok: false, detail: 'invalid thread mocks' });
  });
});

describe('the live publish request', () => {
  function publisher() {
    const requests: ThreadPublishRequest[] = [];
    const live = new ThreadLivePublish({
      publish: async () => ({ ok: true, sha: 'a'.repeat(40), paths: [], ignored: [], specPresent: false }),
      target: () => ({ ok: true, target: { worktree: '/w/wt', repoKey: 'acme/app', feature: 'f' } }),
      input: (request) => { requests.push(request); return {} as never; },
      publishPullRequest: async () => ({ error: 'pr_failed' }),
      writer: () => null, turnRunning: () => false, stopped: () => false, cancelled: () => false,
      stopIdle: () => {}, armIdle: () => {},
    });
    return { live, requests };
  }

  test.each([{}, { openPr: true, prBody: 'b' }])('accepts mocks beside %j', async (extra) => {
    const { live, requests } = publisher();
    expect(live.command({ ...extra, mocks: set })).toEqual({ result: 'ok' });
    await live.wait();
    expect(requests[0]?.mocks).toEqual(set);
  });

  test.each([null, 'x', { sha256: SHA }, { sha256: 'no', mocks: [] }])('rejects the malformed set %j', (mocks) => {
    expect(publisher().live.command({ mocks })).toEqual({ result: 'rejected', detail: 'bad_payload' });
  });
});

describe('getThreadMock', () => {
  const client = (fetchFn: FetchFn) => new ServerClient({ serverUrl: 'https://koda.example', apiKey: 'runner-secret', fetchFn });
  const args = { jobId: 'j1', leaseEpoch: 3, mockId: 'mock 1', version: 2 };

  test('reads the bytes from the authenticated route', async () => {
    let seen: { url: string; init?: RequestInit } | undefined;
    const bytes = await client(async (url, init) => { seen = { url, init }; return new Response('<p/>'); }).getThreadMock(args);
    expect(seen?.url).toBe('https://koda.example/api/fleet/runner/jobs/j1/thread-mocks/mock%201/versions/2?leaseEpoch=3');
    expect(seen?.init?.method).toBe('GET');
    expect(new Headers(seen?.init?.headers).get('authorization')).toBe('Bearer runner-secret');
    expect(new TextDecoder().decode(bytes)).toBe('<p/>');
  });

  test('throws ServerError for a non-200 answer', async () => {
    await expect(client(async () => new Response('gone', { status: 410 })).getThreadMock(args)).rejects.toBeInstanceOf(ServerError);
  });

  test('accepts a body of exactly the limit', async () => {
    const bytes = await client(async () => new Response(new Uint8Array(524_288))).getThreadMock(args);
    expect(bytes.byteLength).toBe(524_288);
  });

  test('stops reading a body once it passes the limit', async () => {
    let pulled = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { pulled += 1; controller.enqueue(new Uint8Array(65_536)); },
      cancel() { cancelled = true; },
    });
    await expect(client(async () => new Response(body)).getThreadMock(args)).rejects.toThrow('524288');
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(12);
  });
});

describe('the published line limit', () => {
  test('counts the mock fields', () => {
    const paths = Array.from({ length: 200 }, (_, index) => `p/${String(index).padStart(3, '0')}`);
    const line = () => ({ type: 'published', at: '9999-12-31T23:59:59.999Z', sha: 'f'.repeat(64), paths, ignored: [], specPresent: true, specSha256: 'f'.repeat(64) });
    let remaining = THREAD_STREAM_LIMITS.lineMaxBytes - Buffer.byteLength(`${JSON.stringify(line())}\n`);
    for (let index = 0; remaining > 0; index += 1) {
      const extra = Math.min(512 - (paths[index]?.length ?? 512), remaining);
      paths[index] += 'x'.repeat(extra);
      remaining -= extra;
    }
    expect(publishedLineFits(paths, [])).toBe(true);
    expect(publishedLineFits(paths, [], undefined, undefined, true)).toBe(false);
  });
});
