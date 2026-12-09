/**
 * thread-mcp-oauth US-022 — the return trip of an MCP OAuth sign-in.
 *
 * The API's callback route answers with a redirect back into the app, carrying the outcome in the
 * query: `mcpOAuth=connected` (with `mcpServer`), or `mcpOAuth=failed` with `mcpOAuthError` from a
 * fixed set and, for the per-server refusals, `mcpServer`. The settings page acknowledges that once
 * and then rewrites the URL without it (spec, Design: Return), so the acknowledgement never happens
 * twice and the params do not linger in a bookmark.
 *
 * Everything here is pure: the page decides when to toast and when to navigate.
 */

/** The three query params the callback adds; they are the only ones the page removes. */
export const MCP_OAUTH_QUERY_PARAMS = ['mcpOAuth', 'mcpOAuthError', 'mcpServer'] as const

/** One router query value: a repeated param arrives as an array, a bare `?x` as null. */
export type QueryValue = string | number | null | (string | number | null)[]
/** A router query, as the page receives it and as `router.replace` takes it back. */
export type RouteQuery = Record<string, QueryValue>

/** The refusals the API namespaced (`ProjectMcpOAuthCallbackError`); anything else is the generic case. */
export const MCP_OAUTH_CALLBACK_ERRORS = ['expired', 'wrong_user', 'refused', 'not_found'] as const
export type ProjectMcpOAuthCallbackError = (typeof MCP_OAUTH_CALLBACK_ERRORS)[number]

/** What the callback said: a sign-in that finished, or one that did not, with the reason to show. */
export type McpOAuthOutcome =
  | { status: 'connected'; server: string | null }
  | { status: 'failed'; error: ProjectMcpOAuthCallbackError | 'generic'; server: string | null }

/** One query value as a string: a repeated param arrives as an array, and a bare `?x` as null. */
function first(value: unknown): string | null {
  const one = Array.isArray(value) ? value[0] : value
  return typeof one === 'string' ? one : null
}

/**
 * The outcome the URL carries, or null when it carries none.
 *
 * `mcpOAuth` is the switch: without it (or with a value that is neither `connected` nor `failed`)
 * there is nothing to acknowledge, so the page neither toasts nor rewrites the query — the URL may
 * well be a plain settings link that happens to share the route.
 */
export function mcpOAuthOutcome(query: RouteQuery | null | undefined): McpOAuthOutcome | null {
  const status = first(query?.mcpOAuth)
  if (status !== 'connected' && status !== 'failed') return null
  const server = first(query?.mcpServer)
  if (status === 'connected') return { status, server }
  const code = first(query?.mcpOAuthError)
  const error = MCP_OAUTH_CALLBACK_ERRORS.find((known) => known === code)
  return { status, server, error: error ?? 'generic' }
}

/** The i18n key that words one failed outcome. */
export function mcpOAuthErrorKey(outcome: Extract<McpOAuthOutcome, { status: 'failed' }>): string {
  return `projects.settings.mcp.oauth.error.${outcome.error}`
}

/**
 * The query as it arrived minus the three callback params — the URL a person is left with.
 *
 * Every other key keeps its value untouched, arrays included, and `tab` is not invented: the page's
 * own tab handling owns that value, and a callback that arrived without one leaves it absent.
 */
export function queryWithoutMcpOAuth(query: RouteQuery | null | undefined): RouteQuery {
  const rest: RouteQuery = { ...(query ?? {}) }
  for (const param of MCP_OAUTH_QUERY_PARAMS) delete rest[param]
  return rest
}
