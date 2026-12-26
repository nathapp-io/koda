import { describe, expect, test } from 'bun:test';
import type { ProviderTool } from '@nathapp/nax-agent';
import type { McpAuthHook, McpServerConfig, McpServerEvent } from '@nathapp/nax-agent/mcp';
import type { ThreadMcpServerAssign, ThreadMode } from '@nathapp/fleet-protocol';
import type { McpFetchOptions } from '../../src/thread/mcp/mcp-fetch';
import type { RepoMcp } from '../../src/thread/mcp/repo-mcp';
import {
  buildThreadMcp,
  type BuildThreadMcpInput,
  type CreateMcpFetch,
  type CreateMcpPool,
  type CreateMcpProviders,
} from '../../src/thread/mcp/session-mcp';

/**
 * thread-mcp US-012 — the merge half of the session MCP build: which servers reach the pool, what the
 * merged lock pins, and the pool's lifetime.
 *
 * Nothing here reaches a network or spawns a server: the pool, the provider factory and the address-checked
 * fetch are injected seams, so every assertion is about what `buildThreadMcp` handed them.
 */

type PoolArgs = Parameters<CreateMcpPool>[0];
type ProviderArgs = Parameters<CreateMcpProviders>[0];

const REPO_SERVER = (over: Partial<McpServerConfig> = {}): McpServerConfig => ({
  url: 'https://graph.example/mcp',
  headers: {},
  args: [],
  env: {},
  // Deliberately not `['*']`: the session build forces every server onto every stage.
  stages: ['run'],
  timeoutMs: 5_000,
  enabled: true,
  ...over,
});

const PROJECT_SERVER = (over: Partial<ThreadMcpServerAssign> = {}): ThreadMcpServerAssign => ({
  id: 'docs',
  url: 'https://docs.example/mcp',
  headers: {},
  tokenHeader: null,
  tokenScheme: 'bearer',
  allowedTools: null,
  timeoutMs: 10_000,
  instructions: null,
  approvedTools: {},
  readOnlyTools: [],
  ...over,
});

const REPO = (over: Partial<RepoMcp> = {}): RepoMcp => ({ servers: {}, lock: undefined, unlocked: [], warnings: [], ...over });

const REPO_LOCK = {
  version: 2 as const,
  servers: { graph: { search: '0123456789abcdef' } },
  readOnly: { graph: ['search'] },
};

interface McpHarness {
  /** Every argument set `createMcpPool` was called with, in order. */
  readonly poolCalls: PoolArgs[];
  /** Every argument set `createMcpProviders` was called with, in order. */
  readonly providerCalls: ProviderArgs[];
  /** Every option set the injected `createMcpFetch` was called with. */
  readonly fetchCalls: McpFetchOptions[];
  /** What the injected `createMcpFetch` answered, so a test can prove the pool got that very function. */
  readonly fetch: typeof fetch;
  /** What the pool answers `events()` with; a test sets the last event a server's status is read from. */
  readonly events: McpServerEvent[];
  readonly warnings: string[];
  readonly closes: () => number;
  input(over?: Partial<BuildThreadMcpInput>): BuildThreadMcpInput;
}

/** The seams, recording what the build asked them for; the pool stub closes for real and counts it. */
function harness(): McpHarness {
  const poolCalls: PoolArgs[] = [];
  const providerCalls: ProviderArgs[] = [];
  const fetchCalls: McpFetchOptions[] = [];
  const events: McpServerEvent[] = [];
  const warnings: string[] = [];
  const closed = { count: 0 };
  const builtFetch = (async () => new Response('ok')) as unknown as typeof fetch;

  const createMcpFetch: CreateMcpFetch = (options) => {
    fetchCalls.push(options);
    return builtFetch;
  };

  const createMcpPool: CreateMcpPool = (options) => {
    poolCalls.push(options);
    return {
      listTools: async () => [],
      call: async () => {
        throw new Error('building a session takes no MCP call');
      },
      events: () => events,
      close: async () => {
        closed.count += 1;
      },
    };
  };

  const createMcpProviders: CreateMcpProviders = (args) => {
    providerCalls.push(args);
    return Object.entries(args.config?.servers ?? {}).map(([id, server]) => ({
      id,
      kind: 'discovered' as const,
      stages: server.stages,
      tools: async () => [],
    }));
  };

  return {
    poolCalls,
    providerCalls,
    fetchCalls,
    fetch: builtFetch,
    events,
    warnings,
    closes: () => closed.count,
    input(over = {}) {
      return {
        mode: 'ask' as ThreadMode,
        workdir: '/work',
        tokens: async () => undefined,
        warn: (message: string) => {
          warnings.push(message);
        },
        signal: new AbortController().signal,
        createMcpPool,
        createMcpProviders,
        createMcpFetch,
        ...over,
      };
    },
  };
}

describe('buildThreadMcp', () => {
  test('AC-5: passes SSE transport for a project server to createMcpPool', async () => {
    const h = harness();
    await buildThreadMcp(h.input({ project: { servers: [PROJECT_SERVER({ transport: 'sse' })], privateHosts: [] } }));

    expect(h.poolCalls[0].servers?.docs).toHaveProperty('transport', 'sse');
  });

  test('AC-6: omits transport for a project server using the HTTP default', async () => {
    const h = harness();
    await buildThreadMcp(h.input({ project: { servers: [PROJECT_SERVER()], privateHosts: [] } }));

    expect(h.poolCalls[0].servers?.docs).not.toHaveProperty('transport');
  });

  test('AC-7: reports SSE for an SSE repository URL server', async () => {
    const h = harness();
    const built = await buildThreadMcp(h.input({
      repo: REPO({ servers: { graph: REPO_SERVER({ transport: 'sse' }) } }),
    }));

    expect(built.status.servers[0]).toMatchObject({ id: 'graph', transport: 'sse' });
  });

  test('AC-8: reports HTTP for a repository URL server without transport', async () => {
    const h = harness();
    const built = await buildThreadMcp(h.input({ repo: REPO({ servers: { graph: REPO_SERVER() } }) }));

    expect(built.status.servers[0]).toMatchObject({ id: 'graph', transport: 'http' });
  });

  test('AC-1: read mode offers built-in resource tools but not an unvouched tool', async () => {
    const h = harness();
    const built = await buildThreadMcp(h.input({
      mode: 'read',
      repo: REPO({
        servers: { graph: REPO_SERVER() },
        lock: { version: 2, servers: { graph: { search: '0123456789abcdef' } } },
      }),
      createMcpProviders: () => [{
        id: 'graph', kind: 'discovered', stages: ['*'],
        tools: async () => [
          { localName: 'docs__search', builtin: false },
          { localName: 'docs__list_resources', builtin: true },
          { localName: 'docs__read_resource', builtin: true },
        ] as ProviderTool[],
      }],
    }));

    expect((await built.providers[0].tools('/work')).map((tool) => tool.localName)).toEqual([
      'docs__list_resources', 'docs__read_resource',
    ]);
  });

  test('AC-2: read mode offers both vouched and built-in tools', async () => {
    const h = harness();
    const built = await buildThreadMcp(h.input({
      mode: 'read',
      repo: REPO({ servers: { graph: REPO_SERVER() }, lock: {
        version: 2, servers: { graph: { docs__search: '0123456789abcdef' } }, readOnly: { graph: ['docs__search'] },
      } }),
      createMcpProviders: () => [{
        id: 'graph', kind: 'discovered', stages: ['*'],
        tools: async () => [
          { localName: 'docs__search', builtin: false },
          { localName: 'docs__list_resources', builtin: true },
        ] as ProviderTool[],
      }],
    }));

    expect((await built.providers[0].tools('/work')).map((tool) => tool.localName)).toEqual([
      'docs__search', 'docs__list_resources',
    ]);
  });

  test('AC-3: full mode retains ordinary and built-in tools', async () => {
    const h = harness();
    const built = await buildThreadMcp(h.input({
      mode: 'full',
      repo: REPO({ servers: { graph: REPO_SERVER() } }),
      createMcpProviders: () => [{
        id: 'graph', kind: 'discovered', stages: ['*'],
        tools: async () => [
          { localName: 'docs__search', builtin: false },
          { localName: 'docs__list_resources', builtin: true },
        ] as ProviderTool[],
      }],
    }));

    expect((await built.providers[0].tools('/work')).map((tool) => tool.localName)).toEqual([
      'docs__search', 'docs__list_resources',
    ]);
  });

  test('AC-1: hands createMcpPool exactly the repo and the project server ids', async () => {
    const h = harness();
    await buildThreadMcp(h.input({
      repo: REPO({ servers: { graph: REPO_SERVER() } }),
      project: { servers: [PROJECT_SERVER()], privateHosts: [] },
    }));

    expect(h.poolCalls).toHaveLength(1);
    expect(Object.keys(h.poolCalls[0].servers ?? {}).sort()).toEqual(['docs', 'graph']);
  });

  test('AC-2: every server handed to createMcpPool is staged on every stage', async () => {
    const h = harness();
    await buildThreadMcp(h.input({
      repo: REPO({ servers: { graph: REPO_SERVER({ stages: ['plan', 'verify'] }) } }),
      project: { servers: [PROJECT_SERVER()], privateHosts: [] },
    }));

    const servers = h.poolCalls[0].servers ?? {};
    expect(servers.graph.stages).toEqual(['*']);
    expect(servers.docs.stages).toEqual(['*']);
    expect(Object.values(servers).every((server) => server.stages.length === 1)).toBe(true);
  });

  test('AC-3: announces the runner to every server as koda-runner', async () => {
    const h = harness();
    await buildThreadMcp(h.input({ repo: REPO({ servers: { graph: REPO_SERVER() } }) }));

    expect(h.poolCalls[0].clientName).toBe('koda-runner');
  });

  test('AC-4: hands the pool a single connect attempt with no backoff delay', async () => {
    const h = harness();
    await buildThreadMcp(h.input({ repo: REPO({ servers: { graph: REPO_SERVER() } }) }));

    expect(h.poolCalls[0].retry).toEqual({ maxAttempts: 1, baseDelayMs: 0 });
  });

  test('AC-5: hands the pool the fetch createMcpFetch built from the project private hosts', async () => {
    const h = harness();
    await buildThreadMcp(h.input({
      repo: REPO({ servers: { graph: REPO_SERVER() } }),
      project: { servers: [], privateHosts: ['mcp.lan:443', '[fd00::5]:8443'] },
    }));

    expect(h.fetchCalls).toEqual([{ privateHosts: ['mcp.lan:443', '[fd00::5]:8443'] }]);
    expect(h.poolCalls[0].fetch).toBe(h.fetch);
  });

  // Review B6: a REPO thread's own HTTP server on an allowlisted private host attaches through the same fetch, with
  // no project server configured at all — the allowlist is the instance's, not the project's server list.
  test('B6: a repo-only private HTTP server attaches with the assign allowlist and no project server', async () => {
    const h = harness();
    await buildThreadMcp(h.input({
      repo: REPO({ servers: { graph: REPO_SERVER({ url: 'http://mcp.lan/mcp' }) } }),
      project: { servers: [], privateHosts: ['mcp.lan'] },
    }));

    expect(Object.keys(h.poolCalls[0].servers ?? {})).toEqual(['graph']);
    expect(h.poolCalls[0].servers?.graph.url).toBe('http://mcp.lan/mcp');
    expect(h.fetchCalls).toEqual([{ privateHosts: ['mcp.lan'] }]);
    expect(h.poolCalls[0].fetch).toBe(h.fetch);
    expect(h.warnings).toEqual([]);
  });

  test('AC-6: a bearer token becomes an Authorization Bearer header', async () => {
    const h = harness();
    await buildThreadMcp(h.input({
      tokens: async (id) => (id === 'docs' ? 't0k' : undefined),
      project: { servers: [PROJECT_SERVER({ tokenHeader: 'Authorization', tokenScheme: 'bearer' })], privateHosts: [] },
    }));

    expect(h.poolCalls[0].servers?.docs.headers).toEqual({ Authorization: 'Bearer t0k' });
  });

  test('AC-7: a raw token becomes the header value as it is', async () => {
    const h = harness();
    await buildThreadMcp(h.input({
      tokens: async (id) => (id === 'docs' ? 't0k' : undefined),
      project: { servers: [PROJECT_SERVER({ tokenHeader: 'Authorization', tokenScheme: 'raw' })], privateHosts: [] },
    }));

    expect(h.poolCalls[0].servers?.docs.headers).toEqual({ Authorization: 't0k' });
  });

  test('AC-8: a project server whose vault key is missing is dropped with a warning', async () => {
    const h = harness();
    await buildThreadMcp(h.input({
      repo: REPO({ servers: { graph: REPO_SERVER() } }),
      tokens: async () => undefined,
      project: { servers: [PROJECT_SERVER({ tokenHeader: 'Authorization' })], privateHosts: [] },
    }));

    expect(Object.keys(h.poolCalls[0].servers ?? {})).toEqual(['graph']);
    expect(h.warnings).toEqual([
      'MCP: no "mcp-docs" key in the koda vault for this project; server docs skipped',
    ]);
  });

  test('AC-9: a project server that shadows a repo server is dropped, and the repo one is kept', async () => {
    const h = harness();
    await buildThreadMcp(h.input({
      repo: REPO({ servers: { docs: REPO_SERVER({ url: 'https://repo.example/mcp' }) } }),
      project: { servers: [PROJECT_SERVER({ url: 'https://project.example/mcp' })], privateHosts: [] },
    }));

    expect(h.poolCalls[0].servers?.docs.url).toBe('https://repo.example/mcp');
    expect(h.warnings).toEqual(['MCP: server docs is defined by the repository; the project server is skipped']);
  });

  test('AC-10: the merged lock pins the repo lock entries and the project approvals', async () => {
    const h = harness();
    await buildThreadMcp(h.input({
      repo: REPO({ servers: { graph: REPO_SERVER() }, lock: REPO_LOCK }),
      project: {
        servers: [PROJECT_SERVER({ approvedTools: { search: 'fedcba9876543210', fetch: '0011223344556677' } })],
        privateHosts: [],
      },
    }));

    const lock = await h.providerCalls[0].readLock('/work');
    expect(lock?.version).toBe(2);
    expect(lock?.servers).toEqual({
      graph: { search: '0123456789abcdef' },
      docs: { search: 'fedcba9876543210', fetch: '0011223344556677' },
    });
  });

  test('passes the repository instruction pins of kept servers only', async () => {
    const h = harness();
    await buildThreadMcp(h.input({
      repo: REPO({
        servers: { graph: REPO_SERVER() },
        lock: { version: 2, servers: { graph: {} }, instructions: { graph: 'c'.repeat(64), gone: 'd'.repeat(64) } },
      }),
    }));
    expect((await h.providerCalls[0].readLock('/work'))?.instructions).toEqual({ graph: 'c'.repeat(64) });
  });

  test('AC-10 ruling D-2: a shadowed project server contributes no lock entry of its own', async () => {
    const h = harness();
    await buildThreadMcp(h.input({
      repo: REPO({
        servers: { docs: REPO_SERVER() },
        lock: { version: 2, servers: { graph: { search: 'aabbccdd00112233' }, docs: { search: '0123456789abcdef' } } },
      }),
      // A different hash under the same id: the repository's entry must win whole, unmerged.
      project: { servers: [PROJECT_SERVER({ approvedTools: { search: 'fedcba9876543210' } })], privateHosts: [] },
    }));

    const lock = await h.providerCalls[0].readLock('/work');
    expect(lock?.servers).toEqual({ docs: { search: '0123456789abcdef' } });
  });

  test('AC-10 ruling D-2: a repo server the repo lock does not pin has no lock entry', async () => {
    const h = harness();
    await buildThreadMcp(h.input({
      repo: REPO({ servers: { graph: REPO_SERVER(), other: REPO_SERVER() }, lock: REPO_LOCK }),
    }));

    const lock = await h.providerCalls[0].readLock('/work');
    expect(lock?.servers).toEqual({ graph: { search: '0123456789abcdef' } });
  });

  test('AC-11: the merged lock reads the repo read-only names and the project read-only tools', async () => {
    const h = harness();
    await buildThreadMcp(h.input({
      repo: REPO({ servers: { graph: REPO_SERVER() }, lock: REPO_LOCK }),
      project: { servers: [PROJECT_SERVER({ readOnlyTools: ['search', 'fetch'] })], privateHosts: [] },
    }));

    const lock = await h.providerCalls[0].readLock('/work');
    expect(lock?.readOnly).toEqual({ graph: ['search'], docs: ['search', 'fetch'] });
  });

  test('AC-11 ruling D-3: a dropped project server contributes no read-only names', async () => {
    const h = harness();
    await buildThreadMcp(h.input({
      repo: REPO({ servers: { graph: REPO_SERVER() }, lock: REPO_LOCK }),
      tokens: async () => undefined,
      project: {
        servers: [
          PROJECT_SERVER({ id: 'no-token', tokenHeader: 'Authorization', readOnlyTools: ['search'] }),
          PROJECT_SERVER({ id: 'graph', readOnlyTools: ['fetch'] }),
        ],
        privateHosts: [],
      },
    }));

    const lock = await h.providerCalls[0].readLock('/work');
    expect(lock?.readOnly).toEqual({ graph: ['search'] });
    expect(Object.keys(lock?.servers ?? {})).toEqual(['graph']);
  });

  test('AC-12: tells a person where to approve a withheld tool', async () => {
    const h = harness();
    await buildThreadMcp(h.input({ repo: REPO({ servers: { graph: REPO_SERVER() } }) }));

    expect(h.providerCalls[0].lockRefreshHint).toBe(
      'approve the tools in the project settings (MCP servers), or pin them in the repository .nax/mcp-lock.json',
    );
  });

  test('AC-13: no configured server answers no providers and builds no pool', async () => {
    const h = harness();
    const built = await buildThreadMcp(h.input());

    expect(built.providers).toEqual([]);
    expect(h.poolCalls).toEqual([]);
    expect(h.providerCalls).toEqual([]);
    expect(h.fetchCalls).toEqual([]);
    await built.close();
    expect(h.closes()).toBe(0);
  });

  test('AC-14: close closes the pool once, however often it is called', async () => {
    const h = harness();
    const built = await buildThreadMcp(h.input({ repo: REPO({ servers: { graph: REPO_SERVER() } }) }));

    await Promise.all([built.close(), built.close()]);
    expect(h.closes()).toBe(1);
    await built.close();
    expect(h.closes()).toBe(1);
  });

  test('a disabled repo server never reaches the pool', async () => {
    const h = harness();
    await buildThreadMcp(h.input({
      repo: REPO({ servers: { graph: REPO_SERVER({ enabled: false }), docs: REPO_SERVER() }, lock: REPO_LOCK }),
    }));

    expect(Object.keys(h.poolCalls[0].servers ?? {})).toEqual(['docs']);
  });

  test('no project block keeps the address-checked fetch on an empty allowlist', async () => {
    const h = harness();
    await buildThreadMcp(h.input({ repo: REPO({ servers: { graph: REPO_SERVER() } }) }));

    expect(h.fetchCalls).toEqual([{ privateHosts: [] }]);
  });

  test('a project server keeps its static headers, tool narrowing, timeout and instructions', async () => {
    const h = harness();
    await buildThreadMcp(h.input({
      project: {
        servers: [PROJECT_SERVER({
          headers: { 'X-Tenant': 'koda' },
          allowedTools: ['search'],
          timeoutMs: 42_000,
          instructions: 'use {workdir}',
        })],
        privateHosts: [],
      },
    }));

    expect(h.poolCalls[0].servers?.docs).toEqual({
      url: 'https://docs.example/mcp',
      headers: { 'X-Tenant': 'koda' },
      args: [],
      env: {},
      stages: ['*'],
      allowedTools: ['search'],
      timeoutMs: 42_000,
      instructions: 'use {workdir}',
      enabled: true,
    });
  });

  test('a project server keeps its own repository root as the providers project root', async () => {
    const h = harness();
    await buildThreadMcp(h.input({ repo: REPO({ servers: { graph: REPO_SERVER() } }), workdir: '/worktrees/thread-1' }));

    expect(h.providerCalls[0].projectRoot).toBe('/worktrees/thread-1');
    expect(h.providerCalls[0].pool).toBeDefined();
    expect(Object.keys(h.providerCalls[0].config?.servers ?? {})).toEqual(['graph']);
  });

  test('a providers factory that throws closes the pool it was handed', async () => {
    const h = harness();
    const thrown = new Error('providers exploded');
    const input = h.input({
      repo: REPO({ servers: { graph: REPO_SERVER() } }),
      createMcpProviders: () => {
        throw thrown;
      },
    });

    await expect(buildThreadMcp(input)).rejects.toBe(thrown);
    expect(h.closes()).toBe(1);
  });

  // US-019: a project server that signs in with koda. Its credential is the pool's auth hook, not a vault
  // token in a header, and the status says when the connect failed for want of a sign-in instead of an outage.
  const SIGN_IN_REQUIRED = 'sign-in required: connect it in the project settings (MCP servers)';

  const OAUTH_SERVER = (over: Partial<ThreadMcpServerAssign> = {}): ThreadMcpServerAssign =>
    PROJECT_SERVER({ auth: 'oauth', ...over });

  test('AC-1: the pool is handed an auth resolver that answers a hook for an OAuth project server', async () => {
    const h = harness();
    const asked: Array<{ serverId: string; refused: boolean }> = [];
    await buildThreadMcp(h.input({
      project: { servers: [OAUTH_SERVER()], privateHosts: [] },
      oauthTokens: (serverId, opts) => {
        asked.push({ serverId, refused: opts.refused });
        return Promise.resolve({ kind: 'key', key: 'at-1', fingerprint: 'f1' });
      },
    }));

    const servers = h.poolCalls[0].servers ?? {};
    const hook: McpAuthHook | undefined = h.poolCalls[0].auth?.('docs', servers.docs);
    expect(hook).toBeDefined();
    expect(await hook?.token()).toBe('at-1');
    expect(asked).toEqual([{ serverId: 'docs', refused: false }]);
  });

  test('AC-2: the auth resolver answers nothing for a static project server\'s id', async () => {
    const h = harness();
    await buildThreadMcp(h.input({
      tokens: async () => 'vault-token',
      project: {
        servers: [OAUTH_SERVER(), PROJECT_SERVER({ id: 'static', tokenHeader: 'Authorization' })],
        privateHosts: [],
      },
    }));

    const servers = h.poolCalls[0].servers ?? {};
    expect(h.poolCalls[0].auth?.('docs', servers.docs)).toBeDefined();
    expect(h.poolCalls[0].auth?.('static', servers.static)).toBeUndefined();
  });

  test('AC-3: an OAuth project server never reads the vault for a token', async () => {
    const h = harness();
    const asked: string[] = [];
    await buildThreadMcp(h.input({
      tokens: async (id) => {
        asked.push(id);
        return 'vault-token';
      },
      project: { servers: [OAUTH_SERVER({ tokenHeader: 'Authorization' })], privateHosts: [] },
    }));

    expect(asked).toEqual([]);
  });

  test('AC-4: an OAuth project server\'s headers carry no Authorization key', async () => {
    const h = harness();
    await buildThreadMcp(h.input({
      tokens: async () => 'vault-token',
      project: { servers: [OAUTH_SERVER({ tokenHeader: 'Authorization' })], privateHosts: [] },
    }));

    expect(h.poolCalls[0].servers?.docs.headers).not.toHaveProperty('Authorization');
  });

  test('AC-11: a connect that failed for want of a sign-in is dropped and flagged', async () => {
    const h = harness();
    h.events.push({
      kind: 'connect-failed',
      serverId: 'docs',
      workdir: '/work',
      at: '2026-12-09T00:00:00.000Z',
      reason: SIGN_IN_REQUIRED,
      attempt: 1,
      authRequired: true,
    });

    const built = await buildThreadMcp(h.input({ project: { servers: [OAUTH_SERVER()], privateHosts: [] } }));

    expect(built.status.servers).toEqual([
      { id: 'docs', source: 'project', transport: 'http', state: 'dropped', reason: SIGN_IN_REQUIRED, signInRequired: true },
    ]);
  });

  test('an auth-required project server is dropped while the project\'s other server attaches', async () => {
    const h = harness();
    h.events.push({
      kind: 'connect-failed',
      serverId: 'docs',
      workdir: '/work',
      at: '2026-12-09T00:00:00.000Z',
      reason: SIGN_IN_REQUIRED,
      attempt: 1,
      authRequired: true,
    });

    const built = await buildThreadMcp(h.input({
      tokens: async () => 'vault-token',
      project: {
        servers: [OAUTH_SERVER(), PROJECT_SERVER({ id: 'static', tokenHeader: 'Authorization' })],
        privateHosts: [],
      },
    }));

    expect(built.status.servers).toEqual([
      { id: 'docs', source: 'project', transport: 'http', state: 'dropped', reason: SIGN_IN_REQUIRED, signInRequired: true },
      { id: 'static', source: 'project', transport: 'http', state: 'attached' },
    ]);
  });

  test('AC-12: a connect failure that is no sign-in demand carries no signInRequired key', async () => {
    const h = harness();
    h.events.push({
      kind: 'connect-failed',
      serverId: 'docs',
      workdir: '/work',
      at: '2026-12-09T00:00:00.000Z',
      reason: 'connect ECONNREFUSED https://docs.example/mcp',
      attempt: 1,
    });

    const built = await buildThreadMcp(h.input({ project: { servers: [OAUTH_SERVER()], privateHosts: [] } }));

    expect(built.status.servers).toEqual([
      { id: 'docs', source: 'project', transport: 'http', state: 'dropped', reason: 'connect ECONNREFUSED https://docs.example/mcp' },
    ]);
    expect(Object.hasOwn(built.status.servers[0], 'signInRequired')).toBe(false);
  });
});
