import { expect, test } from 'bun:test';
import type { ThreadAssign } from '@nathapp/fleet-protocol';
import { createFileTranscriptStore, nativeBackend, type AgentSession, type CreateAgentSessionOptions, type NativeBackendOptions } from '@nathapp/nax-agent';
import { createSearchBackend, type SearchBackend } from '@nathapp/nax-agent/web';
import { ThreadSessionFactory, type ThreadProviderKeys } from '../../src/thread/session-factory';

const session: AgentSession = {
  id: 'thread-search', backend: { kind: 'native', capabilities: {} }, lastTurn: undefined,
  async *send() {}, answer: () => 'unknown', cancel: () => undefined, close: async () => undefined,
};

function thread(overrides: Partial<ThreadAssign> = {}): ThreadAssign {
  return {
    threadId: 'thread-search', action: 'SESSION', feature: 'feature', resume: false,
    instructions: 'instructions', backend: { kind: 'native', model: 'qwen3' }, skills: [], initialMessage: null,
    ...overrides,
  };
}

function setup(options: {
  web: ThreadAssign['web'];
  model?: string;
  granted?: (providerId: string) => Promise<boolean>;
  key?: (providerId: string) => Promise<string | undefined>;
  providerKeys?: boolean;
  createSearchBackend?: (config: Parameters<typeof createSearchBackend>[0]) => SearchBackend;
} ) {
  const calls: { search: Array<{ id: string; apiKey?: string | (() => Promise<string | undefined>); baseUrl?: string }>; grants: string[]; keys: string[]; native: NativeBackendOptions[]; create: CreateAgentSessionOptions[] } = {
    search: [], grants: [], keys: [], native: [], create: [],
  };
  const providerKeys: ThreadProviderKeys | undefined = options.providerKeys === false ? undefined : {
    socket: '/provider.sock',
    async granted(id) { calls.grants.push(id); return options.granted ? options.granted(id) : true; },
    async key(id) { calls.keys.push(id); return options.key ? options.key(id) : 'secret-key'; },
  };
  const factory = new ThreadSessionFactory({ privatePaths: async () => [],
    homeDir: '/runner-home', naxHome: '/nax-home', selfCommand: ['/k/koda-runner'], nativeModels: async () => ({ models: ['qwen3', 'openrouter/qwen3'], defaultModel: options.model ?? 'qwen3' }),
    agent: {
      createAgentSession: async (args) => { calls.create.push(args); return session; },
      resumeAgentSession: async () => session,
      nativeBackend: (args) => { calls.native.push(args); return nativeBackend(args.model.includes('/') ? args : { ...args, model: 'm/x' }); },
      createFileTranscriptStore,
      createSearchBackend: (config) => {
        calls.search.push(config);
        if (options.createSearchBackend) return options.createSearchBackend(config);
        return createSearchBackend(config);
      },
    },
  });
  const open = (web: ThreadAssign['web'] = options.web, keys = providerKeys) => factory.open({
    jobId: 'job-search', thread: thread({ backend: { kind: 'native', model: options.model ?? 'qwen3' }, ...(web === undefined ? {} : { web }) }), worktree: '/work/tree', tools: [], approvalTimeoutSec: 60,
    web: { remoteHosts: [] }, ...(keys === undefined ? {} : { providerKeys: keys }),
  });
  return { calls, open };
}

test('AC-1/2/3/5: granted Tavily search injects a lazy key backend and reports search on', async () => {
  const h = setup({ web: { search: { backend: 'tavily' } } });
  const result = await h.open();
  expect(h.calls.search).toHaveLength(1);
  expect(h.calls.search[0]?.id).toBe('tavily');
  expect(typeof h.calls.search[0]?.apiKey).toBe('function');
  expect(h.calls.keys).toEqual([]);
  expect(result).toMatchObject({ ok: true, web: { search: 'on' } });
});

test('AC-4: the lazy apiKey function resolves the current provider key', async () => {
  const h = setup({ web: { search: { backend: 'tavily' } }, key: async (id) => `key:${id}` });
  await h.open();
  const apiKey = h.calls.search[0]?.apiKey;
  expect(typeof apiKey).toBe('function');
  if (typeof apiKey !== 'function') throw new Error('expected lazy apiKey function');
  expect(await apiKey()).toBe('key:tavily');
  expect(h.calls.keys).toEqual(['tavily']);
});

test('AC-6/7: a denied grant omits backend and reports no_key', async () => {
  const h = setup({ web: { search: { backend: 'tavily' } }, granted: async () => false });
  const result = await h.open();
  expect(h.calls.search).toHaveLength(0);
  expect(result).toMatchObject({ ok: true, web: { search: 'no_key' } });
});

test('AC-8: a rejected grant remains a successful open with no_key', async () => {
  const h = setup({ web: { search: { backend: 'tavily' } }, granted: async () => { throw new Error('vault unavailable'); } });
  const result = await h.open();
  expect(result).toMatchObject({ ok: true, web: { search: 'no_key' } });
});

test('AC-9: a keyed backend without providerKeys reports no_key', async () => {
  const h = setup({ web: { search: { backend: 'tavily' } }, providerKeys: false });
  const result = await h.open();
  expect(h.calls.search).toHaveLength(0);
  expect(result).toMatchObject({ ok: true, web: { search: 'no_key' } });
});

test('AC-10/11: searxng passes its URL without consulting provider grants', async () => {
  const h = setup({ web: { search: { backend: 'searxng', baseUrl: 'http://searx.lan:8080' } } });
  const result = await h.open();
  expect(h.calls.search).toEqual([{ id: 'searxng', baseUrl: 'http://searx.lan:8080' }]);
  expect(h.calls.grants).toEqual([]);
  expect(result).toMatchObject({ ok: true, web: { search: 'on' } });
});

test('AC-12: web without a search block reports off without creating a backend', async () => {
  const h = setup({ web: {} });
  const result = await h.open();
  expect(h.calls.search).toHaveLength(0);
  expect(result).toMatchObject({ ok: true, web: { search: 'off' } });
});

test('AC-13: a backend factory error disables search without failing open', async () => {
  const h = setup({ web: { search: { backend: 'searxng', baseUrl: 'http://searx.lan:8080' } }, createSearchBackend: () => { throw new Error('unsupported backend'); } });
  const result = await h.open();
  expect(result).toMatchObject({ ok: true, web: { search: 'off' } });
});

test('AC-14: model-key exec credentials remain available with optional key omitted', async () => {
  const h = setup({ web: undefined, model: 'openrouter/qwen3' });
  const providerKeys: ThreadProviderKeys = { socket: '/provider.sock', granted: async () => true };
  // Model credentials are independently granted for a namespaced native model, even without a web input.
  const result = await h.open(undefined, providerKeys);
  expect(h.calls.native[0]?.credentials).toEqual({ kind: 'exec', command: ['/k/koda-runner', 'provider-cred', '--socket', '/provider.sock'], timeoutMs: 60_000 });
  expect(result.ok).toBe(true);
});
