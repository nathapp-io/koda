import {
  createMcpPool as packageCreateMcpPool,
  createMcpProviders as packageCreateMcpProviders,
  type McpLockFile,
  type McpServerConfig,
  type McpWithheldEntry,
} from '@nathapp/nax-agent/mcp';
import type { ToolProvider } from '@nathapp/nax-agent';
import type { ThreadMcpAssign, ThreadMcpServerAssign, ThreadMcpStatusLine, ThreadMode } from '@nathapp/fleet-protocol';
import { createMcpFetch as packageCreateMcpFetch, type McpFetchOptions } from './mcp-fetch';
import type { RepoMcp } from './repo-mcp';

/**
 * thread-mcp US-012: one native thread's MCP pool, its providers and the lock they are admitted by.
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
 * The pool lives as long as the session, so `close()` is the session's own disposal and idempotent: a halt,
 * a close and a failed open can all reach it. A token never leaves this module except as a header value: it
 * is never logged, never in `status`, and never in the ASSIGN.
 */

/** The MCP `clientInfo.name` the runner announces to every server of a thread session. */
export const THREAD_MCP_CLIENT_NAME = 'koda-runner';

/** Where a withheld tool is approved: the project's own MCP settings, or the repository lock for repo servers. */
export const THREAD_MCP_LOCK_HINT =
  'approve the tools in the project settings (MCP servers), or pin them in the repository .nax/mcp-lock.json';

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

/** A session with no MCP at all: no pool was built, so there is nothing to close and nothing to report. */
function noServers(): BuiltThreadMcp {
  return { providers: [], status: { servers: [], withheld: [] }, close: () => Promise.resolve() };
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

  if (Object.keys(servers).length === 0) return noServers();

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

  return { providers, status: { servers: [], withheld }, close };
}
