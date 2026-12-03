import { describe, expect, test } from 'bun:test';
import { isBlockedAddress } from '../../src/thread/mcp/blocked-address';
import { createMcpFetch, McpAddressError } from '../../src/thread/mcp/mcp-fetch';

/**
 * thread-mcp US-010 — the address-checked fetch every runner MCP HTTP request goes through.
 *
 * Nothing here reaches the network or the host's DNS: the transport and the resolver are injected, so
 * every vector is deterministic on any machine.
 */

/** The transport seam: what `createMcpFetch` hands the underlying `fetch`. */
type Transport = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

interface TransportCall {
  readonly input: string | URL | Request;
  readonly init: RequestInit | undefined;
}

interface Recorder {
  readonly calls: TransportCall[];
  readonly fetch: Transport;
}

/** A transport that records every call and answers `answer()`; 200 `ok` unless a test says otherwise. */
function recorder(answer: () => Response = () => new Response('ok')): Recorder {
  const calls: TransportCall[] = [];
  const fetch: Transport = async (input, init) => {
    calls.push({ input, init });
    return answer();
  };
  return { calls, fetch };
}

interface Resolver {
  readonly hosts: string[];
  readonly lookup: (host: string) => Promise<readonly string[]>;
}

/** A resolver that records the names it was asked and answers `addresses` for every one. */
function resolver(addresses: readonly string[]): Resolver {
  const hosts: string[] = [];
  const lookup = async (host: string): Promise<readonly string[]> => {
    hosts.push(host);
    return addresses;
  };
  return { hosts, lookup };
}

/** The error a promise rejects with, so its type and message can both be asserted. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

const BLOCKED = [
  '0.1.2.3',
  '10.1.2.3',
  '100.64.0.1',
  '127.0.0.1',
  '169.254.169.254',
  '172.16.0.1',
  '192.168.1.1',
  '224.0.0.1',
  '255.255.255.255',
  '::',
  '::1',
  'fd00::1',
  'fe80::1',
  'ff02::1',
  '::ffff:10.0.0.1',
  '::ffff:7f00:1',
];

const PUBLIC = ['93.184.216.34', '2606:4700::1111'];

describe('isBlockedAddress', () => {
  test('AC-1: every address of the API blocked-range table is blocked', () => {
    expect(BLOCKED.filter((address) => !isBlockedAddress(address))).toEqual([]);
  });

  test('AC-2: a public IPv4 and a public IPv6 address are not blocked', () => {
    expect(PUBLIC.filter((address) => isBlockedAddress(address))).toEqual([]);
  });
});

describe('createMcpFetch', () => {
  test('AC-4: a public https host is resolved, then fetched once with redirect manual', async () => {
    const transport = recorder();
    const lookup = resolver(['93.184.216.34']);
    const mcpFetch = createMcpFetch({ privateHosts: [], lookup: lookup.lookup, fetch: transport.fetch });

    const response = await mcpFetch('https://mcp.example.com/mcp', { method: 'POST', body: 'ping' });

    expect(response.status).toBe(200);
    expect(transport.calls).toHaveLength(1);
    expect(transport.calls[0]?.init?.redirect).toBe('manual');
    expect(transport.calls[0]?.init?.method).toBe('POST');
    expect(lookup.hosts).toEqual(['mcp.example.com']);
  });

  test('AC-5: http to a host the allowlist does not name rejects with McpAddressError', async () => {
    const transport = recorder();
    const mcpFetch = createMcpFetch({ privateHosts: [], lookup: resolver(['93.184.216.34']).lookup, fetch: transport.fetch });

    expect(await rejectionOf(mcpFetch('http://mcp.example.com/mcp'))).toBeInstanceOf(McpAddressError);
  });

  test('AC-6: the refused http request never reaches the transport', async () => {
    const transport = recorder();
    const mcpFetch = createMcpFetch({ privateHosts: [], lookup: resolver(['93.184.216.34']).lookup, fetch: transport.fetch });

    await rejectionOf(mcpFetch('http://mcp.example.com/mcp'));

    expect(transport.calls).toEqual([]);
  });

  test('AC-7: a host with any blocked address rejects, naming the host', async () => {
    const transport = recorder();
    const mcpFetch = createMcpFetch({
      privateHosts: [],
      lookup: resolver(['93.184.216.34', '10.0.0.5']).lookup,
      fetch: transport.fetch,
    });

    const error = await rejectionOf(mcpFetch('https://mcp.example.com/mcp'));

    expect(error).toBeInstanceOf(McpAddressError);
    expect((error as Error).message).toContain('mcp.example.com');
    expect(transport.calls).toEqual([]);
  });

  test('AC-8: an IPv4 loopback literal rejects without being resolved', async () => {
    const transport = recorder();
    const lookup = resolver(['93.184.216.34']);
    const mcpFetch = createMcpFetch({ privateHosts: [], lookup: lookup.lookup, fetch: transport.fetch });

    expect(await rejectionOf(mcpFetch('https://127.0.0.1/mcp'))).toBeInstanceOf(McpAddressError);
    expect(transport.calls).toEqual([]);
  });

  test('AC-9: an IPv6 loopback literal rejects without being resolved', async () => {
    const transport = recorder();
    const lookup = resolver(['93.184.216.34']);
    const mcpFetch = createMcpFetch({ privateHosts: [], lookup: lookup.lookup, fetch: transport.fetch });

    expect(await rejectionOf(mcpFetch('https://[::1]/mcp'))).toBeInstanceOf(McpAddressError);
    expect(transport.calls).toEqual([]);
  });

  test('AC-10: an IP-literal host is classified directly and never resolved', async () => {
    const lookup = resolver(['93.184.216.34']);
    const mcpFetch = createMcpFetch({ privateHosts: [], lookup: lookup.lookup, fetch: recorder().fetch });

    await rejectionOf(mcpFetch('https://127.0.0.1/mcp'));
    await rejectionOf(mcpFetch('https://[::1]/mcp'));
    await mcpFetch('https://93.184.216.34/mcp');

    expect(lookup.hosts).toEqual([]);
  });

  test('AC-11: http to an allowlisted host is fetched even at a private address', async () => {
    const transport = recorder();
    const lookup = resolver(['192.168.1.10']);
    const mcpFetch = createMcpFetch({ privateHosts: ['mcp.lan:8080'], lookup: lookup.lookup, fetch: transport.fetch });

    const response = await mcpFetch('http://mcp.lan:8080/mcp');

    expect(response.status).toBe(200);
    expect(transport.calls).toHaveLength(1);
    // An allowlisted host needs no address check, so nothing resolves it: the entry is the decision.
    expect(lookup.hosts).toEqual([]);
  });

  test('AC-12: a 3xx answer rejects, naming the host, because redirects are not followed', async () => {
    const transport = recorder(() => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/x' } }));
    const mcpFetch = createMcpFetch({ privateHosts: [], lookup: resolver(['93.184.216.34']).lookup, fetch: transport.fetch });

    const error = await rejectionOf(mcpFetch('https://mcp.example.com/mcp'));

    expect(error).toBeInstanceOf(McpAddressError);
    expect((error as Error).message).toContain('mcp.example.com');
    expect(transport.calls).toHaveLength(1);
  });

  test('R4c: a refused 3xx answer has its body cancelled, so its connection is released', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({ cancel: () => { cancelled = true; } });
    const transport = recorder(() => new Response(body, { status: 307, headers: { location: 'https://elsewhere.example/x' } }));
    const mcpFetch = createMcpFetch({ privateHosts: [], lookup: resolver(['93.184.216.34']).lookup, fetch: transport.fetch });

    expect(await rejectionOf(mcpFetch('https://mcp.example.com/mcp'))).toBeInstanceOf(McpAddressError);
    expect(cancelled).toBe(true);
  });

  test('AC-13: a scheme other than http or https rejects', async () => {
    const transport = recorder();
    const mcpFetch = createMcpFetch({ privateHosts: [], lookup: resolver(['93.184.216.34']).lookup, fetch: transport.fetch });

    expect(await rejectionOf(mcpFetch('ftp://mcp.example.com/mcp'))).toBeInstanceOf(McpAddressError);
    expect(transport.calls).toEqual([]);
  });
});
