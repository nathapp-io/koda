import { describe, expect, test } from 'bun:test';
import { MAX_REQUEST_BYTES, serveProviderRequests, serveRequest, type RequestSocket } from './cred-server';

type Reply = { ok: boolean; reason?: string; token?: string };

const REPLIES = {
  badRequest: { ok: false, reason: 'bad request' } as Reply,
  error: { ok: false, reason: 'error' } as Reply,
};

/** The `provider-key-server.spec.ts` stand-in: the line protocol is what these tests are about, the socket is transport. */
class FakeSocket implements RequestSocket {
  private data: ((chunk: string) => void) | null = null;
  readonly written: string[] = [];
  setEncoding(): void {}
  on(event: 'error' | 'data', listener: (chunk: string) => void): this {
    if (event === 'data') this.data = listener;
    return this;
  }
  end(reply: string): this {
    this.written.push(reply);
    return this;
  }
  send(chunk: string): void {
    this.data?.(chunk);
  }
}

/** A reply the test resolves by hand, so "while a reply is pending" is a state the test holds. */
function pending<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

const settle = (): Promise<void> => Bun.sleep(1);

describe('serveRequest takes one request line per connection (US-006)', () => {
  test('AC-9: a repeated chunk while the reply is pending calls request exactly once', async () => {
    const socket = new FakeSocket();
    const calls: string[] = [];
    const reply = pending<Reply>();
    serveRequest(socket, (line) => { calls.push(line); return reply.promise; }, REPLIES);
    socket.send('get\n');
    socket.send('get\n');
    await settle();
    expect(calls, `request was called ${calls.length} time(s): ${JSON.stringify(calls)}`).toEqual(['get']);
  });

  test('AC-10: ten more chunks reaching a newline dispatch nothing, and the one reply is a JSON line', async () => {
    const socket = new FakeSocket();
    const calls: string[] = [];
    const reply = pending<Reply>();
    serveRequest(socket, (line) => { calls.push(line); return reply.promise; }, REPLIES);
    socket.send('get\n');
    for (let index = 0; index < 10; index += 1) socket.send(`${'x'.repeat(1023)}\n`);
    await settle();
    expect(calls, `request was called ${calls.length} time(s): ${JSON.stringify(calls)}`).toEqual(['get']);
    expect(socket.written, `a reply was written while the first was pending: ${JSON.stringify(socket.written)}`).toEqual([]);
    reply.resolve({ ok: true, token: 'ghs_t' });
    await settle();
    expect(socket.written).toEqual(['{"ok":true,"token":"ghs_t"}\n']);
  });

  test('AC-11: a single `get` chunk reaches request once as `get`, and later chunks change nothing', async () => {
    const socket = new FakeSocket();
    const calls: string[] = [];
    serveRequest(socket, (line) => { calls.push(line); return Promise.resolve({ ok: true } as Reply); }, REPLIES);
    socket.send('get\n');
    await settle();
    expect(calls).toEqual(['get']);
    expect(socket.written).toEqual(['{"ok":true}\n']);
    socket.send('get\n');
    socket.send('provider openrouter\n');
    await settle();
    expect(calls, `request was called ${calls.length} time(s): ${JSON.stringify(calls)}`).toEqual(['get']);
    expect(socket.written).toHaveLength(1);
  });

  test('AC-12: one byte over the limit without a newline answers badRequest and never calls request', async () => {
    const socket = new FakeSocket();
    const calls: string[] = [];
    serveRequest(socket, (line) => { calls.push(line); return Promise.resolve({ ok: true } as Reply); }, REPLIES);
    socket.send('x'.repeat(MAX_REQUEST_BYTES + 1));
    await settle();
    expect(socket.written).toEqual(['{"ok":false,"reason":"bad request"}\n']);
    expect(calls, `request was called ${calls.length} time(s) for a request that is not ours`).toEqual([]);
  });

  test('accepts the longest provider id with its token', async () => {
    const socket = new FakeSocket();
    const token = 'ab'.repeat(32);
    const id = `a${'b'.repeat(47)}`;
    const asked: string[] = [];
    serveProviderRequests(socket, token, async (providerId) => { asked.push(providerId); return { ok: false, reason: 'none' }; });
    socket.send(`${token} provider ${id}`);   // the whole line before its newline: the limit applies to it
    socket.send('\n');
    await settle();
    expect(asked).toEqual([id]);
    expect(socket.written).toEqual(['{"ok":false,"reason":"none"}\n']);
  });
});

describe('the secret request line', () => {
  const token = 'ab'.repeat(32);
  const NAME = `N${'a'.repeat(127)}`;

  async function send(line: string) {
    const socket = new FakeSocket();
    const names: string[] = [];
    const providers: string[] = [];
    serveProviderRequests(
      socket, token,
      async (providerId) => { providers.push(providerId); return { ok: false, reason: 'none' }; },
      async (name) => { names.push(name); return { ok: true, value: 'sentinel' }; },
    );
    socket.send(line);
    socket.send('\n');
    await settle();
    return { written: socket.written, names, providers };
  }

  test('answers with the reply of the lookup for that name', async () => {
    expect(await send(`${token} secret API_KEY`)).toEqual({ written: ['{"ok":true,"value":"sentinel"}\n'], names: ['API_KEY'], providers: [] });
  });

  test('accepts a 128-character name with its token', async () => {
    expect(MAX_REQUEST_BYTES).toBe(256);
    expect((await send(`${token} secret ${NAME}`)).names).toEqual([NAME]);
  });

  test.each([
    ['a wrong token', `${'cd'.repeat(32)} secret API_KEY`],
    ['no token', 'secret API_KEY'],
    ['no name', `${token} secret `],
    ['a name that starts with a digit', `${token} secret 1KEY`],
    ['a name with a dash', `${token} secret API-KEY`],
    ['a name with a space', `${token} secret API KEY`],
    ['a name of 129 characters', `${token} secret ${NAME}a`],
  ])('%s is a bad request and never a lookup', async (_label, line) => {
    expect(await send(line)).toEqual({ written: ['{"ok":false,"reason":"bad request"}\n'], names: [], providers: [] });
  });

  test('a provider request on the same socket is answered as before', async () => {
    expect(await send(`${token} provider zai`)).toEqual({ written: ['{"ok":false,"reason":"none"}\n'], names: [], providers: ['zai'] });
  });

  test('a lookup that fails answers error, without its message', async () => {
    const socket = new FakeSocket();
    serveProviderRequests(socket, token, async () => ({ ok: false, reason: 'none' }), async () => { throw new Error('sentinel'); });
    socket.send(`${token} secret API_KEY\n`);
    await settle();
    expect(socket.written).toEqual(['{"ok":false,"reason":"error"}\n']);
  });
});
