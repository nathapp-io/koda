import { describe, expect, jest, test } from 'bun:test';
import {
  createMcpProviders as packageCreateMcpProviders,
  toolHash,
  type McpServerConfig,
  type McpServerEvent,
  type McpToolDescriptor,
} from '@nathapp/nax-agent/mcp';
import type { ThreadMcpServerAssign, ThreadMode } from '@nathapp/fleet-protocol';
import type { ProviderTool } from '@nathapp/nax-agent';
import { setDiagnosticLocalPaths } from '../../src/diagnostics';
import { McpAddressError } from '../../src/thread/mcp/mcp-fetch';
import type { RepoMcp } from '../../src/thread/mcp/repo-mcp';
import {
  buildThreadMcp,
  MCP_OPEN_DEADLINE_MS,
  type BuildThreadMcpInput,
  type CreateMcpFetch,
  type CreateMcpPool,
  type CreateMcpProviders,
} from '../../src/thread/mcp/session-mcp';

/**
 * thread-mcp US-013 — the prewarm half of the session MCP build: one bounded parallel listing under a single
 * deadline, the frozen tool surface each server offers for the session, and the status a person reads.
 *
 * nax-agent's real `createMcpProviders` is what runs here (its lock rules and withheld reporting are not
 * faked); only the pool and the fetch are injected, so a deferred listing and a pool event are the two
 * things a test controls. `jest.useFakeTimers` makes the 20000 ms deadline deterministic: no test waits.
 */

type PoolArgs = Parameters<CreateMcpPool>[0];
type ProviderArgs = Parameters<CreateMcpProviders>[0];

/**
 * What the injected pool answers for one server. A listing that never settles is a server that never
 * answers; one that rejects is a listing the provider could not complete.
 */
type ListingFn = (workdir: string) => Promise<readonly McpToolDescriptor[]>;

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

const INPUT_SCHEMA = { type: 'object', properties: {} };

const TOOL = (name: string, over: Partial<McpToolDescriptor> = {}): McpToolDescriptor => ({
  name,
  description: `${name} on this server`,
  inputSchema: INPUT_SCHEMA,
  ...over,
});

/** The pin nax computes for this spec's tool of that name: its description and its schema. */
const pinOf = (name: string): string => toolHash(TOOL(name));

const REPO_HTTP = (over: Partial<McpServerConfig> = {}): McpServerConfig => ({
  url: 'https://graph.example/mcp',
  headers: {},
  args: [],
  env: {},
  stages: ['*'],
  timeoutMs: 5_000,
  enabled: true,
  ...over,
});

const REPO_STDIO = (over: Partial<McpServerConfig> = {}): McpServerConfig => ({
  command: 'graph-mcp',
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

const REPO = (over: Partial<RepoMcp> = {}): RepoMcp => ({
  servers: {},
  lock: undefined,
  unlocked: [],
  warnings: [],
  ...over,
});

interface PrewarmHarness {
  /** Every argument set `createMcpPool` was called with, in order. */
  readonly poolCalls: PoolArgs[];
  /** Every argument set `createMcpProviders` was called with, in order. */
  readonly providerCalls: ProviderArgs[];
  /** The providers whose `tools(workdir)` was called, in the order the calls were made. */
  readonly toolsStarted: string[];
  /** The server ids the pool was asked to list, in the order the calls were made. */
  readonly listToolsCalls: string[];
  /** What the pool answers `events()` with; a test sets the list a server's status is read from. */
  readonly events: McpServerEvent[];
  /** How many times the pool's `close()` ran. */
  readonly closes: () => number;
  /** What the pool answers for one server; a server with no entry answers an empty listing. */
  listings(table: Record<string, ListingFn>): void;
  input(over?: Partial<BuildThreadMcpInput>): BuildThreadMcpInput;
}

interface HarnessOptions {
  /** Replaces nax's provider factory, for a provider that throws before it answers. */
  readonly createMcpProviders?: CreateMcpProviders;
  /** Makes the pool's `events()` throw, which no real pool does; it proves a failed build closes the pool. */
  readonly eventsThrow?: boolean;
}

/**
 * The seams, plus nax-agent's own provider factory wrapped so a test can see which listings were started.
 * The wrapper adds no behaviour: it records the call and hands it to the real provider.
 *
 * `options.createMcpProviders` replaces that factory entirely, for the one case nax's own factory cannot
 * produce: a provider that throws before it ever answers. `options.eventsThrow` makes the pool's `events()`
 * throw, which is the only failure a build can meet after its providers exist.
 */
function harness(table: Record<string, ListingFn> = {}, options: HarnessOptions = {}): PrewarmHarness {
  const poolCalls: PoolArgs[] = [];
  const providerCalls: ProviderArgs[] = [];
  const toolsStarted: string[] = [];
  const listToolsCalls: string[] = [];
  const events: McpServerEvent[] = [];
  const closed = { count: 0 };
  const listings = new Map<string, ListingFn>(Object.entries(table));

  const createMcpFetch: CreateMcpFetch = () => (async () => new Response('ok')) as unknown as typeof fetch;

  const createMcpPool: CreateMcpPool = (options_) => {
    poolCalls.push(options_);
    return {
      listTools: (serverId, workdir) => {
        listToolsCalls.push(serverId);
        const listing = listings.get(serverId);
        return listing === undefined ? Promise.resolve([]) : listing(workdir);
      },
      call: async () => {
        throw new Error('a prewarm makes no MCP call');
      },
      events: () => {
        if (options.eventsThrow === true) throw new Error('the pool cannot read its events');
        return events;
      },
      close: async () => {
        closed.count += 1;
      },
    };
  };

  const createMcpProviders: CreateMcpProviders = options.createMcpProviders ?? ((args) => {
    providerCalls.push(args);
    return packageCreateMcpProviders(args).map((provider) => ({
      ...provider,
      tools: (workdir: string) => {
        toolsStarted.push(provider.id);
        return provider.tools(workdir);
      },
    }));
  });

  return {
    poolCalls,
    providerCalls,
    toolsStarted,
    listToolsCalls,
    events,
    closes: () => closed.count,
    listings(next) {
      for (const [id, listing] of Object.entries(next)) listings.set(id, listing);
    },
    input(over = {}) {
      return {
        mode: 'ask' as ThreadMode,
        workdir: '/work',
        tokens: async () => undefined,
        warn: () => {},
        signal: new AbortController().signal,
        createMcpPool,
        createMcpProviders,
        createMcpFetch,
        ...over,
      };
    },
  };
}

const providerOf = (built: { providers: readonly { id: string }[] }, id: string) => {
  const provider = built.providers.find((candidate) => candidate.id === id);
  if (provider === undefined) throw new Error(`no provider for ${id}`);
  return provider as { id: string; instructions?(workdir: string): Promise<string | undefined>; tools(workdir: string): Promise<readonly { localName: string }[]> };
};

/** A build whose deadline is reached with one server's listing still pending. */
async function buildAtDeadline(h: PrewarmHarness, document: Partial<BuildThreadMcpInput>) {
  jest.useFakeTimers();
  try {
    const build = buildThreadMcp(h.input(document));
    await flush();
    jest.advanceTimersByTime(MCP_OPEN_DEADLINE_MS);
    return await build;
  } finally {
    jest.useRealTimers();
  }
}

describe('buildThreadMcp prewarm', () => {
  test('AC-1: starts every provider listing before awaiting any of them', async () => {
    const graph = deferred<readonly McpToolDescriptor[]>();
    const docs = deferred<readonly McpToolDescriptor[]>();
    const h = harness({ graph: () => graph.promise, docs: () => docs.promise });

    const build = buildThreadMcp(h.input({
      repo: REPO({ servers: { graph: REPO_HTTP() } }),
      project: { servers: [PROJECT_SERVER()], privateHosts: [] },
    }));
    await flush();

    // Neither listing answered yet, and both were started: a sequential build would still be on the first.
    expect(h.listToolsCalls).toEqual(['graph', 'docs']);
    expect(h.toolsStarted).toEqual(['graph', 'docs']);

    graph.resolve([]);
    docs.resolve([]);
    await build;
  });

  test('AC-2: resolves at the 20000 ms open deadline while a listing is still pending', async () => {
    expect(MCP_OPEN_DEADLINE_MS).toBe(20_000);
    jest.useFakeTimers();
    try {
      const graph = deferred<readonly McpToolDescriptor[]>();
      const h = harness({ graph: () => graph.promise });
      let resolved = false;
      const build = buildThreadMcp(h.input({ repo: REPO({ servers: { graph: REPO_HTTP() } }) }));
      void build.then(() => {
        resolved = true;
      }, () => {
        resolved = true;
      });

      await flush();
      expect(resolved).toBe(false);
      jest.advanceTimersByTime(MCP_OPEN_DEADLINE_MS - 1);
      await flush();
      expect(resolved).toBe(false);

      jest.advanceTimersByTime(1);
      const built = await build;
      expect(resolved).toBe(true);
      expect(built.providers).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test('AC-3: a server whose listing did not settle offers no tools', async () => {
    const graph = deferred<readonly McpToolDescriptor[]>();
    const h = harness({ graph: () => graph.promise });

    const built = await buildAtDeadline(h, { repo: REPO({ servers: { graph: REPO_HTTP() } }) });

    expect(await providerOf(built, 'graph').tools('/work')).toEqual([]);
  });

  test('AC-12: aborting the signal during the listing rejects with the abort reason', async () => {
    const controller = new AbortController();
    const reason = new Error('thread closed');
    const graph = deferred<readonly McpToolDescriptor[]>();
    const h = harness({ graph: () => graph.promise });

    const build = buildThreadMcp(h.input({
      repo: REPO({ servers: { graph: REPO_HTTP() } }),
      signal: controller.signal,
    }));
    await flush();
    expect(h.listToolsCalls).toEqual(['graph']);

    controller.abort(reason);
    await expect(build).rejects.toBe(reason);
  });

  test('AC-13: aborting the signal during the listing closes the pool once', async () => {
    const controller = new AbortController();
    const graph = deferred<readonly McpToolDescriptor[]>();
    const other = deferred<readonly McpToolDescriptor[]>();
    const h = harness({ graph: () => graph.promise, other: () => other.promise });

    const build = buildThreadMcp(h.input({
      repo: REPO({ servers: { graph: REPO_HTTP(), other: REPO_HTTP({ url: 'https://other.example/mcp' }) } }),
      signal: controller.signal,
    }));
    await flush();
    controller.abort(new Error('thread closed'));
    await expect(build).rejects.toBeInstanceOf(Error);

    expect(h.closes()).toBe(1);
  });

  test('a signal aborted before the build starts closes the pool it built and rejects', async () => {
    const controller = new AbortController();
    const reason = new Error('halted before the session opened');
    controller.abort(reason);
    const h = harness();

    await expect(buildThreadMcp(h.input({
      repo: REPO({ servers: { graph: REPO_HTTP() } }),
      signal: controller.signal,
    }))).rejects.toBe(reason);

    expect(h.listToolsCalls).toEqual([]);
    expect(h.closes()).toBe(1);
  });

  test('a settled listing keeps the server instructions, a timed-out one does not', async () => {
    const h = harness({ graph: async () => [], slow: () => deferred<readonly McpToolDescriptor[]>().promise });
    const built = await buildAtDeadline(h, {
      repo: REPO({
        servers: {
          graph: REPO_HTTP({ instructions: 'query {workdir}' }),
          slow: REPO_HTTP({ url: 'https://slow.example/mcp', instructions: 'unreachable' }),
        },
      }),
    });

    expect(await providerOf(built, 'graph').instructions?.('/worktrees/thread-1')).toBe('query /worktrees/thread-1');
    expect(await providerOf(built, 'slow').instructions?.('/worktrees/thread-1')).toBeUndefined();
  });
});

/** One pool event as the pool reports it: `at` is only a stamp, and the status never reads it. */
const EVENT_AT = '2026-12-03T00:00:00.000Z';

describe('buildThreadMcp status', () => {
  test('AC-4: a server whose listing did not settle is dropped as listing timed out', async () => {
    const h = harness({ graph: () => deferred<readonly McpToolDescriptor[]>().promise });

    const built = await buildAtDeadline(h, { repo: REPO({ servers: { graph: REPO_HTTP() } }) });

    expect(built.status.servers).toEqual([
      { id: 'graph', source: 'repo', transport: 'http', state: 'dropped', reason: 'listing timed out' },
    ]);
  });

  test('AC-5: a settled listing whose latest event failed the connection is dropped with that reason', async () => {
    const h = harness({ down: async () => [], flap: async () => [] });
    h.events.push(
      {
        kind: 'connect-failed',
        serverId: 'down',
        workdir: '/work',
        at: EVENT_AT,
        reason: 'connect ECONNREFUSED https://down.example/mcp',
        attempt: 1,
      },
      { kind: 'disconnected', serverId: 'flap', workdir: '/work', at: EVENT_AT, reason: 'graph-mcp exited with code 1', reconnect: false },
    );

    const built = await buildThreadMcp(h.input({
      repo: REPO({
        servers: { down: REPO_HTTP({ url: 'https://down.example/mcp' }), flap: REPO_STDIO() },
      }),
    }));

    expect(built.status.servers).toEqual([
      {
        id: 'down',
        source: 'repo',
        transport: 'http',
        state: 'dropped',
        reason: 'connect ECONNREFUSED https://down.example/mcp',
      },
      { id: 'flap', source: 'repo', transport: 'stdio', state: 'dropped', reason: 'graph-mcp exited with code 1' },
    ]);
  });

  test('a dropped server\'s reason names the runner\'s own folders only by placeholder', async () => {
    setDiagnosticLocalPaths({ runnerHome: '/home/runner-user/.koda-runner', naxHome: '/home/runner-user/.nax', home: '/home/runner-user', tmp: [] });
    try {
      const h = harness({ down: async () => [], flap: async () => [] });
      h.events.push(
        {
          kind: 'connect-failed',
          serverId: 'down',
          workdir: '/work',
          at: EVENT_AT,
          reason: 'MCP server "down" failed to connect at /home/runner-user/.koda-runner/threads/t1/scratch: refused',
          attempt: 1,
        },
        { kind: 'disconnected', serverId: 'flap', workdir: '/work', at: EVENT_AT, reason: 'spawn /home/runner-user/bin/flap ENOENT', reconnect: false },
      );

      const built = await buildThreadMcp(h.input({
        repo: REPO({ servers: { down: REPO_HTTP({ url: 'https://down.example/mcp' }), flap: REPO_STDIO() } }),
      }));

      expect(built.status.servers.map((server) => server.reason)).toEqual([
        'MCP server "down" failed to connect at <runner-home>/threads/t1/scratch: refused',
        'spawn ~/bin/flap ENOENT',
      ]);
    } finally {
      setDiagnosticLocalPaths(undefined);
    }
  });

  test('AC-6: a disconnected event that reconnects leaves the server attached', async () => {
    const h = harness({ graph: async () => [] });
    h.events.push({ kind: 'disconnected', serverId: 'graph', workdir: '/work', at: EVENT_AT, reason: 'graph-mcp exited', reconnect: true });

    const built = await buildThreadMcp(h.input({ repo: REPO({ servers: { graph: REPO_HTTP() } }) }));

    expect(built.status.servers).toEqual([{ id: 'graph', source: 'repo', transport: 'http', state: 'attached' }]);
  });

  test('AC-7: a connected server is attached with its source and transport', async () => {
    const h = harness({ graph: async () => [], shell: async () => [], docs: async () => [] });
    h.events.push(
      { kind: 'connected', serverId: 'graph', workdir: '/work', at: EVENT_AT, pid: null, toolCount: 0 },
      { kind: 'connected', serverId: 'shell', workdir: '/work', at: EVENT_AT, pid: 4_242, toolCount: 0 },
      { kind: 'connected', serverId: 'docs', workdir: '/work', at: EVENT_AT, pid: null, toolCount: 0 },
    );

    const built = await buildThreadMcp(h.input({
      repo: REPO({ servers: { graph: REPO_HTTP(), shell: REPO_STDIO() } }),
      project: { servers: [PROJECT_SERVER()], privateHosts: [] },
    }));

    expect(built.status.servers).toEqual([
      { id: 'graph', source: 'repo', transport: 'http', state: 'attached' },
      { id: 'shell', source: 'repo', transport: 'stdio', state: 'attached' },
      { id: 'docs', source: 'project', transport: 'http', state: 'attached' },
    ]);
  });

  test('AC-8: a repo server the repository lock does not name is dropped as not in the repository lock', async () => {
    const h = harness({ graph: async () => [] });

    const built = await buildThreadMcp(h.input({
      repo: REPO({ servers: { graph: REPO_HTTP() }, unlocked: ['shell'] }),
    }));

    expect(built.status.servers).toEqual([
      { id: 'graph', source: 'repo', transport: 'http', state: 'attached' },
      { id: 'shell', source: 'repo', transport: 'stdio', state: 'dropped', reason: 'not in the repository lock' },
    ]);
  });

  test('AC-8: an unlocked repo server is reported even when no server reaches the pool', async () => {
    const h = harness();

    const built = await buildThreadMcp(h.input({ repo: REPO({ unlocked: ['shell'] }) }));

    expect(built.providers).toEqual([]);
    expect(h.poolCalls).toEqual([]);
    expect(built.status.servers).toEqual([
      { id: 'shell', source: 'repo', transport: 'stdio', state: 'dropped', reason: 'not in the repository lock' },
    ]);
  });

  test('AC-9: withheld holds one entry per server and tool name', async () => {
    // A server that names a tool twice — and a second server naming the same tool — is withheld twice by
    // nax's own provider; the status carries one entry per (server, tool).
    const h = harness({
      graph: async () => [TOOL('search'), TOOL('search'), TOOL('fetch')],
      other: async () => [TOOL('search')],
    });

    const built = await buildThreadMcp(h.input({
      repo: REPO({ servers: { graph: REPO_HTTP(), other: REPO_HTTP({ url: 'https://other.example/mcp' }) } }),
    }));

    expect(built.status.withheld).toEqual([
      {
        serverId: 'graph',
        source: 'repo',
        name: 'search',
        reason: 'absent-from-lock',
        schemaHash: pinOf('search'),
        description: 'search on this server',
      },
      {
        serverId: 'graph',
        source: 'repo',
        name: 'fetch',
        reason: 'absent-from-lock',
        schemaHash: pinOf('fetch'),
        description: 'fetch on this server',
      },
      {
        serverId: 'other',
        source: 'repo',
        name: 'search',
        reason: 'absent-from-lock',
        schemaHash: pinOf('search'),
        description: 'search on this server',
      },
    ]);
  });

  test('offers a project tool approved at its full pin', async () => {
    const h = harness({ docs: async () => [TOOL('search')] });
    const built = await buildThreadMcp(h.input({
      project: { servers: [PROJECT_SERVER({ approvedTools: { search: pinOf('search') } })], privateHosts: [] },
    }));
    expect((await providerOf(built, 'docs').tools('/work')).map((tool) => tool.localName)).toEqual(['search']);
    expect(built.status.withheld).toEqual([]);
  });

  test('withholds a tool approved before the upgrade and reports its new pin', async () => {
    const h = harness({ docs: async () => [TOOL('search')] });
    const built = await buildThreadMcp(h.input({
      project: { servers: [PROJECT_SERVER({ approvedTools: { search: '0123456789abcdef' } })], privateHosts: [] },
    }));
    expect(await providerOf(built, 'docs').tools('/work')).toEqual([]);
    expect(built.status.withheld).toMatchObject([
      { serverId: 'docs', source: 'project', name: 'search', reason: 'schema-changed', schemaHash: pinOf('search') },
    ]);
  });

  test('AC-14: a repo HTTP server without a valid lock is attached with every tool withheld', async () => {
    // An absent lock and an empty (invalid) one both pin nothing: the server connects, and nothing it
    // discovered may be advertised for this session.
    for (const lock of [undefined, { version: 2 as const, servers: {} }]) {
      const h = harness({ graph: async () => [TOOL('search'), TOOL('fetch')] });

      const built = await buildThreadMcp(h.input({ repo: REPO({ servers: { graph: REPO_HTTP() }, lock }) }));

      expect(built.status.servers).toEqual([{ id: 'graph', source: 'repo', transport: 'http', state: 'attached' }]);
      expect(built.status.withheld.map((entry) => entry.name)).toEqual(['search', 'fetch']);
      expect(built.status.withheld.every((entry) => entry.reason === 'absent-from-lock')).toBe(true);
      expect(await providerOf(built, 'graph').tools('/work')).toEqual([]);
    }
  });

  test('AC-15: a failing server is dropped with its error while another server stays attached', async () => {
    const h = harness({
      blocked: () => Promise.reject(new McpAddressError('MCP host blocked.example is not allowed over http')),
      down: async () => [],
      graph: async () => [TOOL('search')],
    });
    h.events.push({
      kind: 'connect-failed',
      serverId: 'down',
      workdir: '/work',
      at: EVENT_AT,
      reason: 'connect ECONNREFUSED https://down.example/mcp',
      attempt: 1,
    });

    const built = await buildThreadMcp(h.input({
      repo: REPO({
        servers: {
          blocked: REPO_HTTP({ url: 'http://blocked.example/mcp' }),
          down: REPO_HTTP({ url: 'https://down.example/mcp' }),
          graph: REPO_HTTP(),
        },
        lock: { version: 2, servers: { graph: { search: pinOf('search') } } },
      }),
    }));

    expect(built.status.servers).toEqual([
      {
        id: 'blocked',
        source: 'repo',
        transport: 'http',
        state: 'dropped',
        reason: 'MCP host blocked.example is not allowed over http',
      },
      {
        id: 'down',
        source: 'repo',
        transport: 'http',
        state: 'dropped',
        reason: 'connect ECONNREFUSED https://down.example/mcp',
      },
      { id: 'graph', source: 'repo', transport: 'http', state: 'attached' },
    ]);
    expect((await providerOf(built, 'graph').tools('/work')).map((tool) => tool.localName)).toEqual(['search']);
    expect(await providerOf(built, 'blocked').tools('/work')).toEqual([]);
  });

  test('the deadline wins over a pool event, and the latest event wins over the ones before it', async () => {
    const pending = harness({ slow: () => deferred<readonly McpToolDescriptor[]>().promise });
    pending.events.push({
      kind: 'connect-failed',
      serverId: 'slow',
      workdir: '/work',
      at: EVENT_AT,
      reason: 'connect ETIMEDOUT',
      attempt: 1,
    });
    const timedOut = await buildAtDeadline(pending, {
      repo: REPO({ servers: { slow: REPO_HTTP({ url: 'https://slow.example/mcp' }) } }),
    });
    expect(timedOut.status.servers.map((server) => server.reason)).toEqual(['listing timed out']);

    const recovered = harness({ graph: async () => [] });
    recovered.events.push(
      { kind: 'connect-failed', serverId: 'graph', workdir: '/work', at: EVENT_AT, reason: 'connect ECONNREFUSED', attempt: 1 },
      { kind: 'connected', serverId: 'graph', workdir: '/work', at: EVENT_AT, pid: null, toolCount: 1 },
    );
    const attached = await buildThreadMcp(recovered.input({ repo: REPO({ servers: { graph: REPO_HTTP() } }) }));
    expect(attached.status.servers).toEqual([{ id: 'graph', source: 'repo', transport: 'http', state: 'attached' }]);
  });

  test('a pool event for another workdir is not this session\'s status', async () => {
    const h = harness({ graph: async () => [] });
    h.events.push({
      kind: 'connect-failed',
      serverId: 'graph',
      workdir: '/worktrees/another-thread',
      at: EVENT_AT,
      reason: 'connect ECONNREFUSED',
      attempt: 1,
    });

    const built = await buildThreadMcp(h.input({ repo: REPO({ servers: { graph: REPO_HTTP() } }) }));

    expect(built.status.servers).toEqual([{ id: 'graph', source: 'repo', transport: 'http', state: 'attached' }]);
  });

  test('a rejected listing reports its error with the server\'s secrets masked', async () => {
    const h = harness({
      graph: () => Promise.reject(new Error('401 from https://graph.example/mcp with Bearer sekret')),
    });

    const built = await buildThreadMcp(h.input({
      repo: REPO({ servers: { graph: REPO_HTTP({ headers: { Authorization: 'Bearer sekret' } }) } }),
    }));

    expect(built.status.servers).toEqual([
      { id: 'graph', source: 'repo', transport: 'http', state: 'dropped', reason: '401 from https://graph.example/mcp with ***' },
    ]);
  });
});

/**
 * A lock that pins both tools and vouches only `search` as read-only. nax's provider honours a server's
 * `readOnlyHint` only for a tool the lock vouches, which is what makes a read thread's surface a decision
 * an operator made rather than a claim a server made about itself.
 */
const READ_ONLY_LOCK = {
  version: 2 as const,
  servers: { graph: { search: pinOf('search'), fetch: pinOf('fetch') } },
  readOnly: { graph: ['search'] },
};

/** A tool of a provider this spec builds by hand, for a provider nax's factory cannot produce. */
const PROVIDER_TOOL = (name: string): ProviderTool => ({
  localName: name,
  description: `${name} on this server`,
  inputSchema: INPUT_SCHEMA,
  run: async () => ({ content: `${name} ran` }),
});

/**
 * A providers factory whose `tools(workdir)` throws where `throwing` names it — the case a host-wrapped
 * provider can produce and nax's own factory (which defers to the pool) cannot. Every listing is recorded,
 * so a test can prove the throwing server did not stop the other one from starting.
 */
function throwingProviders(throwing: string, started: string[]): CreateMcpProviders {
  return (args) => Object.entries(args.config?.servers ?? {}).map(([id, server]) => ({
    id,
    kind: 'discovered' as const,
    stages: [...server.stages],
    tools: () => {
      started.push(id);
      if (id === throwing) throw new Error(`${id} could not be spawned`);
      return Promise.resolve([PROVIDER_TOOL('search')]);
    },
  }));
}

/** The tools `graph` offers this session, by their unqualified names. */
async function offeredNames(built: { providers: readonly { id: string }[] }, id: string): Promise<string[]> {
  const tools = await providerOf(built, id).tools('/work');
  return tools.map((tool) => tool.localName);
}

describe('buildThreadMcp read mode', () => {
  test('AC-10: a read thread is offered only the tools whose readOnly is true', async () => {
    const h = harness({ graph: async () => [TOOL('search', { readOnly: true }), TOOL('fetch')] });

    const built = await buildThreadMcp(h.input({
      mode: 'read',
      repo: REPO({ servers: { graph: REPO_HTTP() }, lock: READ_ONLY_LOCK }),
    }));

    expect(await offeredNames(built, 'graph')).toEqual(['search']);
  });

  test('AC-10: a readOnly hint the lock does not vouch for does not admit a tool to a read thread', async () => {
    const h = harness({ graph: async () => [TOOL('search', { readOnly: true }), TOOL('fetch', { readOnly: true })] });

    const built = await buildThreadMcp(h.input({
      mode: 'read',
      repo: REPO({ servers: { graph: REPO_HTTP() }, lock: READ_ONLY_LOCK }),
    }));

    expect(await offeredNames(built, 'graph')).toEqual(['search']);
  });

  test('AC-11: an ask thread is offered every tool its provider answered', async () => {
    for (const mode of ['ask', 'full'] as const) {
      const h = harness({ graph: async () => [TOOL('search', { readOnly: true }), TOOL('fetch')] });

      const built = await buildThreadMcp(h.input({
        mode,
        repo: REPO({ servers: { graph: REPO_HTTP() }, lock: READ_ONLY_LOCK }),
      }));

      expect(await offeredNames(built, 'graph')).toEqual(['search', 'fetch']);
    }
  });

  test('a read thread still offers the tools of a project server the project approved', async () => {
    const h = harness({ docs: async () => [TOOL('search', { readOnly: true }), TOOL('write')] });

    const built = await buildThreadMcp(h.input({
      mode: 'read',
      project: {
        servers: [PROJECT_SERVER({ approvedTools: { search: pinOf('search'), write: pinOf('write') }, readOnlyTools: ['search'] })],
        privateHosts: [],
      },
    }));

    expect(await offeredNames(built, 'docs')).toEqual(['search']);
    expect(built.status.servers).toEqual([{ id: 'docs', source: 'project', transport: 'http', state: 'attached' }]);
  });
});

describe('buildThreadMcp read mode: the vouching decides (pre-release review R4-mcp)', () => {
  test('a tool the project admin marked read-only is offered to a read thread even when the server gives no hint', async () => {
    const h = harness({ docs: async () => [TOOL('search'), TOOL('write')] });

    const built = await buildThreadMcp(h.input({
      mode: 'read',
      project: {
        servers: [PROJECT_SERVER({ approvedTools: { search: pinOf('search'), write: pinOf('write') }, readOnlyTools: ['search'] })],
        privateHosts: [],
      },
    }));

    expect(await offeredNames(built, 'docs')).toEqual(['search']);
  });

  test('a tool the repo lock lists read-only is offered to a read thread without a server hint', async () => {
    const h = harness({ graph: async () => [TOOL('search'), TOOL('fetch')] });

    const built = await buildThreadMcp(h.input({
      mode: 'read',
      repo: REPO({ servers: { graph: REPO_HTTP() }, lock: READ_ONLY_LOCK }),
    }));

    expect(await offeredNames(built, 'graph')).toEqual(['search']);
  });
});

describe('buildThreadMcp failures', () => {
  test('a provider that throws before answering is one dropped server, not a failed build', async () => {
    const started: string[] = [];
    const h = harness({}, { createMcpProviders: throwingProviders('broken', started) });

    const built = await buildThreadMcp(h.input({
      repo: REPO({
        servers: { broken: REPO_STDIO({ command: 'broken-mcp' }), graph: REPO_HTTP() },
        lock: { version: 2, servers: { graph: { search: pinOf('search') } } },
      }),
    }));

    // Both listings were still started, and the throwing one did not stop the other from answering.
    expect(started).toEqual(['broken', 'graph']);
    expect(built.status.servers).toEqual([
      { id: 'broken', source: 'repo', transport: 'stdio', state: 'dropped', reason: 'broken could not be spawned' },
      { id: 'graph', source: 'repo', transport: 'http', state: 'attached' },
    ]);
    expect(await offeredNames(built, 'broken')).toEqual([]);
    expect(await offeredNames(built, 'graph')).toEqual(['search']);
    // The session opened: the pool it holds is still its own to close.
    expect(h.closes()).toBe(0);
    await built.close();
    expect(h.closes()).toBe(1);
  });

  test('a build that fails after the pool exists closes it before the error escapes', async () => {
    const h = harness({ graph: async () => [] }, { eventsThrow: true });

    await expect(buildThreadMcp(h.input({ repo: REPO({ servers: { graph: REPO_HTTP() } }) })))
      .rejects.toThrow('the pool cannot read its events');
    expect(h.closes()).toBe(1);
  });
});
