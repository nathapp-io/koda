import { createHash } from 'node:crypto';
import type {
  ConfigEditPayload, DoneWorktree, EnrollRequest, EnrollResponse, RunnerIdentity, SyncRequest, SyncResponse, ThreadOpenWorktreeResponse,
  ThreadSpecRefusalReportResponse, ThreadSpecRefusedReason, ThreadSpecVersionUploadResponse,
} from '@nathapp/fleet-protocol';
import { THREAD_MOCK_LIMITS } from '@nathapp/fleet-protocol';
import type { PutLogAnswer, PutLogArgs, PutLogOutcome } from '../logs/types';
import { errorMessage } from '../errors';

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export class ServerError extends Error {
  constructor(readonly status: number, message: string, readonly body: unknown) {
    super(message);
    this.name = 'ServerError';
  }
}

export class NetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NetworkError';
  }
}

export interface ServerClientOptions {
  readonly serverUrl: string;
  readonly apiKey?: string;
  readonly fetchFn?: FetchFn;
  readonly syncTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
}

const UPLOAD_TIMEOUT_MS = 10 * 60_000;
/** Plan D322: a backstop only; the LogShipper aborts a PUT after its own logPutTimeoutMs. */
const LOG_PUT_TIMEOUT_MS = 60_000;
/** S5b §1: a proxied koda tool call that has not answered in 30 s is over; the proxy reports it as unavailable. */
const KODA_TOOL_TIMEOUT_MS = 30_000;
const THREAD_IMAGE_TIMEOUT_MS = 30_000;
const THREAD_MOCK_TIMEOUT_MS = 30_000;
/** US-012: opening a worktree is one API transaction (a row, an audit record); 30 s is a backstop, like the tool call. */
const OPEN_WORKTREE_TIMEOUT_MS = 30_000;
/** US-004: one spec upload is one API transaction writing a row, so it gets the open-worktree backstop too. */
const SPEC_VERSION_TIMEOUT_MS = 30_000;
const LOG_OUTCOMES: ReadonlySet<string> = new Set(['appended', 'duplicate', 'offset', 'complete', 'stream_cap', 'rate_limited']);
const isAbort = (error: unknown): boolean => error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');

function messageOf(body: unknown): string | null {
  return typeof body === 'object' && body !== null && typeof (body as { message?: unknown }).message === 'string' ? (body as { message: string }).message : null;
}

/** The 2xx body of a log upload (slice 1a D307): `{ ret: 0, data: { outcome, size, retryAfterMs? } }`. Anything else yields no fields. */
function logAnswerFields(text: string): Omit<PutLogAnswer, 'status'> {
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    return {};
  }
  const envelope = body as { ret?: unknown; data?: unknown } | null;
  if (envelope === null || typeof envelope !== 'object' || envelope.ret !== 0) return {};
  const data = envelope.data as { outcome?: unknown; size?: unknown; retryAfterMs?: unknown } | null;
  if (data === null || typeof data !== 'object') return {};
  if (typeof data.outcome !== 'string' || !LOG_OUTCOMES.has(data.outcome) || typeof data.size !== 'number') return {};
  return {
    outcome: data.outcome as PutLogOutcome,
    size: data.size,
    ...(typeof data.retryAfterMs === 'number' ? { retryAfterMs: data.retryAfterMs } : {}),
  };
}

export class ServerClient {
  constructor(private readonly options: ServerClientOptions) {}

  private url(path: string): string {
    return `${this.options.serverUrl}/api${path}`;
  }

  private bearer(): Record<string, string> {
    if (!this.options.apiKey) throw new Error('runner api key is not set');
    return { authorization: `Bearer ${this.options.apiKey}` };
  }

  private async send(url: string, init: RequestInit, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const merged = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      return await (this.options.fetchFn ?? fetch)(url, { ...init, signal: merged });
    } catch (error) {
      if (isAbort(error) || merged.aborted) throw merged.reason instanceof Error ? merged.reason : error;
      throw new NetworkError(errorMessage(error));
    }
  }

  private async json<T>(response: Response): Promise<T> {
    const text = await response.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!response.ok) throw new ServerError(response.status, messageOf(body) ?? response.statusText, body);
    const envelope = body as { ret?: unknown; data?: unknown } | null;
    if (envelope === null || typeof envelope !== 'object' || envelope.ret !== 0) {
      throw new ServerError(response.status, messageOf(body) ?? 'unexpected response shape', body);
    }
    return envelope.data as T;
  }

  /** async on purpose: a missing api key (`bearer()` throws) must surface as a rejection, not a synchronous throw. */
  private async post<T>(path: string, body: unknown, auth: boolean, timeoutMs: number, signal?: AbortSignal): Promise<T> {
    const headers: Record<string, string> = { 'content-type': 'application/json', ...(auth ? this.bearer() : {}) };
    const response = await this.send(this.url(path), { method: 'POST', headers, body: JSON.stringify(body) }, timeoutMs, signal);
    return this.json<T>(response);
  }

  enroll(body: EnrollRequest): Promise<EnrollResponse> {
    return this.post('/fleet/runner/enroll', body, false, this.options.requestTimeoutMs ?? 15_000);
  }

  async me(signal?: AbortSignal): Promise<RunnerIdentity> {
    const response = await this.send(this.url('/fleet/runner/me'), { method: 'GET', headers: this.bearer() }, this.options.requestTimeoutMs ?? 15_000, signal);
    return this.json<RunnerIdentity>(response);
  }

  /** S3 §3: the edit set of a config job, fenced by the lease epoch like the bundle upload (409 = not ours any more). */
  async getConfigEdit(jobId: string, leaseEpoch: number, signal?: AbortSignal): Promise<ConfigEditPayload> {
    const url = `${this.url(`/fleet/runner/jobs/${encodeURIComponent(jobId)}/config-edit`)}?leaseEpoch=${leaseEpoch}`;
    const response = await this.send(url, { method: 'GET', headers: { ...this.bearer(), 'accept-language': 'en' } }, this.options.requestTimeoutMs ?? 15_000, signal);
    return this.json<ConfigEditPayload>(response);
  }

  /** Fetch one image attached to this job's thread; a non-200 response is a lease or transport refusal. */
  async getThreadImage(args: { jobId: string; leaseEpoch: number; imageId: string; signal?: AbortSignal }): Promise<Uint8Array> {
    const url = `${this.url(`/fleet/runner/jobs/${encodeURIComponent(args.jobId)}/thread-images/${encodeURIComponent(args.imageId)}`)}?leaseEpoch=${args.leaseEpoch}`;
    const response = await this.send(url, { method: 'GET', headers: this.bearer() }, THREAD_IMAGE_TIMEOUT_MS, args.signal);
    if (response.status !== 200) {
      const body = await response.text().catch(() => '');
      throw new ServerError(response.status, body || response.statusText, body || null);
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  /**
   * mock-publish: the approved version of one thread mock, fenced like the image read. The body is read in pieces and
   * dropped once it passes the mock size limit, so an over-long answer is never buffered.
   */
  async getThreadMock(args: { jobId: string; leaseEpoch: number; mockId: string; version: number; signal?: AbortSignal }): Promise<Uint8Array> {
    const path = `/fleet/runner/jobs/${encodeURIComponent(args.jobId)}/thread-mocks/${encodeURIComponent(args.mockId)}/versions/${args.version}`;
    const url = `${this.url(path)}?leaseEpoch=${args.leaseEpoch}`;
    const response = await this.send(url, { method: 'GET', headers: this.bearer() }, THREAD_MOCK_TIMEOUT_MS, args.signal);
    if (response.status !== 200) {
      const body = await response.text().catch(() => '');
      throw new ServerError(response.status, body || response.statusText, body || null);
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = response.body?.getReader();
    for (let read = await reader?.read(); read !== undefined && !read.done; read = await reader?.read()) {
      size += read.value.byteLength;
      if (size > THREAD_MOCK_LIMITS.maxFileBytes) {
        await reader?.cancel().catch(() => undefined);
        throw new ServerError(response.status, `mock body is over ${THREAD_MOCK_LIMITS.maxFileBytes} bytes`, null);
      }
      chunks.push(read.value);
    }
    return new Uint8Array(Buffer.concat(chunks));
  }

  /** Revalidate a retained offer; old APIs and transport failures must fail closed at the prune caller. */
  checkDoneWorktree(worktree: DoneWorktree): Promise<{ eligible: boolean }> {
    return this.post('/fleet/runner/worktrees/check-done', worktree, true, this.options.requestTimeoutMs ?? 15_000);
  }

  sync(request: SyncRequest, signal?: AbortSignal): Promise<SyncResponse> {
    return this.post('/fleet/runner/sync', request, true, this.options.syncTimeoutMs ?? 35_000, signal);
  }

  /**
   * S5b §1: one proxied koda tool call of a live THREAD job. The lease epoch fences it exactly as the config
   * edit and the bundle upload are fenced (409 = this runner no longer holds the job), the body is the provider's
   * tool call, and the caller's signal merges with the 30 s timeout. A refusal rejects with `ServerError`.
   */
  async callKodaTool(args: { jobId: string; leaseEpoch: number; name: string; toolCallId: string; input: unknown; signal?: AbortSignal }): Promise<{ content: string; isError: boolean }> {
    const url = `${this.url(`/fleet/runner/jobs/${encodeURIComponent(args.jobId)}/tools/${encodeURIComponent(args.name)}`)}?leaseEpoch=${args.leaseEpoch}`;
    const headers = { ...this.bearer(), 'content-type': 'application/json', 'accept-language': 'en' };
    const body = { toolCallId: args.toolCallId, input: args.input };
    const response = await this.send(url, { method: 'POST', headers, body: JSON.stringify(body) }, KODA_TOOL_TIMEOUT_MS, args.signal);
    return this.json<{ content: string; isError: boolean }>(response);
  }

  /**
   * US-012: open one worktree of the held job's thread on this runner's checkout. Fenced by the lease epoch like the
   * koda tool route; the route's domain refusals are the answer's data (`{ ok: false, reason }`), a fence is an HTTP
   * status the caller reports as a failed open.
   */
  async openThreadWorktree(
    args: { jobId: string; leaseEpoch: number; repo: string; feature: string; baseRef?: string; signal?: AbortSignal },
  ): Promise<ThreadOpenWorktreeResponse> {
    const url = `${this.url(`/fleet/runner/jobs/${encodeURIComponent(args.jobId)}/thread-worktrees`)}?leaseEpoch=${args.leaseEpoch}`;
    const headers = { ...this.bearer(), 'content-type': 'application/json', 'accept-language': 'en' };
    const body = { repo: args.repo, feature: args.feature, ...(args.baseRef === undefined ? {} : { baseRef: args.baseRef }) };
    const response = await this.send(url, { method: 'POST', headers, body: JSON.stringify(body) }, OPEN_WORKTREE_TIMEOUT_MS, args.signal);
    return this.json<ThreadOpenWorktreeResponse>(response);
  }

  /**
   * US-004: one spec version of a worktree of the held job's thread. Fenced by the lease epoch like the open-worktree
   * route; the route's own refusals are the answer's data (`{ ok: false, reason }`), while a fence or a transport
   * failure rejects — the uploader logs it and tries again at the next turn end.
   */
  async uploadThreadSpecVersion(
    args: { jobId: string; leaseEpoch: number; repoId?: string; sha256: string; content: string; signal?: AbortSignal },
  ): Promise<ThreadSpecVersionUploadResponse> {
    const url = `${this.url(`/fleet/runner/jobs/${encodeURIComponent(args.jobId)}/thread-spec-versions`)}?leaseEpoch=${args.leaseEpoch}`;
    const headers = { ...this.bearer(), 'content-type': 'application/json', 'accept-language': 'en' };
    const body = { ...(args.repoId === undefined ? {} : { repoId: args.repoId }), sha256: args.sha256, content: args.content };
    const response = await this.send(url, { method: 'POST', headers, body: JSON.stringify(body) }, SPEC_VERSION_TIMEOUT_MS, args.signal);
    return this.json<ThreadSpecVersionUploadResponse>(response);
  }

  /** US-005: report a runner-side spec refusal through the existing job-scoped upload route. */
  async reportThreadSpecRefusal(
    args: { jobId: string; leaseEpoch: number; repoId?: string; reason: ThreadSpecRefusedReason; bytes?: number; signal?: AbortSignal },
  ): Promise<ThreadSpecRefusalReportResponse> {
    const url = `${this.url(`/fleet/runner/jobs/${encodeURIComponent(args.jobId)}/thread-spec-versions`)}?leaseEpoch=${args.leaseEpoch}`;
    const headers = { ...this.bearer(), 'content-type': 'application/json', 'accept-language': 'en' };
    const body = {
      ...(args.repoId === undefined ? {} : { repoId: args.repoId }),
      refused: { reason: args.reason, ...(args.bytes === undefined ? {} : { bytes: args.bytes }) },
    };
    const response = await this.send(url, { method: 'POST', headers, body: JSON.stringify(body) }, SPEC_VERSION_TIMEOUT_MS, args.signal);
    return this.json<ThreadSpecRefusalReportResponse>(response);
  }

  async uploadBundle(args: { jobId: string; leaseEpoch: number; filePath: string; sha256: string; signal?: AbortSignal }): Promise<{ status: number; message?: string }> {
    const url = `${this.url(`/fleet/runner/jobs/${encodeURIComponent(args.jobId)}/bundle`)}?leaseEpoch=${args.leaseEpoch}`;
    const headers = { ...this.bearer(), 'content-type': 'application/gzip', 'x-content-sha256': args.sha256, 'accept-language': 'en' };
    const response = await this.send(url, { method: 'PUT', headers, body: Bun.file(args.filePath) }, UPLOAD_TIMEOUT_MS, args.signal);
    const text = await response.text().catch(() => '');
    if (response.ok) return { status: response.status };
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    const message = messageOf(body);
    return message === null ? { status: response.status } : { status: response.status, message };
  }

  /** S2a §2.4, plan D322: one exact-offset append. Protocol outcomes come back as data; only the network throws. */
  async putLog(args: PutLogArgs): Promise<PutLogAnswer> {
    const query = `leaseEpoch=${args.leaseEpoch}&offset=${args.offset}${args.final ? '&final=1' : ''}`;
    const url = `${this.url(`/fleet/runner/jobs/${encodeURIComponent(args.jobId)}/logs/${args.stream}`)}?${query}`;
    const headers = {
      ...this.bearer(),
      'content-type': 'application/octet-stream',
      'accept-language': 'en',
      'x-content-sha256': createHash('sha256').update(args.bytes).digest('hex'),
    };
    const response = await this.send(url, { method: 'PUT', headers, body: args.bytes }, LOG_PUT_TIMEOUT_MS, args.signal);
    const text = await response.text().catch(() => '');
    if (!response.ok) return { status: response.status };
    return { status: response.status, ...logAnswerFields(text) };
  }
}
