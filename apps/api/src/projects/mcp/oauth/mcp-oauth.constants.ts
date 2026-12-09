/**
 * thread-mcp US-002 — the timings and bounds of the MCP OAuth flow.
 *
 * They live in one file so the stories that read them (Connect, the callback, the refresh, the sync
 * pre-pass and the currency of a grant) cannot drift apart: a grant is handed out with more margin than
 * the runner's own 60 s refresh margin, and the refresh margin is larger than the grant margin, which is
 * the inequality `MCP_OAUTH_REFRESH_MARGIN_MS >= MCP_OAUTH_GRANT_MARGIN_MS + <runner margin>` the spec
 * settles.
 */

/** How long a begun sign-in waits for its callback: 10 minutes. */
export const MCP_OAUTH_PENDING_TTL_MS = 600_000;

/**
 * How many pending sign-ins one server may hold. `createPending` purges expired rows and then the oldest
 * rows beyond this count, so a person pressing Connect repeatedly cannot grow the table without bound.
 */
export const MCP_OAUTH_PENDING_PER_SERVER_MAX = 5;

/** Refresh or mint a token that expires within this window: 2 minutes. */
export const MCP_OAUTH_REFRESH_MARGIN_MS = 120_000;

/** A handed-out grant expires at least this long before its token does: 1 minute, above the runner's 60 s margin. */
export const MCP_OAUTH_GRANT_MARGIN_MS = 60_000;

/** The deadline of one begin, finish, refresh or mint request: 10 seconds. */
export const MCP_OAUTH_REQUEST_DEADLINE_MS = 10_000;

/**
 * The timeout of the refresh transaction — the one that holds the session row `FOR UPDATE` while it
 * decides and writes. Well above one authorization-server round trip, and short enough that a stuck
 * refresh gives the lock back rather than blocking a sync.
 */
export const MCP_OAUTH_LOCK_TIMEOUT_MS = 15_000;

/**
 * The least time between two forced attempts on one session: 30 seconds. A runner repeating a refused
 * fingerprint, or a wrong client secret, costs the authorization server at most one request per interval.
 */
export const MCP_OAUTH_ATTEMPT_MIN_INTERVAL_MS = 30_000;

/** The sync pre-pass waits at most this long for its refreshes: 12 seconds, under the runner's 35 s sync timeout. */
export const MCP_OAUTH_PREPASS_BUDGET_MS = 12_000;

/** The client name koda registers with an authorization server. */
export const MCP_OAUTH_CLIENT_NAME = 'koda';

/**
 * Where the browser comes back to: the web app's proxy path for the API's callback (thread-mcp US-007). The
 * begin's `redirectUri` is `WEB_PUBLIC_URL` + this path, and the callback route US-009 adds answers on it, so
 * both read the one value.
 */
export const MCP_OAUTH_CALLBACK_PATH = '/api/mcp-oauth/callback';
