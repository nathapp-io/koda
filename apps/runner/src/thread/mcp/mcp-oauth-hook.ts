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
 * Branch review B2: every ordinary read asks koda again. The runner's own key cache already answers a stored
 * grant without a network round trip, and it is the only side that knows the grant's expiry, a Disconnect or a
 * replacement sign-in — so a token kept in this closure for the whole session would keep serving bytes the
 * project has already let lapse, and the server's own 401 would be the first sign anything had changed. Only the
 * token a 401 renewed is held here, and only for the single retried request that renewal was for.
 *
 * The token never leaves this closure: never in the environment, the journal, a log line or a status line.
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
 * One hook per project OAuth server.
 *
 * `token()` reads koda before every request, so what it answers is the grant that exists now, not the one that
 * existed when the session opened. The single exception is the request a 401 is retried with: `onUnauthorized()`
 * stores the token koda renewed it to, and that one read consumes it, so the retry does not ask koda again for
 * the token it was just handed. A renewal that fails leaves nothing stored, so the refused bytes are never
 * served again.
 */
export function createProjectMcpOAuthHook(serverId: string, oauthTokens: McpOAuthTokens): McpAuthHook {
  /** The token `onUnauthorized()` renewed to, held only until the retried request reads it. */
  let renewal: string | undefined;

  /** The token an answer carries, or the rejection that answer is worth. */
  const answered = async (refused: boolean): Promise<string> => {
    const answer = await oauthTokens(serverId, { refused });
    if (answer.kind === 'sign_in_required') throw new McpAuthRequiredError(MCP_SIGN_IN_REQUIRED_MESSAGE);
    if (answer.kind === 'unavailable') throw new Error(mcpNoAccessTokenMessage(serverId));
    return answer.key;
  };

  return {
    token: async () => {
      const renewed = renewal;
      renewal = undefined;
      return renewed ?? await answered(false);
    },
    onUnauthorized: async () => {
      // Nothing renewed yet: a renewal that fails must not leave the refused bytes readable by the retry.
      renewal = undefined;
      renewal = await answered(true);
    },
  };
}
