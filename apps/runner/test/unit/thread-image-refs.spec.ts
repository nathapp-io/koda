import { describe, expect, test } from 'bun:test';
import type { FleetCommandOut, ThreadAssign } from '@nathapp/fleet-protocol';
import { assignFor } from '../helpers/assign';
import { parseAssign } from '../../src/supervisor/assign-parser';
import { ServerClient, ServerError, type FetchFn } from '../../src/sync/http';

const ref = { id: 'image1', mime: 'image/png', sha256: 'a'.repeat(64), sizeBytes: 10 };
const thread: ThreadAssign = {
  threadId: 'thread1', action: 'SESSION', feature: 'feat', resume: false, instructions: '',
  backend: { kind: 'native' }, skills: [], initialMessage: { messageId: 'm1', text: 'hi' },
};
const command = (payload: unknown): FleetCommandOut => ({ commandId: 'c1', type: 'ASSIGN', jobId: 'j1', leaseEpoch: 1, payload: payload as never });
const threadAssign = (initialMessage: unknown) => ({ ...assignFor('THREAD', { thread }), thread: { ...thread, initialMessage } });

describe('thread image refs (US-011)', () => {
  test('AC-6 parseAssign preserves a validated initial message image ref array', () => {
    const parsed = parseAssign(command(threadAssign({ messageId: 'm1', text: '', images: [ref] })));
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.assign.command === 'THREAD') expect(parsed.assign.thread?.initialMessage).toEqual({ messageId: 'm1', text: '', images: [ref] });
    else throw new Error('expected a parsed THREAD assignment');
  });

  test('AC-7 parseAssign refuses an oversized initial image with initialMessage detail', () => {
    const parsed = parseAssign(command(threadAssign({ messageId: 'm1', text: 'hi', images: [{ ...ref, sizeBytes: 3_932_161 }] })));
    expect(parsed).toEqual({ ok: false, detail: 'initialMessage' });
  });

  test('AC-12 parseAssign leaves the images property absent on text-only initial messages', () => {
    const parsed = parseAssign(command(threadAssign({ messageId: 'm1', text: 'hi' })));
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.assign.command === 'THREAD') {
      expect(parsed.assign.thread?.initialMessage).toEqual({ messageId: 'm1', text: 'hi' });
      expect(Object.hasOwn(parsed.assign.thread?.initialMessage ?? {}, 'images')).toBe(false);
    } else throw new Error('expected a parsed THREAD assignment');
  });

  test('AC-9 fetches the image bytes from the encoded authenticated route', async () => {
    let seen: { url: string; init?: RequestInit } | undefined;
    const bytes = Uint8Array.from([0, 1, 2, 255]);
    const fetchFn: FetchFn = async (url, init) => {
      seen = { url, init };
      return new Response(bytes, { status: 200 });
    };
    const result = await new ServerClient({ serverUrl: 'https://koda.example', apiKey: 'runner-secret', fetchFn })
      .getThreadImage({ jobId: 'j1', leaseEpoch: 2, imageId: 'i1' });
    expect(seen?.url).toBe('https://koda.example/api/fleet/runner/jobs/j1/thread-images/i1?leaseEpoch=2');
    expect(seen?.init?.method).toBe('GET');
    expect(new Headers(seen?.init?.headers).get('authorization')).toBe('Bearer runner-secret');
    expect([...result]).toEqual([...bytes]);
  });

  test('AC-10 throws ServerError for a 409 image response', async () => {
    const fetchFn: FetchFn = async () => new Response('stale lease', { status: 409, statusText: 'Conflict' });
    await expect(new ServerClient({ serverUrl: 'https://koda.example', apiKey: 'runner-secret', fetchFn })
      .getThreadImage({ jobId: 'j1', leaseEpoch: 2, imageId: 'i1' })).rejects.toBeInstanceOf(ServerError);
  });
});
