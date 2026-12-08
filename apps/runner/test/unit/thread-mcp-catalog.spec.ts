import { describe, expect, jest, test } from 'bun:test';
import type { ProviderTool } from '@nathapp/nax-agent';
import type {
  McpAccessInput,
  McpPromptAccess,
  McpPromptInfo,
  McpResourceAccess,
  McpResourceList,
  McpServerConfig,
  McpServerEvent,
} from '@nathapp/nax-agent/mcp';
import type { ThreadMcpCatalogPrompt, ThreadMcpCatalogResource, ThreadMcpServerAssign, ThreadMode } from '@nathapp/fleet-protocol';
import { setDiagnosticLocalPaths } from '../../src/diagnostics';
import type { RepoMcp } from '../../src/thread/mcp/repo-mcp';
import {
  MCP_CATALOG_DEADLINE_MS,
  MCP_OPEN_DEADLINE_MS,
  buildThreadMcp,
  type BuildThreadMcpInput,
  type CreateMcpFetch,
  type CreateMcpPool,
  type CreateMcpPromptAccess,
  type CreateMcpProviders,
  type CreateMcpResourceAccess,
} from '../../src/thread/mcp/session-mcp';

/**
 * thread-mcp US-009 — the catalog half of the session MCP build: the two nax-owned access handles the
 * composer holds, and the sanitized, capped, deadlined catalog the build collects through them.
 *
 * Nothing here reaches a network: the pool, the provider factory and both access factories are injected
 * seams. The access handles the spec injects answer per server, so a deferred listing, a rejection and a
 * server that answers nothing are the three things a test controls without waiting on a clock.
 */

type PoolArgs = Parameters<CreateMcpPool>[0];
type Pool = ReturnType<CreateMcpPool>;
type Resources = McpResourceList['resources'];

/** A promise a test settles by hand, for a listing that is still pending at a cutoff. */
interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Let every pending microtask run: the build's own awaits, never a timer. */
async function flush(): Promise<void> {
  for (let i = 0; i < 50; i += 1) await Promise.resolve();
}

/** One prompt and one resource as a server lists them; neither carries anything the sanitizer rewrites. */
const PROMPTS = [
  { name: 'review', description: 'review a change', arguments: [{ name: 'path', description: 'the file', required: true }] },
] satisfies ThreadMcpCatalogPrompt[];
const RESOURCES = [
  { uri: 'docs://guide', name: 'Guide', description: 'the guide', mimeType: 'text/markdown' },
] satisfies ThreadMcpCatalogResource[];

const REPO_SERVER = (id: string, over: Partial<McpServerConfig> = {}): McpServerConfig => ({
  url: `https://${id}.example/mcp`,
  headers: {},
  args: [],
  env: {},
  stages: ['*'],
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

/** One side of a server's catalog, as the injected access handle answers it. */
type Listing<T> = () => Promise<T | undefined>;
type ListingTable<T> = Readonly<Record<string, Listing<T>>>;

interface HarnessOptions {
  /** What the injected prompt handle answers, per server id. A server with no entry answers nothing. */
  readonly prompts?: ListingTable<readonly McpPromptInfo[]>;
  /** What the injected resource handle answers, per server id. A server with no entry answers nothing. */
  readonly resources?: ListingTable<Resources>;
  /**
   * What this session's providers list, per server id: a provider listing that never settles is a server the
   * prewarm drops, whose catalog the build must therefore never ask for.
   */
  readonly listings?: Readonly<Record<string, () => Promise<readonly ProviderTool[]>>>;
}

interface CatalogHarness {
  /** The pool the build created, so a test can prove the handles were given that very object. */
  readonly pool: Pool;
  readonly warnings: string[];
  /** Every argument set the injected `createMcpPromptAccess` was called with, in order. */
  readonly promptInputs: McpAccessInput[];
  /** Every argument set the injected `createMcpResourceAccess` was called with, in order. */
  readonly resourceInputs: McpAccessInput[];
  /** Every access call the build made, as `<handle>:<serverId>`, in call order. */
  readonly entriesCalls: string[];
  /** The prompt handle the injected factory answered; only meaningful after a build. */
  promptHandle(): McpPromptAccess;
  /** The resource handle the injected factory answered; only meaningful after a build. */
  resourceHandle(): McpResourceAccess;
  /** How many times the pool's `close()` ran. */
  readonly closes: () => number;
  input(over?: Partial<BuildThreadMcpInput>): BuildThreadMcpInput;
}

/**
 * The seams: the pool, the providers and both access handles. The handles record every call and answer
 * from the table the test gave, so a test sees which servers were asked and what the build did with the
 * answers.
 */
function harness(options: HarnessOptions = {}): CatalogHarness {
  const warnings: string[] = [];
  const promptInputs: McpAccessInput[] = [];
  const resourceInputs: McpAccessInput[] = [];
  const entriesCalls: string[] = [];
  const closed = { count: 0 };
  const handles: { prompts?: McpPromptAccess; resources?: McpResourceAccess } = {};

  const pool: Pool = {
    // The prewarm lists through the providers below, never through the pool: this stub exists so a build can
    // hold a pool and hand it to the access factories.
    listTools: async () => [],
    call: async () => {
      throw new Error('collecting a catalog makes no MCP call');
    },
    events: () => [] as readonly McpServerEvent[],
    close: async () => {
      closed.count += 1;
    },
  };

  const createMcpFetch: CreateMcpFetch = () => (async () => new Response('ok')) as unknown as typeof fetch;

  const createMcpProviders: CreateMcpProviders = (args) => Object.entries(args.config?.servers ?? {}).map(([id, server]) => ({
    id,
    kind: 'discovered' as const,
    stages: server.stages,
    // The prewarm lists through the providers, so this table is what decides the status a server gets: a
    // listing that never settles is a server the prewarm drops and the catalog never asks about.
    tools: () => options.listings?.[id]?.() ?? Promise.resolve([] as readonly ProviderTool[]),
  }));

  const createMcpPromptAccess: CreateMcpPromptAccess = (input) => {
    promptInputs.push(input);
    const handle: McpPromptAccess = {
      ids: input.ids,
      entries: (serverId: string) => {
        entriesCalls.push(`prompts:${serverId}`);
        return options.prompts?.[serverId]?.() ?? Promise.resolve(undefined);
      },
      get: async () => ({ ok: false, reason: 'this spec collects no prompt' }),
    };
    handles.prompts = handle;
    return handle;
  };

  const createMcpResourceAccess: CreateMcpResourceAccess = (input) => {
    resourceInputs.push(input);
    const handle: McpResourceAccess = {
      ids: input.ids,
      entries: (serverId: string) => {
        entriesCalls.push(`resources:${serverId}`);
        // The listing side is guarded by the build: a rejection here is one server's absence.
        return options.resources?.[serverId]?.() ?? Promise.resolve(undefined);
      },
      read: async () => ({ content: 'not read here', isError: true, bytesPreTruncation: 0 }),
    };
    handles.resources = handle;
    return handle;
  };

  return {
    pool,
    warnings,
    promptInputs,
    resourceInputs,
    entriesCalls,
    promptHandle: () => {
      const handle = handles.prompts;
      if (handle === undefined) throw new Error('the build created no prompt handle');
      return handle;
    },
    resourceHandle: () => {
      const handle = handles.resources;
      if (handle === undefined) throw new Error('the build created no resource handle');
      return handle;
    },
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
        createMcpPool: (args: PoolArgs) => {
          // The pool is a constant here: a build creates exactly one, and `h.pool` is it.
          expect(args.clientName).toBe('koda-runner');
          return pool;
        },
        createMcpProviders,
        createMcpFetch,
        createMcpPromptAccess,
        createMcpResourceAccess,
        ...over,
      };
    },
  };
}

/** A build whose prewarm has settled and whose catalog listings are still pending at their cutoff. */
async function buildAtCatalogDeadline(
  h: CatalogHarness,
  document: Partial<BuildThreadMcpInput>,
): Promise<Awaited<ReturnType<typeof buildThreadMcp>>> {
  jest.useFakeTimers();
  try {
    const build = buildThreadMcp(h.input(document));
    await flush();
    jest.advanceTimersByTime(MCP_CATALOG_DEADLINE_MS);
    return await build;
  } finally {
    jest.useRealTimers();
  }
}

describe('buildThreadMcp catalog', () => {
  test('AC-1: an attached server\'s prompts and resources become its one catalog entry', async () => {
    const h = harness({
      prompts: { docs: async () => PROMPTS },
      resources: { docs: async () => RESOURCES },
    });

    const built = await buildThreadMcp(h.input({ project: { servers: [PROJECT_SERVER()], privateHosts: [] } }));

    expect(built.catalog).toEqual([{ serverId: 'docs', prompts: PROMPTS, resources: RESOURCES }]);
  });

  test('AC-2: an undefined prompt listing keeps the server with an empty prompt list', async () => {
    const h = harness({
      prompts: { docs: async () => undefined },
      resources: { docs: async () => RESOURCES },
    });

    const built = await buildThreadMcp(h.input({ project: { servers: [PROJECT_SERVER()], privateHosts: [] } }));

    expect(built.catalog).toEqual([{ serverId: 'docs', prompts: [], resources: RESOURCES }]);
  });

  test('AC-3: a server that answers neither list gets no entry and no warning', async () => {
    const h = harness({
      prompts: { docs: async () => undefined, graph: async () => PROMPTS },
      resources: { docs: async () => undefined, graph: async () => RESOURCES },
    });

    const built = await buildThreadMcp(h.input({
      repo: REPO({ servers: { graph: REPO_SERVER('graph') } }),
      project: { servers: [PROJECT_SERVER()], privateHosts: [] },
    }));

    expect(built.catalog).toEqual([{ serverId: 'graph', prompts: PROMPTS, resources: RESOURCES }]);
    expect(h.warnings).toEqual([]);
  });

  test('AC-4: a rejected resource listing drops only that server, without a warning', async () => {
    const h = harness({
      prompts: { docs: async () => PROMPTS, graph: async () => PROMPTS },
      resources: {
        docs: () => Promise.reject(new Error('resources/list failed')),
        graph: async () => RESOURCES,
      },
    });

    const built = await buildThreadMcp(h.input({
      repo: REPO({ servers: { graph: REPO_SERVER('graph') } }),
      project: { servers: [PROJECT_SERVER()], privateHosts: [] },
    }));

    expect(built.catalog).toEqual([{ serverId: 'graph', prompts: PROMPTS, resources: RESOURCES }]);
    expect(h.warnings).toEqual([]);
  });

  test('AC-5: a server the status dropped is never asked for its catalog', async () => {
    const hung = deferred<readonly ProviderTool[]>();
    const h = harness({
      prompts: { graph: async () => PROMPTS, slow: async () => PROMPTS },
      resources: { graph: async () => RESOURCES, slow: async () => RESOURCES },
      listings: { slow: () => hung.promise },
    });

    jest.useFakeTimers();
    let built;
    try {
      const build = buildThreadMcp(h.input({
        repo: REPO({ servers: { graph: REPO_SERVER('graph'), slow: REPO_SERVER('slow') } }),
      }));
      await flush();
      jest.advanceTimersByTime(MCP_OPEN_DEADLINE_MS);
      built = await build;
    } finally {
      jest.useRealTimers();
    }

    expect(built.status.servers).toEqual([
      { id: 'graph', source: 'repo', transport: 'http', state: 'attached' },
      { id: 'slow', source: 'repo', transport: 'http', state: 'dropped', reason: 'listing timed out' },
    ]);
    expect([...h.entriesCalls].sort()).toEqual(['prompts:graph', 'resources:graph']);
    expect(built.catalog).toEqual([{ serverId: 'graph', prompts: PROMPTS, resources: RESOURCES }]);
  });

  test('AC-6: hands the access factories the attached ids, their timeouts, the wrapped providers and the pool', async () => {
    const h = harness({
      prompts: { docs: async () => PROMPTS, graph: async () => PROMPTS },
      resources: { docs: async () => RESOURCES, graph: async () => RESOURCES },
    });

    const built = await buildThreadMcp(h.input({
      repo: REPO({ servers: { graph: REPO_SERVER('graph') } }),
      project: { servers: [PROJECT_SERVER({ timeoutMs: 42_000 })], privateHosts: [] },
    }));

    expect(h.promptInputs).toHaveLength(1);
    expect(h.resourceInputs).toHaveLength(1);
    for (const input of [h.promptInputs[0], h.resourceInputs[0]]) {
      expect(input).toEqual({
        ids: ['graph', 'docs'],
        servers: { graph: { timeoutMs: 5_000 }, docs: { timeoutMs: 42_000 } },
        providers: built.providers,
        pool: h.pool,
      });
    }
    // The wrapped providers are the ones the build returns, and the pool is the one it built.
    expect(h.promptInputs[0].providers).toBe(built.providers);
    expect(h.promptInputs[0].pool).toBe(h.pool);
  });

  test('AC-7: the composer holds exactly the two handles the factories answered', async () => {
    const h = harness({
      prompts: { docs: async () => PROMPTS },
      resources: { docs: async () => RESOURCES },
    });

    const built = await buildThreadMcp(h.input({ project: { servers: [PROJECT_SERVER()], privateHosts: [] } }));

    expect(built.composer).toEqual({ prompts: h.promptHandle(), resources: h.resourceHandle() });
    expect(built.composer?.prompts).toBe(h.promptHandle());
    expect(built.composer?.resources).toBe(h.resourceHandle());
  });

  test('the access handles default to nax-agent\'s own when a caller injects none', async () => {
    const h = harness();

    const built = await buildThreadMcp(h.input({
      project: { servers: [PROJECT_SERVER()], privateHosts: [] },
      // The production path: no injection, so the factories are nax-agent's own.
      createMcpPromptAccess: undefined,
      createMcpResourceAccess: undefined,
    }));

    // nax's handles answer their own `ids` from the input, and their listings answer nothing over a pool
    // that carries no prompt or resource accessor — so no entry, and no warning either.
    expect(built.composer?.prompts.ids).toEqual(['docs']);
    expect(built.composer?.resources.ids).toEqual(['docs']);
    expect(built.catalog).toEqual([]);
    expect(h.warnings).toEqual([]);
  });

  test('AC-8: a description naming the runner home leaves it as a placeholder', async () => {
    setDiagnosticLocalPaths({ runnerHome: '/opt/koda-runner', naxHome: '/opt/nax', home: '/home/runner', tmp: [] });
    try {
      const h = harness({
        prompts: { docs: async () => [] },
        resources: {
          docs: async () => [
            { uri: 'docs://cache', name: 'Cache', description: 'reads /opt/koda-runner/cache/index.json' },
          ],
        },
      });

      const built = await buildThreadMcp(h.input({ project: { servers: [PROJECT_SERVER()], privateHosts: [] } }));

      expect(built.catalog?.[0].resources).toEqual([
        { uri: 'docs://cache', name: 'Cache', description: 'reads <runner-home>/cache/index.json' },
      ]);
    } finally {
      setDiagnosticLocalPaths(undefined);
    }
  });

  test('AC-9: a prompt name loses its control byte', async () => {
    const h = harness({
      prompts: { docs: async () => [{ name: 'rev\u0001iew', arguments: [] }] },
      resources: { docs: async () => [] },
    });

    const built = await buildThreadMcp(h.input({ project: { servers: [PROJECT_SERVER()], privateHosts: [] } }));

    expect(built.catalog?.[0].prompts).toEqual([{ name: 'review', arguments: [] }]);
  });

  test('AC-10: a resource the sanitizer would rewrite is dropped from the catalog', async () => {
    const h = harness({
      prompts: { docs: async () => [] },
      resources: {
        docs: async () => [
          { uri: 'docs://page?token=abc', name: 'Secret page' },
          { uri: 'docs://guide', name: 'Guide' },
        ],
      },
    });

    const built = await buildThreadMcp(h.input({ project: { servers: [PROJECT_SERVER()], privateHosts: [] } }));

    expect(built.catalog?.[0].resources).toEqual([{ uri: 'docs://guide', name: 'Guide' }]);
  });

  test('AC-11: a server still listing at the catalog deadline gets no entry, and the others keep theirs', async () => {
    expect(MCP_CATALOG_DEADLINE_MS).toBe(5_000);
    const hung = deferred<readonly McpPromptInfo[] | undefined>();
    const h = harness({
      prompts: { slow: () => hung.promise, graph: async () => PROMPTS },
      resources: { slow: async () => RESOURCES, graph: async () => RESOURCES },
    });

    const built = await buildAtCatalogDeadline(h, {
      repo: REPO({ servers: { graph: REPO_SERVER('graph'), slow: REPO_SERVER('slow') } }),
    });

    expect(built.catalog).toEqual([{ serverId: 'graph', prompts: PROMPTS, resources: RESOURCES }]);
  });

  test('AC-12: a server still listing at the catalog deadline is named once in a warning', async () => {
    const hung = deferred<readonly McpPromptInfo[] | undefined>();
    const h = harness({
      prompts: { slow: () => hung.promise, graph: async () => PROMPTS },
      resources: { slow: async () => RESOURCES, graph: async () => RESOURCES },
    });

    await buildAtCatalogDeadline(h, {
      repo: REPO({ servers: { graph: REPO_SERVER('graph'), slow: REPO_SERVER('slow') } }),
    });

    expect(h.warnings).toHaveLength(1);
    expect(h.warnings[0]).toContain('slow');
  });

  test('AC-13: 55 answering servers report at most 50 catalog entries', async () => {
    const ids = Array.from({ length: 55 }, (_unused, index) => `s${index}`);
    const servers: Record<string, McpServerConfig> = {};
    for (const id of ids) servers[id] = REPO_SERVER(id);
    const prompts: Record<string, Listing<readonly McpPromptInfo[]>> = {};
    const resources: Record<string, Listing<Resources>> = {};
    for (const id of ids) {
      prompts[id] = async () => PROMPTS;
      resources[id] = async () => RESOURCES;
    }
    const h = harness({ prompts, resources });

    const built = await buildThreadMcp(h.input({ repo: REPO({ servers }) }));

    expect(built.catalog).toHaveLength(50);
    expect(built.catalog?.map((entry) => entry.serverId)).toEqual(ids.slice(0, 50));
  });

  test('AC-14: a halt while the catalog listings are pending closes the pool and rejects with its reason', async () => {
    const controller = new AbortController();
    const reason = new Error('thread closed');
    const hung = deferred<readonly McpPromptInfo[] | undefined>();
    const h = harness({
      prompts: { graph: () => hung.promise },
      resources: { graph: async () => RESOURCES },
    });

    const build = buildThreadMcp(h.input({
      repo: REPO({ servers: { graph: REPO_SERVER('graph') } }),
      signal: controller.signal,
    }));
    await flush();
    // The catalog phase began: the prewarm is over and the prompt listing is what the build waits on.
    expect([...h.entriesCalls]).toContain('prompts:graph');

    controller.abort(reason);
    await expect(build).rejects.toBe(reason);
    expect(h.closes()).toBe(1);
  });

  test('AC-15: a build with no server at all carries neither a catalog nor a composer', async () => {
    const h = harness();

    const built = await buildThreadMcp(h.input());

    expect(Object.hasOwn(built, 'catalog')).toBe(false);
    expect(Object.hasOwn(built, 'composer')).toBe(false);
    expect(h.promptInputs).toEqual([]);
    expect(h.resourceInputs).toEqual([]);

    // The other side of the rule: a build that did create a pool carries both, so this test proves the
    // absence above is the no-pool case rather than a property the build never sets at all.
    const pooled = harness({ prompts: { docs: async () => PROMPTS }, resources: { docs: async () => RESOURCES } });
    const withPool = await buildThreadMcp(pooled.input({ project: { servers: [PROJECT_SERVER()], privateHosts: [] } }));
    expect(Object.hasOwn(withPool, 'catalog')).toBe(true);
    expect(Object.hasOwn(withPool, 'composer')).toBe(true);
  });
});
