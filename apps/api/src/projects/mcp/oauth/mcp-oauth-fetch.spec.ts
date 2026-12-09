import * as http from 'node:http';
import type { LookupFunction } from 'node:net';
import { describe, expect, it } from 'vitest';
import { isBlockedAddress } from './mcp-blocked-address';
import {
  createMcpOAuthFetch,
  McpOAuthAddressError,
  McpOAuthResponseSizeError,
  MCP_OAUTH_MAX_RESPONSE_BYTES,
  type McpOAuthRequest,
} from './mcp-oauth-fetch';

/**
 * thread-mcp US-006 — the address-guarded fetch every API OAuth request to an authorization server
 * goes through.
 *
 * Nothing here reaches the network or the host's DNS: the resolver and the transport are injected, so
 * every vector is deterministic on any machine.
 */

interface TransportCall {
  readonly url: URL;
  readonly init: RequestInit | undefined;
  readonly lookup: LookupFunction;
}

interface Recorder {
  readonly calls: TransportCall[];
  readonly request: McpOAuthRequest;
}

/** A transport that records every call and answers `answer()`; 200 `ok` unless a test says otherwise. */
function recorder(answer: () => Response = () => new Response('ok')): Recorder {
  const calls: TransportCall[] = [];
  const request: McpOAuthRequest = async (url, init, lookup) => {
    calls.push({ url, init, lookup });
    return answer();
  };
  return { calls, request };
}

interface Resolver {
  readonly hosts: string[];
  readonly resolve: (host: string) => Promise<readonly string[]>;
}

/** A resolver that answers each listed answer in turn, then repeats the last one. */
function resolver(...answers: readonly (readonly string[])[]): Resolver {
  const hosts: string[] = [];
  let index = 0;
  const resolve = async (host: string): Promise<readonly string[]> => {
    hosts.push(host);
    const answer = answers[Math.min(index, answers.length - 1)] ?? [];
    index += 1;
    return answer;
  };
  return { hosts, resolve };
}

/** A resolver that fails as the platform one does for a name no record answers. */
const unresolvable = async (host: string): Promise<readonly string[]> => {
  throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
};

/** The error a promise rejects with, so its type can be asserted. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

const PUBLIC = ['93.184.216.34'];

/**
 * The runner's own vectors for its copy of this table (`apps/runner/test/unit/thread-mcp-fetch.spec.ts`),
 * with the ranges the runner added beyond the webhook classifier. The two copies are kept in step by
 * these same vectors, since the apps share no runtime package.
 */
const BLOCKED = [
  '0.1.2.3',
  '10.1.2.3',
  '100.64.0.1',
  '127.0.0.1',
  '169.254.169.254',
  '172.16.0.1',
  '192.0.0.1',
  '192.168.1.1',
  '198.18.0.1',
  '198.19.255.254',
  '224.0.0.1',
  '255.255.255.255',
  '::',
  '::1',
  'fd00::1',
  'fe80::1',
  'fec0::1',
  'ff02::1',
  '64:ff9b:1::1',
  '2001::1',
  '64:ff9b::7f00:1',
  '2002:7f00:1::',
  '::ffff:10.0.0.1',
  '::ffff:7f00:1',
];

const PUBLIC_ADDRESSES = ['93.184.216.34', '2606:4700::1111', '8.8.8.8'];

describe('isBlockedAddress', () => {
  it('beyond the ACs: blocks every address of the runner table', () => {
    expect(BLOCKED.filter((address) => !isBlockedAddress(address))).toEqual([]);
  });

  it('beyond the ACs: leaves public addresses unblocked', () => {
    expect(PUBLIC_ADDRESSES.filter((address) => isBlockedAddress(address))).toEqual([]);
  });
});

describe('createMcpOAuthFetch', () => {
  it('AC-1: http to a host the allowlist does not name rejects with McpOAuthAddressError', async () => {
    const transport = recorder();
    const guarded = createMcpOAuthFetch([], { resolve: resolver(PUBLIC).resolve, request: transport.request });

    expect(await rejectionOf(guarded('http://auth.example.com/token'))).toBeInstanceOf(McpOAuthAddressError);
    expect(transport.calls).toEqual([]);
  });

  it('AC-2: https to a private IPv4 literal rejects with McpOAuthAddressError', async () => {
    const transport = recorder();
    const guarded = createMcpOAuthFetch([], { resolve: resolver(PUBLIC).resolve, request: transport.request });

    expect(await rejectionOf(guarded('https://10.0.0.5/token'))).toBeInstanceOf(McpOAuthAddressError);
    expect(transport.calls).toEqual([]);
  });

  it('AC-3: an IPv4 literal is never resolved', async () => {
    const transport = recorder();
    const lookup = resolver(PUBLIC);
    const guarded = createMcpOAuthFetch([], { resolve: lookup.resolve, request: transport.request });

    await rejectionOf(guarded('https://10.0.0.5/token'));

    expect(lookup.hosts).toEqual([]);
  });

  it('AC-4: a name answering one public and one loopback address rejects', async () => {
    const transport = recorder();
    const guarded = createMcpOAuthFetch([], {
      resolve: resolver(['93.184.216.34', '127.0.0.1']).resolve,
      request: transport.request,
    });

    expect(await rejectionOf(guarded('https://auth.example.com/token'))).toBeInstanceOf(McpOAuthAddressError);
    expect(transport.calls).toEqual([]);
  });

  it('AC-5: a name the resolver answers nothing for rejects', async () => {
    const transport = recorder();
    const guarded = createMcpOAuthFetch([], { resolve: resolver([]).resolve, request: transport.request });

    expect(await rejectionOf(guarded('https://auth.example.com/token'))).toBeInstanceOf(McpOAuthAddressError);
    expect(transport.calls).toEqual([]);
  });

  it('AC-6: an allowlisted host is fetched over http at that URL, with no address check', async () => {
    const transport = recorder();
    const lookup = resolver(['192.168.1.10']);
    const guarded = createMcpOAuthFetch(['auth.lan'], { resolve: lookup.resolve, request: transport.request });

    const response = await guarded('http://auth.lan:8080/token');

    expect(response.status).toBe(200);
    expect(transport.calls).toHaveLength(1);
    expect(transport.calls[0]?.url.href).toBe('http://auth.lan:8080/token');
    // The allowlist entry is the decision, so nothing resolves the host.
    expect(lookup.hosts).toEqual([]);
  });

  it('AC-7: a public name hands the transport a lookup that refuses a rebinding answer', async () => {
    const transport = recorder();
    const lookup = resolver(PUBLIC, ['127.0.0.1']);
    const guarded = createMcpOAuthFetch([], { resolve: lookup.resolve, request: transport.request });

    await guarded('https://auth.example.com/token');
    const connectLookup = transport.calls[0]?.lookup as LookupFunction | undefined;
    expect(connectLookup).toBeTypeOf('function');

    const error = await new Promise<unknown>((answered) => {
      (connectLookup as LookupFunction)('auth.example.com', { all: false }, (cause) => answered(cause));
    });

    expect(error).toBeInstanceOf(McpOAuthAddressError);
  });

  it('AC-8: a 302 answer rejects with McpOAuthAddressError', async () => {
    const transport = recorder(
      () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/token' } }),
    );
    const guarded = createMcpOAuthFetch([], { resolve: resolver(PUBLIC).resolve, request: transport.request });

    expect(await rejectionOf(guarded('https://auth.example.com/token'))).toBeInstanceOf(McpOAuthAddressError);
  });

  it('AC-9: a 302 answer makes one transport request and never one to the Location', async () => {
    const transport = recorder(
      () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/token' } }),
    );
    const guarded = createMcpOAuthFetch([], { resolve: resolver(PUBLIC).resolve, request: transport.request });

    await rejectionOf(guarded('https://auth.example.com/token'));

    expect(transport.calls).toHaveLength(1);
    expect(transport.calls.some((call) => call.url.href === 'https://elsewhere.example/token')).toBe(false);
  });

  it('AC-10: a public name answering 200 resolves to that Response and its JSON body', async () => {
    const transport = recorder(
      () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const guarded = createMcpOAuthFetch([], { resolve: resolver(PUBLIC).resolve, request: transport.request });

    const response = await guarded('https://auth.example.com/token');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it('AC-11: a NAT64 address carrying loopback rejects', async () => {
    const transport = recorder();
    const lookup = resolver(PUBLIC);
    const guarded = createMcpOAuthFetch([], { resolve: lookup.resolve, request: transport.request });

    expect(await rejectionOf(guarded('https://[64:ff9b::7f00:1]/token'))).toBeInstanceOf(McpOAuthAddressError);
    expect(transport.calls).toEqual([]);
    expect(lookup.hosts).toEqual([]);
  });

  it('AC-12: a 6to4 address carrying loopback rejects', async () => {
    const transport = recorder();
    const guarded = createMcpOAuthFetch([], { resolve: resolver(['2002:7f00:1::']).resolve, request: transport.request });

    expect(await rejectionOf(guarded('https://auth.example.com/token'))).toBeInstanceOf(McpOAuthAddressError);
    expect(transport.calls).toEqual([]);
  });

  it('AC-13: the benchmarking range 198.18.0.0/15 rejects', async () => {
    const transport = recorder();
    const guarded = createMcpOAuthFetch([], { resolve: resolver(PUBLIC).resolve, request: transport.request });

    expect(await rejectionOf(guarded('https://198.18.0.1/token'))).toBeInstanceOf(McpOAuthAddressError);
    expect(transport.calls).toEqual([]);
  });

  it('AC-14: an IPv4-mapped IPv6 loopback literal rejects', async () => {
    const transport = recorder();
    const guarded = createMcpOAuthFetch([], { resolve: resolver(PUBLIC).resolve, request: transport.request });

    expect(await rejectionOf(guarded('https://[::ffff:7f00:1]/token'))).toBeInstanceOf(McpOAuthAddressError);
    expect(transport.calls).toEqual([]);
  });

  it('AC-15: an unresolvable host rejects before any request is made', async () => {
    const transport = recorder();
    const guarded = createMcpOAuthFetch([], { resolve: unresolvable, request: transport.request });

    expect(await rejectionOf(guarded('https://auth.example.com/token'))).toBeInstanceOf(McpOAuthAddressError);
    expect(transport.calls).toEqual([]);
  });

  it('beyond the ACs: a Request input keeps its method, headers and body', async () => {
    const transport = recorder();
    const guarded = createMcpOAuthFetch([], { resolve: resolver(PUBLIC).resolve, request: transport.request });

    await guarded(
      new Request('https://auth.example.com/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=refresh_token',
      }),
    );

    const init = transport.calls[0]?.init;
    expect(init?.method).toBe('POST');
    expect(new Headers(init?.headers).get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(init?.body).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(init?.body as Uint8Array)).toBe('grant_type=refresh_token');
    expect(init?.redirect).toBe('manual');
  });
});

/** One real loopback server for the default `node:http` transport: no DNS, no outside network. */
async function withServer(
  handler: http.RequestListener,
  run: (port: number) => Promise<void>,
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
  const address = server.address();
  try {
    await run(typeof address === 'object' && address !== null ? address.port : 0);
  } finally {
    await new Promise<void>((closed) => server.close(() => closed()));
  }
}

describe('the default transport', () => {
  it('beyond the ACs: sends the form body and reads the JSON answer of a real server', async () => {
    const seen: { method: string; contentType: string | undefined; body: string } = {
      method: '',
      contentType: undefined,
      body: '',
    };
    await withServer(
      (request, answer) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        request.on('end', () => {
          seen.method = request.method ?? '';
          seen.contentType = request.headers['content-type'];
          seen.body = Buffer.concat(chunks).toString('utf8');
          answer.writeHead(200, { 'content-type': 'application/json' });
          answer.end(JSON.stringify({ ok: true }));
        });
      },
      async (port) => {
        // An allowlisted host is the decision, so a plain http loopback server stands in for one.
        const guarded = createMcpOAuthFetch([`127.0.0.1:${port}`]);

        const response = await guarded(`http://127.0.0.1:${port}/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: 'authorization_code', code: 'abc' }),
        });

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ ok: true });
        expect(seen.method).toBe('POST');
        expect(seen.contentType).toBe('application/x-www-form-urlencoded');
        expect(seen.body).toBe('grant_type=authorization_code&code=abc');
      },
    );
  });

  it('beyond the ACs: abandons a request whose signal fires before the server answers', async () => {
    await withServer(
      () => {
        // A server that never answers: the signal is what ends the request.
      },
      async (port) => {
        const guarded = createMcpOAuthFetch([`127.0.0.1:${port}`]);

        const error = await rejectionOf(
          guarded(`http://127.0.0.1:${port}/token`, { signal: AbortSignal.timeout(100) }),
        );

        expect((error as Error).name).toBe('AbortError');
      },
    );
  });

  it('beyond the ACs: refuses a 3xx answer from a real server', async () => {
    await withServer(
      (_request, answer) => {
        answer.writeHead(302, { location: 'https://elsewhere.example/token' });
        answer.end();
      },
      async (port) => {
        const guarded = createMcpOAuthFetch([`127.0.0.1:${port}`]);

        expect(await rejectionOf(guarded(`http://127.0.0.1:${port}/token`))).toBeInstanceOf(McpOAuthAddressError);
      },
    );
  });

  it('beyond the ACs: refuses an answer larger than the response size cap', async () => {
    await withServer(
      (_request, answer) => {
        answer.writeHead(200, { 'content-type': 'application/json' });
        // The client hangs up once the cap is passed, so the rest of this write may fail.
        answer.on('error', () => undefined);
        answer.end(Buffer.alloc(MCP_OAUTH_MAX_RESPONSE_BYTES + 1, 0x61));
      },
      async (port) => {
        const guarded = createMcpOAuthFetch([`127.0.0.1:${port}`]);

        const error = await rejectionOf(guarded(`http://127.0.0.1:${port}/token`));

        expect(error).toBeInstanceOf(McpOAuthResponseSizeError);
        expect((error as Error).message).toContain(String(MCP_OAUTH_MAX_RESPONSE_BYTES));
      },
    );
  });
});
