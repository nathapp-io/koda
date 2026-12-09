import * as dns from 'node:dns';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import type { LookupFunction } from 'node:net';
import { matchesMcpHost } from '../mcp-host-rule';
import { isBlockedAddress } from './mcp-blocked-address';

/**
 * thread-mcp US-006 — the `fetch` every API OAuth request to an authorization server goes through.
 *
 * The API may run OAuth discovery and token requests against whatever the MCP server's metadata names,
 * and a project's own server URL partly decides that. So before a request leaves the API it is checked
 * against the instance allowlist and the outbound address table:
 *
 * 1. the URL's host is allowlisted when `matchesMcpHost` admits it, and an allowlisted host is the
 *    instance owner's decision — it skips both the `http` restriction and the address check, which is
 *    what lets a server on `mcp.lan:8080` work;
 * 2. `https` always passes this step; `http` only for an allowlisted host; any other scheme refuses;
 * 3. an IP literal (an IPv6 hostname with its brackets stripped first) is classified directly — it is
 *    never resolved; a name is resolved and refused when ANY address is blocked, because a host that
 *    answers one public and one private address is not a public host;
 * 4. the request is made with `redirect: 'manual'` and a 3xx answer refuses, so a redirect cannot walk
 *    the request past these checks;
 * 5. the default transport (`node:http` / `node:https`) builds every connection from a checked lookup
 *    ({@link checkedLookup}), so the addresses classified are the addresses the socket connects to: a
 *    name whose DNS answers differently at connect time (rebinding) is refused there too. An empty
 *    answer is refused at both points (fail closed).
 *
 * This is address policy only: `@nathapp/nax-agent/mcp` keeps its own secret-stripping OAuth guard,
 * which wraps this fetch.
 */

/** Why an OAuth request was refused: the host is not allowed, or it answered a redirect. */
export class McpOAuthAddressError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpOAuthAddressError';
  }
}

/** The addresses a name resolves to, in no particular order. */
export type McpOAuthResolve = (host: string) => Promise<readonly string[]>;

/**
 * The transport seam: one request at `url`, over a connection built from `lookup`, answering the
 * server's `Response`. The default is the checked `node:http(s)` transport.
 */
export type McpOAuthRequest = (
  url: URL,
  init: RequestInit | undefined,
  lookup: LookupFunction,
) => Promise<Response>;

/** The collaborators a test (or a future caller) may replace. */
export interface McpOAuthFetchDeps {
  /** Resolves a name; `dns.promises.lookup(host, { all: true })` unless injected. */
  readonly resolve?: McpOAuthResolve;
  /** The transport; the `node:http(s)` one unless injected. Injected only by tests. */
  readonly request?: McpOAuthRequest;
}

/** `dns.promises.lookup` with `all: true`, reduced to the addresses the check needs. */
const defaultResolve: McpOAuthResolve = async (host) => {
  const records = await dns.promises.lookup(host, { all: true });
  return records.map((record) => record.address);
};

/** The refusal every refused OAuth request rejects with, naming the host it refused. */
function refusal(message: string, cause?: unknown): McpOAuthAddressError {
  const error = new McpOAuthAddressError(message);
  if (cause !== undefined) error.cause = cause;
  return error;
}

/**
 * A `lookup` for `node:http(s)` that classifies every address the resolver answers and refuses the
 * connection when any is blocked or the answer is empty, or when the resolver answers nothing at all.
 * Node connects to what this calls back with, so the check and the connection cannot disagree.
 */
function checkedLookup(resolve: McpOAuthResolve): LookupFunction {
  return (hostname, options, callback) => {
    const check = async (): Promise<void> => {
      let answers: readonly string[];
      try {
        answers = await resolve(hostname);
      } catch (error) {
        throw refusal(`MCP OAuth host ${hostname} could not be resolved`, error);
      }
      // An empty answer vouches for nothing: refused, like a blocked one (fail closed).
      if (answers.length === 0 || answers.some(isBlockedAddress)) {
        throw refusal(`MCP OAuth host ${hostname} is not allowed`);
      }
      if (options.all === true) {
        callback(
          null,
          answers.map((address) => ({ address, family: net.isIP(address) })),
        );
        return;
      }
      const first = answers[0] ?? '';
      callback(null, first, net.isIP(first));
    };

    // Failure is a refusal either way: a resolver that answers nothing, or an answer this cannot read.
    check().catch((error: unknown) => {
      const refused =
        error instanceof McpOAuthAddressError
          ? error
          : refusal(`MCP OAuth host ${hostname} is not allowed`, error);
      callback(refused, '', 0);
    });
  };
}

/**
 * A `fetch` that refuses an OAuth request whose host the instance allowlist does not admit and whose
 * addresses are blocked, that never follows a redirect, and whose connection is built from the
 * addresses it checked.
 *
 * The returned value is typed as `typeof fetch` because that is what nax-agent's OAuth functions
 * expect; it is the request handler with no other property of the global function.
 */
export function createMcpOAuthFetch(privateHosts: readonly string[], deps: McpOAuthFetchDeps = {}): typeof fetch {
  const resolve = deps.resolve ?? defaultResolve;
  const request = deps.request ?? createNodeRequest();
  const connectLookup = checkedLookup(resolve);

  const oauthFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const requested = input instanceof Request ? input.url : input instanceof URL ? input.href : input;

    const { url, init: requestInit } = await targetOf(input, init);
    if (url.hostname === '') throw refusal(`OAuth server URL ${requested} names no host`);

    const host = url.hostname;
    const allowlisted = matchesMcpHost(url, privateHosts);
    const scheme = url.protocol.replace(/:$/, '');

    if (scheme !== 'https' && (scheme !== 'http' || !allowlisted)) {
      throw refusal(`MCP OAuth host ${host} is not allowed over ${scheme}`);
    }

    if (!allowlisted) {
      // An IP literal is classified as written: asking a resolver about `127.0.0.1` could answer
      // anything, and the address in the URL is the one the connection goes to.
      const literal = ipLiteralOf(host);
      const addresses = literal === null ? await resolveOrRefuse(host, resolve) : [literal];
      // An empty answer vouches for nothing: refused, like a blocked one (fail closed).
      if (addresses.length === 0 || addresses.some(isBlockedAddress)) {
        throw refusal(`MCP OAuth host ${host} is not allowed`);
      }
    }

    // An allowlisted host needs no address check, so its connection is built from the platform
    // resolver — anything else would refuse exactly the private host the entry admits.
    const lookup = allowlisted ? (dns.lookup as LookupFunction) : connectLookup;
    const response = await request(url, { ...requestInit, redirect: 'manual' }, lookup);
    if (response.status >= 300 && response.status < 400) {
      // The answer is refused, so its body is never read: cancel it, which releases the connection now.
      await response.body?.cancel().catch(() => undefined);
      throw refusal(`OAuth server ${host} redirected; redirects are not followed`);
    }
    return response;
  };

  return oauthFetch as typeof fetch;
}

/** The resolved addresses of `host`, or a refusal when the resolver could not answer. */
async function resolveOrRefuse(host: string, resolve: McpOAuthResolve): Promise<readonly string[]> {
  try {
    return await resolve(host);
  } catch (error) {
    // Fail closed: a name nothing answers for is not a name whose connection was checked.
    throw refusal(`MCP OAuth host ${host} could not be resolved`, error);
  }
}

/**
 * The URL and the init a request is made with. A `Request` input is merged with `init` and read into
 * the plain shape the transport sends, so its method, headers, body and signal are kept.
 *
 * A malformed URL is refused here, naming what was written.
 */
async function targetOf(
  input: string | URL | Request,
  init: RequestInit | undefined,
): Promise<{ url: URL; init: RequestInit }> {
  if (!(input instanceof Request)) {
    const href = input instanceof URL ? input.href : input;
    let parsed: URL;
    try {
      parsed = new URL(href);
    } catch (error) {
      throw refusal(`OAuth server URL ${href} is not a URL: ${describe(error)}`, error);
    }
    return { url: parsed, init: init ?? {} };
  }
  const merged = new Request(input, init);
  const body = merged.body === null ? undefined : new Uint8Array(await merged.arrayBuffer());
  return {
    url: new URL(merged.url),
    init: { method: merged.method, headers: merged.headers, body, signal: merged.signal },
  };
}

/** The address an IP-literal host names, brackets removed; null when the host is a name. */
function ipLiteralOf(hostname: string): string | null {
  const bare = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  return net.isIP(bare) === 0 ? null : bare;
}

/** An error's message, for a refusal that carries the parser's text. */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Statuses whose response has no body (the Response constructor refuses one). */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 204, 205, 304]);

/**
 * The most of an authorization server's answer this transport will hold: 1 MiB.
 *
 * An OAuth document is a metadata document, a token set or a registration — kilobytes at most. A reachable
 * server is still free to answer with an endless body, and the answer is read into memory, so the size is
 * capped and the connection refused rather than letting one server decide how much memory the API spends.
 */
export const MCP_OAUTH_MAX_RESPONSE_BYTES = 1024 * 1024;

/** The refusal of an answer larger than {@link MCP_OAUTH_MAX_RESPONSE_BYTES}. */
export class McpOAuthResponseSizeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpOAuthResponseSizeError';
  }
}

/** A body this transport can send, read into bytes or text. */
async function bodyOf(body: RequestInit['body']): Promise<string | Uint8Array | undefined> {
  if (body === null || body === undefined) return undefined;
  if (typeof body === 'string') return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  throw new TypeError('MCP OAuth transport: unsupported request body type');
}

/** Response headers from Node's object form, every value of a repeated header kept. */
function headersOf(raw: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    for (const one of Array.isArray(value) ? value : [value]) headers.append(name, one);
  }
  return headers;
}

/** The AbortError a cancelled fetch rejects with, carrying the signal's reason when it has one. */
function abortErrorOf(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

/**
 * A fetch-shaped request function over `node:http` / `node:https`, whose every connection is built
 * from the `lookup` it is handed.
 *
 * Bun's global `fetch` resolves a name itself, so a check made before the request cannot vouch for the
 * address the socket then connects to (DNS rebinding); `node:http` takes a `lookup`, so a checked one
 * closes that gap. Proxies: `node:http` does not read `HTTP(S)_PROXY`, so a host that reaches the
 * internet only through a proxy cannot reach a remote authorization server.
 *
 * Only what an OAuth client sends is supported: a string, bytes or URLSearchParams body (or none), a
 * plain header set and an abort signal. The answer is read into memory — an authorization server's
 * documents are small — up to {@link MCP_OAUTH_MAX_RESPONSE_BYTES}, and redirects are never followed; the
 * caller refuses a 3xx.
 */
function createNodeRequest(): McpOAuthRequest {
  // This transport's own agents, with no keep-alive: a pooled socket is reused without calling the new
  // request's `lookup`, so the process default agents would let a socket another client opened carry a
  // checked request, or the reverse. Without keep-alive every request connects through `lookup`.
  const agents = { http: new http.Agent({ keepAlive: false }), https: new https.Agent({ keepAlive: false }) };

  return async (url, init, lookup) => {
    const signal = init?.signal ?? undefined;
    if (signal?.aborted === true) throw abortErrorOf(signal);

    const method = (init?.method ?? 'GET').toUpperCase();
    const body = await bodyOf(init?.body);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    if (body !== undefined && headers['content-length'] === undefined) {
      headers['content-length'] = String(
        typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength,
      );
    }

    const secure = url.protocol === 'https:';
    const client = secure ? https : http;

    return await new Promise<Response>((resolve, reject) => {
      let incomingRef: http.IncomingMessage | undefined;
      const release = (): void => signal?.removeEventListener('abort', onAbort);
      const outgoing = client.request(
        url,
        { method, headers, agent: secure ? agents.https : agents.http, lookup },
        (incoming) => {
          incomingRef = incoming;
          incoming.on('close', release);
          const chunks: Buffer[] = [];
          let received = 0;
          incoming.on('data', (chunk: Buffer) => {
            received += chunk.byteLength;
            // A server that answers more than the cap is refused while its answer is still arriving: the
            // socket is destroyed, so the API never holds an unbounded body in memory.
            if (received > MCP_OAUTH_MAX_RESPONSE_BYTES) {
              incoming.destroy();
              reject(
                new McpOAuthResponseSizeError(
                  `OAuth answer from ${url.host} is larger than ${MCP_OAUTH_MAX_RESPONSE_BYTES} bytes`,
                ),
              );
              return;
            }
            chunks.push(chunk);
          });
          incoming.on('error', (error) => {
            release();
            reject(signal?.aborted === true ? abortErrorOf(signal) : error);
          });
          incoming.on('end', () => {
            const status = incoming.statusCode ?? 0;
            const bodyless = NULL_BODY_STATUSES.has(status) || method === 'HEAD';
            try {
              resolve(
                new Response(bodyless ? null : Buffer.concat(chunks), {
                  status,
                  statusText: incoming.statusMessage ?? '',
                  headers: headersOf(incoming.headers),
                }),
              );
            } catch (error) {
              incoming.destroy();
              reject(error instanceof Error ? error : new Error(String(error)));
            }
          });
        },
      );

      // The signal also cancels a request still in flight, so a bounded OAuth step stops by itself.
      function onAbort(): void {
        const error = abortErrorOf(signal as AbortSignal);
        incomingRef?.destroy(error);
        outgoing.destroy(error);
        reject(error);
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      outgoing.on('error', (error) => {
        if (incomingRef === undefined) release();
        reject(signal?.aborted === true ? abortErrorOf(signal) : error);
      });
      if (body !== undefined) outgoing.write(body);
      outgoing.end();
    });
  };
}
