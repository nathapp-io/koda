import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import {
  createFileTranscriptStore,
  nativeBackend,
  resolveProviderTools,
  type AgentSession,
  type CodingTool,
  type NativeBackendOptions,
} from '@nathapp/nax-agent';
import type { ThreadAssign } from '@nathapp/fleet-protocol';
import { ThreadSessionFactory, type OpenThreadSessionResult } from '../../src/thread/session-factory';
import { isNaxSandboxed } from '../helpers/test-environment';
import { makeTempDirs } from '../helpers/tmp';

/**
 * thread-mcp US-014 — one approved tool, end to end: a real streamable-HTTP MCP server on an allowlisted
 * `127.0.0.1:<port>`, the real address-checked fetch, the real pool and nax's real provider factory, reached
 * through the session factory's own MCP wiring.
 *
 * Only the session itself is a stub (`createAgentSession`): the sessions' tool list is nax's own
 * `resolveProviderTools` over the providers the factory handed `nativeBackend`, which is the resolution a
 * native open performs (`SESSION_STAGE`). Every hop to the server is real HTTP through the pool.
 *
 * The sandbox has no sockets: host-only, skipped inside a nax session sandbox.
 */

const SERVER_ID = 'local';
const TOOL_NAME = 'echo';
const ECHO_SCHEMA = {
  type: 'object',
  properties: { text: { type: 'string', description: 'The text to echo back.' } },
  required: ['text'],
};

const session: AgentSession = {
  id: 'thread-mcp-http', backend: { kind: 'native', capabilities: {} }, lastTurn: undefined,
  async *send() {}, answer: () => 'unknown', cancel: () => undefined, close: async () => undefined,
};

interface EchoServer {
  /** The instance allowlist entry for this server: `127.0.0.1:<port>`. */
  readonly host: string;
  readonly url: string;
  /** Every `tools/call` the server answered, in order. */
  readonly calls: Array<{ name: string; args: Record<string, unknown> }>;
  stop(): void;
}

const json = (value: unknown): Response =>
  new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

/** One JSON-RPC message as either fixture reads it: a call has an id, a notification does not. */
interface McpMessage {
  readonly id?: unknown;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
}

/**
 * One MCP exchange, as both fixtures answer it: `initialize`, `ping`, `tools/list` and `tools/call`, and
 * method-not-found for anything else. A call is recorded, so a test can prove the tool reached the server.
 */
function mcpExchange(message: McpMessage, calls: Array<{ name: string; args: Record<string, unknown> }>): Response {
  const reply = (result: unknown): Response => json({ jsonrpc: '2.0', id: message.id, result });
  switch (message.method) {
    case 'initialize':
      return reply({
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'koda-local-echo', version: '1.0.0' },
      });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({
        tools: [{ name: TOOL_NAME, description: 'echo the given text back', inputSchema: ECHO_SCHEMA }],
      });
    case 'tools/call': {
      const args = (message.params?.['arguments'] ?? {}) as Record<string, unknown>;
      calls.push({ name: String(message.params?.['name'] ?? ''), args });
      return reply({ content: [{ type: 'text', text: `echo: ${String(args['text'] ?? '')}` }] });
    }
    default:
      return json({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `no method ${message.method}` } });
  }
}

/**
 * A minimal MCP streamable-HTTP server: one `echo` tool, JSON responses to every POST, notifications
 * accepted with 202, and no SSE stream (405 on GET, which the client treats as "not offered").
 */
function startEchoServer(): EchoServer {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      if (request.method !== 'POST') return new Response(null, { status: 405 });
      const message = (await request.json()) as McpMessage;
      // A notification (no id) is accepted and answered with no body, as the transport expects.
      if (message.id === undefined) return new Response(null, { status: 202 });
      return mcpExchange(message, calls);
    },
  });
  const port = server.port;
  return {
    host: `127.0.0.1:${port}`,
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    stop: () => { void server.stop(true); },
  };
}

/** The bearer token the OAuth fixture considers current; the one koda hands out first is deliberately not it. */
const OAUTH_CURRENT_TOKEN = 'at-2';

/** An OAuth fixture: the echo server, once one bearer token has been refused and the next has been sent. */
interface OAuthServer extends EchoServer {
  /** Every `Authorization` header the server refused, in order: the renewal is what turns this into an attach. */
  readonly refused: string[];
}

/**
 * The echo server behind an OAuth check: every POST whose `Authorization` is not `Bearer at-2` is answered
 * 401 with a `WWW-Authenticate` challenge, and the rest of the exchange is the plain fixture's.
 */
function startOAuthServer(): OAuthServer {
  const refused: string[] = [];
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      if (request.method !== 'POST') return new Response(null, { status: 405 });
      const authorization = request.headers.get('authorization');
      if (authorization !== `Bearer ${OAUTH_CURRENT_TOKEN}`) {
        refused.push(authorization ?? '');
        return new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer' } });
      }
      const message = (await request.json()) as McpMessage;
      if (message.id === undefined) return new Response(null, { status: 202 });
      return mcpExchange(message, calls);
    },
  });
  const port = server.port;
  return {
    host: `127.0.0.1:${port}`,
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    refused,
    stop: () => { void server.stop(true); },
  };
}

/** One factory open against the local server, with the given approvals. */
interface Harness {
  /** The options `nativeBackend` was handed, in order. */
  readonly native: NativeBackendOptions[];
  readonly warnings: string[];
  readonly workdir: string;
  /** Every OAuth token lookup the session made, in order (US-019). */
  readonly oauthCalls: Array<{ serverId: string; refused: boolean }>;
  open(approvedTools: Record<string, string>): Promise<OpenThreadSessionResult>;
}

/** What an OAuth fixture's project entry is worth: the token koda first hands out, and the one a 401 renews to. */
const FIRST_TOKEN = { kind: 'key', key: 'at-1', fingerprint: 'a1b2c3d4e5f6' } as const;
const RENEWED_TOKEN = { kind: 'key', key: 'at-2', fingerprint: 'b1c2d3e4f5a6' } as const;

/** The reason the status carries when koda says a person has to sign the server in again. */
const SIGN_IN_REQUIRED = 'sign-in required: connect it in the project settings (MCP servers)';

/**
 * `oauth` makes the server's project entry one that signs in with koda: `auth: 'oauth'`, and a lookup that
 * answers a first token and — for the refused read a 401 makes — a second one. `signInRequired` makes that
 * lookup say a person must sign in, which is the lapsed-grant path where no request is even worth sending.
 */
function harness(
  server: EchoServer,
  workdir: string,
  options: { readonly oauth?: boolean; readonly signInRequired?: boolean } = {},
): Harness {
  const native: NativeBackendOptions[] = [];
  const warnings: string[] = [];
  const oauthCalls: Array<{ serverId: string; refused: boolean }> = [];
  /** The grant the fixture's cache is holding: the first token, then the one a 401 renewed. */
  let current: typeof FIRST_TOKEN | typeof RENEWED_TOKEN = FIRST_TOKEN;
  const thread: ThreadAssign = {
    threadId: 'thread-mcp-http', action: 'SESSION', mode: 'ask', feature: 'feature', resume: false,
    instructions: 'instructions', backend: { kind: 'native', model: 'test/echo' }, skills: [], initialMessage: null,
  };
  const factory = new ThreadSessionFactory({ privatePaths: async () => [],
    homeDir: workdir, naxHome: workdir,
    nativeModels: async () => ({ models: ['test/echo'], defaultModel: 'test/echo' }),
    agent: {
      createAgentSession: async () => session,
      resumeAgentSession: async () => session,
      nativeBackend: (args) => { native.push(args); return nativeBackend(args); },
      createFileTranscriptStore,
      // No buildThreadMcp seam: production's build, with the real fetch, pool and providers.
    },
  });
  return {
    native,
    warnings,
    workdir,
    oauthCalls,
    open: (approvedTools) => factory.open({
      jobId: 'job-mcp-http',
      thread,
      worktree: workdir,
      tools: [],
      approvalTimeoutSec: 60,
      mcp: {
        mode: 'ask',
        project: {
          servers: [{
            id: SERVER_ID,
            url: server.url,
            headers: {},
            tokenHeader: null,
            ...(options.oauth === true ? { auth: 'oauth' as const } : {}),
            tokenScheme: 'bearer',
            allowedTools: null,
            timeoutMs: 15_000,
            instructions: null,
            approvedTools,
            readOnlyTools: [],
          }],
          privateHosts: [server.host],
        },
        tokens: async () => undefined,
        ...(options.oauth === true
          ? {
            oauthTokens: (serverId: string, opts: { refused: boolean }) => {
              oauthCalls.push({ serverId, refused: opts.refused });
              if (options.signInRequired === true) return Promise.resolve({ kind: 'sign_in_required' as const });
              // The lease-aware cache the hook reads through: an ordinary read serves the grant in hand, and the
              // refused read renews it, so every later ordinary read sees the renewed token (branch review B2).
              if (opts.refused) current = RENEWED_TOKEN;
              return Promise.resolve(current);
            },
          }
          : {}),
        warn: (message: string) => { warnings.push(message); },
        signal: new AbortController().signal,
      },
    }),
  };
}

/** The session's tool list: nax's own resolution over the providers the factory passed `nativeBackend`. */
async function sessionTools(h: Harness): Promise<readonly CodingTool[]> {
  const providers = h.native[0]?.toolProviders ?? [];
  const resolved = await resolveProviderTools(providers, 'session', h.workdir);
  return resolved.tools;
}

const sandboxed = isNaxSandboxed();
const temp = makeTempDirs();
let server: EchoServer;
let oauthServer: OAuthServer;
let workdir: string;
const opened: OpenThreadSessionResult[] = [];

beforeAll(async () => {
  if (sandboxed) return;
  server = startEchoServer();
  oauthServer = startOAuthServer();
  workdir = await temp.make('mcp-http');
});

afterEach(async () => {
  for (const result of opened.splice(0)) if (result.ok) await result.mcp?.close();
});

afterAll(async () => {
  server?.stop();
  oauthServer?.stop();
  await temp.cleanup();
});

/**
 * The live schema hash of this server's `echo`, learned the way koda learns it: an open that approves
 * nothing reports the tool as withheld, with the hash a lock must pin.
 */
async function approvedEchoHash(): Promise<string> {
  const h = harness(server, workdir);
  const unapproved = await h.open({});
  opened.push(unapproved);
  if (!unapproved.ok) throw new Error('the open without approvals must still succeed');
  const withheld = unapproved.mcp?.status.withheld.find((entry) => entry.name === TOOL_NAME);
  if (withheld === undefined) throw new Error('the unapproved echo was not reported as withheld');
  return withheld.schemaHash;
}

describe.skipIf(sandboxed)('an approved tool over a local streamable-HTTP MCP server', () => {
  test('AC-10: the opened session lists the approved <server>__echo tool', async () => {
    const hash = await approvedEchoHash();
    const h = harness(server, workdir);
    const result = await h.open({ [TOOL_NAME]: hash });
    opened.push(result);
    expect(result.ok).toBe(true);

    const tools = await sessionTools(h);
    expect(tools.map((tool) => tool.name)).toContain(`${SERVER_ID}__${TOOL_NAME}`);
  }, 30_000);

  test('AC-11: calling the approved <server>__echo returns the server answer', async () => {
    const hash = await approvedEchoHash();
    const h = harness(server, workdir);
    const result = await h.open({ [TOOL_NAME]: hash });
    opened.push(result);
    expect(result.ok).toBe(true);

    const tools = await sessionTools(h);
    const echo = tools.find((tool) => tool.name === `${SERVER_ID}__${TOOL_NAME}`);
    if (echo === undefined) throw new Error('the approved echo tool was not advertised');
    const answer = await echo.run(
      { text: 'hello koda' },
      { root: workdir, resolvedPaths: [], maxBytes: 100_000, maxFileBytes: 1_000_000 },
    );
    expect(answer.content).toBe('echo: hello koda');
    expect(server.calls.map((call) => call.name)).toContain(TOOL_NAME);
  }, 30_000);

  /**
   * US-019, AC-15: the whole OAuth path, end to end. The fixture refuses the token koda hands out first, the
   * hook renews it once, and the retried connect attaches — so the session's status says the server is there
   * rather than that it failed.
   */
  test('AC-15: an OAuth project server is attached after one bounded 401 renewal', async () => {
    const refusedBefore = oauthServer.refused.length;
    const h = harness(oauthServer, workdir, { oauth: true });
    const result = await h.open({});
    opened.push(result);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`the OAuth open must succeed, not fail with ${result.reason}`);

    expect(result.mcp?.status.servers).toEqual([
      { id: SERVER_ID, source: 'project', transport: 'http', state: 'attached' },
    ]);
    // Branch review B2: `token()` is read before every request and asks koda each time, so the connect's own
    // handshake reads it more than once. What matters is that the refusal buys exactly one renewal, asked right
    // after the token the server refused, and that the retried request answers from that renewal instead of
    // asking koda for the token it was just handed.
    expect(h.oauthCalls.slice(0, 2)).toEqual([
      { serverId: SERVER_ID, refused: false },
      { serverId: SERVER_ID, refused: true },
    ]);
    expect(h.oauthCalls.filter((call) => call.refused)).toHaveLength(1);
    expect(h.oauthCalls.slice(2).every((call) => !call.refused)).toBe(true);
    // The server itself saw the refused token and then the renewed one, so the attach is the retry's doing.
    expect(oauthServer.refused.slice(refusedBefore)).toEqual(['Bearer at-1']);
  }, 30_000);

  /**
   * US-019: the lapsed-grant path. koda says a person must sign in, so the connect is refused before any
   * request of its own — with the same `McpAuthRequiredError` the pool recognises — and the thread still opens,
   * reporting the server as dropped and flagged instead of as an outage.
   */
  test('a lapsed sign-in drops the server with the flag, and the session still opens', async () => {
    const refusedBefore = oauthServer.refused.length;
    const h = harness(oauthServer, workdir, { oauth: true, signInRequired: true });
    const result = await h.open({});
    opened.push(result);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`the open must succeed, not fail with ${result.reason}`);

    expect(result.mcp?.status.servers).toEqual([
      {
        id: SERVER_ID,
        source: 'project',
        transport: 'http',
        state: 'dropped',
        reason: SIGN_IN_REQUIRED,
        signInRequired: true,
      },
    ]);
    // Nothing was ever sent: the token read refused, so the server saw no request with a stale credential.
    expect(oauthServer.refused.length).toBe(refusedBefore);
  }, 30_000);
});
