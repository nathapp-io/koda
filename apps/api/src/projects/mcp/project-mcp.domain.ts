/**
 * thread-mcp US-003 — the domain of a project's HTTP MCP servers.
 *
 * The domain and the repository contract live here; the Prisma mapping lives in
 * `prisma-project-mcp.repository.ts` and is reachable only through {@link PROJECT_MCP_REPOSITORY} inside
 * `ProjectMcpModule` (`.nax/rules/api-data.md`: the repository stays module-private, the service is the
 * module's public face).
 */

/** The module-internal repository token. Never exported from the module. */
export const PROJECT_MCP_REPOSITORY = Symbol('PROJECT_MCP_REPOSITORY');

/**
 * The server id grammar (spec §"API: project MCP servers"): lowercase alphanumeric start, then up to 43
 * more of lowercase alphanumeric, `_` or `-`. `__` is refused on top of it, because a provider prefixes
 * a tool name with `<serverId>__` and a doubled separator would make `a__b__tool` ambiguous.
 */
export const PROJECT_MCP_SERVER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,43}$/;

/** The separator a tool name is built with (`<serverId>__<tool>`), which a server id may not contain. */
export const PROJECT_MCP_TOOL_SEPARATOR = '__';

/**
 * Ids koda's own tool providers own. `web` is nax-agent's `WEB_PROVIDER_ID`, and the runner's MCP
 * provider registry throws when two providers share an id (spec §"Story"). A project server is HTTP
 * only, and a command (stdio) server comes only from a repository's `.nax/config.json`, through a
 * commit — so neither name is available to a project admin.
 */
export const PROJECT_MCP_RESERVED_SERVER_IDS: ReadonlySet<string> = new Set(['web', 'koda']);

/** `tokenScheme` values. A String column: Prisma enums are not used (`common/enums.ts` rule). */
export const PROJECT_MCP_TOKEN_SCHEMES = ['bearer', 'raw'] as const;
export type ProjectMcpTokenScheme = (typeof PROJECT_MCP_TOKEN_SCHEMES)[number];

/**
 * thread-mcp US-002: how the server's endpoint is spoken to. `http` is streamable HTTP, which every server
 * spoke before the column existed and is the column's default; `sse` is the older HTTP+SSE transport. A
 * String column, for the same reason `tokenScheme` is one.
 *
 * The transport is part of the endpoint — one URL speaks one protocol — so a change of transport is an
 * endpoint change: it invalidates the approvals, read-only tools and pending tools of the endpoint it
 * replaced, exactly as a url or header change does.
 */
export const PROJECT_MCP_TRANSPORTS = ['http', 'sse'] as const;
export type ProjectMcpTransport = (typeof PROJECT_MCP_TRANSPORTS)[number];

/** Whether `value` is one of {@link PROJECT_MCP_TRANSPORTS}. */
export function isProjectMcpTransport(value: unknown): value is ProjectMcpTransport {
  return typeof value === 'string' && (PROJECT_MCP_TRANSPORTS as readonly string[]).includes(value);
}

/**
 * Hard cap on one project's server list: a quota the create enforces under the project's row lock, so the
 * inventory the settings route answers is the whole inventory — a project never holds a server the list
 * cannot show, and placement never leaves one out. The read is bounded by the same number for the
 * `api-data` rule's sake (no unbounded `findMany`), which the quota makes unreachable in practice.
 */
export const PROJECT_MCP_SERVERS_MAX = 200;

/**
 * One tool a thread's session could not offer, as the ingest records it into `pendingTools`
 * (spec §"API: mcp_status ingest"). The shape is stored verbatim as a JSON array, one entry per tool
 * name with the last one winning, so a reader needs no separate table.
 */
export interface PendingMcpToolEntry {
  name: string;
  reason: string;
  schemaHash: string;
  description: string;
  at: string;
}

/** One stored server, mapped out of its row. No Prisma type crosses this boundary. */
export interface ProjectMcpServer {
  id: string;
  projectId: string;
  serverId: string;
  url: string;
  /** Not secret: a token belongs in the vault under `mcp-<serverId>`. */
  headers: Record<string, string>;
  tokenHeader: string | null;
  tokenScheme: ProjectMcpTokenScheme;
  /** thread-mcp US-002: `http` (streamable HTTP) or `sse`; part of the endpoint. */
  transport: ProjectMcpTransport;
  /** `null` means every tool the server lists. */
  allowedTools: string[] | null;
  timeoutMs: number;
  enabled: boolean;
  instructions: string | null;
  /** Tool name → the schema hash a human approved. */
  approvedTools: Record<string, string>;
  /** The approved names a read-only thread may use. */
  readOnlyTools: string[];
  pendingTools: PendingMcpToolEntry[];
  /** Pre-release review R6: when the endpoint last changed; null when never. */
  endpointChangedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** The create write: the route's body, validated. */
export interface NewProjectMcpServer {
  projectId: string;
  serverId: string;
  url: string;
  headers?: Record<string, string>;
  tokenHeader?: string | null;
  tokenScheme?: ProjectMcpTokenScheme;
  /** Omitted means the column default, `http`. */
  transport?: ProjectMcpTransport;
  allowedTools?: string[] | null;
  timeoutMs?: number;
  enabled?: boolean;
  instructions?: string | null;
}

/**
 * The fields a `PATCH` may change. `serverId` is not here on purpose: a server id is the project's name
 * for the server, and the runner block, the vault provider id and the thread status all key on it.
 * The DTO never exposes tool-state fields for arbitrary patches; the service uses these internal fields
 * to make endpoint invalidation and approval updates atomic with the configuration update.
 */
export interface ProjectMcpServerPatch {
  url?: string;
  headers?: Record<string, string>;
  tokenHeader?: string | null;
  tokenScheme?: ProjectMcpTokenScheme;
  /** thread-mcp US-002: a changed transport is an endpoint change. */
  transport?: ProjectMcpTransport;
  allowedTools?: string[] | null;
  timeoutMs?: number;
  enabled?: boolean;
  instructions?: string | null;
  /** Internal fields: endpoint edits invalidate approval and approval writes replace these states. */
  approvedTools?: Record<string, string>;
  readOnlyTools?: string[];
  pendingTools?: PendingMcpToolEntry[];
  endpointChangedAt?: Date;
}

/** Whether `serverId` fits the grammar at all (before the reserved and separator rules). */
export function matchesProjectMcpServerIdPattern(serverId: string): boolean {
  return PROJECT_MCP_SERVER_ID_PATTERN.test(serverId);
}

/** Whether `serverId` is one koda's own tool providers keep. */
export function isReservedProjectMcpServerId(serverId: string): boolean {
  return PROJECT_MCP_RESERVED_SERVER_IDS.has(serverId);
}

/** Whether `serverId` carries the tool-name separator the runner builds names with. */
export function hasProjectMcpToolSeparator(serverId: string): boolean {
  return serverId.includes(PROJECT_MCP_TOOL_SEPARATOR);
}

/**
 * Module-internal repository contract. `ProjectMcpService` is the only caller, and the module never
 * exports this token. Every method is scoped by `projectId`, so no read or write can reach another
 * project's server.
 */
export interface IProjectMcpServerRepository {
  /** The project's servers, ordered by `serverId`. */
  listByProject(projectId: string): Promise<ProjectMcpServer[]>;
  /** One server by its project name, or null. */
  findByServerId(projectId: string, serverId: string): Promise<ProjectMcpServer | null>;
  /**
   * One server by its project name, read under `SELECT … FOR UPDATE` — the row a comparison is taken on,
   * inside the caller's `txManager.run`. Null when the project has no such server.
   */
  lockByServerId(projectId: string, serverId: string): Promise<ProjectMcpServer | null>;
  /**
   * `SELECT … FOR UPDATE` on the project row, then the number of servers the project holds — or `null` when the
   * project is gone or soft-deleted, which refuses the create. Two creates racing each other both take this lock,
   * so the count they read is the count they write from.
   */
  lockProjectAndCountServers(projectId: string): Promise<number | null>;
  /** Inserts, filling the columns the write leaves out with the row defaults. Throws P2002 on a duplicate. */
  insert(data: NewProjectMcpServer): Promise<ProjectMcpServer>;
  /** Answers the updated row, or null when the project has no such server. */
  patch(projectId: string, serverId: string, patch: ProjectMcpServerPatch): Promise<ProjectMcpServer | null>;
  /**
   * Atomically replaces approvals/read-only flags and filters the current pending entries — only while the
   * row's `endpointChangedAt` still equals `expectedEndpointChangedAt` (the endpoint the approval was asked
   * for). Null when no row matched: no such server, or its endpoint changed since.
   */
  approveTools(
    projectId: string,
    serverId: string,
    approvedTools: Record<string, string>,
    readOnlyTools: readonly string[],
    expectedEndpointChangedAt: Date | null,
  ): Promise<ProjectMcpServer | null>;
  /** Hard-deletes one project server; true when a row was deleted. */
  remove(projectId: string, serverId: string): Promise<boolean>;
  /**
   * Replaces `pendingTools` with `entries` minus names currently approved on that row. The filter and
   * write are atomic, so ingest cannot re-add an approved tool after a concurrent approval. Answers
   * false when the project has no such server.
   *
   * Pre-release review R6: a row whose endpoint changed after `configuredAt` (the time the reporting session's
   * configuration was assigned; null when unknown) is left alone, so a session built for the old endpoint
   * cannot put its tools in the new endpoint's inbox.
   */
  replacePendingTools(
    projectId: string,
    serverId: string,
    entries: readonly PendingMcpToolEntry[],
    configuredAt: Date | null,
  ): Promise<boolean>;
}
