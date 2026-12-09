/**
 * thread-mcp US-019 — one project MCP server's OAuth access token, as the MCP connection layer asks for it.
 *
 * koda owns the OAuth session: the API stores the grant, refreshes it against the authorization server and
 * hands a runner nothing but a current access token, over the same per-job provider-key socket a model key
 * travels. This module is the other end of that: a hook the pool reads before every request
 * (`Authorization: Bearer <token>`) and hands a 401 back to, for exactly one renewal.
 *
 * Three answers decide what a person sees:
 *
 * - a key is the token;
 * - `sign_in_required` — the grant lapsed, was refused or cannot be opened — is a rejection with
 *   {@link McpAuthRequiredError}, which is how nax-agent tells "this server needs a sign-in" from "this
 *   server is down": the pool records the connect failure with `authRequired`, and the status line then says
 *   the sign-in is missing instead of reporting an outage;
 * - `unavailable` — koda holds no token for this server, or the lookup gave up inside
 *   `tuning.providerOAuthKeyWaitMs` — is a plain error, so the server is dropped as failed and NOT reported as
 *   needing a sign-in. It is never a fallback to a static vault token, because an OAuth server has none.
 *
 * The token lives in this closure and nowhere else: never in the environment, the journal, a log line or a
 * status line. A renewal replaces it, so the retried request reads the new token from memory rather than
 * asking koda again for every request of the session.
 */
import { McpAuthRequiredError, type McpAuthHook } from '@nathapp/nax-agent/mcp';
import type { ProviderOAuthKeyAnswer } from '../../credentials/provider-key-cache';

/** What a person is told, on the settings page and in the thread status, when a server needs a sign-in. */
export const MCP_SIGN_IN_REQUIRED_MESSAGE = 'sign-in required: connect it in the project settings (MCP servers)';

/**
 * One project OAuth server's token lookup: koda's OAuth-only answer for provider `mcp-<serverId>`. `refused`
 * names the token the server just rejected, so the API renews it instead of handing the same bytes back.
 */
export type McpOAuthTokens = (serverId: string, opts: { refused: boolean }) => Promise<ProviderOAuthKeyAnswer>;

/** The reason a server is dropped as failed: koda answered no token at all for it. */
export function mcpNoAccessTokenMessage(serverId: string): string {
  return `no access token from koda for MCP server ${serverId}`;
}

/**
 * One hook per project OAuth server, holding the token the connection layer sends.
 *
 * `token()` reads koda once — on the first request of an open — and answers from memory afterwards, so a
 * session of many tool calls costs one lookup. `onUnauthorized()` is the 401's own path: it drops the refused
 * token first (a renewal that fails must not leave the refused bytes readable) and stores what koda renewed it
 * with, which the retried request then reads.
 */
export function createProjectMcpOAuthHook(serverId: string, oauthTokens: McpOAuthTokens): McpAuthHook {
  let token: string | undefined;

  /** The token an answer carries, or the rejection that answer is worth. */
  const accepted = (answer: ProviderOAuthKeyAnswer): string => {
    if (answer.kind === 'key') {
      token = answer.key;
      return answer.key;
    }
    if (answer.kind === 'sign_in_required') throw new McpAuthRequiredError(MCP_SIGN_IN_REQUIRED_MESSAGE);
    throw new Error(mcpNoAccessTokenMessage(serverId));
  };

  return {
    token: async () => token ?? accepted(await oauthTokens(serverId, { refused: false })),
    onUnauthorized: async () => {
      token = undefined;
      accepted(await oauthTokens(serverId, { refused: true }));
    },
  };
}
