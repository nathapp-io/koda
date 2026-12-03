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
      const message = (await request.json()) as { id?: unknown; method?: string; params?: Record<string, unknown> };
      // A notification (no id) is accepted and answered with no body, as the transport expects.
      if (message.id === undefined) return new Response(null, { status: 202 });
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

/** One factory open against the local server, with the given approvals. */
interface Harness {
  /** The options `nativeBackend` was handed, in order. */
  readonly native: NativeBackendOptions[];
  readonly warnings: string[];
  readonly workdir: string;
  open(approvedTools: Record<string, string>): Promise<OpenThreadSessionResult>;
}

function harness(server: EchoServer, workdir: string): Harness {
  const native: NativeBackendOptions[] = [];
  const warnings: string[] = [];
  const thread: ThreadAssign = {
    threadId: 'thread-mcp-http', action: 'SESSION', mode: 'ask', feature: 'feature', resume: false,
    instructions: 'instructions', backend: { kind: 'native', model: 'test/echo' }, skills: [], initialMessage: null,
  };
  const factory = new ThreadSessionFactory({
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
let workdir: string;
const opened: OpenThreadSessionResult[] = [];

beforeAll(async () => {
  if (sandboxed) return;
  server = startEchoServer();
  workdir = await temp.make('mcp-http');
});

afterEach(async () => {
  for (const result of opened.splice(0)) if (result.ok) await result.mcp?.close();
});

afterAll(async () => {
  server?.stop();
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
});
