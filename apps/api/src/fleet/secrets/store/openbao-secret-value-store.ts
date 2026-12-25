import * as http from 'node:http';
import * as https from 'node:https';
import {
  assertStoreKey,
  SecretStoreUnavailableError,
  type SecretStoreFailure,
  type SecretStoreHealth,
  type SecretValueStore,
} from './secret-value-store';

export interface OpenBaoStoreOptions {
  id: string;
  /** `https://host:port`; `http:` only for loopback. */
  address: string;
  /** KV version 2 mount. */
  mount: string;
  /** Sent as `X-Vault-Namespace`, on every call but `health`. */
  namespace?: string;
  /** Read at every call, so a replaced token file is picked up. */
  readToken: () => Promise<string>;
  /** PEM. */
  caCert?: string;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 5000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const LOOPBACK_HOSTS: readonly string[] = ['127.0.0.1', '[::1]', 'localhost'];
const MOUNT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const NAMESPACE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9/_-]{0,127}$/;
const UNSEALED_HEALTH_STATUSES: readonly number[] = [200, 429, 472, 473];

interface Reply {
  status: number;
  body: string;
}

/** The message never echoes the address: it may carry credentials. */
function parseAddress(address: string): URL {
  const refuse = (): Error => new Error('invalid secret store address');
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw refuse();
  }
  const secure = url.protocol === 'https:';
  const loopback = url.protocol === 'http:' && LOOPBACK_HOSTS.includes(url.hostname);
  const bare = !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash;
  if (!(secure || loopback) || !bare) throw refuse();
  return url;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * True only for OpenBao's own "no such value" 404: `errors` empty, or (a soft-deleted version) no `errors` and a
 * `data` object. Anything else, such as a missing mount or a misrouted proxy, must not read as "no value".
 */
function isAbsentKey({ status, body }: Reply): boolean {
  if (status !== 404) return false;
  let answer: unknown;
  try {
    answer = JSON.parse(body);
  } catch {
    return false;
  }
  if (!isObject(answer)) return false;
  const { errors, data } = answer;
  if (errors === undefined) return isObject(data);
  return Array.isArray(errors) && errors.length === 0;
}

const encodeKey = (key: string): string => key.split('/').map(encodeURIComponent).join('/');

/** One request, no redirects, an overall deadline and a capped body. Rejects on any transport fault. */
function send(url: URL, options: https.RequestOptions, timeoutMs: number, body?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    const request = transport.request(url, { ...options, agent: false }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) request.destroy(new Error('response too large'));
        else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => {
        clearTimeout(deadline);
        resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
      });
    });
    const deadline = setTimeout(() => request.destroy(new Error('timed out')), timeoutMs);
    request.on('error', reject);
    request.on('close', () => {
      clearTimeout(deadline);
      // A no-op after `end`; otherwise the connection closed before the whole answer arrived.
      reject(new Error('connection closed'));
    });
    request.end(body);
  });
}

/** A `SecretValueStore` over an OpenBao (or Vault) KV version 2 mount, one field named `value` per key. */
export class OpenBaoSecretValueStore implements SecretValueStore {
  readonly id: string;
  readonly kind = 'openbao';
  readonly lockedArea = true;
  private readonly baseUrl: URL;
  private readonly mount: string;

  constructor(private readonly options: OpenBaoStoreOptions) {
    if (!MOUNT_PATTERN.test(options.mount)) throw new Error('invalid secret store mount');
    if (options.namespace !== undefined && !NAMESPACE_PATTERN.test(options.namespace)) {
      throw new Error('invalid secret store namespace');
    }
    this.id = options.id;
    this.mount = options.mount;
    this.baseUrl = parseAddress(options.address);
  }

  async put(key: string, value: string): Promise<void> {
    assertStoreKey(key);
    const reply = await this.call('POST', this.kvPath('data', key), { data: { value } });
    if (reply.status !== 200 && reply.status !== 204) throw this.failure(reply.status);
  }

  async get(key: string): Promise<string | null> {
    assertStoreKey(key);
    const reply = await this.call('GET', this.kvPath('data', key));
    if (isAbsentKey(reply)) return null;
    if (reply.status !== 200) throw this.failure(reply.status);
    return this.readValue(reply.body);
  }

  async delete(key: string): Promise<void> {
    assertStoreKey(key);
    const reply = await this.call('DELETE', this.kvPath('metadata', key));
    if (reply.status !== 204 && !isAbsentKey(reply)) throw this.failure(reply.status);
  }

  async health(): Promise<SecretStoreHealth> {
    try {
      const { status } = await this.request('GET', '/v1/sys/health');
      if (status === 503) return { reachable: true, locked: true };
      return { reachable: UNSEALED_HEALTH_STATUSES.includes(status), locked: false };
    } catch {
      return { reachable: false, locked: false };
    }
  }

  /** False on any failure; never throws. */
  async renewToken(): Promise<boolean> {
    try {
      const reply = await this.call('POST', '/v1/auth/token/renew-self');
      return reply.status === 200;
    } catch {
      return false;
    }
  }

  private kvPath(area: 'data' | 'metadata', key: string): string {
    return `/v1/${this.mount}/${area}/${encodeKey(key)}`;
  }

  /** A request with the token. Every rejection is a `SecretStoreUnavailableError`, with no cause attached. */
  private async call(method: string, path: string, body?: unknown): Promise<Reply> {
    let token: string;
    try {
      token = (await this.options.readToken()).trim();
      http.validateHeaderValue('X-Vault-Token', token);
    } catch {
      throw this.unavailable('denied');
    }
    try {
      return await this.request(method, path, token, body);
    } catch {
      throw this.unavailable('unreachable');
    }
  }

  private request(method: string, path: string, token?: string, body?: unknown): Promise<Reply> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const { namespace, caCert, timeoutMs = DEFAULT_TIMEOUT_MS } = this.options;
    const headers = {
      // The one call without a token is `sys/health`, which a real server refuses inside a namespace.
      ...(token !== undefined && { 'X-Vault-Token': token }),
      ...(token !== undefined && namespace !== undefined && { 'X-Vault-Namespace': namespace }),
      ...(payload !== undefined && { 'Content-Type': 'application/json' }),
      'Content-Length': Buffer.byteLength(payload ?? ''),
    };
    return send(new URL(path, this.baseUrl), { method, headers, ca: caCert }, timeoutMs, payload);
  }

  private readValue(body: string): string {
    let value: unknown;
    try {
      value = (JSON.parse(body) as { data?: { data?: { value?: unknown } } } | null)?.data?.data?.value;
    } catch {
      throw this.unavailable('unreachable');
    }
    if (typeof value !== 'string') throw this.unavailable('unreachable');
    return value;
  }

  private failure(status: number): SecretStoreUnavailableError {
    if (status === 503) return this.unavailable('locked');
    if (status === 401 || status === 403) return this.unavailable('denied');
    return this.unavailable('unreachable');
  }

  private unavailable(failure: SecretStoreFailure): SecretStoreUnavailableError {
    return new SecretStoreUnavailableError(this.id, failure);
  }
}
