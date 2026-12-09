# Thread MCP: OAuth for project servers (design)

Date: 2026-12-08. Gap G18 (koda side), part 3. Parts 1 and 2 shipped in #592
(`2026-12-08-thread-mcp-composer-design.md`).

## 1. Intent

nax 0.96.2 lets an MCP `url` server sign in with OAuth: `authorization_code` (a person signs in, `nax mcp login`) and
`client_credentials` (machine sign-in). koda project MCP servers only take a static vault token (`mcp-<id>` in a
header). A server that wants OAuth cannot be used from a koda native thread today.

Why: G18 ("close the gap, no driver server", owner 2026-12-06): parity with nax chat, not one particular server.

## 2. Owner decisions (2026-12-08)

- **One sign-in per project server (option a).** A project admin connects the server once; every thread in the
  project acts as that account. No per-person sign-in.
- **Plus `client_credentials`** for service accounts.
- **Approach A:** move nax's OAuth pieces down into a public `@nathapp/nax-agent` entry with a pluggable store, and
  build koda on them. The API owns sign-in and refresh; the runner only ever holds a short-lived access token.
- **Discovery from the API is allowed (Q1 = a).** At Connect the API may send the standard unauthenticated probe to
  the MCP endpoint (401 + `WWW-Authenticate: resource_metadata`), read the protected-resource metadata and the
  authorization-server metadata, and register the client. This narrows the parts 1+2 anti-goal: the API never opens
  an MCP session or calls a tool; it only runs this discovery at Connect, through the address guard (6.3).

## 3. Goals, non-goals, anti-goals

Goals
1. A project MCP server can be set to OAuth, mirroring nax's `oauth` block (`nax-agent/src/mcp/config-schema.ts`):
   `authorization_code` (client id optional = dynamic registration; scope optional) or `client_credentials` (client
   id and issuer REQUIRED, scope optional; the secret is the vault key, below).
2. `authorization_code`: a project admin presses **Connect** on the server in project settings, signs in at the
   authorization server in the browser, and lands back on the settings page with the server connected. Dynamic
   client registration when no client id is set; PKCE always.
3. `client_credentials`: the client secret lives in the koda vault (provider `mcp-<id>`, project or repo scope, as the
   static token does today); the API mints access tokens with it.
4. A native thread whose project server is OAuth connects with a current access token, and keeps working across an
   access-token expiry (refresh) without a person.
5. When the sign-in is gone (refresh refused, never connected, scope refused), the thread's MCP status says the
   server needs sign-in and the settings page offers **Reconnect**. The thread itself still opens without that
   server.
6. Disconnect: a project admin can drop the stored sign-in.

Non-goals
- Per-person sign-in (decision a).
- OAuth for **repository** servers (`.nax/config.json` `oauth` blocks). A repo server with an `oauth` block is
  dropped with a reason that says to add it as a project server. (Claude's call: the repo config is read from the
  base commit and has nowhere to keep a koda sign-in; project servers are where koda already keeps secrets.)
- ACP threads: their agent brings its own MCP setup.
- Notifications (email/in-app) when a sign-in lapses: the status and the settings badge only.
- Token introspection or revocation at the authorization server on Disconnect (koda forgets its copy; Claude's call,
  revocation endpoints are optional and uneven).

Anti-goals
- A refresh token, a client secret or an authorization code on the runner, in a log, in a thread line, in an error a
  thread reader sees, or in an audit row.
- A second copy of nax's OAuth rules in koda (the secret-stripping guard, issuer pinning, the refresh logic).
- A new human step in a running flow: a lapsed sign-in degrades the server, it never blocks a thread or a flow.

## 4. Where things are today

- **koda API.** `ProjectMcpServer` (`apps/api/prisma/schema.prisma`): url, headers, `tokenHeader`/`tokenScheme`
  (static vault token), transport, approved/read-only/pending tools, `endpointChangedAt`. The vault is
  `ProviderCredential` (AES-GCM, project/repo scope). Keys reach the runner through **sync**:
  `SyncService.grantProviderKeys` answers each `ProviderKeyRequest {jobId, leaseEpoch, providerId}` with a
  `ProviderKeyGrant {key, expiresAt (now + 10 min lease), account, fingerprint}` or a `ProviderKeyError` reason.
  The API does not depend on `@nathapp/nax-agent` today (it has `@modelcontextprotocol/server` for koda's own MCP).
  `WEB_PUBLIC_URL` is configured (used for mail links).
- **koda runner.** `apps/runner/src/thread/mcp/session-mcp.ts` builds a project server's config with the vault token
  put in its `tokenHeader` (`projectServerConfig`); `job-mcp-input.ts` reads it through the job's provider keys
  (`ThreadProviderKeys.key(providerId)`, served by `credentials/provider-key-cache.ts` over sync). No `auth` hook is
  passed today.
- **nax-agent (public).** `McpAuthHook { token(); onUnauthorized?(ctx) }` on url transports (http and sse);
  `McpOAuthConfig` in the config types. Nothing else of OAuth.
- **nax (CLI, unpublished):** `packages/nax/src/mcp/oauth-provider.ts` (SDK `OAuthClientProvider`, `connect` and
  `login` modes, bound to the file store), `oauth-store.ts` (`credentials-mcp.json`, entry = url, issuer,
  clientInformation, redirectUri, tokens), `oauth-guard.ts` (`safeOAuthFetch`: reduces an OAuth error answer to its
  code so a server's prose cannot carry a secret onward), `oauth-hook.ts` (`createNaxMcpAuth`: client_credentials via
  the SDK's `ClientCredentialsProvider` pinned to the configured issuer; interactive half refreshes on 401 and
  otherwise raises `McpAuthRequiredError`; `mcpScopeDemand`), `cli/mcp-login.ts` (loopback browser login; the whole
  login stays in memory until it succeeds). The store keys entries by server id and treats an entry whose `url`
  differs as absent.
- **Runner key cache** (`credentials/provider-key-cache.ts`): `want` is a no-op while a request is queued, `state()`
  serves any grant with more than 60 s left, and `apply` collapses every `ProviderKeyError` to `none` or `revoked`
  (lines ~197-199). `ProviderKeyRequest` carries only `{jobId, leaseEpoch, providerId}` and the sync batch builder
  (`sync/batch.ts`) copies only those. `ProviderKeyErrorReason` = `none | job_not_active | vault_off`.
- **API sync:** `grantProviderKeys` runs inside one `txManager.run` holding a row lock on every job in the batch
  until commit (`sync.service.ts` ~221-270).

## 5. Approaches

- **A. Move nax's OAuth pieces into a public nax-agent entry; koda API uses them (chosen).** One copy of the guard,
  the provider and the client-credentials minting. Costs one nax PR + release before koda pins it (same pattern as
  the `./web` and `./mcp` moves).
- B. koda builds its own on the MCP SDK's `auth()`: no nax change, but a second copy of security-sensitive rules that
  can drift; against the composer design's "koda keeps no copy of the rules".
- Dropped: the runner refreshes tokens itself (refresh tokens on the runner host, plus a write path back to the vault).

## 6. Design

### 6.1 nax part (one nax PR + release, before koda pins it)

A new public entry (working name `@nathapp/nax-agent/mcp-oauth`), kept out of `./mcp-config` so the light config
entry stays SDK-free. It carries, moved from `packages/nax/src/mcp` with nax keeping thin wrappers so nax's own tests
and behaviour do not change:

1. `safeOAuthFetch` (the guard) as is.
2. The store-backed provider, with the store as an **async interface** the host supplies (get entry, patch entry,
   delete entry; entry shape = today's `McpOAuthEntry`). nax's file store becomes one implementation of it.
3. A **web sign-in** mode beside `connect` and `login`: a two-request flow for a host whose browser redirect lands on
   its own server. `begin` registers the client if needed and returns the authorization URL plus the state the host
   must keep until the callback (PKCE verifier, redirect URI, client information); `finish` takes that state and the
   callback's code and writes tokens through the store. nax's loopback `login` stays as it is (it may be rebuilt on
   `begin`/`finish`; builder's call).
4. A **refresh** call usable outside a connection: given the store entry, refresh the tokens (or report "sign-in
   required"), writing the rotated tokens through the store. This is what koda's API calls; nax's `connect` mode
   uses the same code.
5. Client-credentials minting pinned to the configured issuer (today's `machineAuth`), as a function that returns an
   access token and its expiry.
6. `McpAuthRequiredError` and `mcpScopeDemand` (or their host-neutral equivalents), so a host can word the refusal.

Every request in 3-5 goes through `safeOAuthFetch` over a host-injected `fetch` (koda passes its address-guarded
fetch). The README and API snapshot are updated; CHANGELOG under [Unreleased]. Release version = owner's call.

### 6.2 koda data

- `ProjectMcpServer` gains `authKind` (`static` | `oauth`, default `static`) and the OAuth settings: `oauthGrant`
  (`authorization_code` | `client_credentials`), `oauthClientId?`, `oauthScope?`, `oauthIssuer?`
  (client_credentials only). Validation as nax: `client_credentials` requires client id and issuer.
  OAuth and a static `tokenHeader` are mutually exclusive, as nax refuses OAuth beside a static `Authorization` header.
- Vault key `mcp-<id>` means: the static token (`authKind=static`), the client secret (`client_credentials`), and
  nothing for `authorization_code` (a vault row under that name is ignored; the session is the only source).
- A new table holding one server's sign-in (`ProjectMcpOAuthSession`, 1:1 with `ProjectMcpServer`, cascade delete):
  the store entry (issuer, client information, redirect URI, tokens) **encrypted** with the vault's key and helper;
  `accessTokenFingerprint`, `accessTokenExpiresAt`, `status` (`connected` | `sign_in_required`), `connectedById`,
  `connectedAt`, `lastRefreshAt`, `lastError` (an OAuth error **code** only, never prose).
- Pending sign-ins: a short-lived row (or the same table's pending columns) holding the `begin` state keyed by a
  random `state` value, bound to the server, the project and the person who started it, expiring in 10 minutes,
  single use.
- Changing url, transport, `authKind` or any OAuth setting stamps `endpointChangedAt` (as url/headers do today) and
  marks the session `sign_in_required` (a server that moved is a server to sign in to again, as nax's store does).
  Connecting or reconnecting does **not** stamp it, even as a different account (Claude's call: tools are pinned by
  schema in the lock, so a tool the new account adds or changes lands as pending and waits for approval anyway).

### 6.3 koda API

- **Settings.** Create/update a project server accepts the OAuth settings (same `project.update` gate as today).
  The server read model carries `authKind`, the OAuth settings and the sign-in status (`connected` with who/when,
  `sign_in_required`, `not_connected`); never a token.
- **Connect** (`authorization_code` only), `project.update`: `POST .../mcp-servers/:id/oauth/connect` calls nax-agent
  `begin` with redirect URI `<WEB_PUBLIC_URL>/api/mcp-oauth/callback` and answers the authorization URL; the web app
  navigates to it. Connect is refused with a clear message when the vault is off (sessions are encrypted with the
  vault key) or `WEB_PUBLIC_URL` is unset (it is only required today when SMTP is set). `begin` runs discovery
  (Q1 = a) and registration through the guarded fetch.
- **Callback** `GET /api/mcp-oauth/callback?code&state`, reached through the web app's `/api/**` proxy so the person's
  session cookie identifies them (Claude's call; builder confirms the proxy forwards it as for other routes): looks
  up the pending row by `state` (single use, unexpired), requires the signed-in person to be the one who started it, calls `finish`, stores the session, records an audit
  entry `project.mcp_oauth.connected` (server id, account label if the token response names one; no token), and
  redirects to the project's MCP settings with a success or error flag (error = OAuth code only). An `error=` answer
  from the authorization server ends the pending row the same way.
- **Disconnect**, `project.update`: deletes the session, audit `project.mcp_oauth.disconnected`.
- **Key grant (sync).** For provider `mcp-<id>` of an OAuth server, `grantProviderKeys` answers the current access
  token instead of a vault key. **No network call inside the job-lock transaction** (Claude's call): a pre-pass
  before `txManager.run` finds the OAuth requests whose stored token expires within 2 minutes or was refused
  (below), and refreshes/mints each under its own short lock on the session row (refresh tokens rotate; two syncs
  must not both spend one; a second waiter re-reads the rotated token). The grant inside the transaction only reads
  the stored token. A slow authorization server is bounded by a per-refresh deadline so it cannot stall the sync.
  - `authorization_code`: refresh through nax-agent. Refresh refused -> session `sign_in_required`, grant error
    reason `sign_in_required`.
  - `client_credentials`: mint with the vault secret (provider `mcp-<id>`), cache the access token on the session
    row (encrypted) until near expiry. Missing secret -> `none`, as today.
  - Grant `expiresAt` = min(now + 10 min lease, token expiry - 60 s); `fingerprint` = the access token's.
- **Protocol** (`packages/fleet-protocol`): `ProviderKeyRequest.refusedFingerprint?` (the runner got a 401 with the
  token of that fingerprint: refresh unless the stored token already differs); `ProviderKeyErrorReason` gains
  `sign_in_required`; `ThreadMcpServerAssign` gains `auth: 'static' | 'oauth'`; a runner capability
  `threadMcpOAuth`. For a runner without it the API leaves OAuth servers out of ASSIGN (as US-003 did for SSE;
  silent omission, runners update in lockstep).
- **Outbound address guard.** Every request the API makes for OAuth (the discovery probe to the MCP endpoint, the
  metadata documents, registration, token and refresh calls) goes through a fetch with the runner's rule: public https only,
  instance private-host allowlist, resolved address checked per connection, no redirects followed blindly.

### 6.4 koda runner

- For a project server with `auth: 'oauth'`, `projectServerConfig` sets no header and passes an `McpAuthHook`:
  `token()` reads `mcp-<id>` through the job's provider keys (cached until the grant's `expiresAt`);
  `onUnauthorized()` re-requests the key with `refusedFingerprint` set and waits for the answer (bounded by the
  connect deadline). A `sign_in_required` answer rejects, so the pool drops the server with the reason
  "sign-in required: connect it in the project settings (MCP servers)". No token text in any reason.
- **Key cache and broker** (Claude's call): `sign_in_required` travels as its own answer kind through
  `ProviderKeyAnswer`, the broker and `ThreadProviderKeys`, so a lapsed sign-in is never reported as a vault
  revocation. The cache gains a way to drop a grant the server refused (by fingerprint) and to queue a request that
  carries `refusedFingerprint`; the sync batch builder copies the new field.
- A lapse during a session (refresh refused at the 401 retry) shows as that tool call's error, worded as sign-in
  required, and in the MCP status at the next session open (Claude's call: no mid-session status rewrite).
- The status line marks the server's auth kind so the web status can say "needs sign-in" distinctly.
- Builder to confirm: whether a key request wakes an immediate sync or waits for the next one, and whether that wait
  fits inside `MCP_OPEN_DEADLINE_MS` (20 s).

### 6.5 koda web

- MCP server form: an Authentication choice (Static token / OAuth), and under OAuth: grant, client id, scope, issuer
  (client_credentials). For client_credentials the form points at the vault key `mcp-<id>` for the client secret, as
  it does for a static token today.
- Server row: status badge (Connected as ... / Needs sign-in / Not connected) with **Connect** / **Reconnect** /
  **Disconnect**. After the callback, a toast with the outcome.
- Thread MCP status: "needs sign-in" for a server dropped for that reason, linking to the project's MCP settings for
  people who may edit it.

## 7. Order

1. nax PR (6.1); nax's own test suite unchanged is the compatibility gate; new tests for `begin`/`finish`, refresh,
   the async store and client-credentials minting in nax-agent.
2. nax release (owner).
3. koda: runner pins the release; the API adds `@nathapp/nax-agent` as a dependency (Claude's call: the API imports
   only the OAuth entry). koda side as a nax spec, as for the earlier thread features.
4. koda v0.5.7 batch release and koda-test live check (owner), with a real OAuth MCP server.

## 8. Left to the builder

Table and column names; whether pending sign-ins get their own table; the exact nax-agent entry name and function
signatures; whether nax's loopback login is rebuilt on `begin`/`finish`; story split.
