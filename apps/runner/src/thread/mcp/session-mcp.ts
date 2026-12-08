import {
  createMcpPool as packageCreateMcpPool,
  createMcpProviders as packageCreateMcpProviders,
  redactMcpReason,
  type McpLockFile,
  type McpServerConfig,
  type McpServerEvent,
  type McpWithheldEntry,
} from '@nathapp/nax-agent/mcp';
import type { ProviderTool, ToolProvider } from '@nathapp/nax-agent';
import type { ThreadMcpAssign, ThreadMcpServerAssign, ThreadMcpStatusLine, ThreadMode } from '@nathapp/fleet-protocol';
import { sanitizeDiagnostic } from '../../diagnostics';
import { errorMessage } from '../../errors';
import { createMcpFetch as packageCreateMcpFetch, type McpFetchOptions } from './mcp-fetch';
import type { RepoMcp } from './repo-mcp';

/**
 * thread-mcp US-012/US-013: one native thread's MCP pool, its providers, the lock they are admitted by, and
 * the status a person reads.
 *
 * koda does not own a pool, a lock or a provider: nax-agent does. What belongs here is only the merge both
 * halves of a thread's configuration need — the repository's `.nax/config.json` servers (read by
 * `repo-mcp.ts` from the immutable base commit) and the project's per-thread servers from the ASSIGN — plus
 * the token assembly for a project server and one merged lock for the whole session:
 *
 * - a repo server is taken as parsed and staged on every stage; `enabled: false` is not passed on;
 * - a project server becomes an HTTP `McpServerConfig`, with its vault token in its `tokenHeader` when it
 *   names one; a project server whose id the repository already defines is dropped, and so is one whose
 *   vault key is missing, each with the warning a person reads in the job log;
 * - the merged lock pins the repo lock's entries for the servers that survived, plus each project server's
 *   approved tools, so a repo server the lock does not know and a project server that was dropped cannot
 *   admit a tool;
 * - the pool announces itself as `koda-runner` and sends every request of every HTTP server through the
 *   address-checked fetch built from the project's private hosts.
 *
 * One open then warms every server at once ({@link MCP_OPEN_DEADLINE_MS}): what a server offered at the
 * cutoff is what it offers for the whole session, and what it did by then is what the status reports. A
 * `read` thread is offered only the tools a lock vouches as read-only.
 *
 * The pool lives as long as the session, so `close()` is the session's own disposal and idempotent: a halt,
 * a close and a failed open can all reach it. A token never leaves this module except as a header value: it
 * is never logged, never in `status`, and never in the ASSIGN.
 */

/** The MCP `clientInfo.name` the runner announces to every server of a thread session. */
export const THREAD_MCP_CLIENT_NAME = 'koda-runner';

/** Where a withheld tool is approved: the project's own MCP settings, or the repository lock for repo servers. */
export const THREAD_MCP_LOCK_HINT =
  'approve the tools in the project settings (MCP servers), or pin them in the repository .nax/mcp-lock.json';

/**
 * How long a thread session's open waits for its MCP servers to list their tools (spec step 5).
 *
 * Without it `nativeBackend` lists the providers one after another while the session opens, each up to nax's
 * 15-second connect timeout, so two silent servers would hold the session for half a minute and answer
 * nothing for it. A server that has not answered by this cutoff offers no tools for that session.
 */
export const MCP_OPEN_DEADLINE_MS = 20_000;

/** The provider/pool factories. nax-agent's own functions unless a caller (a spec, a host) injects one. */
export type CreateMcpPool = typeof packageCreateMcpPool;
export type CreateMcpProviders = typeof packageCreateMcpProviders;
export type CreateMcpFetch = typeof packageCreateMcpFetch;

/** What one thread session's MCP build is given: its two server sources and the session's own facts. */
export interface ThreadMcpInput {
  /** The repository's servers and lock, read from the immutable base commit (US-011). */
  readonly repo?: RepoMcp;
  /** The project's servers for this thread, from the ASSIGN. Absent when the project configured none. */
  readonly project?: ThreadMcpAssign;
  /** The session's mode; the `read` filter on the offered tools is applied by the session's own build. */
  readonly mode: ThreadMode;
  /** Resolves a project server's vault key; `undefined` when the project holds no key for that server. */
  tokens(serverId: string): Promise<string | undefined>;
  /** A warning for the job log. */
  warn(message: string): void;
  /** The run's halt signal. */
  signal: AbortSignal;
}

export interface BuildThreadMcpInput extends ThreadMcpInput {
  /** The session's working root: the providers' project root, and the key the pool connects against. */
  readonly workdir: string;
  readonly createMcpPool?: CreateMcpPool;
  readonly createMcpProviders?: CreateMcpProviders;
  readonly createMcpFetch?: CreateMcpFetch;
}

/** The servers' own account of themselves, as the session's `mcp_status` line carries it. */
export interface ThreadMcpStatus {
  servers: ThreadMcpStatusLine['servers'];
  withheld: ThreadMcpStatusLine['withheld'];
  withheldOmitted?: number;
}

export interface BuiltThreadMcp {
  readonly providers: readonly ToolProvider[];
  readonly status: ThreadMcpStatus;
  close(): Promise<void>;
}

/** Which half of the configuration a kept server came from. */
type ServerSource = 'repo' | 'project';

/** What one server's listing did by the prewarm cutoff: answered, failed, or never answered at all. */
type ListingOutcome =
  | { readonly state: 'settled'; readonly tools: readonly ProviderTool[] }
  | { readonly state: 'failed'; readonly error: unknown }
  | { readonly state: 'pending' };

/** A repo server as the session runs it: every stage, and only when it is enabled at all. */
function repoServerConfig(server: McpServerConfig): McpServerConfig {
  return { ...server, stages: ['*'] };
}

/**
 * A project server as an `McpServerConfig`, and its vault token in the header the project named.
 *
 * The token is the one thing here that must not escape: it is read once, placed in the header the server's
 * configuration names, and never returned or logged. `undefined` means the vault holds no `mcp-<id>` key for
 * this project, which is why the server is then dropped rather than sent unauthenticated.
 */
async function projectServerConfig(
  server: ThreadMcpServerAssign,
  tokens: ThreadMcpInput['tokens'],
): Promise<McpServerConfig | undefined> {
  const headers: Record<string, string> = { ...server.headers };
  if (server.tokenHeader !== null) {
    const token = await tokens(server.id);
    if (token === undefined) return undefined;
    headers[server.tokenHeader] = server.tokenScheme === 'bearer' ? `Bearer ${token}` : token;
  }
  return {
    url: server.url,
    ...(server.transport === 'sse' ? { transport: 'sse' as const } : {}),
    headers,
    // An HTTP server: no command, no arguments, no environment of its own.
    args: [],
    env: {},
    stages: ['*'],
    ...(server.allowedTools === null ? {} : { allowedTools: [...server.allowedTools] }),
    timeoutMs: server.timeoutMs,
    ...(server.instructions === null ? {} : { instructions: server.instructions }),
    enabled: true,
  };
}

/** A session's status line is made of these: one entry per server, one per withheld tool. */
type ServerStatus = ThreadMcpStatusLine['servers'][number];
type WithheldEntry = ThreadMcpStatusLine['withheld'][number];

/** Why a repo command server is dropped: the repository's own lock never pinned it, so it was not started. */
const NOT_IN_REPOSITORY_LOCK = 'not in the repository lock';

/** Why a server is dropped: it had not listed its tools by the prewarm cutoff. */
const LISTING_TIMED_OUT = 'listing timed out';

/** A session with no pool: nothing ran, and only the repo servers the lock never pinned are reported. */
function noServers(unlocked: readonly string[]): BuiltThreadMcp {
  return {
    providers: [],
    status: { servers: unlocked.map(unlockedStatus), withheld: [] },
    close: () => Promise.resolve(),
  };
}

/**
 * The status line of a repo command server the repository lock does not name. `repo-mcp.ts` keeps such a
 * server out of the pool entirely — its command is repository-controlled, so it is never spawned without a
 * lock entry — and this is the only place a person learns why it is not running.
 *
 * Every unlocked server is a command server (`repo-mcp.ts` unlocks nothing else), hence stdio.
 */
function unlockedStatus(id: string): ServerStatus {
  return { id, source: 'repo', transport: 'stdio', state: 'dropped', reason: NOT_IN_REPOSITORY_LOCK };
}

/** What a server talks over: URL servers default to streamable HTTP; command servers use stdio. */
function transportOf(server: McpServerConfig | undefined): 'stdio' | 'http' | 'sse' {
  return server?.url === undefined ? 'stdio' : server.transport === 'sse' ? 'sse' : 'http';
}

/** The last event the pool recorded for this server in this workdir; the workdir is part of the pool's key. */
function latestEvent(events: readonly McpServerEvent[], serverId: string, workdir: string): McpServerEvent | undefined {
  let latest: McpServerEvent | undefined;
  for (const event of events) {
    if (event.serverId === serverId && event.workdir === workdir) latest = event;
  }
  return latest;
}

/**
 * A rejected listing's message, with the server's own secrets masked: an error usually quotes the url it
 * could not reach, and every query value and header value is a credential.
 */
function listingFailureReason(error: unknown, server: McpServerConfig | undefined): string {
  const message = errorMessage(error);
  return sanitizeDiagnostic(server === undefined ? message : redactMcpReason(message, server));
}

/**
 * One server's entry in the status, in the order the spec fixes:
 *
 * 1. a repo server the repository lock does not name is dropped before anything is asked of it;
 * 2. a listing that had not settled by the cutoff is dropped, whatever the pool events say — the session
 *    never saw that server's tools;
 * 3. a settled listing whose latest event is a failed connect, or a disconnect the pool will not recover
 *    from, is dropped with the event's reason (the pool redacts it where it is recorded);
 * 4. a listing that rejected is dropped with its message;
 * 5. everything else is attached — including a server the pool is reconnecting to, whose tools are pinned
 *    for the session and whose connection it will replace on the next call.
 */
function serverStatus(args: {
  readonly id: string;
  readonly source: ServerSource;
  readonly server: McpServerConfig | undefined;
  readonly listing: ListingOutcome;
  readonly latest: McpServerEvent | undefined;
}): ServerStatus {
  const entry: Omit<ServerStatus, 'state' | 'reason'> = {
    id: args.id,
    source: args.source,
    transport: transportOf(args.server),
  };
  if (args.listing.state === 'pending') return { ...entry, state: 'dropped', reason: LISTING_TIMED_OUT };

  const { latest } = args;
  // The reason is read by people on other machines: the runner's own folders are replaced by placeholders.
  if (latest?.kind === 'connect-failed') return { ...entry, state: 'dropped', reason: sanitizeDiagnostic(latest.reason) };
  if (latest?.kind === 'disconnected' && !latest.reconnect) return { ...entry, state: 'dropped', reason: sanitizeDiagnostic(latest.reason) };

  if (args.listing.state === 'failed') {
    return { ...entry, state: 'dropped', reason: listingFailureReason(args.listing.error, args.server) };
  }
  return { ...entry, state: 'attached' };
}

/** A withheld tool is one line per (server, tool): a listing that repeats a tool must not double it. */
function dedupeWithheld(entries: readonly WithheldEntry[]): WithheldEntry[] {
  const seen = new Set<string>();
  const unique: WithheldEntry[] = [];
  for (const entry of entries) {
    // NUL cannot appear in a server id (`McpServerSchema`) or a tool name, so the pair cannot collide.
    const key = `${entry.serverId}\u0000${entry.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(entry);
  }
  return unique;
}

/**
 * The status the prewarm fixes: one entry per pool server, then one per repo server the lock never pinned.
 * Nothing here is read later — a session's surface does not change under it, so the same line would not
 * change either.
 */
function fixedStatus(args: {
  readonly servers: Readonly<Record<string, McpServerConfig>>;
  readonly sources: ReadonlyMap<string, ServerSource>;
  readonly unlocked: readonly string[];
  readonly listings: ReadonlyMap<string, ListingOutcome>;
  readonly events: readonly McpServerEvent[];
  readonly withheld: readonly WithheldEntry[];
  readonly workdir: string;
}): ThreadMcpStatus {
  const servers: ServerStatus[] = [];
  for (const [id, server] of Object.entries(args.servers)) {
    servers.push(serverStatus({
      id,
      source: args.sources.get(id) ?? 'repo',
      server,
      listing: args.listings.get(id) ?? { state: 'pending' },
      latest: latestEvent(args.events, id, args.workdir),
    }));
  }
  for (const id of args.unlocked) servers.push(unlockedStatus(id));
  return { servers, withheld: dedupeWithheld(args.withheld) };
}

/**
 * List every server's tools at once, and stop waiting at {@link MCP_OPEN_DEADLINE_MS} or when the run halts.
 *
 * One deadline for the whole set, not one per server: the session's open is what must stay bounded, and a
 * second server must not start a second wait. A listing that answers after the cutoff is recorded on the map
 * the caller no longer reads — the answer it returns is a snapshot — so a late server cannot widen a session
 * that has already opened.
 *
 * An abort is the session's own end: the pool it built is closed here, because nothing owns it yet.
 */
async function prewarmListings(
  providers: readonly ToolProvider[],
  workdir: string,
  signal: AbortSignal,
  close: () => Promise<void>,
): Promise<Map<string, ListingOutcome>> {
  if (signal.aborted) {
    await close();
    throw signal.reason;
  }

  const outcomes = new Map<string, ListingOutcome>();
  // Every listing is started before any of them is awaited: the point of the prewarm is one wait for all.
  const started = providers.map((provider) => {
    outcomes.set(provider.id, { state: 'pending' });
    // A provider that throws before it answers is a server that failed, not a build that failed. nax's own
    // provider defers to the pool, but a host-injected one may refuse outright (a spawn helper, a policy
    // check), and one such server must not take the session — or the other servers' tools — with it.
    let listing: Promise<readonly ProviderTool[]>;
    try {
      listing = provider.tools(workdir);
    } catch (error) {
      outcomes.set(provider.id, { state: 'failed', error });
      return Promise.resolve();
    }
    return listing.then(
      (tools: readonly ProviderTool[]) => {
        outcomes.set(provider.id, { state: 'settled', tools });
      },
      (error: unknown) => {
        outcomes.set(provider.id, { state: 'failed', error });
      },
    );
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const settles = Promise.all(started).then(() => 'settled' as const);
    const deadline = new Promise<'deadline'>((resolve) => {
      timer = setTimeout(resolve, MCP_OPEN_DEADLINE_MS, 'deadline');
    });
    const aborted = new Promise<'abort'>((resolve) => {
      onAbort = () => resolve('abort');
      signal.addEventListener('abort', onAbort, { once: true });
    });
    if ((await Promise.race([settles, deadline, aborted])) === 'abort') {
      await close();
      throw signal.reason;
    }
  } finally {
    clearTimeout(timer);
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
  }

  return new Map(outcomes);
}

/**
 * One provider as the session sees it for this open: the tools it had at the cutoff, and nothing else.
 *
 * The underlying provider is never asked again. A second listing would put the session's own tool resolution
 * back on a server that already failed to answer, and a server that answered late would advertise tools the
 * prewarm's status never accounted for.
 *
 * A `read` thread is offered only what a lock vouches as read-only: the repository lock's `readOnly` names or a
 * project admin's read-only approvals (`vouched`). That list is the decision (pre-release review R4-mcp): the
 * server's own hint is neither required nor sufficient, so marking a tool read-only in settings works for a
 * server that does not hint. nax still dispatches such a tool at-most-once, since it advertises it read-only
 * only when the server hinted it as well.
 */
function wrappedProvider(
  provider: ToolProvider,
  listing: ListingOutcome,
  mode: ThreadMode,
  vouched: ReadonlySet<string>,
): ToolProvider {
  const answered = listing.state === 'settled' ? listing.tools : [];
  const offered = mode === 'read'
    ? answered.filter((tool) => tool.builtin === true || vouched.has(tool.localName))
    : answered;
  const wrapped: ToolProvider = {
    id: provider.id,
    kind: provider.kind,
    stages: provider.stages,
    tools: () => Promise.resolve(offered),
  };
  // Instructions describe how to use a server that offered tools; a server that answered nothing has
  // nothing to say, and asking it would reach a connection this session never established.
  if (listing.state !== 'settled' || provider.instructions === undefined) return wrapped;
  const instructions = provider.instructions.bind(provider);
  return { ...wrapped, instructions: (workdir: string) => instructions(workdir) };
}

export async function buildThreadMcp(input: BuildThreadMcpInput): Promise<BuiltThreadMcp> {
  const servers: Record<string, McpServerConfig> = {};
  const sources = new Map<string, ServerSource>();
  const lockedServers: Record<string, Record<string, string>> = {};
  const readOnlyNames: Record<string, string[]> = {};
  const repoLock = input.repo?.lock;

  for (const [id, server] of Object.entries(input.repo?.servers ?? {})) {
    if (!server.enabled) continue;
    servers[id] = repoServerConfig(server);
    sources.set(id, 'repo');
    if (repoLock !== undefined && Object.hasOwn(repoLock.servers, id)) lockedServers[id] = { ...repoLock.servers[id] };
    const readOnly = repoLock?.readOnly;
    if (readOnly !== undefined && Object.hasOwn(readOnly, id)) readOnlyNames[id] = [...readOnly[id]];
  }

  for (const server of input.project?.servers ?? []) {
    // The repository owns its ids: a project server that shadows one is dropped, never merged into it, so a
    // project cannot widen a server the repository pinned.
    if (Object.hasOwn(servers, server.id)) {
      input.warn(`MCP: server ${server.id} is defined by the repository; the project server is skipped`);
      continue;
    }
    const config = await projectServerConfig(server, input.tokens);
    if (config === undefined) {
      input.warn(`MCP: no "mcp-${server.id}" key in the koda vault for this project; server ${server.id} skipped`);
      continue;
    }
    servers[server.id] = config;
    sources.set(server.id, 'project');
    lockedServers[server.id] = { ...server.approvedTools };
    readOnlyNames[server.id] = [...server.readOnlyTools];
  }

  // The one lock this session's tools are admitted by: a kept repo server pins what the repository's lock
  // pins (nothing, for an HTTP server the repository never locked), and a kept project server pins what the
  // project approved. A dropped server contributes nothing, so it can admit nothing.
  const mergedLock: McpLockFile = Object.keys(readOnlyNames).length === 0
    ? { version: 1, servers: lockedServers }
    : { version: 1, servers: lockedServers, readOnly: readOnlyNames };

  // A repo command server the repository's own lock does not pin is never started, and never entered the
  // pool: `repo-mcp.ts` reports it separately, so it is carried to the status from there.
  const unlocked = input.repo?.unlocked ?? [];

  if (Object.keys(servers).length === 0) return noServers(unlocked);

  const createFetch = input.createMcpFetch ?? packageCreateMcpFetch;
  const fetchOptions: McpFetchOptions = { privateHosts: input.project?.privateHosts ?? [] };
  const pool = (input.createMcpPool ?? packageCreateMcpPool)({
    servers,
    clientName: THREAD_MCP_CLIENT_NAME,
    // One connect attempt and no delay: a thread's session open waits for this, and a retrying connect
    // would hold the session for a server the person can see reported as dropped.
    retry: { maxAttempts: 1, baseDelayMs: 0 },
    fetch: createFetch(fetchOptions),
  });

  // The session's whole disposal, however many paths reach it: a close, a halt and a failed open all call it,
  // and the pool connects for the session, not for one caller.
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= pool.close();
    return closing;
  };

  const withheld: ThreadMcpStatusLine['withheld'] = [];
  let providers: readonly ToolProvider[];
  try {
    providers = (input.createMcpProviders ?? packageCreateMcpProviders)({
      config: { servers },
      pool,
      projectRoot: input.workdir,
      readLock: async () => mergedLock,
      lockRefreshHint: THREAD_MCP_LOCK_HINT,
      onWithheld: (entry: McpWithheldEntry) => {
        withheld.push({
          serverId: entry.serverId,
          source: sources.get(entry.serverId) ?? 'repo',
          name: entry.name,
          reason: entry.reason === 'schema-changed' ? 'schema-changed' : 'absent-from-lock',
          schemaHash: entry.schemaHash,
          description: entry.description,
        });
      },
    });
  } catch (error) {
    // Nothing owns the pool yet, so a build that cannot finish must not leave connections behind.
    await close();
    throw error;
  }

  // From here the pool exists and the session does not own it yet: whatever ends this build — an abort, a
  // listing that throws where even `prewarmListings` cannot catch it, a status that cannot be built — must
  // not leave its connections behind. `close()` is idempotent, so the abort path's own close is not a second.
  let listings: Map<string, ListingOutcome>;
  let status: ThreadMcpStatus;
  try {
    listings = await prewarmListings(providers, input.workdir, input.signal, close);
    status = fixedStatus({
      servers,
      sources,
      unlocked,
      listings,
      events: pool.events(),
      withheld,
      workdir: input.workdir,
    });
  } catch (error) {
    await close();
    throw error;
  }

  const wrapped = providers.map((provider) => wrappedProvider(
    provider,
    listings.get(provider.id) ?? { state: 'pending' },
    input.mode,
    new Set(Object.hasOwn(readOnlyNames, provider.id) ? readOnlyNames[provider.id] : []),
  ));

  return { providers: wrapped, status, close };
}
