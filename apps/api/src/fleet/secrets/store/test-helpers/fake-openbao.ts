import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

type FakeMode = 'ok' | 'locked' | 'error' | 'slow';

interface RecordedRequest {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

export interface FakeOpenBao {
  readonly address: string;
  readonly token: string;
  readonly requests: ReadonlyArray<RecordedRequest>;
  keys(mount: string): string[];
  valueOf(mount: string, key: string): string | undefined;
  setMode(mode: FakeMode): void;
  close(): Promise<void>;
}

const SLOW_DELAY_MS = 200;
const DEFAULT_MOUNTS: readonly string[] = ['everyday', 'secret'];
const KV_PATH = /^\/v1\/([^/]+)\/(data|metadata)\/(.+)$/;

interface Answer {
  status: number;
  body?: unknown;
}

type Mounts = Map<string, Map<string, string>>;

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** Echoes the whole request, token and value included, so a client that copies a body into an error is caught. */
const failed = (status: number, request: RecordedRequest): Answer => ({
  status,
  body: { errors: [`${request.method} ${request.path} failed`, request.headers['x-vault-token'], request.body] },
});

function answerKv(mounts: Mounts, request: RecordedRequest): Answer {
  const match = KV_PATH.exec(request.path);
  if (!match) return failed(404, request);
  const [, mount, area, encodedKey] = match;
  const key = encodedKey.split('/').map(decodeURIComponent).join('/');
  const values = mounts.get(mount);
  if (!values) return { status: 404, body: { errors: [`no handler for route "${mount}/${area}/${key}". route entry not found.`] } };

  if (area === 'data' && request.method === 'POST') {
    values.set(key, (request.body as { data: { value: string } }).data.value);
    return { status: 200, body: { data: { version: 1 } } };
  }
  if (area === 'data' && request.method === 'GET') {
    const value = values.get(key);
    return value === undefined ? { status: 404, body: { errors: [] } } : { status: 200, body: { data: { data: { value } } } };
  }
  if (area === 'metadata' && request.method === 'DELETE') {
    values.delete(key);
    return { status: 204 };
  }
  return failed(405, request);
}

/** As the real server: `sys/health` is refused inside a namespace. */
const answerHealth = (request: RecordedRequest): Answer =>
  'x-vault-namespace' in request.headers
    ? { status: 400, body: { errors: ['operation unavailable in namespaces'] } }
    : { status: 200, body: { initialized: true, sealed: false } };

function answer(mounts: Mounts, token: string, mode: FakeMode, request: RecordedRequest): Answer {
  if (mode === 'locked') return failed(503, request);
  if (mode === 'error') return failed(500, request);
  if (request.path === '/v1/sys/health') return answerHealth(request);
  if (request.headers['x-vault-token'] !== token) return failed(403, request);
  if (request.method === 'POST' && request.path === '/v1/auth/token/renew-self') return { status: 200, body: { auth: {} } };
  return answerKv(mounts, request);
}

function send(response: ServerResponse, { status, body }: Answer): void {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(body === undefined ? undefined : JSON.stringify(body));
}

/** An in-process OpenBao (KV version 2) for specs, on a loopback port of its own. Only `mounts` exist. */
export async function startFakeOpenBao(options: { mounts?: readonly string[] } = {}): Promise<FakeOpenBao> {
  const token = `fake-token-${randomUUID()}`;
  const mounts: Mounts = new Map((options.mounts ?? DEFAULT_MOUNTS).map((mount) => [mount, new Map()]));
  const requests: RecordedRequest[] = [];
  const timers = new Set<NodeJS.Timeout>();
  let mode: FakeMode = 'ok';

  const server = createServer((incoming, response) => {
    void readBody(incoming).then((body) => {
      const request: RecordedRequest = {
        method: incoming.method ?? '',
        path: incoming.url ?? '',
        headers: incoming.headers,
        body,
      };
      requests.push(request);
      const reply = answer(mounts, token, mode, request);
      if (mode !== 'slow') return send(response, reply);
      const timer = setTimeout(() => {
        timers.delete(timer);
        send(response, reply);
      }, SLOW_DELAY_MS);
      timers.add(timer);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    address: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    token,
    requests,
    keys: (mount) => [...(mounts.get(mount)?.keys() ?? [])],
    valueOf: (mount, key) => mounts.get(mount)?.get(key),
    setMode: (next) => {
      mode = next;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        timers.forEach(clearTimeout);
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
