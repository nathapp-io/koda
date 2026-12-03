import { afterEach, describe, expect, test } from 'bun:test';
import type { LookupAddress } from 'node:dns';
import { isBlockedAddress } from '../../src/thread/mcp/blocked-address';
import { checkedLookup, createMcpFetch, McpAddressError, type DnsLookup } from '../../src/thread/mcp/mcp-fetch';
import { createNodeTransport } from '../../src/thread/mcp/mcp-node-transport';
import * as http from 'node:http';

/**
 * Pre-release review R3: the address check must hold at connect time, not only in a lookup made before the
 * request. A name whose DNS answers a public address to the pre-check and a private one to the connection
 * (DNS rebinding) must still be refused. Nothing here reaches the internet: the connect-time resolver is
 * injected, and the only real socket is a loopback server reached through an allowlisted host.
 */

type LookupCallback = (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** A dns.lookup-shaped resolver that answers `addresses` (always the `all: true` form) and records the names. */
function connectResolver(addresses: readonly string[]): { hosts: string[]; resolve: DnsLookup } {
  const hosts: string[] = [];
  const resolve: DnsLookup = (hostname, _options, callback) => {
    hosts.push(hostname);
    (callback as LookupCallback)(null, addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
  };
  return { hosts, resolve };
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => {
  server?.stop(true);
  server = undefined;
});

describe('MCP connect-time address guard (R3)', () => {
  test('R3-1: a host that passes the pre-check but resolves to loopback at connect time is refused', async () => {
    const connect = connectResolver(['127.0.0.1']);
    const mcpFetch = createMcpFetch({
      privateHosts: [],
      lookup: async () => ['93.184.216.34'],
      resolve: connect.resolve,
    });

    const error = await rejectionOf(mcpFetch('https://rebind.example/mcp', { method: 'POST', body: '{}' }));

    expect(error).toBeInstanceOf(McpAddressError);
    expect((error as Error).message).toContain('rebind.example');
    expect(connect.hosts).toEqual(['rebind.example']);
  });

  test('R3-2: checkedLookup passes a public answer through unchanged', async () => {
    const lookup = checkedLookup(connectResolver(['93.184.216.34', '2606:2800:220:1::1']).resolve);
    const answer = await new Promise<{ error: unknown; address: unknown }>((resolve) => {
      lookup('mcp.example.com', { all: true }, (error, address) => resolve({ error, address }));
    });
    expect(answer.error).toBeNull();
    expect(answer.address).toEqual([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1::1', family: 6 },
    ]);
  });

  test('R3-3: checkedLookup refuses an empty answer (fail closed)', async () => {
    const lookup = checkedLookup(connectResolver([]).resolve);
    const error = await new Promise<unknown>((resolve) => {
      lookup('empty.example', { all: true }, (err) => resolve(err));
    });
    expect(error).toBeInstanceOf(McpAddressError);
  });

  test('R3-4: the pre-check refuses an empty answer too', async () => {
    const mcpFetch = createMcpFetch({
      privateHosts: [],
      lookup: async () => [],
      fetch: async () => new Response('ok'),
    });
    expect(await rejectionOf(mcpFetch('https://empty.example/mcp'))).toBeInstanceOf(McpAddressError);
  });

  test('R3-5: an allowlisted host is reached over the real transport, body and headers intact, and streams', async () => {
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const body = await request.text();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`data: ${request.method} ${body}\n\n`));
            controller.enqueue(new TextEncoder().encode(`data: ${request.headers.get('x-probe') ?? ''}\n\n`));
            controller.close();
          },
        });
        return new Response(stream, { status: 202, headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 's1' } });
      },
    });
    const connect = connectResolver(['93.184.216.34']);
    const mcpFetch = createMcpFetch({ privateHosts: ['127.0.0.1'], resolve: connect.resolve });

    const response = await mcpFetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-probe': 'p1' },
      body: '{"jsonrpc":"2.0"}',
    });

    expect(response.status).toBe(202);
    expect(response.headers.get('mcp-session-id')).toBe('s1');
    expect(await response.text()).toBe('data: POST {"jsonrpc":"2.0"}\n\ndata: p1\n\n');
    // An allowlisted host is the owner's decision: the connect-time check is not applied to it.
    expect(connect.hosts).toEqual([]);
  });

  test('R3-6: an aborted request rejects', async () => {
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Promise<Response>(() => undefined),
    });
    const mcpFetch = createMcpFetch({ privateHosts: ['127.0.0.1'] });
    const controller = new AbortController();
    const pending = mcpFetch(`http://127.0.0.1:${server.port}/mcp`, { signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    const error = await rejectionOf(pending);
    expect((error as Error).name).toBe('AbortError');
  });
});

describe('MCP transport socket pool (review round 2)', () => {
  test('R3-10: a keep-alive socket another client left in the default pool is never reused past the checked lookup', async () => {
    const plain = http.createServer((_req, res) => res.end('ok'))
    await new Promise<void>((resolve) => plain.listen(0, '127.0.0.1', resolve))
    const port = (plain.address() as { port: number }).port
    try {
      // Another component of the runner (nax-agent's web fetch) uses the process default agent.
      await new Promise<void>((resolve, reject) => {
        http.get({ host: 'localhost', port, path: '/', agent: http.globalAgent, headers: { connection: 'keep-alive' } }, (res) => {
          res.resume()
          res.on('end', resolve)
        }).on('error', reject)
      })
      let lookups = 0
      const refuse = ((_host: string, _options: unknown, callback: (error: Error) => void) => {
        lookups += 1
        callback(new McpAddressError('refused'))
      }) as unknown as DnsLookup
      const error = await rejectionOf(createNodeTransport(refuse)(`http://localhost:${port}/x`))
      expect(error).toBeInstanceOf(McpAddressError)
      expect(lookups).toBe(1)
    } finally {
      plain.close()
    }
  })
})

describe('isBlockedAddress embedded IPv4 forms (R3)', () => {
  test('R3-7: NAT64, 6to4 and IPv4-compatible forms of a private address are blocked', () => {
    expect(isBlockedAddress('64:ff9b::a00:1')).toBe(true); // NAT64 of 10.0.0.1
    expect(isBlockedAddress('64:ff9b::127.0.0.1')).toBe(true);
    expect(isBlockedAddress('2002:7f00:1::1')).toBe(true); // 6to4 of 127.0.0.1
    expect(isBlockedAddress('::10.0.0.1')).toBe(true); // IPv4-compatible
    expect(isBlockedAddress('::a00:1')).toBe(true);
  });

  test('R3-8: NAT64 and 6to4 forms of a public address are not blocked', () => {
    expect(isBlockedAddress('64:ff9b::5db8:d822')).toBe(false); // 93.184.216.34
    expect(isBlockedAddress('2002:5db8:d822::1')).toBe(false);
  });

  test('R3-11: local-use NAT64, deprecated site-local and Teredo addresses are blocked', () => {
    expect(isBlockedAddress('64:ff9b:1::a00:1')).toBe(true);
    expect(isBlockedAddress('fec0::1')).toBe(true);
    expect(isBlockedAddress('2001:0:4136:e378:8000:63bf:3fff:fdd2')).toBe(true);
    expect(isBlockedAddress('2001:db9::1')).toBe(false);
  });

  test('R3-9: the IETF protocol block and the benchmarking range are blocked', () => {
    expect(isBlockedAddress('192.0.0.8')).toBe(true);
    expect(isBlockedAddress('198.18.0.1')).toBe(true);
    expect(isBlockedAddress('198.19.255.254')).toBe(true);
    expect(isBlockedAddress('198.20.0.1')).toBe(false);
  });
});
