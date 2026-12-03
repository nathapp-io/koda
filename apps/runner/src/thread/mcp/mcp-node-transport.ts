import type { LookupFunction } from 'node:net';
import * as http from 'node:http';
import * as https from 'node:https';
import { Readable } from 'node:stream';

/**
 * Pre-release review R3 — the transport behind the runner's MCP fetch.
 *
 * Bun's global `fetch` resolves a name itself, so a check made before the request cannot vouch for the
 * address the socket then connects to (DNS rebinding). `node:http` / `node:https` take a `lookup`: the
 * connection is built from exactly the answer that lookup returns, so a checked lookup closes the gap.
 *
 * Proxies: `node:http` does not read `HTTP(S)_PROXY` (Bun's global `fetch` does), so a runner host that reaches
 * the internet only through a proxy cannot reach remote MCP servers. Not supported yet; documented in the runner
 * context.
 *
 * Only what an MCP client sends is supported: a string, bytes, a Blob or URLSearchParams body (or none),
 * a plain header set, and an abort signal. Redirects are never followed (`node:http` never follows them);
 * the caller refuses a 3xx.
 */

type FetchInput = string | URL | Request;

/** A body this transport can send, read into bytes or text. */
async function bodyOf(body: RequestInit['body']): Promise<string | Uint8Array | undefined> {
  if (body === null || body === undefined) return undefined;
  if (typeof body === 'string') return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  throw new TypeError('MCP transport: unsupported request body type');
}

/** The request the caller described, with a Request input unpacked and `init` taking precedence. */
async function requestOf(input: FetchInput, init: RequestInit | undefined): Promise<{
  url: URL; method: string; headers: Headers; body: string | Uint8Array | undefined; signal: AbortSignal | undefined;
}> {
  if (input instanceof Request) {
    const merged = new Request(input, init);
    const text = merged.body === null ? undefined : new Uint8Array(await merged.arrayBuffer());
    return { url: new URL(merged.url), method: merged.method, headers: merged.headers, body: text, signal: init?.signal ?? input.signal };
  }
  return {
    url: new URL(input instanceof URL ? input.href : input),
    method: (init?.method ?? 'GET').toUpperCase(),
    headers: new Headers(init?.headers),
    body: await bodyOf(init?.body),
    signal: init?.signal ?? undefined,
  };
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

/** Statuses whose response has no body (the Response constructor refuses one). */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 204, 205, 304]);

/**
 * A fetch-shaped function over `node:http` / `node:https`. `lookup`, when given, is the resolver every
 * connection is built from; when absent the platform resolver is used.
 */
export function createNodeTransport(lookup?: LookupFunction): (input: FetchInput, init?: RequestInit) => Promise<Response> {
  // Review round 2: this transport's own agents, with no keep-alive. A pooled socket is reused without calling the
  // new request's `lookup`, so the process default agents would let a socket another client opened (nax-agent's
  // web fetch, or this runner's allowlisted transport) carry a checked request, or the reverse. Without
  // keep-alive every request connects through this transport's `lookup`, and a session leaves no idle sockets.
  const agents = { http: new http.Agent({ keepAlive: false }), https: new https.Agent({ keepAlive: false }) };
  return async (input, init) => {
    const request = await requestOf(input, init);
    const { signal } = request;
    if (signal?.aborted) throw abortErrorOf(signal);

    const secure = request.url.protocol === 'https:';
    const client = secure ? https : http;
    const headers: Record<string, string> = {};
    request.headers.forEach((value, name) => { headers[name] = value; });
    if (request.body !== undefined && headers['content-length'] === undefined) {
      headers['content-length'] = String(typeof request.body === 'string' ? Buffer.byteLength(request.body) : request.body.byteLength);
    }

    return await new Promise<Response>((resolve, reject) => {
      let incomingRef: http.IncomingMessage | undefined;
      const release = (): void => signal?.removeEventListener('abort', onAbort);
      const outgoing = client.request(request.url, {
        method: request.method,
        headers,
        agent: secure ? agents.https : agents.http,
        ...(lookup === undefined ? {} : { lookup }),
      }, (incoming) => {
        incomingRef = incoming;
        incoming.on('close', release);
        const status = incoming.statusCode ?? 0;
        const responseHeaders = headersOf(incoming.headers);
        const bodyless = NULL_BODY_STATUSES.has(status) || request.method === 'HEAD';
        if (bodyless) incoming.resume();
        const body = bodyless ? null : (Readable.toWeb(incoming) as unknown as ReadableStream<Uint8Array>);
        try {
          resolve(new Response(body, { status, statusText: incoming.statusMessage ?? '', headers: responseHeaders }));
        } catch (error) {
          incoming.destroy();
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });

      // The signal also cancels a body still streaming (an SSE answer), so it stays attached until the
      // response closes, not only until the request is sent.
      function onAbort(): void {
        const error = abortErrorOf(signal as AbortSignal);
        incomingRef?.destroy(error);
        outgoing.destroy(error);
        reject(error);
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      outgoing.on('error', (error) => {
        if (incomingRef === undefined) release();
        reject(signal?.aborted ? abortErrorOf(signal) : error);
      });
      if (request.body !== undefined) outgoing.write(request.body);
      outgoing.end();
    });
  };
}
