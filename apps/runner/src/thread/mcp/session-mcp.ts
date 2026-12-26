import {
  MCP_LOCK_VERSION,
  createMcpPool as packageCreateMcpPool,
  createMcpPromptAccess as packageCreateMcpPromptAccess,
  createMcpProviders as packageCreateMcpProviders,
  createMcpResourceAccess as packageCreateMcpResourceAccess,
  redactMcpReason,
  type McpAccessInput,
  type McpAuthHook,
  type McpLockFile,
  type McpPromptAccess,
  type McpPromptInfo,
  type McpResourceAccess,
  type McpResourceList,
  type McpServerConfig,
  type McpServerEvent,
  type McpWithheldEntry,
} from '@nathapp/nax-agent/mcp';
import type { ProviderTool, ToolProvider } from '@nathapp/nax-agent';
import { THREAD_MCP_CATALOG_LIMITS, type ThreadMcpAssign, type ThreadMcpCatalogPrompt, type ThreadMcpCatalogResource, type ThreadMcpServerAssign, type ThreadMcpStatusLine, type ThreadMode } from '@nathapp/fleet-protocol';
import type { ProviderOAuthKeyAnswer } from '../../credentials/provider-key-cache';
import { sanitizeDiagnostic } from '../../diagnostics';
import { errorMessage } from '../../errors';
import { createMcpFetch as packageCreateMcpFetch, type McpFetchOptions } from './mcp-fetch';
import { createProjectMcpOAuthHook, type McpOAuthTokens } from './mcp-oauth-hook';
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

/**
 * How long the catalog listings of a session may take, measured from the end of the prewarm (US-009).
 *
 * They run in their own window rather than on what is left of {@link MCP_OPEN_DEADLINE_MS}: the session has
 * already opened by then, and one server whose `prompts/list` never answers must not starve the composer of
 * every other server's rows. A server that misses this window offers no rows until the next session.
 */
export const MCP_CATALOG_DEADLINE_MS = 5_000;

/** The provider/pool factories. nax-agent's own functions unless a caller (a spec, a host) injects one. */
export type CreateMcpPool = typeof packageCreateMcpPool;
export type CreateMcpProviders = typeof packageCreateMcpProviders;
export type CreateMcpFetch = typeof packageCreateMcpFetch;
export type CreateMcpPromptAccess = typeof packageCreateMcpPromptAccess;
export type CreateMcpResourceAccess = typeof packageCreateMcpResourceAccess;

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
  /**
   * US-019: resolves a project OAuth server's access token through koda's OAuth-only lookup (provider
   * `mcp-<id>`), never the static vault socket. Absent when this job holds no such lookup: an OAuth server's
   * request then answers `unavailable`, and the server is dropped as failed rather than sent unauthenticated.
   */
  oauthTokens?(serverId: string, opts: { refused: boolean }): Promise<ProviderOAuthKeyAnswer>;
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
  readonly createMcpPromptAccess?: CreateMcpPromptAccess;
  readonly createMcpResourceAccess?: CreateMcpResourceAccess;
}

/** The servers' own account of themselves, as the session's `mcp_status` line carries it. */
export interface ThreadMcpStatus {
  servers: ThreadMcpStatusLine['servers'];
  withheld: ThreadMcpStatusLine['withheld'];
  withheldOmitted?: number;
}

/** One server's catalog as the build collected it; the writer adds `type` and `at`. */
export interface CollectedMcpCatalog {
  serverId: string;
  resources: ThreadMcpCatalogResource[];
  prompts: ThreadMcpCatalogPrompt[];
  truncated?: true;
}

/** What the composer's two menus are filled from: nax-agent's own access handles, over this session's pool. */
export interface ThreadMcpAccess {
  prompts: McpPromptAccess;
  resources: McpResourceAccess;
}

export interface BuiltThreadMcp {
  readonly providers: readonly ToolProvider[];
  readonly status: ThreadMcpStatus;
  /** One entry per attached server that answered in the catalog window; absent with no pool. */
  readonly catalog?: readonly CollectedMcpCatalog[];
  /** The handles a turn expands `@` mentions and `/server:prompt` through; absent with no pool. */
  readonly composer?: ThreadMcpAccess;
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
 *
 * US-019: an OAuth server (`auth: 'oauth'`) is the one server with no vault token at all. Its credential is
 * the session pool's auth hook, read before every request and renewed on a 401, so this reads no key and sets
 * no token header — and it never answers `undefined`, because a missing access token is the connect's own
 * failure (`sign_in_required` or `unavailable`) rather than a configuration fault.
 */
async function projectServerConfig(
  server: ThreadMcpServerAssign,
  tokens: ThreadMcpInput['tokens'],
): Promise<McpServerConfig | undefined> {
  const headers: Record<string, string> = { ...server.headers };
  if (server.auth !== 'oauth' && server.tokenHeader !== null) {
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
 *
 * US-019: a failed connect the pool marked `authRequired` is a server that needs a person to sign in, not one
 * that is down, so the entry also carries `signInRequired` — the flag the web reads, rather than the reason
 * text. Every other disconnect leaves the key off entirely.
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
  if (latest?.kind === 'connect-failed') {
    return {
      ...entry,
      state: 'dropped',
      reason: sanitizeDiagnostic(latest.reason),
      ...(latest.authRequired === true ? { signInRequired: true as const } : {}),
    };
  }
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

/**
 * One attached server's two catalog listings, as the catalog window saw them: the answers it gave, how many
 * of the two are still outstanding when the loop stops waiting, and whether one of them rejected.
 */
interface CatalogListing {
  prompts?: readonly McpPromptInfo[];
  resources?: McpResourceList['resources'];
  pending: number;
  rejected: boolean;
}

/** What one guarded access call answered: the listing (an array or nothing), or its rejection. */
type ListingAnswer<T> =
  | { readonly state: 'answered'; readonly values: readonly T[] | undefined }
  | { readonly state: 'rejected' };

/**
 * One access call, guarded: a rejection is recorded as a rejection, never thrown at the build.
 *
 * The handles themselves answer `undefined` on a failure, but a host may inject its own (a spec, another
 * surface), and `createMcpResourceAccess.entries` reads its pool accessor before its own guard, so a
 * rejection can reach here. A call that throws before it returns a promise is the same fact as a rejection —
 * and both are told apart from a handle that answered nothing, because the two answers mean different things
 * to the catalog: `undefined` is a side with no rows, a rejection is a server that cannot be offered at all.
 */
function guardedListing<T>(call: () => Promise<readonly T[] | undefined>): Promise<ListingAnswer<T>> {
  try {
    return Promise.resolve(call()).then(
      (values): ListingAnswer<T> => ({ state: 'answered', values }),
      (): ListingAnswer<T> => ({ state: 'rejected' }),
    );
  } catch {
    return Promise.resolve({ state: 'rejected' });
  }
}

/** A catalog resource takes the server's own fields, sanitized; one whose uri the sanitizer rewrites is gone. */
function catalogResource(resource: McpResourceList['resources'][number]): ThreadMcpCatalogResource | undefined {
  const uri = sanitizeDiagnostic(resource.uri);
  // A rewritten uri could not be resolved — a redacted or cut one names no resource — so the row is left out
  // of the catalog. The agent still reaches the resource itself through the server's `read_resource` tool.
  if (uri !== resource.uri) return undefined;
  return {
    uri,
    name: sanitizeDiagnostic(resource.name),
    ...(resource.description === undefined ? {} : { description: sanitizeDiagnostic(resource.description) }),
    ...(resource.mimeType === undefined ? {} : { mimeType: sanitizeDiagnostic(resource.mimeType) }),
  };
}

/** A catalog prompt takes the server's own fields, sanitized. */
function catalogPrompt(prompt: McpPromptInfo): ThreadMcpCatalogPrompt {
  return {
    name: sanitizeDiagnostic(prompt.name),
    ...(prompt.description === undefined ? {} : { description: sanitizeDiagnostic(prompt.description) }),
    arguments: prompt.arguments.map((argument) => ({
      name: sanitizeDiagnostic(argument.name),
      ...(argument.description === undefined ? {} : { description: sanitizeDiagnostic(argument.description) }),
      required: argument.required,
    })),
  };
}

/**
 * Each attached server's prompts and resources, collected after the prewarm within {@link MCP_CATALOG_DEADLINE_MS}.
 *
 * Both listings of every server start before any is awaited, so one silent server costs the whole set one
 * wait rather than one wait per server. Three things decide a server's entry:
 *
 * 1. a listing that rejected, failed or answered nothing is no rows from that side — a server with no array
 *    on either side is not in the catalog at all, and says nothing in the job log;
 * 2. a server still listing at the cutoff gets no entry and ONE warning naming it, because its absence is
 *    the only one a person can do something about;
 * 3. the answers are sanitized like every other diagnostic leaving this machine, and a resource whose uri
 *    the sanitizer rewrites is dropped rather than reported under a uri that resolves to nothing.
 *
 * A halt ends the wait: the pool is the caller's to close, and the build rejects with the signal's reason.
 */
async function collectCatalogs(args: {
  readonly access: ThreadMcpAccess;
  readonly ids: readonly string[];
  readonly workdir: string;
  readonly signal: AbortSignal;
  readonly warn: (message: string) => void;
}): Promise<CollectedMcpCatalog[]> {
  if (args.ids.length === 0) return [];
  if (args.signal.aborted) throw args.signal.reason;

  const listings = new Map<string, CatalogListing>();
  const started: Promise<void>[] = [];
  for (const id of args.ids) {
    const listing: CatalogListing = { pending: 2, rejected: false };
    listings.set(id, listing);
    started.push(
      guardedListing(() => args.access.prompts.entries(id, args.workdir)).then((answer) => {
        if (answer.state === 'answered') listing.prompts = answer.values;
        else listing.rejected = true;
        listing.pending -= 1;
      }),
      guardedListing(() => args.access.resources.entries(id, args.workdir)).then((answer) => {
        if (answer.state === 'answered') listing.resources = answer.values;
        else listing.rejected = true;
        listing.pending -= 1;
      }),
    );
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const settles = Promise.all(started).then(() => 'settled' as const);
    const deadline = new Promise<'deadline'>((resolve) => {
      timer = setTimeout(resolve, MCP_CATALOG_DEADLINE_MS, 'deadline');
    });
    const aborted = new Promise<'abort'>((resolve) => {
      onAbort = () => resolve('abort');
      args.signal.addEventListener('abort', onAbort, { once: true });
    });
    if ((await Promise.race([settles, deadline, aborted])) === 'abort') throw args.signal.reason;
  } finally {
    clearTimeout(timer);
    if (onAbort !== undefined) args.signal.removeEventListener('abort', onAbort);
  }

  const entries: CollectedMcpCatalog[] = [];
  for (const id of args.ids) {
    const listing = listings.get(id);
    if (listing === undefined) continue;
    if (listing.pending > 0) {
      args.warn(
        `MCP: catalog of server ${id} did not answer within ${MCP_CATALOG_DEADLINE_MS} ms;`
        + ' the composer offers none of its prompts or resources until the next session',
      );
      continue;
    }
    // A listing that rejected is a server that cannot be offered: nax answers `undefined` for both a failure
    // and a server with nothing to offer, so a rejection here is the host's own report of a failure. The
    // server gets no entry and no warning — the other servers keep theirs — and a failed listing is not the
    // same fact as a pending one, which a person is told about below.
    if (listing.rejected) continue;
    // Only an array is a listing: anything else — a handle answering nothing, a host's own accessor — is no
    // rows from that side. The other side's array is kept with an empty list beside it.
    const prompts = Array.isArray(listing.prompts) ? listing.prompts : undefined;
    const resources = Array.isArray(listing.resources) ? listing.resources : undefined;
    if (prompts === undefined && resources === undefined) continue;
    // The cap counts reported servers, not attached ones: a server past it is counted here so its own
    // pending warning above is still written.
    if (entries.length >= THREAD_MCP_CATALOG_LIMITS.maxServers) continue;
    entries.push({
      serverId: id,
      resources: (resources ?? []).map(catalogResource).filter((resource) => resource !== undefined),
      prompts: (prompts ?? []).map(catalogPrompt),
    });
  }
  return entries;
}

export async function buildThreadMcp(input: BuildThreadMcpInput): Promise<BuiltThreadMcp> {
  const servers: Record<string, McpServerConfig> = {};
  const sources = new Map<string, ServerSource>();
  const lockedServers: Record<string, Record<string, string>> = {};
  const readOnlyNames: Record<string, string[]> = {};
  // Only a repository can pin its servers' own instructions; a project server's stay withheld.
  const instructionPins: Record<string, string> = {};
  // US-019: one OAuth hook per kept project server that signs in with koda, and only for those: a repo server
  // and a static project server keep the headers they were configured with, and no hook answers for them.
  const authHooks = new Map<string, McpAuthHook>();
  const oauthLookup = input.oauthTokens;
  const oauthTokens: McpOAuthTokens = oauthLookup === undefined
    ? () => Promise.resolve<ProviderOAuthKeyAnswer>({ kind: 'unavailable' })
    : (serverId, opts) => oauthLookup(serverId, opts);
  const repoLock = input.repo?.lock;

  for (const [id, server] of Object.entries(input.repo?.servers ?? {})) {
    if (!server.enabled) continue;
    servers[id] = repoServerConfig(server);
    sources.set(id, 'repo');
    if (repoLock !== undefined && Object.hasOwn(repoLock.servers, id)) lockedServers[id] = { ...repoLock.servers[id] };
    const readOnly = repoLock?.readOnly;
    if (readOnly !== undefined && Object.hasOwn(readOnly, id)) readOnlyNames[id] = [...readOnly[id]];
    const pins = repoLock?.instructions;
    if (pins !== undefined && Object.hasOwn(pins, id)) instructionPins[id] = pins[id];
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
    if (server.auth === 'oauth') authHooks.set(server.id, createProjectMcpOAuthHook(server.id, oauthTokens));
  }

  // The one lock this session's tools are admitted by: a kept repo server pins what the repository's lock
  // pins (nothing, for an HTTP server the repository never locked), and a kept project server pins what the
  // project approved. A dropped server contributes nothing, so it can admit nothing.
  const mergedLock: McpLockFile = {
    version: MCP_LOCK_VERSION,
    servers: lockedServers,
    ...(Object.keys(readOnlyNames).length === 0 ? {} : { readOnly: readOnlyNames }),
    ...(Object.keys(instructionPins).length === 0 ? {} : { instructions: instructionPins }),
  };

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
    // US-019: the pool reads a project OAuth server's token before every request and hands a 401 back to the
    // same hook for one renewal. A server with no hook — a repo server, a static project one — answers nothing
    // here and keeps the headers it was configured with.
    auth: (serverId: string) => authHooks.get(serverId),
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
  // listing that throws where even `prewarmListings` cannot catch it, a status that cannot be built, a halt
  // while the catalog is still listing — must not leave its connections behind. `close()` is idempotent, so
  // the abort path's own close is not a second.
  try {
    const listings = await prewarmListings(providers, input.workdir, input.signal, close);
    const status = fixedStatus({
      servers,
      sources,
      unlocked,
      listings,
      events: pool.events(),
      withheld,
      workdir: input.workdir,
    });
    const wrapped = providers.map((provider) => wrappedProvider(
      provider,
      listings.get(provider.id) ?? { state: 'pending' },
      input.mode,
      new Set(Object.hasOwn(readOnlyNames, provider.id) ? readOnlyNames[provider.id] : []),
    ));
    // US-009: the composer's handles are nax-agent's own, built over the pool this session holds and over the
    // providers it OFFERS — a `read` thread's filter included, since that is the surface the gates read. Only
    // the attached servers are in them, in status order: a server the status dropped offers no rows.
    const attached = status.servers.filter((server) => server.state === 'attached').map((server) => server.id);
    const accessServers: Record<string, { timeoutMs: number }> = {};
    for (const id of attached) accessServers[id] = { timeoutMs: servers[id].timeoutMs };
    const accessInput: McpAccessInput = { ids: attached, servers: accessServers, providers: wrapped, pool };
    const composer: ThreadMcpAccess = {
      prompts: (input.createMcpPromptAccess ?? packageCreateMcpPromptAccess)(accessInput),
      resources: (input.createMcpResourceAccess ?? packageCreateMcpResourceAccess)(accessInput),
    };
    // Collected after the prewarm, in the catalog's own window: the session is open either way, and what a
    // server did not answer by this cutoff is what it offers until the next session.
    const catalog = await collectCatalogs({
      access: composer,
      ids: attached,
      workdir: input.workdir,
      signal: input.signal,
      warn: input.warn,
    });
    return { providers: wrapped, status, catalog, composer, close };
  } catch (error) {
    await close();
    throw error;
  }
}
