import { expect, test } from 'bun:test';
import type { ThreadAssign } from '@nathapp/fleet-protocol';
import {
  createFileTranscriptStore,
  nativeBackend,
  type AgentSession,
  type CreateAgentSessionOptions,
  type NativeBackendOptions,
  type ToolProvider,
} from '@nathapp/nax-agent';
import { createSearchBackend, createSessionWeb } from '@nathapp/nax-agent/web';
import { ThreadSessionFactory, type ThreadWebInput } from '../../src/thread/session-factory';
import type {
  BuildThreadMcpInput,
  BuiltThreadMcp,
  ThreadMcpInput,
  ThreadMcpStatus,
  ThreadMcpAccess,
} from '../../src/thread/mcp/session-mcp';

/**
 * thread-mcp US-014 — the session factory's MCP wiring: the native open builds a session's MCP pieces, hands
 * them to `nativeBackend` beside (never instead of) the web provider, degrades a failed build to no MCP, and
 * disposes of the pool when the open itself fails.
 *
 * Nothing here reaches a network: `buildThreadMcp` is the injected seam, so every assertion is about what the
 * factory handed it and what it did with its answer.
 */

const session: AgentSession = {
  id: 'thread-mcp', backend: { kind: 'native', capabilities: {} }, lastTurn: undefined,
  async *send() {}, answer: () => 'unknown', cancel: () => undefined, close: async () => undefined,
};
const snapshot: NonNullable<ThreadWebInput['snapshot']> = {
  exposedAt: '2026-12-01T00:00:00.000Z', seenUrls: [], searches: 0,
  reads: [], readCount: 0, trustedThrough: null, sandboxEscapeAllowed: false,
};

/** The built status a session reports; distinctive so a test cannot pass on a default value. */
const MCP_STATUS: ThreadMcpStatus = {
  servers: [{ id: 'docs', source: 'project', transport: 'http', state: 'attached' }],
  withheld: [],
};

/** What the injected build answers: one provider, the status above, and a close the harness counts. */
const MCP_PROVIDERS: ToolProvider[] = [
  { id: 'docs', kind: 'discovered', stages: ['*'], tools: async () => [] },
];

type McpMode = 'ok' | 'throws' | 'none';

const MCP_CATALOG: NonNullable<BuiltThreadMcp['catalog']> = [{ serverId: 'docs', prompts: [], resources: [] }];
const MCP_COMPOSER = {
  prompts: { ids: [], entries: async () => [], get: async () => undefined },
  resources: { ids: [], entries: async () => [], read: async () => undefined },
} as unknown as ThreadMcpAccess;

interface SetupOptions {
  threadWeb?: ThreadAssign['web'];
  web?: ThreadWebInput;
  acp?: boolean;
  mcp?: McpMode;
  createAgentSessionThrows?: boolean;
  model?: string;
  effort?: string;
}

function setup(options: SetupOptions = {}) {
  const native: NativeBackendOptions[] = [];
  const builds: BuildThreadMcpInput[] = [];
  const warnings: string[] = [];
  const closes = { count: 0 };
  let webProvider: ToolProvider | undefined;
  const model = options.model ?? 'm/x';
  const backend: ThreadAssign['backend'] = options.acp
    ? { kind: 'acp', agent: 'codex' }
    : { kind: 'native', model, ...(options.effort === undefined ? {} : { effort: options.effort }) };
  const thread: ThreadAssign = {
    threadId: 'thread-mcp', action: 'SESSION', feature: 'feature', resume: false,
    instructions: 'instructions', backend, skills: [], initialMessage: null,
    ...(options.threadWeb === undefined ? {} : { web: options.threadWeb }),
  };
  const sentinel = { kind: 'native' as const, open: async () => { throw new Error('not opened'); } };
  const close = async () => { closes.count += 1; };
  const factory = new ThreadSessionFactory({
    homeDir: '/runner-home', naxHome: '/nax-home',
    nativeModels: async () => ({ models: [model], defaultModel: model }),
    agent: {
      createAgentSession: async (_args: CreateAgentSessionOptions) => {
        if (options.createAgentSessionThrows === true) throw new Error('the backend refused this session');
        return session;
      },
      resumeAgentSession: async () => session,
      nativeBackend: (args) => { native.push(args); return nativeBackend(args); },
      acpBackend: () => sentinel,
      createFileTranscriptStore,
      createSearchBackend,
      createSessionWeb: (args) => { const pieces = createSessionWeb(args); webProvider = pieces.provider; return pieces; },
      buildThreadMcp: async (input) => {
        builds.push(input);
        if (options.mcp === 'throws') throw new Error('invalid provider id "do cs"');
        const built: BuiltThreadMcp = { providers: MCP_PROVIDERS, status: MCP_STATUS, close, catalog: MCP_CATALOG, composer: MCP_COMPOSER };
        return built;
      },
    },
  });
  const mcpInput: ThreadMcpInput = {
    mode: 'ask',
    project: { servers: [], privateHosts: [] },
    tokens: async () => undefined,
    warn: (message: string) => { warnings.push(message); },
    signal: new AbortController().signal,
  };
  const open = () => factory.open({
    jobId: 'job-mcp', thread, worktree: '/work/tree', tools: [], approvalTimeoutSec: 60,
    ...(options.web === undefined ? {} : { web: options.web }),
    ...(options.mcp === undefined || options.mcp === 'none' ? {} : { mcp: mcpInput }),
  });
  return {
    native, builds, warnings, closes,
    get webProvider(): ToolProvider {
      if (webProvider === undefined) throw new Error('createSessionWeb never ran for this open');
      return webProvider;
    },
    open,
  };
}

const webInput: ThreadWebInput = { remoteHosts: ['github.com'] };

test('AC-1: an MCP open with thread.web passes the web provider first, then the MCP providers', async () => {
  const h = setup({ threadWeb: {}, web: webInput, mcp: 'ok' }); await h.open();
  const providers = h.native[0]?.toolProviders ?? [];
  expect(providers).toHaveLength(2);
  expect(providers[0]).toBe(h.webProvider);
  expect(providers[1]).toBe(MCP_PROVIDERS[0]);
});

test('AC-2: an MCP open without thread.web passes only the MCP providers', async () => {
  const h = setup({ mcp: 'ok' }); await h.open();
  expect(h.native[0]?.toolProviders).toHaveLength(1);
  expect(h.native[0]?.toolProviders?.[0]).toBe(MCP_PROVIDERS[0]);
  expect(h.native[0]).not.toHaveProperty('sandbox');
});

test('AC-3: an MCP open with no web configuration passes host ports without an exposure guard', async () => {
  const h = setup({ mcp: 'ok' }); await h.open();
  expect(h.native[0]?.hostPorts).not.toHaveProperty('webExposure');
});

test('AC-4: an open without MCP input never builds an MCP pool', async () => {
  const without = setup({ threadWeb: {}, web: webInput }); const result = await without.open();
  expect(without.builds).toHaveLength(0);
  expect(result.ok).toBe(true);
  // Positive control: the same harness DOES record a build when the input carries MCP, so the zero
  // above is the absent input rather than a seam that never runs.
  const withMcp = setup({ threadWeb: {}, web: webInput, mcp: 'ok' }); await withMcp.open();
  expect(withMcp.builds).toHaveLength(1);
});

test('AC-5: an ACP open carrying MCP input never builds an MCP pool', async () => {
  const h = setup({ acp: true, threadWeb: {}, web: webInput, mcp: 'ok' }); const result = await h.open();
  expect(result.ok).toBe(true);
  expect(h.builds).toHaveLength(0);
  // Positive control: a native open of the same shape does build, so the zero above is the ACP backend.
  const native = setup({ threadWeb: {}, web: webInput, mcp: 'ok' }); await native.open();
  expect(native.builds).toHaveLength(1);
});

async function openWithComposer() {
  const result = await setup({ mcp: 'ok', model: 'openai/gpt-x', effort: 'high' }).open();
  if (!result.ok) throw new Error('this open must succeed');
  return result;
}

test('AC-1: native open carries the built catalog', async () => {
  expect((await openWithComposer()).mcp?.catalog).toEqual(MCP_CATALOG);
});

test('AC-2: composer model is the validated native model without its effort suffix', async () => {
  expect((await openWithComposer()).mcp?.composer?.model).toBe('openai/gpt-x');
});

test('AC-3: composer workdir is the worktree passed to the MCP build', async () => {
  expect((await openWithComposer()).mcp?.composer?.workdir).toBe('/work/tree');
});

test('AC-4: composer preserves the build access handle identities', async () => {
  const composer = (await openWithComposer()).mcp?.composer;
  expect(composer?.prompts).toBe(MCP_COMPOSER.prompts);
  expect(composer?.resources).toBe(MCP_COMPOSER.resources);
});

test('AC-6: the ok result carries the built MCP status and its close', async () => {
  const h = setup({ mcp: 'ok' }); const result = await h.open();
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('this open must succeed');
  expect(result.mcp?.status).toEqual(MCP_STATUS);
  await result.mcp?.close();
  expect(h.closes.count).toBe(1);
});

test('AC-7: a build that throws still answers an ok session without MCP', async () => {
  const h = setup({ threadWeb: {}, web: webInput, mcp: 'throws' }); const result = await h.open();
  expect(result.ok).toBe(true);
  expect(result).not.toHaveProperty('mcp');
  expect(h.native[0]?.toolProviders).toEqual([h.webProvider]);
  // Positive control: the same harness keeps the MCP providers when the build answers, so the list above
  // is the degraded build rather than a factory that never built anything.
  const built = setup({ threadWeb: {}, web: webInput, mcp: 'ok' }); await built.open();
  expect(built.native[0]?.toolProviders).toHaveLength(2);
});

test('AC-8: a build that throws warns with the MCP start failure', async () => {
  const h = setup({ mcp: 'throws' }); await h.open();
  expect(h.warnings).toHaveLength(1);
  expect(h.warnings[0]?.startsWith('MCP: could not start MCP servers:')).toBe(true);
});

test('AC-9: a session open that fails after the build closes the built pool once', async () => {
  const h = setup({ mcp: 'ok', createAgentSessionThrows: true }); const result = await h.open();
  expect(result.ok).toBe(false);
  expect(h.closes.count).toBe(1);
});

test('AC-12: an exposure-only open without MCP and without thread.web keeps the exposure guard', async () => {
  const h = setup({ web: { remoteHosts: [], snapshot } }); await h.open();
  expect(h.native[0]?.hostPorts?.webExposure?.assess).toBeFunction();
});
