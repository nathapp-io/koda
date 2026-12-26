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
 * thread-mcp US-002: how a server proves who koda is. `static` is the vault token the server is configured
 * with (`tokenHeader` and `tokenScheme`); `oauth` is the sign-in stored in `ProjectMcpOAuthSession`, or the
 * token minted from koda's own client credentials. A String column, like `tokenScheme` and `transport`.
 *
 * It is part of the endpoint: turning OAuth on or off, or changing any `oauth*` setting, invalidates
 * everything gathered against the old one (US-005 treats it exactly like a url change).
 */
export const PROJECT_MCP_AUTH_KINDS = ['static', 'oauth'] as const;
export type ProjectMcpAuthKind = (typeof PROJECT_MCP_AUTH_KINDS)[number];

/**
 * thread-mcp US-002: which OAuth grant an `oauth` server uses. `authorization_code` is one sign-in per
 * project server, shared by every thread of the project; `client_credentials` needs no human — koda mints
 * with the vault key `mcp-<serverId>` as the client secret. Null for a static server.
 */
export const PROJECT_MCP_OAUTH_GRANTS = ['authorization_code', 'client_credentials'] as const;
export type ProjectMcpOAuthGrant = (typeof PROJECT_MCP_OAUTH_GRANTS)[number];

/**
 * thread-mcp US-002: the state of a server's sign-in. `connected` means a token is stored and needs no
 * human; `sign_in_required` means it is missing, unreadable, refused or invalidated by an endpoint change,
 * and the settings card and the thread status say so.
 */
export const PROJECT_MCP_OAUTH_SESSION_STATUSES = ['connected', 'sign_in_required'] as const;
export type ProjectMcpOAuthSessionStatus = (typeof PROJECT_MCP_OAUTH_SESSION_STATUSES)[number];

/** Read-only answer to a runner's request for the current project MCP OAuth grant. */
export type ProjectMcpOAuthGrantOutcome =
  | { kind: 'token'; key: string; expiresAt: Date | null; fingerprint: string }
  | { kind: 'sign_in_required' }
  | { kind: 'none' }
  | { kind: 'not_oauth' };

/**
 * Hard cap on one project's server list: a quota the create enforces under the project's row lock, so the
 * inventory the settings route answers is the whole inventory — a project never holds a server the list
 * cannot show, and placement never leaves one out. The read is bounded by the same number for the
 * `api-data` rule's sake (no unbounded `findMany`), which the quota makes unreachable in practice.
 */
export const PROJECT_MCP_SERVERS_MAX = 200;

/**
 * A tool pin as nax reports it: a full sha256 of the tool's description and input schema. The 16 character
 * form is an approval made before nax 0.96.16. It stays valid here because stored rows keep it and the
 * approval screen sends it back unchanged; it no longer admits a tool.
 */
export const MCP_TOOL_PIN_RE = /^(?:[0-9a-f]{16}|[0-9a-f]{64})$/;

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
  authKind: ProjectMcpAuthKind;
  oauthGrant: ProjectMcpOAuthGrant | null;
  oauthClientId: string | null;
  oauthScope: string | null;
  oauthIssuer: string | null;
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
  /**
   * Branch review B4: the sign-in generation. Every Disconnect advances it, and a begun sign-in records the
   * generation it started under, so a callback that redeemed its pending row before a Disconnect committed
   * cannot connect the server after it.
   */
  oauthGeneration: number;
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
  authKind?: ProjectMcpAuthKind;
  oauthGrant?: ProjectMcpOAuthGrant | null;
  oauthClientId?: string | null;
  oauthScope?: string | null;
  oauthIssuer?: string | null;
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
  authKind?: ProjectMcpAuthKind;
  oauthGrant?: ProjectMcpOAuthGrant | null;
  oauthClientId?: string | null;
  oauthScope?: string | null;
  oauthIssuer?: string | null;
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
   * One server by its row id, or null. The callback's lookup (thread-mcp US-009): the pending row it redeems
   * names the server row, and the redirect it builds needs the server's project name.
   */
  findByRowId(serverRowId: string): Promise<ProjectMcpServer | null>;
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
   * Branch review B4: advances the server's sign-in generation by one and answers it. A Disconnect calls this
   * inside the transaction that deletes the session (or, with no session, under the pending bookkeeping), so a
   * callback that redeemed its pending row before the Disconnect committed can no longer write a session: it
   * compares the generation it recorded at Connect against the one it reads under the server row's lock.
   */
  bumpOAuthGeneration(serverRowId: string): Promise<number>;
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

/* ---------------------------------------------------------------------------------------------------------
 * thread-mcp US-002: the OAuth sign-in of a project MCP server.
 * ------------------------------------------------------------------------------------------------------ */

/** The module-internal OAuth repository token. Never exported from the module. */
export const PROJECT_MCP_OAUTH_REPOSITORY = Symbol('PROJECT_MCP_OAUTH_REPOSITORY');

/**
 * One server's stored sign-in, mapped out of its row. No Prisma type crosses this boundary, and the two
 * sealed columns stay ciphertext: opening them is the service's job, with the vault's key.
 */
export interface ProjectMcpOAuthSession {
  id: string;
  serverRowId: string;
  status: ProjectMcpOAuthSessionStatus;
  /** The sealed nax-agent `McpOAuthEntry` (`authorization_code` only); what the next refresh reads. */
  encryptedEntry: string | null;
  /** The sealed current access token, for both grants — the one column a grant is read from. */
  encryptedAccessToken: string | null;
  /** The access token's fingerprint, as the vault computes it; what a runner's refusal names. */
  accessTokenFingerprint: string | null;
  accessTokenExpiresAt: Date | null;
  /** `endpoint_changed`, `refresh_refused`, `client_credentials_refused`, `unreadable`; null when the last attempt worked. */
  lastError: string | null;
  connectedById: string | null;
  connectedAt: Date | null;
  lastRefreshAt: Date | null;
  lastAttemptAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * The columns one write of a session names. `undefined` leaves a column as it is; `null` clears it — the
 * difference matters, because a refresh writes the new token without touching the entry, while a refusal
 * clears both.
 */
export interface ProjectMcpOAuthSessionWrite {
  status?: ProjectMcpOAuthSessionStatus;
  encryptedEntry?: string | null;
  encryptedAccessToken?: string | null;
  accessTokenFingerprint?: string | null;
  accessTokenExpiresAt?: Date | null;
  lastError?: string | null;
  connectedById?: string | null;
  connectedAt?: Date | null;
  lastRefreshAt?: Date | null;
  lastAttemptAt?: Date | null;
}

/** A begun sign-in that is waiting for its callback, mapped out of its row. */
export interface ProjectMcpOAuthPending {
  id: string;
  state: string;
  serverRowId: string;
  projectId: string;
  startedById: string;
  /** The sealed nax-agent `McpOAuthPendingSignIn`; it carries the PKCE verifier, so it never leaves the API. */
  encryptedPending: string;
  expiresAt: Date;
  /**
   * Branch review B1: the server's `endpointChangedAt` when the begin started — the endpoint version this flow
   * speaks for. The callback refuses a server whose marker no longer equals it.
   */
  endpointChangedAt: Date | null;
  /** Branch review B4: the server's sign-in generation when the begin started; a Disconnect advances it. */
  oauthGeneration: number;
  createdAt: Date;
}

/**
 * The pending write of one Connect. `expiresAt` defaults to now + `MCP_OAUTH_PENDING_TTL_MS`.
 *
 * `endpointChangedAt` and `oauthGeneration` are required on purpose: they are the versions the flow was begun
 * under, and the write is the last moment they can be captured. A caller that cannot name them has not read the
 * server it is beginning a sign-in for.
 */
export interface NewProjectMcpOAuthPending {
  state: string;
  serverRowId: string;
  projectId: string;
  startedById: string;
  encryptedPending: string;
  endpointChangedAt: Date | null;
  oauthGeneration: number;
  expiresAt?: Date;
}

/**
 * Module-internal repository contract for the OAuth tables. `ProjectMcpOAuthService` and the token service
 * are the only callers, and the module never exports this token (`.nax/rules/api-data.md`). Every method is
 * keyed by `serverRowId`, because a session hangs off exactly one server row.
 */
export interface IProjectMcpOAuthRepository {
  /** The server's session, or null when it has none. */
  findSession(serverRowId: string): Promise<ProjectMcpOAuthSession | null>;
  /**
   * Branch review M1: the sessions of many servers in one query. The settings list reads every OAuth server's
   * status, so a per-server `findSession` would cost one query per server (up to `PROJECT_MCP_SERVERS_MAX`).
   */
  findSessions(serverRowIds: readonly string[]): Promise<ProjectMcpOAuthSession[]>;
  /**
   * Branch review M1: the names of many users in one query, keyed by user id, for the `connectedByName` the
   * status read answers. A user the installation no longer holds is simply absent from the map.
   */
  findConnectedByNames(userIds: readonly string[]): Promise<ReadonlyMap<string, string>>;
  /**
   * Inserts the session, or updates the one the server already has, and answers the stored row. Only the
   * columns `write` names are written, so a token refresh and an attempt stamp cannot overwrite each other.
   * A row created without a `status` is `sign_in_required`: a session exists only because something began a
   * sign-in or a mint that has not succeeded yet.
   */
  upsertSession(serverRowId: string, write: ProjectMcpOAuthSessionWrite): Promise<ProjectMcpOAuthSession>;
  /**
   * Inserts the tokenless `sign_in_required` row a first mint takes its lock on, and does nothing at all when the
   * server already has a session — one statement against the unique `serverRowId`, so a caller racing another
   * caller's first mint cannot put the session that caller just minted back into `sign_in_required`. Answers true
   * when a row was inserted.
   */
  createSessionIfAbsent(serverRowId: string): Promise<boolean>;
  /**
   * Marks the session `sign_in_required` with `lastError: endpoint_changed`, clearing the entry, the access
   * token, its fingerprint and its expiry: everything gathered for the endpoint this one replaced. Null when
   * the server has no session, so an endpoint change on a never-connected server writes nothing.
   */
  resetSession(serverRowId: string): Promise<ProjectMcpOAuthSession | null>;
  /** Deletes the server's session (Disconnect); true when a row was deleted. */
  deleteSession(serverRowId: string): Promise<boolean>;
  /**
   * Runs `run` inside a transaction holding `SELECT … FOR UPDATE` on the session row, and answers it the row
   * read under that lock — so a refresh or a mint re-reads the state the previous holder committed before it
   * decides. The transaction's timeout is `MCP_OAUTH_LOCK_TIMEOUT_MS`
   * (`PrismaService.withTransaction`, the sanctioned manual-transaction form).
   */
  lockSession<T>(serverRowId: string, run: (session: ProjectMcpOAuthSession | null) => Promise<T>): Promise<T>;
  /**
   * Stores one begun sign-in. The owning server row is locked first, then the server's expired rows are
   * deleted and its oldest rows beyond `MCP_OAUTH_PENDING_PER_SERVER_MAX - 1`, so the insert leaves it at most
   * that many live rows — including when two Connects for one server are in flight at once.
   *
   * Branch review B1: under that same lock the row's current versions are compared with the ones the begin
   * captured. A server whose endpoint changed (or whose sign-in generation advanced) while the begin ran
   * answers `null` and stores nothing: the flow this call just built speaks for a configuration the project no
   * longer holds, so binding it would let its callback connect the new endpoint with the old endpoint's token.
   */
  createPending(pending: NewProjectMcpOAuthPending): Promise<ProjectMcpOAuthPending | null>;
  /**
   * Removes and returns the row of one `state` begun by `startedById`, in a single statement (`DELETE … RETURNING`),
   * so a state is redeemed at most once even when two callbacks race for it. Null when no such row is left, or when
   * another principal began it: that row stays, so a visit by someone else does not spend the starter's sign-in.
   */
  takePending(state: string, startedById: string): Promise<ProjectMcpOAuthPending | null>;
  /** Reads the row of one `state` without removing it (to tell a foreign callback from an unknown state). */
  findPending(state: string): Promise<ProjectMcpOAuthPending | null>;
  /** Deletes every pending row of one server (a Disconnect, or an endpoint change); answers how many. */
  deletePendingForServer(serverRowId: string): Promise<number>;
}
