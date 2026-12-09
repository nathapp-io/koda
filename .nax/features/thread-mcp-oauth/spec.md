# SPEC: Thread MCP OAuth — OAuth sign-in for project MCP servers

## Summary

A project MCP server can sign in with OAuth, as nax's own `url` servers have since nax 0.96.2:

- **Settings.** A project server chooses its authentication: the static vault token it has today, or OAuth. OAuth is either `authorization_code` (a person signs in) or `client_credentials` (a service account whose secret is the vault key `mcp-<serverId>`).
- **Connect.** For `authorization_code`, a project admin presses **Connect**. The browser goes to the authorization server and comes back to koda, and the server is connected. One sign-in serves every thread of the project. **Disconnect** drops it.
- **Tokens stay in the API.** The API keeps the sign-in encrypted with the vault key, refreshes it, and mints `client_credentials` tokens. The runner only ever receives a short-lived access token, through the provider-key sync it already uses for `mcp-<serverId>`.
- **Threads.** A native thread connects to an OAuth server with that access token. When the server refuses it (401), the runner asks for a fresh one once. When the sign-in is gone, the thread's MCP status says the server needs sign-in and links to the project's MCP settings, and the thread opens without that server.

## Motivation

This closes gap G18 on the koda side, part 3: OAuth for project MCP servers. Parts 1 and 2 shipped in #592. koda v0.5.7 is held until this lands.

Today a project MCP server can only send a static vault token in a header, so a server that wants OAuth cannot be used from a koda native thread. nax 0.96.4 (#3157) publishes everything koda needs in `@nathapp/nax-agent/mcp`:
- the secret-stripping fetch guard;
- web sign-in begin and finish;
- refresh outside a connection;
- issuer-pinned client-credentials minting;
- the connection's `McpAuthHook`.

koda builds on them and keeps no copy of nax's OAuth rules.

Design doc: `docs/superpowers/specs/2026-12-08-thread-mcp-oauth-design.md` (approved 2026-12-08, commit `70a884981` after the rebase onto main).

## Design

### Owner decisions

- **One sign-in per project server**, plus `client_credentials` for service accounts. No per-person sign-in (2026-12-08).
- **Approach A:** the API owns sign-in, refresh and minting with nax-agent's public functions. The runner holds only a short-lived access token (2026-12-08).
- **The API may run OAuth discovery** against the MCP endpoint at Connect, through the address guard. The API still never opens an MCP session or calls a tool (2026-12-08).
- **A new project key `project.mcp.connect`, not approvable,** authorizes Connect, the callback and Disconnect.
  - A backfill migration grants it to every stored role whose permissions list `project.update`.
  - Saving OAuth settings stays on the approval-gated create and PATCH routes under `project.update` (2026-12-09).
- **One feature, one PR** (2026-12-09).

### Before the run (manual commit, not a story)

One commit on the feature branch, made before `nax run`:
- `apps/runner/package.json` pins `@nathapp/nax-agent`, `@nathapp/nax-agent-acp` and `@nathapp/nax-ai` to `0.96.5`.
- `apps/api/package.json` gains `@nathapp/nax-agent` `0.96.5`. The API imports only `@nathapp/nax-agent/mcp`. 0.96.5 (nax #3159) publishes a `default` condition and `typesVersions`, so the CommonJS API (`moduleResolution: "node"`) can `require` it and `tsc` sees its types; 0.96.4 could not be loaded from the API.
- `bun install` refreshes `bun.lock`.
- The runner pin note in `.nax/mono/apps/runner/context.md` says `0.96.5`, and `nax generate` regenerates the agent files.

Every story runs against these installed packages.

### Calls made while writing this spec

- **Flat settings columns.** `ProjectMcpServer` gains `authKind`, `oauthGrant`, `oauthClientId`, `oauthScope`, `oauthIssuer`. The DTOs carry the same flat fields, so PATCH keeps its per-field semantics.
- **Two new tables.**
  - `ProjectMcpOAuthSession` (one per server, cascade delete) holds the sign-in.
  - `ProjectMcpOAuthPending` holds a begun sign-in until its callback.
  - Both carry secrets sealed with the vault's key.
- **One authoritative access-token column.** `ProjectMcpOAuthSession.encryptedAccessToken` holds the current access token for both grants.
  - The callback, a refresh and a mint all write it, together with `accessTokenFingerprint` and `accessTokenExpiresAt`.
  - `currentGrant` reads only it.
  - `encryptedEntry` (the whole `McpOAuthEntry`, `authorization_code` only) exists for the next refresh.
- **Sealing.** `ProviderCredentialsService` gains `sealSecret(plaintext): { encryptedKey, fingerprint }`, `openSecret(encryptedKey): string | null` and `fingerprint(plaintext): string` over its existing `LocalSecretStore` and `fingerprintOf`. `ProjectMcpModule` imports `ProviderCredentialsModule`.
- **Audit coverage.** Every counted write from a request or a sync must record an audit entry or run under `bookkeeping(reason)` (`apps/api/src/action-context/audit-coverage.ts`). Unaudited writes throw `UnauditedWriteError` in dev and test.
  - Two new `BOOKKEEPING_REASONS` (`audit-coverage.reasons.ts`):
    - `project.mcp-oauth-pending`: "A begun MCP OAuth sign-in's pending row: created at Connect, purged when expired or over the per-server cap, and removed single-use at the callback or at a Disconnect of a server with no session."
    - `runner.mcp-oauth-token`: "A project MCP server's OAuth session tokens refreshed or minted for a runner's key request, the attempt time, and the session marked sign-in required when the refresh or mint is refused."
  - The audited writes stay audited: callback success and Disconnect with a session (key `project.mcp.connect`), and the PATCH endpoint reset (inside the existing `project.update` entry).
- **The API's OAuth fetch is koda's own copy of the runner's MCP address rule** (`apps/runner/src/thread/mcp/mcp-fetch.ts` and `blocked-address.ts`). The two apps share no runtime package.
  - It reuses the API's `matchesMcpHost`.
  - It carries a copy of the runner's `isBlockedAddress` table as `apps/api/src/projects/mcp/oauth/mcp-blocked-address.ts`. That table includes `192.0.0.0/24`, `198.18.0.0/15`, `fec0::/10`, `64:ff9b:1::/48`, Teredo, and NAT64, 6to4 and IPv4-compatible IPv6 classified as their embedded IPv4.
  - The API's webhook `classifyAddress` is not used for it and is not changed: it lacks those ranges.
- **Audit entries use the route's permission key**, as every project MCP write does today: `key: 'project.mcp.connect'`, `resourceType: 'project_mcp_server'`, summary `connected oauth for mcp server <id>` / `disconnected oauth for mcp server <id>`.
- **The callback redirects** with a relative `Location`.
  - A query flag `mcpOAuth` (`connected` | `failed`) carries the outcome, plus `mcpOAuthError` from a fixed set on failure.
  - No authorization-server text ever reaches the URL.
  - The callback controller answers with `reply.redirect` instead of `JsonResponse.Ok`; the exception is documented inline, as `.nax/rules/api-controllers.md` allows.
  - The `wrong_user` and `not_found` redirects name the project slug and server id. The caller already holds that sign-in's `state`, which only the starting user's browser received.
- **A refresh that runs out of time is not a lapse.** nax-agent's `refreshMcpOAuthSession` answers `McpAuthRequiredError` for every failure. koda checks its own deadline signal: when that fired, the session is left as it was and this sync answers `none`. Any other failure marks the session `sign_in_required`.
- **Margin gap, accepted.** A token with less than `MCP_OAUTH_REFRESH_MARGIN_MS` left whose refresh timed out is answered `none`, although it may still work for up to about 60 s more. Handing out a token the runner would immediately renew buys nothing.
- **Attempt throttle.** `ProjectMcpOAuthSession.lastAttemptAt` records every refresh or mint attempt. Two cases wait until `lastAttemptAt` is at least `MCP_OAUTH_ATTEMPT_MIN_INTERVAL_MS` old, and until then `ensureFresh` does nothing:
  - a forced refresh or re-mint (a `refusedFingerprint` that matches a token which is not yet within the refresh margin);
  - a mint retry on a `client_credentials` session in `sign_in_required`.

  So a runner repeating a fingerprint, or a wrong client secret, costs the authorization server at most one request per interval per server.
- **The refresh lock.** A refresh or mint runs inside `lockSession`:
  - a `PrismaService.withTransaction(cb, { timeout: MCP_OAUTH_LOCK_TIMEOUT_MS })` (the sanctioned manual-transaction form, `.nax/rules/api-data.md`) holding `FOR UPDATE` on the session row;
  - for a `client_credentials` server with no session row yet, the row is created first (`upsertSession` with `status: 'sign_in_required'`, no token), so there is a row to lock;
  - a second caller waits on the lock, then re-reads and reuses a token the first one stored.
- **The sync pre-pass checks the job first.** Before calling `ensureFresh` for a request, the pre-pass reads the job without a lock and applies the same checks the transaction does:
  - the job exists;
  - `fence.holds(job, runnerId, leaseEpoch)`;
  - `providerRefusalOf(job, enabled)` is null.

  A request failing any of them gets no pre-pass work; the transaction then answers it as today.
- **The pre-pass is bounded.**
  - It runs `ensureFresh` for the distinct (project, server, refusedFingerprint) entries concurrently.
  - It waits for all of them or `MCP_OAUTH_PREPASS_BUDGET_MS`, whichever comes first.
  - An entry still running at the budget keeps running, under its own lock and deadline, and this sync answers from what is stored.
  - So a hung authorization server delays a sync by at most the budget, well under the runner's 35 s sync timeout.
- **The transaction asks `currentGrant` only for a job with a credential scope.** A THREAD job whose turn is gone (`credentialScopeOf` answers null) answers `none` before `currentGrant`, as it does for vault keys today.
- **Telling OAuth servers apart.** `currentGrant` answers `{ kind: 'not_oauth' }` for a server id the project does not hold, or for a static server, and `ensureFresh` does nothing for those. The sync's transaction asks `currentGrant` for every `mcp-<id>` request, and answers a `not_oauth` request from the vault exactly as today.
- **Placement warnings carry a reason.**
  - `withThreadMcp`'s sink becomes `warn(serverId, reason: 'sse' | 'oauth')`.
  - A server needing both capabilities on a runner lacking both is warned once, with `sse` (checked first).
  - Placement logs `job <jobId> omitted SSE MCP server <serverId>: runner lacks threadMcpComposer` for `sse` (today's text), and `job <jobId> omitted OAuth MCP server <serverId>: runner lacks threadMcpOAuth` for `oauth`.
- **The runner's status flag.** The `mcp_status` server entry gains `signInRequired?: true`, set from the nax-agent pool's `authRequired` flag. The web reads the flag, not the reason text. The design's auth-kind marker on the status line is not added: the flag is all the web needs.
- **The runner's OAuth key path is separate from the static key path.**
  - The broker gains `providerOAuthKey(job, providerId, { refused })`, answering a key, `sign_in_required`, or `unavailable`.
  - The static `tokens(serverId)` lookup and the provider-key socket are unchanged.
  - A `sign_in_required` denial reaching the socket path (`providerKeyReply`) is answered `none`, so `ProviderReply` gains no reason.
- **The OAuth key wait is bounded** by `tuning.providerOAuthKeyWaitMs` (15 s, `apps/runner/src/daemon/tuning.ts`, where timing constants live), not the broker's general 55 s. The key request wakes an immediate sync (`providerKeys.onNeed` → `loop.wake()`).
- **A refused request supersedes a queued one.** `want(..., { refusedFingerprint })` drops the cached grant with that fingerprint at once, so `state()` no longer serves it. On an entry whose request is already queued, it sets `refusedFingerprint` on that queued request, and the waiters share its answer.
- **No `credential.issued` row for an OAuth access token.** That activity records vault keys; `lastRefreshAt` records OAuth activity.
- **A stored secret that cannot be opened is a lost sign-in, never a crash.**
  - `openSecret` answers `null` when the ciphertext does not decrypt (for example after a vault key change).
  - `currentGrant` answers `sign_in_required` for a session whose access token cannot be opened.
  - `ensureFresh` catches every rejection; an unopenable entry or access token marks the session `sign_in_required` with `lastError: 'unreadable'`.
  - The callback answers its `refused` redirect when sealing fails.
- **Settings are re-read inside the lock.**
  - A refresh or mint reads the server row after `lockSession` takes the session, and writes nothing when that row's `endpointChangedAt` differs from the value read before the lock.
  - The callback writes no session when the server's `endpointChangedAt` is later than the pending row's `createdAt`, and answers `refused`.
- **The authorization URL must be `https:`.** Connect refuses any other `authorizationUrl` protocol from `beginMcpOAuthSignIn` with 502 `projects.mcpOAuthBeginFailed` and stores no pending row. The web navigates only to an `https:` or `http:` URL.
- **Token lifetime.**
  - A grant needs `expiry > now + MCP_OAUTH_REFRESH_MARGIN_MS` (120 s).
  - It then carries `expiresAt = expiry - MCP_OAUTH_GRANT_MARGIN_MS`, more than 60 s ahead, which clears the runner's 60 s `providerKeyRefreshMarginMs`.
  - So `MCP_OAUTH_REFRESH_MARGIN_MS >= MCP_OAUTH_GRANT_MARGIN_MS + runner margin` holds.
  - A server whose access tokens live 180 s or less is not supported (Out of Scope).

### Limits and constants

| Constant | Value | Where |
|:--|:--|:--|
| `MCP_OAUTH_PENDING_TTL_MS` | `600_000` (10 min) | `apps/api/src/projects/mcp/oauth/mcp-oauth.constants.ts` |
| `MCP_OAUTH_PENDING_PER_SERVER_MAX` | `5`: `createPending` removes that server's oldest rows beyond it | same |
| `MCP_OAUTH_REFRESH_MARGIN_MS` | `120_000` (2 min): refresh or mint when the token expires within it | same |
| `MCP_OAUTH_GRANT_MARGIN_MS` | `60_000`: a grant's `expiresAt` is at least this before the token's expiry | same |
| `MCP_OAUTH_REQUEST_DEADLINE_MS` | `10_000`: one begin, finish, refresh or mint | same |
| `MCP_OAUTH_LOCK_TIMEOUT_MS` | `15_000`: the refresh transaction's timeout | same |
| `MCP_OAUTH_ATTEMPT_MIN_INTERVAL_MS` | `30_000`: see Attempt throttle | same |
| `MCP_OAUTH_PREPASS_BUDGET_MS` | `12_000`: the sync pre-pass's total wait | same |
| `MCP_OAUTH_CLIENT_NAME` | `'koda'` | same |
| `tuning.providerOAuthKeyWaitMs` | `15_000` | `apps/runner/src/daemon/tuning.ts` |
| OAuth client id | 1-256 printable ASCII (`0x21`-`0x7e`) | settings validation |
| OAuth scope | 1-512 characters, printable ASCII and space | settings validation |
| OAuth issuer | an `https` URL, at most 2048 characters | settings validation |

### Types (each name defined once)

**fleet-protocol (`packages/fleet-protocol/src`)**

- `ProviderKeyRequest.refusedFingerprint?: string`: the runner received a 401 with the token of this fingerprint (12 lowercase hex, the vault fingerprint format).
- `ProviderKeyErrorReason = 'none' | 'job_not_active' | 'vault_off' | 'sign_in_required'`.
- `ThreadMcpServerAssign.auth?: 'oauth'`: absent means the static token, exactly as before.
- `ThreadMcpStatusLine.servers[].signInRequired?: true`.
- `RunnerCapabilities.threadMcpOAuth?: true`.

**API (`apps/api/src/projects/mcp`)**

- `ProjectMcpAuthKind = 'static' | 'oauth'` and `ProjectMcpOAuthGrant = 'authorization_code' | 'client_credentials'` in `project-mcp.domain.ts` (String columns, like `transport`).
- `ProjectMcpOAuthSessionStatus = 'connected' | 'sign_in_required'`.
- `ProjectMcpOAuthStatusDto = { state: 'connected' | 'sign_in_required' | 'not_connected'; connectedByName: string | null; connectedAt: string | null; lastError: string | null }`.
- `ProjectMcpOAuthGrantOutcome = { kind: 'token'; key: string; expiresAt: Date | null; fingerprint: string } | { kind: 'sign_in_required' } | { kind: 'none' } | { kind: 'not_oauth' }`.
- `ProjectMcpOAuthCallbackError = 'expired' | 'wrong_user' | 'refused' | 'not_found'`.

**Runner (`apps/runner/src`)**

- `ProviderOAuthKeyAnswer = { kind: 'key'; key: string; fingerprint: string } | { kind: 'sign_in_required' } | { kind: 'unavailable' }`.
- `CachedProviderKey.fingerprint: string`, from the grant.
- Cache denial reason `'none' | 'revoked' | 'sign_in_required'`.

### Integration

Read-only symbols, verified on koda `feat/thread-mcp-oauth` (`70a884981`, main `67a48a0be`) and nax `v0.96.5` (`b1a2d4209`; the OAuth API is unchanged since `v0.96.4`).

**nax-agent `@nathapp/nax-agent/mcp` (0.96.5)**

- `beginMcpOAuthSignIn(input: McpOAuthBeginInput): Promise<McpOAuthBegun>`.
  - Input: `{ serverUrl, oauth?: McpOAuthConfig, redirectUri, clientName, fetch, signal?, entry? }`.
  - Answer: `{ authorizationUrl: URL, pending: McpOAuthPendingSignIn }`. `pending` is secret-grade (it holds the PKCE verifier).
  - Failures throw `McpOAuthSignInError` with `reason: 'begin_failed'`.
- `finishMcpOAuthSignIn(input: McpOAuthFinishInput): Promise<McpOAuthEntry>`.
  - Input: `{ pending, oauth?, clientName, callback: { code?, state?, iss?, error? }, fetch, signal?, now? }`.
  - It checks state before any request (`state_mismatch`), then a callback `error` or a missing code (`exchange_refused`).
- `refreshMcpOAuthSession(input: McpOAuthRefreshInput): Promise<McpOAuthEntry>`.
  - Input: `{ serverUrl, oauth?, entry, clientName, signInHint?, fetch, signal?, now? }`.
  - It answers a new entry and never mutates its input.
  - Every failure is `McpAuthRequiredError` (`needs sign-in...`), including a missing refresh token or an entry for another url.
- `mintMcpClientCredentialsToken(input)`.
  - Input: `{ clientId, clientSecret, issuer, scope?, serverUrl, fetch, signal?, now? }`.
  - Answer: `{ accessToken, expiresAt?: Date }`.
  - A refusal is `McpAuthRequiredError('needs sign-in: client credentials were refused')`.
- `McpOAuthEntry = { url, issuer?, clientInformation?, redirectUri?, tokens?: Record<string, unknown>, savedAt }`. `tokens.access_token`, `tokens.refresh_token` and `tokens.expires_in` (seconds from `savedAt`) are the SDK's fields.
- `McpOAuthConfig = { grant, clientId?, clientSecretEnv?, issuer?, scope?, callbackPort? }`. koda passes only `grant`, `clientId` and `scope`.
- `McpAuthHook = { token(): Promise<string | undefined>; onUnauthorized?(ctx: McpUnauthorizedContext): Promise<void> }`.
  - `token()` is read before every request and sent as `Authorization: Bearer`.
  - `onUnauthorized` runs on a 401 and the request is retried once.
  - A rejection aborts the connect.
- `createMcpPool({ ..., auth?: (serverId, server) => McpAuthHook | undefined })`. A connect that fails with `McpAuthRequiredError` anywhere in its cause chain produces a `connect-failed` event with `authRequired: true`.
- `McpAuthRequiredError` (code `MCP_AUTH_REQUIRED`) and `McpOAuthSignInError` are exported classes.

**koda API (read only)**

- `ProviderCredentialsService` (`apps/api/src/fleet/provider-credentials/provider-credentials.service.ts`):
  - `isEnabled(): boolean`;
  - `resolve({ projectId, repoId, providerId })`: `mcp-` ids resolve REPO then PROJECT, never GLOBAL;
  - `issueKey(credential): string | null`.
- `fingerprintOf(plaintext, masterKey): string` (12 hex, `secret-store.ts:35`) and `LocalSecretStore.seal / open`.
- `bookkeeping(reason, fn)` (`action-context/audit-coverage.ts:228`) and `BOOKKEEPING_REASONS` (`action-context/audit-coverage.reasons.ts`).
- `matchesMcpHost(url, entries)` (`projects/mcp/mcp-host-rule.ts:120`) and `InstanceSecurityService.mcpPrivateHosts()`.
- The runner's `isBlockedAddress(ip)` (`apps/runner/src/thread/mcp/blocked-address.ts:115`), the table US-006 copies.
- `AuditRecorder.audited(fn, entriesOf)` (`audit/audit-recorder.service.ts:39`).
- `PermissionService.can(principal, key, { projectId })`.
- `PENDING_SURFACE_KEYS` (`permissions/catalog.ts:69`): catalog keys no route declares yet.
- `WEB_PUBLIC_URL`, read as `IEmailConfig.webPublicUrl` through `@Inject(EMAIL_CFG)` (`config/email.config.ts:4-9`): `string | null`, trailing slash stripped.
- The web proxy and cookie auth:
  - The web app proxies `/api/**` to the API with the browser's `Cookie` header (`apps/web/server/api/[...].ts`).
  - The API reads `koda_token` from the cookie (`auth/auth.module.ts:19`).
  - The access cookie is `sameSite: 'lax'`, so the top-level GET that returns from the authorization server is authenticated.

**Mutated symbols.** The baseline exists only to locate the code. It is never the interface to implement.

- `SyncService.grantProviderKeys(runnerId, requests, now, enabled)` (`fleet/sync/sync.service.ts:221`).
  - Baseline: one `txManager.run` that resolves a vault credential for every request.
  - Target:
    - Before that transaction, a pre-pass calls `ProjectMcpOAuthTokens.ensureFresh` for each `mcp-<id>` request that passes the job checks (see Calls).
    - Inside the transaction each `mcp-<id>` request first asks `currentGrant`. A `not_oauth` answer falls through to today's vault path; any other answer is mapped as in Sync grant.
  - `SyncService` gains a `ProjectMcpOAuthTokens` constructor dependency, appended as its last parameter.
- `ProjectMcpService.update` (`projects/mcp/project-mcp.service.ts:118`).
  - Baseline: `endpointChanged` covers url, headers, tokenHeader, tokenScheme, transport.
  - Target:
    - It also covers `authKind` and the four `oauth*` fields.
    - An endpoint change also calls `resetSession` and `deletePendingForServer` in the same transaction.
- `ProjectMcpServerDto` (`projects/mcp/dto/project-mcp-server.dto.ts:199`). Target: it gains `authKind`, `oauthGrant`, `oauthClientId`, `oauthScope`, `oauthIssuer` (US-004) and `oauthStatus: ProjectMcpOAuthStatusDto | null` (US-005; null for a static server).
- `findProjectMcp` (`fleet/jobs/prisma-fleet-job.repository.ts:123`). Target: an OAuth server's assign entry carries `auth: 'oauth'` and `tokenHeader: null`; a static server's entry is unchanged.
- `withThreadMcp(thread, projectMcp, capabilities, warn)` (`fleet/jobs/thread-mcp-assign.ts:30`).
  - Baseline: `warn: (serverId: string) => void`, default capabilities `{ threadMcpComposer: true }`.
  - Target:
    - `warn: (serverId: string, reason: 'sse' | 'oauth') => void`.
    - Default capabilities `{ threadMcpComposer: true, threadMcpOAuth: true }`.
    - It drops an `auth: 'oauth'` server when `capabilities.threadMcpOAuth !== true`.
- `parseMcpServerEntry` (`fleet/threads/ingest/thread-line.ts:517`) and `McpStatusThreadServerEntry`. Target: `signInRequired: true` is kept, and any other present value drops the entry.
- `parseCapabilitiesCore` (`fleet/common/capabilities-core.ts`, destructure ~181, strict check ~215, copy ~254). Target: `threadMcpOAuth` is checked and copied like `threadMcpComposer`.
- `sync-request.parser.ts` provider request parse (~74-80). Target: an optional `refusedFingerprint` matching `^[0-9a-f]{12}$` is kept, and any other present value refuses the request with today's 400.
- The `mcp_status` server entry OpenAPI DTO in `fleet/threads/dto/thread.dto.ts`. Target: it gains an optional `signInRequired` (`true` only).

**koda runner (mutated)**

- `cleanServer` (`supervisor/assign-mcp.ts:22`). Target: it keeps `auth: 'oauth'`, and drops an entry whose `auth` is any other present value or whose `auth` is `'oauth'` with a non-null `tokenHeader`.
- `projectServerConfig(server, tokens)` (`thread/mcp/session-mcp.ts:162`). Target: for `auth: 'oauth'` it reads no vault token, sets no token header, and never answers `undefined` for a missing key.
- `buildThreadMcp` pool creation (`session-mcp.ts:627-636`). Target: it passes `auth: (serverId) => <the OAuth hook of that project server, else undefined>`.
- `serverStatus` (`session-mcp.ts:252`). Target: a `connect-failed` event with `authRequired: true` adds `signInRequired: true` to the dropped entry.
- `ThreadMcpInput` (`session-mcp.ts:85`). Target: it gains `oauthTokens?(serverId, opts: { refused: boolean }): Promise<ProviderOAuthKeyAnswer>`.
- `ThreadProviderKeys` (`thread/session-factory.ts:65`). Target: it gains `oauthKey?(providerId, opts: { refused: boolean }): Promise<ProviderOAuthKeyAnswer>`, wired in `ThreadJobRun.providerKeysFor` (`thread/thread-job-run.ts:917`) to the broker.
- `ProviderKeyCache` (`credentials/provider-key-cache.ts`). Target:
  - `want(jobId, leaseEpoch, providerId, opts?: { refusedFingerprint?: string })` (see Calls);
  - `apply` maps `sign_in_required` to the denial `sign_in_required` whether or not a grant was served;
  - `requests()` carries `refusedFingerprint` for a request that has one, and `buildSyncRequest` (`sync/batch.ts:77`) copies it into the sync request.
- `CredentialProvider` interface and `CredentialBroker` class (`credentials/broker.ts:47-56`). Target:
  - both gain `providerOAuthKey?(job, providerId, { refused })` (optional on the interface, like `providerKey?`);
  - `providerKeyReply` answers a `sign_in_required` denial as `none`;
  - `providerOAuthKey` answers `unavailable` once the job epoch's keys are released.
- `NaxCapabilityProbe.probe()` (`capabilities/nax-probe.ts:~233`). Target: it reports `threadMcpOAuth: true`.

**koda web (mutated)**

- `apps/web/components/SettingsMcpCard.vue` (form state at line 29, fields at 193-211, row at 183-190). Target: it gains the Authentication choice, the OAuth fields, the status badge and the Connect / Reconnect / Disconnect buttons.
- `apps/web/components/fleet/threads/ThreadMcpStatus.vue` (server rows at 14-22). Target: it gains an optional `slug` prop, and a `signInRequired` server shows the needs-sign-in note and a settings link.
- `apps/web/lib/thread-types.ts` (server status at 65-70). Target: it gains `signInRequired?: true`.

### API behaviour

**Settings validation** (`ProjectMcpService.assertConfiguration`; a refusal is `ValidationAppException` `projects.mcpConfigurationInvalid` naming the field):

- `authKind` must be `static` or `oauth` (`common.validation.isIn`, as `transport`).
- With `authKind: 'oauth'`:
  - `oauthGrant` must be `authorization_code` or `client_credentials`;
  - `tokenHeader` must be null;
  - no `headers` entry may be named `authorization` (any case);
  - `client_credentials` needs both `oauthClientId` and `oauthIssuer`;
  - `oauthIssuer` with `authorization_code` is refused;
  - each set value must fit its row in Limits.
- A create whose `authKind` is `static` (or absent) stores the `oauth*` fields as null.
- An update writes the `oauth*` fields as null only when it sets `authKind: 'static'`, or carries an `oauth*` field while the effective `authKind` is `static`. An unrelated PATCH of a static server writes no `oauth*` key.

**Connect** `POST /projects/:slug/mcp-servers/:serverId/oauth/connect`:

- Guards: `@Requires('project.mcp.connect')` with `ProjectMembershipGuard, RequiresGuard`; not `@ApprovalGated()`.
- Refusals, in order:
  1. a server the project does not hold: 404 `projects.mcpServerNotFound`;
  2. not `oauth` + `authorization_code`: 400 `projects.mcpOAuthNotInteractive`;
  3. vault off: 503 `fleet.providerCredentials.vaultOff`;
  4. `WEB_PUBLIC_URL` unset: 503 `projects.mcpOAuthWebUrlMissing`.
- Then `beginMcpOAuthSignIn` runs with:
  - `serverUrl` = the server url;
  - `oauth` = `{ grant, clientId?, scope? }`;
  - `redirectUri` = `<webPublicUrl>/api/mcp-oauth/callback`;
  - `clientName: MCP_OAUTH_CLIENT_NAME`;
  - `fetch` = `createMcpOAuthFetch(privateHosts)`;
  - a `MCP_OAUTH_REQUEST_DEADLINE_MS` signal;
  - `entry` = the server's opened session entry, when one is stored.
- A begin failure, or an `authorizationUrl` whose protocol is not `https:`, answers 502 `projects.mcpOAuthBeginFailed`, logs one `warn` and stores no pending row.
- Success, under bookkeeping `project.mcp-oauth-pending`:
  - `createPending` stores one row: `state`, the server row, the project, the starting user, the sealed `pending`, `expiresAt = now + MCP_OAUTH_PENDING_TTL_MS`;
  - it first deletes that server's expired rows, and the oldest rows beyond `MCP_OAUTH_PENDING_PER_SERVER_MAX - 1`;
  - the route answers `JsonResponse.Ok({ authorizationUrl })`.

**Callback** `GET /mcp-oauth/callback?code&state&iss&error` (browser path `/api/mcp-oauth/callback`):

- Guards: `@Requires('project.mcp.connect', { enforcedBy: 'service' })` and `RequiresGuard`. The route answers 302 in every case below.
- `takePending(state)` removes and returns the row in one statement (`DELETE ... RETURNING`), so a state is redeemed at most once even under concurrency.
- Outcomes, in order (1-4 run under bookkeeping `project.mcp-oauth-pending`):
  1. no `state`, no row, or an expired row: `Location: /?mcpOAuth=failed&mcpOAuthError=expired`;
  2. the signed-in user is not the starting user: `/<slug>/settings?tab=project&mcpOAuth=failed&mcpOAuthError=wrong_user&mcpServer=<serverId>`;
  3. the user no longer holds `project.mcp.connect` in the project: same with `mcpOAuthError=not_found`;
  4. `finishMcpOAuthSignIn` throws (including an `error=` callback), sealing fails, or the server's `endpointChangedAt` is later than the pending row's `createdAt`: same with `mcpOAuthError=refused`;
  5. success, in one audited transaction:
     - the session is upserted: sealed entry, sealed access token, its fingerprint and expiry (`savedAt + expires_in`, else null), `status: 'connected'`, `lastError: null`, `connectedById`, `connectedAt`;
     - the audit entry is written;
     - `Location: /<slug>/settings?tab=project&mcpOAuth=connected&mcpServer=<serverId>`.

**Disconnect** `DELETE /projects/:slug/mcp-servers/:serverId/oauth`:

- Guards: `@Requires('project.mcp.connect')`; not approval-gated. A project that does not hold the server answers 404 `projects.mcpServerNotFound`.
- With a session: it deletes the session and the server's pending rows, writes the audit entry, and answers 204.
- With no session: it deletes the server's pending rows under bookkeeping `project.mcp-oauth-pending`, writes no audit entry, and answers 204.

**Tokens** (`ProjectMcpOAuthTokens`; every write here runs under bookkeeping `runner.mcp-oauth-token`):

- `ensureFresh(projectId, serverId, refusedFingerprint?, now?)` brings the stored token up to date and never throws.
  - Not an OAuth server, or not held by the project: nothing.
  - **Reuse.** A stored token whose fingerprint differs from `refusedFingerprint` and whose expiry is absent or later than `now + MCP_OAUTH_REFRESH_MARGIN_MS` is reused: nothing to do.
  - **Throttle.** A forced attempt (a `refusedFingerprint` equal to a token that the reuse rule would otherwise keep) waits for the attempt interval (Calls).
  - `authorization_code`:
    - no session, or `sign_in_required` → nothing;
    - otherwise refresh under `lockSession`, re-checking after the lock;
    - success writes the new entry, the access token, its fingerprint and expiry, `status: 'connected'`, `lastError: null`, `lastRefreshAt`.
  - `client_credentials`:
    - the secret is the issued vault key `mcp-<serverId>` (no key → nothing);
    - a `sign_in_required` session retries only after the attempt interval;
    - otherwise mint under `lockSession`;
    - success writes the access token, its fingerprint and expiry, `status: 'connected'`, `lastError: null`, `lastRefreshAt`.
  - Every attempt writes `lastAttemptAt`.
  - The server row is re-read after `lockSession`; a changed `endpointChangedAt` means nothing is written.
  - Any rejection is caught; an unopenable entry or secret marks the session `sign_in_required`, `lastError: 'unreadable'`.
- `currentGrant(projectId, serverId, now): Promise<ProjectMcpOAuthGrantOutcome>` reads only:
  1. not held by the project, or a static server → `not_oauth`;
  2. `authorization_code` with no session, any session with `status: 'sign_in_required'`, or an access token that cannot be opened → `sign_in_required`;
  3. `client_credentials` with no session → `none`;
  4. no access token, or its expiry not later than `now + MCP_OAUTH_REFRESH_MARGIN_MS` → `none`;
  5. otherwise `token`, with the opened `encryptedAccessToken`.

**Sync grant** for an `mcp-<id>` request whose `currentGrant` is not `not_oauth`:

- `token` → `ProviderKeyGrant`:
  - `key` = the access token;
  - `expiresAt` = min(`now + PROVIDER_KEY_LEASE_MS`, token expiry − `MCP_OAUTH_GRANT_MARGIN_MS`);
  - `fingerprint` = the access token's fingerprint;
  - `account` = `koda:oauth:<serverId>`.
- `sign_in_required` → `ProviderKeyError` reason `sign_in_required`.
- `none` → reason `none`.

### Runner behaviour

- `cleanServer` keeps `auth: 'oauth'`.
- `buildThreadMcp` builds one hook per OAuth project server:
  - `token()` calls `oauthTokens(serverId, { refused: false })` and answers the key.
  - On `sign_in_required`, `token()` rejects with `McpAuthRequiredError('sign-in required: connect it in the project settings (MCP servers)')`.
  - On `unavailable`, `token()` rejects with `Error('no access token from koda for MCP server <serverId>')`.
  - `onUnauthorized()` calls `oauthTokens(serverId, { refused: true })`. A key is stored for the retry's `token()`; `sign_in_required` and `unavailable` reject exactly as `token()` does.
- `providerOAuthKey(job, providerId, { refused })`:
  - `refused: false` serves a cached grant with more than the refresh margin left, else queues a request.
  - `refused: true` queues a request with the cached grant's fingerprint as `refusedFingerprint`, which drops that grant (Calls).
  - It waits at most `tuning.providerOAuthKeyWaitMs`, and answers `unavailable` on timeout, on a `none` or `revoked` denial, when the broker is closing, or when the job epoch's keys were released.

### Web behaviour

- **Form.** An Authentication select (`static` / `oauth`). Under OAuth:
  - a grant select;
  - client id;
  - scope;
  - issuer, shown for `client_credentials` only;
  - the vault token header field is hidden, and for `client_credentials` a hint names the vault key `mcp-<serverId>` as the client secret.

  The request body:
  - a new static server: exactly today's body;
  - an OAuth server: `authKind: 'oauth'`, `oauthGrant`, `tokenHeader: null`, and each non-empty OAuth field (on PATCH an emptied field is sent as `null`);
  - a PATCH that switches an OAuth server back to static: `authKind: 'static'` and the token header field's value (`null` when empty).
- **Row.** For an OAuth server the row shows a badge from `oauthStatus.state`: Connected (by `connectedByName`), Needs sign-in, or Not connected.
  - An `authorization_code` server shows Connect (when not connected) or Reconnect (otherwise), and Disconnect when a session exists.
  - The buttons are gated on `project.mcp.connect`.
  - Connect calls the connect route and navigates the window to `authorizationUrl` when its protocol is `https:` or `http:`; any other answer shows the generic connect error.
- **Return.** The settings page reads `mcpOAuth`, `mcpOAuthError` and `mcpServer` once, shows a success or error toast, and calls `router.replace` with the query as it arrived minus those three params.
- **Thread status.** A server entry with `signInRequired` shows "Needs sign-in". When the timeline's `slug` is non-empty and the reader holds `project.update` there, it also links to `/<slug>/settings?tab=project`. Permissions come from `useProjectPermissionsFor(() => slug || null)`, so an empty `slug` asks for none.

### Failure Handling

| Failure | Behaviour | Owner |
|:--|:--|:--|
| Connect for a server the project does not hold | 404 `projects.mcpServerNotFound` | US-008 |
| Connect on a static or `client_credentials` server | 400 `projects.mcpOAuthNotInteractive`, no request sent | US-008 |
| Connect with the vault off | 503 `fleet.providerCredentials.vaultOff` | US-008 |
| Connect with `WEB_PUBLIC_URL` unset | 503 `projects.mcpOAuthWebUrlMissing` | US-008 |
| `beginMcpOAuthSignIn` throws (discovery, registration, guard refusal) | 502 `projects.mcpOAuthBeginFailed`, one `warn`, no pending row | US-008 |
| Callback state unknown or expired | 302 `/?mcpOAuth=failed&mcpOAuthError=expired` | US-010 |
| Callback by another user | pending row left for its starter (changed in the v0.5.7 pre-release review: the take is scoped to `startedById`), 302 with `wrong_user`, no session written | US-010 |
| Callback after the key was revoked | 302 with `not_found`, no session written | US-010 |
| `finishMcpOAuthSignIn` throws, or the callback carries `error` | 302 with `refused`, no session written | US-010 |
| OAuth fetch to a blocked or unresolvable address, or a 3xx answer | the request rejects with `McpOAuthAddressError` before any socket connects to a blocked address | US-006 |
| Stored entry or access token cannot be opened | session `sign_in_required`, `lastError: 'unreadable'`; grant error `sign_in_required` | US-012, US-014 |
| Settings changed while a refresh or mint waited for the lock | nothing written | US-013 |
| Settings changed between Connect and the callback, or sealing fails at the callback | 302 with `refused`, no session written | US-010 |
| `authorizationUrl` not `https:` | 502 `projects.mcpOAuthBeginFailed`, no pending row | US-008 |
| A sync pre-pass entry still running at `MCP_OAUTH_PREPASS_BUDGET_MS` | the sync answers from what is stored | US-015 |
| Refresh refused | session `sign_in_required`, `lastError: 'refresh_refused'`, entry and access token cleared, grant error `sign_in_required` | US-012, US-014 |
| Refresh or mint deadline fired | session unchanged, grant error `none` for this sync | US-012, US-013 |
| Mint refused | session `sign_in_required`, `lastError: 'client_credentials_refused'`, access token cleared | US-013 |
| `client_credentials` with no vault secret | no mint, grant error `none` | US-013, US-014 |
| Forced refresh or mint retry inside the attempt interval | no request, grant from what is stored | US-012, US-013 |
| Endpoint or OAuth setting changed | session `sign_in_required`, `lastError: 'endpoint_changed'`, tokens cleared, pending rows deleted | US-005 |
| Sync request whose job fails the fence or state checks | no pre-pass work; answered as today | US-015 |
| Runner without `threadMcpOAuth` | OAuth server left out of the ASSIGN, API `warn` naming job and server | US-016 |
| Runner: `sign_in_required` answer | server dropped, status `signInRequired: true`, reason `sign-in required: connect it in the project settings (MCP servers)` | US-019 |
| Runner: OAuth key wait over `tuning.providerOAuthKeyWaitMs` | `unavailable`, connect or call fails, not marked `signInRequired` | US-018, US-019 |
| Malformed `auth`, `refusedFingerprint` or `signInRequired` on the wire | entry dropped (runner assign, API status) or the request refused with 400 (sync) | US-001, US-017 |

## Out of Scope

- Per-person OAuth sign-in: one sign-in per project server serves every thread of the project.
- OAuth for repository MCP servers (`oauth` blocks in a repository's `.nax/config.json`): such a server keeps nax-agent's own handling on the runner, with no koda sign-in; add it as a project server to use OAuth.
- OAuth for ACP threads: their agent brings its own MCP setup.
- Notifications (email or in-app) when a sign-in lapses: the settings badge and the thread status are the only signals.
- Token revocation or introspection at the authorization server on Disconnect: koda deletes its own copy only.
- A rewrite of a running session's MCP status when a sign-in lapses mid-session: the failing tool call reports it, and the next session's status shows it.
- An approval step for Connect, the callback or Disconnect: `project.mcp.connect` is not approvable.
- A `credential.issued` activity row for an OAuth access token handed to a runner.
- A notice on the web home page for the callback outcome `/?mcpOAuth=failed&mcpOAuthError=expired`: the home page ignores the params.
- A callback reached without a signed-in session: the global auth guard answers 401 as for any route.
- Telling a transient network failure of a refresh apart from a refusal, beyond koda's own deadline signal: nax-agent reduces every other refresh failure to `McpAuthRequiredError`, so it marks the session `sign_in_required`.
- A refresh or mint started by anything but a runner's key request: no background refresher, and no sweeper for pending rows beyond the purge at each Connect.
- The backfill matching roles that hold `project.update` only through a wildcard: such a role already holds `project.mcp.connect` through the same wildcard.
- A web OpenAPI client: `bun run generate` regenerates the CLI client only.
- MCP servers whose access tokens live 180 s or less: such a token is always within `MCP_OAUTH_REFRESH_MARGIN_MS`, so it is never handed to a runner.
- Rate limiting Connect beyond the per-server pending cap: each Connect runs one discovery, and only a holder of `project.mcp.connect` can press it.
- Changing the API's webhook `classifyAddress` table: the OAuth fetch carries its own copy of the runner's table.
- The package pins, `bun.lock`, the API's `@nathapp/nax-agent` dependency, the runner context pin note and `nax generate`: the manual commit before the run (Design, Before the run).
- Deployment to koda-test and the live check against a real OAuth MCP server, including the web proxy passing the callback's 302 through unchanged: manual, after merge.
- US-012 only: running two API instances against one database is covered by the session row lock alone; no cross-process cache of tokens is kept.
- US-013 only: running two API instances against one database is covered by the session row lock alone; no cross-process cache of tokens is kept.
- US-018 only: the static `tokens(serverId)` lookup and the provider-key socket keep their 55 s broker wait; only the OAuth path is bounded by `tuning.providerOAuthKeyWaitMs`.

## Stories

### US-001: Protocol fields and the threadMcpOAuth capability

No dependencies. Workdir: `apps/api`.

This story adds, in `packages/fleet-protocol/src`:
- `ProviderKeyRequest.refusedFingerprint?`;
- `sign_in_required` on `ProviderKeyErrorReason`;
- `ThreadMcpServerAssign.auth?: 'oauth'`;
- `signInRequired?: true` on the `mcp_status` server entry;
- `RunnerCapabilities.threadMcpOAuth?: true`.

In `apps/api` it adds:
- the strict `threadMcpOAuth` check and copy in `parseCapabilitiesCore`;
- the `refusedFingerprint` parse in `sync-request.parser.ts`;
- the `signInRequired` parse in `parseMcpServerEntry`;
- `signInRequired` on the `mcp_status` server DTO in `thread.dto.ts`.

Runs `bun run generate`.

### US-002: OAuth columns, the session and pending tables, and their repository

Depends on US-001. Workdir: `apps/api`.

This story adds:
- the five settings columns on `ProjectMcpServer` (`authKind` default `static`, the four `oauth*` columns nullable);
- `ProjectMcpOAuthSession`:
  - `id`, `serverRowId` (unique, FK to `ProjectMcpServer.id`, cascade);
  - `status`, `encryptedEntry?`, `encryptedAccessToken?`, `accessTokenFingerprint?`, `accessTokenExpiresAt?`, `lastError?`;
  - `connectedById?`, `connectedAt?`, `lastRefreshAt?`, `lastAttemptAt?`, `createdAt`, `updatedAt`.
- `ProjectMcpOAuthPending`:
  - `id`, `state` (unique), `serverRowId` (FK, cascade, indexed), `projectId`, `startedById`;
  - `encryptedPending`, `expiresAt`, `createdAt`.
- migration `20270109090000_project_mcp_oauth`;
- the domain types and the constants file;
- a module-private `PrismaProjectMcpOAuthRepository` behind `PROJECT_MCP_OAUTH_REPOSITORY` in `ProjectMcpModule`, with:
  - `findSession`, `upsertSession`, `resetSession`, `deleteSession`;
  - `lockSession` (see Calls);
  - `createPending` (with its purge and cap), `takePending` (`DELETE ... RETURNING`), `deletePendingForServer`.
- `sealSecret`, `openSecret` and `fingerprint` on `ProviderCredentialsService`, and the import of `ProviderCredentialsModule` into `ProjectMcpModule`.

### US-003: The project.mcp.connect key and the bookkeeping reasons

No dependencies. Workdir: `apps/api`.

This story adds `project.mcp.connect`:
- the catalog entry with project scope;
- membership in `NON_APPROVABLE_KEYS`;
- membership in `PENDING_SURFACE_KEYS`, until US-007's route declares it;
- backfill migration `20270109091000_project_mcp_connect_key`, which appends the key to every `Role` whose `permissions` hold `project.update`, unless the role already holds the key or `!project.mcp.connect`;
- the `catalog.spec.ts`, role matrix and pending-surface updates.

It also adds:
- the two `BOOKKEEPING_REASONS` from Calls;
- en and zh i18n in `apps/api/src/i18n/{en,zh}/projects.json` for `projects.mcpOAuthNotInteractive`, `projects.mcpOAuthWebUrlMissing` and `projects.mcpOAuthBeginFailed`.

### US-004: OAuth settings validation

Depends on US-002. Workdir: `apps/api`.

- The create and update DTOs accept `authKind`, `oauthGrant`, `oauthClientId`, `oauthScope`, `oauthIssuer`.
- `ProjectMcpService` validates them (Design, API behaviour, Settings validation) and stores them, writing the `oauth*` fields as null for a static server.
- `ProjectMcpServerDto` answers the five settings.

Runs `bun run generate`.

### US-005: Endpoint changes and the OAuth status read

Depends on US-004. Workdir: `apps/api`.

- An `authKind` or `oauth*` change is an endpoint change, as a url change is.
- Every endpoint change also calls `resetSession` and `deletePendingForServer` for the server in the same transaction.
- `ProjectMcpServerDto` answers `oauthStatus`:
  - null for a static server;
  - otherwise the session's state, or `not_connected` with no session;
  - `connectedByName` is the connecting user's name.

Runs `bun run generate`.

### US-006: The address-guarded OAuth fetch

No dependencies. Workdir: `apps/api`.

This story adds `createMcpOAuthFetch(privateHosts, deps?): typeof fetch` and `McpOAuthAddressError` in `apps/api/src/projects/mcp/oauth/mcp-oauth-fetch.ts`, and `isBlockedAddress` in `apps/api/src/projects/mcp/oauth/mcp-blocked-address.ts` (a copy of the runner's table).
- `deps` is `{ resolve(host): Promise<string[]>; request(url, init, lookup): Promise<Response> }`, injected by tests.
- The default `request` is the `node:https` / `node:http` transport.

The rule matches the runner's `mcp-fetch.ts`:
1. an allowlisted host (`matchesMcpHost`) skips the scheme and address checks;
2. otherwise `https` only;
3. an IP literal is classified with `isBlockedAddress`, never resolved;
4. a name is resolved, and refused when any address is blocked or none is answered;
5. the connection is built from that checked lookup (`node:https` / `node:http` with their own non-keep-alive agents), so the checked addresses are the addresses connected to;
6. `redirect: 'manual'`, and a 3xx answer rejects.

### US-007: Connect

Depends on US-003, US-005, US-006. Workdir: `apps/api`.

This story adds `ProjectMcpOAuthService.connect` and `POST /projects/:slug/mcp-servers/:serverId/oauth/connect` in a new `ProjectMcpOAuthController`, for a connect that begins (Design, API behaviour, Connect).
- It removes `project.mcp.connect` from `PENDING_SURFACE_KEYS`.
- The connect route reads `webPublicUrl` through `EMAIL_CFG`.

Runs `bun run generate`.

### US-008: Connect refusals

Depends on US-007. Workdir: `apps/api`.

This story adds the four ordered Connect refusals and the begin failure (Design, API behaviour, Connect).

### US-009: The OAuth callback: success

Depends on US-008. Workdir: `apps/api`.

This story adds `ProjectMcpOAuthService.finish` and `GET /mcp-oauth/callback` in a new `McpOAuthCallbackController`, for a callback that completes (outcome 5).
- It takes the pending row and checks the user and the key.
- It calls `finishMcpOAuthSignIn`.
- It upserts the session and writes the audit entry in one transaction.
- It answers the 302.

Runs `bun run generate`.

### US-010: The OAuth callback: refusals

Depends on US-009. Workdir: `apps/api`.

The callback's refusal outcomes 1-4: each answers 302 with its `mcpOAuthError`, writes no session, and runs under bookkeeping `project.mcp-oauth-pending`.

### US-011: Disconnect

Depends on US-007. Workdir: `apps/api`.

This story adds `ProjectMcpOAuthService.disconnect` and `DELETE /projects/:slug/mcp-servers/:serverId/oauth` on `ProjectMcpOAuthController`. Runs `bun run generate`.

### US-012: Token refresh for authorization_code servers

Depends on US-005, US-006. Workdir: `apps/api`.

This story adds `ProjectMcpOAuthTokens` (`apps/api/src/projects/mcp/oauth/project-mcp-oauth-tokens.ts`), exported by `ProjectMcpModule`, with `ensureFresh` for `authorization_code` servers (Design, API behaviour, Tokens).

### US-013: Client-credentials minting

Depends on US-012. Workdir: `apps/api`.

This story adds the `client_credentials` half of `ensureFresh` (Design, API behaviour, Tokens).

### US-014: The current grant

Depends on US-013. Workdir: `apps/api`.

This story adds `ProjectMcpOAuthTokens.currentGrant` for both grants and for non-OAuth servers (Design, API behaviour, Tokens).

### US-015: OAuth grants in the sync

Depends on US-001, US-014. Workdir: `apps/api`.

- `SyncModule` imports `ProjectMcpModule`, and `SyncService` gains `ProjectMcpOAuthTokens`.
- `grantProviderKeys` runs the checked, budgeted pre-pass before its transaction.
- Inside the transaction, each `mcp-<id>` request is answered from `currentGrant`, falling through to the vault on `not_oauth` (Design, API behaviour, Sync grant).

### US-016: OAuth servers in the ASSIGN

Depends on US-002. Workdir: `apps/api`.

- `findProjectMcp` marks an OAuth server `auth: 'oauth'` with `tokenHeader: null`.
- `withThreadMcp` takes the reasoned warn sink and leaves an OAuth server out for a runner without `threadMcpOAuth`.
- Placement logs the warning text for each reason (Calls).

### US-017: Runner capability and assign parse

Depends on US-001. Workdir: `apps/runner`.

- `NaxCapabilityProbe` reports `threadMcpOAuth: true`.
- `cleanServer` keeps `auth: 'oauth'`.

### US-018: OAuth keys in the key cache and broker

Depends on US-017. Workdir: `apps/runner`.

- `CachedProviderKey` keeps the grant's fingerprint.
- The cache gets the `sign_in_required` denial and refused requests (Calls).
- `tuning.providerOAuthKeyWaitMs` is added.
- `apps/runner/src/sync/batch.ts` copies `refusedFingerprint` into each provider request it builds (today it rebuilds each one as `{ jobId, leaseEpoch, providerId }`).
- `CredentialProvider` and the broker gain `providerOAuthKey`, and `ThreadProviderKeys.oauthKey` is wired to it in `ThreadJobRun.providerKeysFor`; a halted run's `oauthKey` asks nothing.
- `daemon.ts` passes `providerOAuthKeyWaitMs` into the broker's timing.

### US-019: The OAuth auth hook in thread sessions

Depends on US-018. Workdir: `apps/runner`.

This story adds `createProjectMcpOAuthHook(serverId, oauthTokens)` in `apps/runner/src/thread/mcp/mcp-oauth-hook.ts`. It also changes:
- `projectServerConfig` (OAuth servers);
- the pool's `auth` resolver in `buildThreadMcp`;
- `ThreadMcpInput.oauthTokens`, wired in `buildJobMcpInput` to `ThreadProviderKeys.oauthKey`;
- `serverStatus` (`signInRequired`).

### US-020: The settings form's Authentication choice

Depends on US-004. Workdir: `apps/web`.

`SettingsMcpCard.vue` gains the Authentication select and the OAuth fields, and sends the bodies described in Design, Web behaviour, Form. en and zh keys go under `projects.settings.mcp.oauth.*`.

### US-021: OAuth status badge and buttons

Depends on US-020, US-005. Workdir: `apps/web`.

For an OAuth server, the row shows the `oauthStatus` badge and the Connect / Reconnect / Disconnect buttons that apply, gated on `project.mcp.connect` (Design, Web behaviour, Row).

### US-022: Connect and Disconnect actions, and the callback toast

Depends on US-021, US-007, US-011. Workdir: `apps/web`.

- Connect posts and navigates the window to `authorizationUrl`.
- Disconnect confirms, deletes and reloads.
- The settings page shows the callback outcome toast and clears its params (Design, Web behaviour, Return).

### US-023: Needs sign-in in the thread MCP status

Depends on US-001. Workdir: `apps/web`.

- `ThreadMcpStatus.vue` gains an optional `slug` prop, which `ThreadTimeline.vue` passes from its own `slug` prop (empty for a thread with no project page).
- It shows `signInRequired` servers as needing sign-in.
- It shows the settings link only when `slug` is non-empty and `useProjectPermissionsFor(() => slug || null)` holds `project.update`.
- en and zh gain `fleet.threads.mcp.needsSignIn`.

### Context Files

**US-001**
- `packages/fleet-protocol/src/index.ts`
- `packages/fleet-protocol/src/threads.ts`
- `apps/api/src/fleet/common/capabilities-core.ts`
- `apps/api/src/fleet/sync/sync-request.parser.ts`
- `apps/api/src/fleet/threads/ingest/thread-line.ts`

**US-002**
- `apps/api/prisma/schema.prisma`
- `apps/api/src/projects/mcp/project-mcp.domain.ts`
- `apps/api/src/projects/mcp/prisma-project-mcp.repository.ts`
- `apps/api/src/projects/mcp/project-mcp.module.ts`
- `apps/api/src/fleet/provider-credentials/secret-store.ts`

**US-003**
- `apps/api/src/permissions/catalog.ts`
- `apps/api/src/action-context/audit-coverage.reasons.ts`
- `apps/api/prisma/migrations/20261222091000_thread_image_upload_keys/migration.sql`
- `apps/api/src/permissions/test-helpers/permission-contract.spec.ts`

**US-004**
- `apps/api/src/projects/mcp/project-mcp.service.ts`
- `apps/api/src/projects/mcp/dto/project-mcp-server.dto.ts`
- `apps/api/src/projects/mcp/project-mcp.domain.ts`
- `apps/api/src/projects/mcp/prisma-project-mcp.repository.ts`

**US-005**
- `apps/api/src/projects/mcp/project-mcp.service.ts`
- `apps/api/src/projects/mcp/dto/project-mcp-server.dto.ts`
- `apps/api/src/projects/mcp/oauth/prisma-project-mcp-oauth.repository.ts` — created by US-002, used here

**US-006**
- `apps/runner/src/thread/mcp/mcp-fetch.ts`
- `apps/runner/src/thread/mcp/mcp-node-transport.ts`
- `apps/runner/src/thread/mcp/blocked-address.ts`
- `apps/api/src/projects/mcp/mcp-host-rule.ts`
- `apps/api/src/webhook/outbound/outbound-http-client.ts`

**US-007**
- `apps/api/src/config/email.config.ts`
- `apps/api/src/projects/mcp/project-mcp-servers.controller.ts`
- `apps/api/src/action-context/audit-coverage.ts`
- `apps/api/src/projects/mcp/oauth/mcp-oauth-fetch.ts` — created by US-006, used here
- `apps/api/src/projects/mcp/oauth/prisma-project-mcp-oauth.repository.ts` — created by US-002, used here

**US-008**
- `apps/api/src/projects/mcp/oauth/project-mcp-oauth.service.ts` — created by US-007, extended here
- `apps/api/src/config/email.config.ts`
- `apps/api/src/fleet/provider-credentials/provider-credentials.service.ts`

**US-009**
- `apps/api/src/projects/mcp/oauth/project-mcp-oauth.service.ts` — created by US-007, extended here
- `apps/api/src/auth/auth.module.ts`
- `apps/api/src/audit/audit-recorder.service.ts`
- `apps/api/src/permissions/permission.service.ts`

**US-010**
- `apps/api/src/projects/mcp/oauth/project-mcp-oauth.service.ts` — created by US-007, extended here
- `apps/api/src/projects/mcp/oauth/mcp-oauth-callback.controller.ts` — created by US-009, extended here

**US-011**
- `apps/api/src/projects/mcp/oauth/project-mcp-oauth.service.ts` — created by US-007, extended here
- `apps/api/src/projects/mcp/oauth/project-mcp-oauth.controller.ts` — created by US-007, extended here

**US-012**
- `apps/api/src/projects/mcp/oauth/mcp-oauth-fetch.ts` — created by US-006, used here
- `apps/api/src/projects/mcp/oauth/prisma-project-mcp-oauth.repository.ts` — created by US-002, used here
- `apps/api/src/action-context/audit-coverage.ts`
- `apps/api/src/projects/mcp/project-mcp.module.ts`

**US-013**
- `apps/api/src/projects/mcp/oauth/project-mcp-oauth-tokens.ts` — created by US-012, extended here
- `apps/api/src/fleet/provider-credentials/provider-credentials.service.ts`

**US-014**
- `apps/api/src/projects/mcp/oauth/project-mcp-oauth-tokens.ts` — created by US-012, extended here

**US-015**
- `apps/api/src/fleet/sync/sync.service.ts`
- `apps/api/src/fleet/sync/sync.module.ts`
- `apps/api/src/fleet/sync/fence.service.ts`
- `apps/api/src/fleet/sync/sync-provider-credentials.spec.ts`
- `apps/api/src/projects/mcp/oauth/project-mcp-oauth-tokens.ts` — created by US-012, used here

**US-016**
- `apps/api/src/fleet/jobs/thread-mcp-assign.ts`
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts`
- `apps/api/src/fleet/jobs/placement.service.ts`
- `apps/api/src/fleet/jobs/placement.service.thread-mcp.spec.ts`

**US-017**
- `apps/runner/src/capabilities/nax-probe.ts`
- `apps/runner/src/supervisor/assign-mcp.ts`

**US-018**
- `apps/runner/src/credentials/provider-key-cache.ts`
- `apps/runner/src/credentials/broker.ts`
- `apps/runner/src/sync/batch.ts`
- `apps/runner/src/daemon/daemon.ts`
- `apps/runner/src/thread/thread-job-run.ts`

**US-019**
- `apps/runner/src/thread/mcp/session-mcp.ts`
- `apps/runner/src/thread/mcp/job-mcp-input.ts`
- `apps/runner/test/unit/thread-mcp-session.spec.ts`
- `apps/runner/test/integration/thread-mcp-http.integration.spec.ts`

**US-020**
- `apps/web/components/SettingsMcpCard.vue`
- `apps/web/tests/components/settings-mcp-card.spec.ts`
- `apps/web/i18n/locales/en.json`
- `apps/web/i18n/locales/zh.json`

**US-021**
- `apps/web/components/SettingsMcpCard.vue`
- `apps/web/tests/components/settings-mcp-card.spec.ts`

**US-022**
- `apps/web/components/SettingsMcpCard.vue`
- `apps/web/pages/[project]/settings.vue`
- `apps/web/lib/settings-tabs.ts`
- `apps/web/tests/pages/settings-tabs-url.spec.ts`

**US-023**
- `apps/web/components/fleet/threads/ThreadMcpStatus.vue`
- `apps/web/components/fleet/threads/ThreadTimeline.vue`
- `apps/web/lib/thread-types.ts`
- `apps/web/tests/components/thread-mcp-status.spec.ts`

### Creates

**US-002**
- `apps/api/prisma/migrations/20270109090000_project_mcp_oauth/migration.sql`
- `apps/api/src/projects/mcp/oauth/prisma-project-mcp-oauth.repository.ts`
- `apps/api/src/projects/mcp/oauth/mcp-oauth.constants.ts`
- `apps/api/test/integration/projects/project-mcp-oauth-repository.integration.spec.ts`

**US-003**
- `apps/api/prisma/migrations/20270109091000_project_mcp_connect_key/migration.sql`
- `apps/api/test/integration/permissions/project-mcp-connect-key-migration.integration.spec.ts`

**US-006**
- `apps/api/src/projects/mcp/oauth/mcp-oauth-fetch.ts`
- `apps/api/src/projects/mcp/oauth/mcp-oauth-fetch.spec.ts`
- `apps/api/src/projects/mcp/oauth/mcp-blocked-address.ts`

**US-007**
- `apps/api/src/projects/mcp/oauth/project-mcp-oauth.service.ts`
- `apps/api/src/projects/mcp/oauth/project-mcp-oauth.controller.ts`
- `apps/api/src/projects/mcp/oauth/project-mcp-oauth.service.spec.ts`
- `apps/api/test/integration/projects/project-mcp-oauth.integration.spec.ts`

**US-009**
- `apps/api/src/projects/mcp/oauth/mcp-oauth-callback.controller.ts`
- `apps/api/test/integration/projects/project-mcp-oauth-callback.integration.spec.ts`

**US-012**
- `apps/api/src/projects/mcp/oauth/project-mcp-oauth-tokens.ts`
- `apps/api/src/projects/mcp/oauth/project-mcp-oauth-tokens.spec.ts`
- `apps/api/test/integration/projects/project-mcp-oauth-tokens.integration.spec.ts`

**US-015**
- `apps/api/src/fleet/sync/sync-oauth-grants.spec.ts`

**US-019**
- `apps/runner/src/thread/mcp/mcp-oauth-hook.ts`
- `apps/runner/src/thread/mcp/mcp-oauth-hook.spec.ts`

### Modifies

**US-001**

None. The capability, parser and status changes are additive; existing specs assert individual properties.

**US-002**
- `apps/api/src/projects/mcp/project-mcp.module.spec.ts` — the module now imports `ProviderCredentialsModule` and provides the OAuth repository; the compile test gains the providers it needs as `useValue` stubs, and its assertions that `ProjectMcpService` resolves and that no repository token is exported stay.

**US-003**
- `apps/api/src/permissions/catalog.spec.ts` — `NEW_KEY_SCOPES` gains `project.mcp.connect` with scope `project`, and the `NON_APPROVABLE_KEYS` equality (line ~938) gains `project.mcp.connect` beside the two image upload keys; every other entry stays.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — `project.mcp.connect` is granted for every role that holds `project.update` (owner, admin and project-admin through `*`), in the cell shape each row already uses for a granted key, and not granted for every other role; every other entry stays.
- `apps/api/src/permissions/test-helpers/permission-contract.spec.ts` — the `PENDING_SURFACE_KEYS` equality (`expectedPending`, line ~65) gains `project.mcp.connect`; every other entry stays.
- `apps/api/src/permissions/role-matrix.spec.ts` — the per-row `Object.keys(row.cells)` length pin (line ~224) goes from 267 to 268 for the new key; every other assertion stays.
- `apps/api/src/action-context/audit-coverage.bookkeeping.spec.ts` — `EXPECTED_REASON_IDS` gains `project.mcp-oauth-pending` and `runner.mcp-oauth-token`; every other id stays.

**US-004**
- `apps/api/src/projects/mcp/project-mcp.service.spec.ts` — the typed `server()` fixture gains `authKind: 'static'` and the four `oauth*` fields as `null`, and a server read model compared with deep equality gains the same five fields; every other field and every `repository.patch` expectation stays.
- `apps/api/test/integration/projects/project-mcp-servers.integration.spec.ts` — a server read model compared with deep equality gains `authKind: 'static'` and the four `oauth*` fields as `null`; every other field stays.
- `apps/api/test/integration/projects/project-mcp-validation.integration.spec.ts` — a read model compared with deep equality gains `authKind: 'static'` and the four `oauth*` fields as `null`; every refusal it asserts stays.

**US-005**
- `apps/api/src/projects/mcp/project-mcp.service.spec.ts` — `new ProjectMcpService(...)` gains the OAuth repository argument, stubbed with `resetSession`, `deletePendingForServer` and `findSession`; the endpoint-change test additionally expects one `resetSession` and one `deletePendingForServer` call; a server read model compared with deep equality gains `oauthStatus: null` for a static server; every other expectation stays.
- `apps/api/test/integration/projects/project-mcp-servers.integration.spec.ts` — a server read model compared with deep equality gains `oauthStatus: null` for a static server; every other field stays.
- `apps/api/test/integration/projects/project-mcp-validation.integration.spec.ts` — a read model compared with deep equality gains `oauthStatus: null` for a static server; every refusal it asserts stays.

**US-006**

None. US-006 creates new files only and changes no existing assertion.

**US-007**
- `apps/api/src/permissions/test-helpers/permission-contract.spec.ts` — the `PENDING_SURFACE_KEYS` equality (`expectedPending`) loses `project.mcp.connect`, now that the connect route declares it; every other entry stays.

**US-008**

None. Extends the service US-007 created.

**US-009**

None. New controller only.

**US-010**

None. Extends files US-007 and US-009 created.

**US-011**

None. Extends files US-007 created.

**US-012**
- `apps/api/src/projects/mcp/project-mcp.module.spec.ts` — the exports equality `[ProjectMcpService]` becomes `[ProjectMcpService, ProjectMcpOAuthTokens]`; the assertion that no repository token is exported stays.

**US-013**

None. Extends the file US-012 created.

**US-014**

None. Extends the file US-012 created.

**US-015**
- `apps/api/src/fleet/sync/sync-provider-credentials.spec.ts` — the `SyncService` constructed there gains a last `ProjectMcpOAuthTokens` argument whose `currentGrant` answers `{ kind: 'not_oauth' }`; every existing grant and error expectation stays.
- `apps/api/src/fleet/sync/sync-reprobe.spec.ts` — the positional `new SyncService(...)` gains the same `not_oauth` stub argument; every expectation stays.
- `apps/api/src/fleet/sync/sync-token-fence.spec.ts` — the positional `new SyncService(...)` gains the same `not_oauth` stub argument; every expectation stays.
- `apps/api/src/fleet/sync/sync.service.token-purpose.spec.ts` — the positional `new SyncService(...)` gains the same `not_oauth` stub argument; every expectation stays.

**US-016**
- `apps/api/src/fleet/jobs/placement.service.thread-mcp.spec.ts` — the SSE warning assertion `toHaveBeenCalledExactlyOnceWith('sse-docs')` becomes `toHaveBeenCalledExactlyOnceWith('sse-docs', 'sse')`; the logged SSE warning text and every other expectation stay.

**US-017**
- `apps/runner/src/capabilities/nax-probe.spec.ts` — the probed capabilities object compared with deep equality gains `threadMcpOAuth: true` next to `threadMcpComposer: true`; every other field stays.

**US-018**
- `apps/runner/src/credentials/provider-key-cache.spec.ts` — a cached grant compared with deep equality gains the grant's `fingerprint`; every other field and every denial expectation stays.
- `apps/runner/src/daemon/tuning.spec.ts` — the `TUNING` equality gains `providerOAuthKeyWaitMs: 15_000`; every other constant stays.

**US-019**
- `apps/runner/test/integration/thread-mcp-http.integration.spec.ts` — gains the OAuth 401-then-retry case beside its existing HTTP cases; every existing expectation stays.

**US-020**

None. The card's existing spec keeps every request-body expectation, because a new static server's body is unchanged; new OAuth cases are added.

**US-021**

None. New rendering only.

**US-022**

None. New behaviour only.

**US-023**

None. The status spec keeps every existing expectation; new `signInRequired` cases are added.

### Seams

- US-015 → US-012, US-014: `SyncService.sync` (the `POST /fleet/runner/sync` handler's service entry) calls `ProjectMcpOAuthTokens.ensureFresh` and `currentGrant` for an `mcp-<id>` request.
- US-007 → US-006: Connect passes `createMcpOAuthFetch(privateHosts)`'s result as `beginMcpOAuthSignIn`'s `fetch`.
- US-009 → US-006: the callback passes the same guarded fetch to `finishMcpOAuthSignIn`.
- US-012 → US-006: refresh passes the same guarded fetch to `refreshMcpOAuthSession`.
- US-013 → US-006: minting passes the same guarded fetch to `mintMcpClientCredentialsToken`.
- US-019 → US-018: the OAuth hook's `token()` and `onUnauthorized()` reach `ThreadProviderKeys.oauthKey` through `buildJobMcpInput`'s `oauthTokens`.
- US-022 → US-007: the Connect button posts to the connect route and assigns `window.location` to the answered `authorizationUrl`.

## Acceptance Criteria

### US-001

1. [unit] `parseCapabilitiesCore` with `threadMcpOAuth: true` returns an object whose `threadMcpOAuth` is `true`.
2. [unit] `parseCapabilitiesCore` with `threadMcpOAuth` absent returns an object without a `threadMcpOAuth` key.
3. [unit] `parseCapabilitiesCore` with `threadMcpOAuth: false` is refused the same way `threadMcpComposer: false` is.
4. [unit] Parsing a sync request whose provider request carries `refusedFingerprint: 'a1b2c3d4e5f6'` yields a parsed provider request whose `refusedFingerprint` is `'a1b2c3d4e5f6'`.
5. [unit] Parsing a sync request whose provider request carries `refusedFingerprint: 'XYZ'` is refused with the same 400 an invalid `providerId` gets.
6. [unit] Parsing a sync request whose provider request has no `refusedFingerprint` yields a parsed provider request without that key.
7. [unit] `parseThreadLine` on an `mcp_status` line whose dropped server entry carries `signInRequired: true` yields that entry with `signInRequired: true`.
8. [unit] `parseThreadLine` on an `mcp_status` line with two server entries, one carrying `signInRequired: 'yes'`, yields only the other entry.
9. [unit] `parseThreadLine` on an `mcp_status` server entry without `signInRequired` yields an entry without that key.

### US-002

1. [integration] `upsertSession` for a server row followed by `findSession` returns a session whose `status`, `accessTokenFingerprint`, `accessTokenExpiresAt` and `connectedById` equal the written values.
2. [integration] Deleting a `ProjectMcpServer` row leaves no `ProjectMcpOAuthSession` row for it.
3. [integration] Deleting a `ProjectMcpServer` row leaves no `ProjectMcpOAuthPending` row for it.
4. [integration] A second `takePending(state)` after a first one that returned the stored row returns `null`.
5. [integration] Two concurrent `takePending(state)` calls for one stored row yield exactly one non-null result.
6. [integration] `createPending` for a server holding an expired pending row leaves no expired row for that server.
7. [integration] `createPending` for a server already holding 5 unexpired pending rows leaves that server with 5 rows, the oldest one gone.
8. [integration] `resetSession(serverRowId)` leaves the session's `{ status, lastError, encryptedEntry, encryptedAccessToken, accessTokenFingerprint, accessTokenExpiresAt }` equal to `{ 'sign_in_required', 'endpoint_changed', null, null, null, null }`.
9. [integration] `deletePendingForServer(serverRowId)` leaves another server's pending row in place.
10. [unit] `lockSession` opens its transaction through `PrismaService.withTransaction` with `{ timeout: 15000 }`.
11. [integration] While one `lockSession` callback holds a session, a second `lockSession` for the same session starts its callback only after the first callback resolves.
12. [unit] `ProviderCredentialsService.openSecret(sealSecret('tok').encryptedKey)` returns `'tok'`.
13. [unit] `ProviderCredentialsService.sealSecret('tok').fingerprint` equals `ProviderCredentialsService.fingerprint('tok')`.
14. [unit] `ProviderCredentialsService.sealSecret` with the vault off throws the 503 `fleet.providerCredentials.vaultOff` exception.
15. [unit] `ProviderCredentialsService.openSecret('not-a-ciphertext')` returns `null`.

### US-003

1. [unit] The permission catalog entry for `project.mcp.connect` has scope `project`.
2. [unit] The permission catalog entry for `project.mcp.connect` is not approvable.
3. [unit] The permission catalog entry for `project.update` stays approvable.
4. [integration] Migration `20270109091000_project_mcp_connect_key` on a custom role whose permissions are `['project.read', 'project.update']` leaves them as `['project.read', 'project.update', 'project.mcp.connect']`.
5. [integration] Running migration `20270109091000_project_mcp_connect_key` a second time on that role leaves its permissions unchanged.
6. [integration] Migration `20270109091000_project_mcp_connect_key` on a role holding `project.update` and `!project.mcp.connect` leaves its permissions unchanged.
7. [integration] Migration `20270109091000_project_mcp_connect_key` on a role without `project.update` leaves its permissions unchanged.
8. [unit] `PermissionService.can` for a user bound to the seeded `project-admin` role answers a decision whose `allowed` is `true` for `project.mcp.connect` in that project.
9. [unit] `PermissionService.can` for a user bound to the seeded `developer` role answers a decision whose `allowed` is `false` for `project.mcp.connect`.
10. [unit] A counted write wrapped in `bookkeeping('project.mcp-oauth-pending', fn)` inside an audit-coverage scope in throw mode resolves without `UnauditedWriteError`.
11. [unit] A counted write wrapped in `bookkeeping('runner.mcp-oauth-token', fn)` inside an audit-coverage scope in throw mode resolves without `UnauditedWriteError`.

### US-004

1. [integration] `POST /projects/:slug/mcp-servers` with `authKind: 'oauth'`, `oauthGrant: 'authorization_code'` and `tokenHeader: null` answers 201 with a body whose `authKind` is `'oauth'` and `oauthGrant` is `'authorization_code'`.
2. [integration] `POST /projects/:slug/mcp-servers` with `authKind: 'oauth'` and no `oauthGrant` answers 400 `projects.mcpConfigurationInvalid` naming `oauthGrant`.
3. [integration] `POST /projects/:slug/mcp-servers` with `authKind: 'oauth'`, `oauthGrant: 'authorization_code'` and `tokenHeader: 'X-Token'` answers 400 naming `tokenHeader`.
4. [integration] `POST /projects/:slug/mcp-servers` with `authKind: 'oauth'` and a header named `Authorization` answers 400 naming `headers`.
5. [integration] `POST /projects/:slug/mcp-servers` with `oauthGrant: 'client_credentials'`, `oauthClientId` set and no `oauthIssuer` answers 400 naming `oauthIssuer`.
6. [integration] `POST /projects/:slug/mcp-servers` with `oauthGrant: 'client_credentials'`, `oauthIssuer` set and no `oauthClientId` answers 400 naming `oauthClientId`.
7. [integration] `POST /projects/:slug/mcp-servers` with `oauthGrant: 'authorization_code'` and `oauthIssuer` set answers 400 naming `oauthIssuer`.
8. [integration] `POST /projects/:slug/mcp-servers` with `oauthGrant: 'client_credentials'`, a client id and `oauthIssuer: 'http://auth.example.com'` answers 400 naming `oauthIssuer`.
9. [integration] `POST /projects/:slug/mcp-servers` with a 257-character `oauthClientId` answers 400 naming `oauthClientId`.
10. [integration] `POST /projects/:slug/mcp-servers` with `authKind: 'bearer'` answers 400 `common.validation.isIn` naming `authKind`.
11. [integration] `POST /projects/:slug/mcp-servers` with `authKind: 'static'` and `oauthScope: 'read'` answers 201 with `oauthScope: null`.
12. [integration] `PATCH` setting `authKind: 'static'` on an OAuth server answers `oauthGrant: null`.
13. [integration] `PATCH` with `oauthScope: 'tools:read'` on an OAuth server answers `oauthScope: 'tools:read'`.
14. [integration] `POST /projects/:slug/mcp-servers` with `oauthGrant: 'client_credentials'`, `oauthClientId: 'svc'` and `oauthIssuer: 'https://auth.example.com'` answers 201 with `oauthIssuer: 'https://auth.example.com'`.
15. [unit] `ProjectMcpService.update` with a patch of only `timeoutMs` on a static server calls `repository.patch` with a patch that has no `oauthGrant`, `oauthClientId`, `oauthScope` or `oauthIssuer` key.

### US-005

1. [integration] `PATCH` changing `oauthClientId` on an OAuth server answers a read model whose `approvedTools` is `{}`.
2. [integration] `PATCH` changing `oauthClientId` on an OAuth server answers a read model whose `endpointChangedAt` is not `null`.
3. [integration] `PATCH` changing `authKind` from `static` to `oauth` answers a read model whose `endpointChangedAt` is not `null`.
4. [integration] `PATCH` changing `oauthScope` on an OAuth server with a connected session leaves that session with `status: 'sign_in_required'`.
5. [integration] `PATCH` changing `oauthScope` on an OAuth server with a connected session leaves that session with `lastError: 'endpoint_changed'`.
6. [integration] `PATCH` changing `url` on an OAuth server leaves no pending sign-in row for that server.
7. [integration] `PATCH` changing only `timeoutMs` on an OAuth server with a connected session leaves that session with `status: 'connected'`.
8. [integration] `GET /projects/:slug/mcp-servers` answers `oauthStatus` equal to `{ state: 'connected', connectedByName: <the connecting user's name>, connectedAt: <the session's ISO time>, lastError: null }` for an OAuth server with a connected session.
9. [integration] `GET /projects/:slug/mcp-servers` answers `oauthStatus` equal to `{ state: 'not_connected', connectedByName: null, connectedAt: null, lastError: null }` for an OAuth server with no session.
10. [integration] `GET /projects/:slug/mcp-servers` answers `oauthStatus: null` for a static server.
11. [integration] `GET /projects/:slug/mcp-servers` answers `oauthStatus` whose `state` is `'sign_in_required'` and `lastError` is `'refresh_refused'` for a session in that state.

### US-006

1. [unit] A request through `createMcpOAuthFetch([])` to `http://auth.example.com/token` rejects with `McpOAuthAddressError`.
2. [unit] A request through `createMcpOAuthFetch([])` to `https://10.0.0.5/token` rejects with `McpOAuthAddressError`.
3. [unit] A request through `createMcpOAuthFetch([])` to `https://10.0.0.5/token` invokes the injected resolver zero times.
4. [unit] A request through `createMcpOAuthFetch([])` to a name whose injected resolver answers `93.184.216.34` and `127.0.0.1` rejects with `McpOAuthAddressError`.
5. [unit] A request through `createMcpOAuthFetch([])` to a name whose injected resolver answers no address rejects with `McpOAuthAddressError`.
6. [unit] A request through `createMcpOAuthFetch(['auth.lan'])` to `http://auth.lan:8080/token` reaches the injected transport with that URL.
7. [unit] A request through `createMcpOAuthFetch([])` to a public name hands the injected transport a `lookup` function, and that lookup fails with `McpOAuthAddressError` when the resolver answers `127.0.0.1` at connect time.
8. [unit] A request through `createMcpOAuthFetch([])` whose answer is `302` rejects with `McpOAuthAddressError`.
9. [unit] A request through `createMcpOAuthFetch([])` whose answer is `302` makes one transport request, not a second one to the `Location`.
10. [unit] A request through `createMcpOAuthFetch([])` to a public name answering `200` with body `{"ok":true}` resolves to a `Response` whose status is `200` and whose JSON body is `{ ok: true }`.
11. [unit] A request through `createMcpOAuthFetch([])` to `https://[64:ff9b::7f00:1]/token` rejects with `McpOAuthAddressError`.
12. [unit] A request through `createMcpOAuthFetch([])` to a name whose injected resolver answers `2002:7f00:1::` rejects with `McpOAuthAddressError`.
13. [unit] A request through `createMcpOAuthFetch([])` to `https://198.18.0.1/token` rejects with `McpOAuthAddressError`.
14. [unit] A request through `createMcpOAuthFetch([])` to `https://[::ffff:7f00:1]/token` rejects with `McpOAuthAddressError`.

### US-007

1. [integration] `POST /projects/:slug/mcp-servers/:serverId/oauth/connect` on an `authorization_code` server, with `beginMcpOAuthSignIn` stubbed to answer `authorizationUrl: https://auth.example.com/authorize?x=1`, answers 200 with `{ authorizationUrl: 'https://auth.example.com/authorize?x=1' }`.
2. [integration] That call invokes the stubbed `beginMcpOAuthSignIn` once with `redirectUri` equal to `<WEB_PUBLIC_URL>/api/mcp-oauth/callback`, `serverUrl` equal to the server's url and `clientName: 'koda'`.
3. [unit] `ProjectMcpOAuthService.connect` passes `beginMcpOAuthSignIn` the `fetch` that `createMcpOAuthFetch` returned for the instance's `mcpPrivateHosts()` value.
4. [unit] `ProjectMcpOAuthService.connect` on a server with `oauthClientId: 'c1'` and no scope passes `beginMcpOAuthSignIn` `oauth` equal to `{ grant: 'authorization_code', clientId: 'c1' }`.
5. [unit] `ProjectMcpOAuthService.connect` on a server with a stored session entry passes that opened entry to `beginMcpOAuthSignIn` as `entry`.
6. [integration] A successful connect stores one `ProjectMcpOAuthPending` row whose `state` equals the begun `pending.state` and whose `startedById` is the caller's user id.
7. [integration] The stored pending row's `expiresAt` is 600 000 ms after the call's clock.
8. [integration] The stored pending row's sealed payload opens to the `pending` object `beginMcpOAuthSignIn` answered.
9. [integration] A successful connect, run with the audit-coverage guard in throw mode, answers 200 and records no audit entry.
10. [integration] Connect by a user without `project.mcp.connect` in the project answers 403.
11. [unit] `PENDING_SURFACE_KEYS.has('project.mcp.connect')` is `false`.
12. [unit] The permission contract over the registered routes reports no violation for the connect route.

### US-008

1. [integration] Connect for a `serverId` the project does not hold answers 404 `projects.mcpServerNotFound`.
2. [integration] Connect on a `client_credentials` server answers 400 `projects.mcpOAuthNotInteractive`.
3. [integration] Connect on a `client_credentials` server invokes `beginMcpOAuthSignIn` zero times.
4. [integration] Connect on a static server answers 400 `projects.mcpOAuthNotInteractive`.
5. [integration] Connect with the vault off answers 503 `fleet.providerCredentials.vaultOff`.
6. [integration] Connect with `WEB_PUBLIC_URL` unset answers 503 `projects.mcpOAuthWebUrlMissing`.
7. [integration] Connect with `beginMcpOAuthSignIn` stubbed to throw `McpOAuthSignInError` answers 502 `projects.mcpOAuthBeginFailed`.
8. [integration] Connect with `beginMcpOAuthSignIn` stubbed to throw stores no pending row.
9. [unit] `ProjectMcpOAuthService.connect` with `beginMcpOAuthSignIn` throwing `McpOAuthSignInError('discovery failed', 'begin_failed')` logs one `warn` containing `discovery failed`.
10. [integration] Connect on a static server with the vault off answers 400 `projects.mcpOAuthNotInteractive`, because the grant check precedes the vault check.
11. [integration] Connect with `beginMcpOAuthSignIn` stubbed to answer `authorizationUrl: javascript:alert(1)` answers 502 `projects.mcpOAuthBeginFailed`.
12. [integration] Connect with `beginMcpOAuthSignIn` stubbed to answer `authorizationUrl: http://auth.example.com/a` stores no pending row.

### US-009

1. [integration] `GET /mcp-oauth/callback?code=c&state=s` by the starting user, with `finishMcpOAuthSignIn` stubbed to answer an entry whose `tokens.access_token` is `'at-1'` and `expires_in` is `3600`, answers 302 with `Location: /<slug>/settings?tab=project&mcpOAuth=connected&mcpServer=<serverId>`.
2. [integration] After that callback the server's session has `status: 'connected'`.
3. [integration] After that callback the session's `connectedById` is the starting user's id.
4. [integration] After that callback the session's `accessTokenFingerprint` equals `ProviderCredentialsService.fingerprint('at-1')`.
5. [integration] After that callback the session's `encryptedAccessToken` opens to `'at-1'`.
6. [integration] After that callback the session's `accessTokenExpiresAt` is 3 600 000 ms after the entry's `savedAt`.
7. [integration] After that callback the session's `encryptedEntry` opens to the entry `finishMcpOAuthSignIn` answered.
8. [integration] That callback invokes the stubbed `finishMcpOAuthSignIn` once with the stored `pending`, `callback` containing `code: 'c'` and `state: 's'`, and `clientName: 'koda'`.
9. [unit] `ProjectMcpOAuthService.finish` passes `finishMcpOAuthSignIn` the `fetch` that `createMcpOAuthFetch` returned for the instance's `mcpPrivateHosts()` value.
10. [integration] That callback writes one audit entry with key `project.mcp.connect`, resource type `project_mcp_server` and summary `connected oauth for mcp server <serverId>`.
11. [integration] After that callback no pending row for state `s` exists.
12. [integration] A second successful callback for the same server leaves one session row, whose `accessTokenFingerprint` is the second token's.
13. [integration] A callback whose entry has no `expires_in` leaves the session's `accessTokenExpiresAt` `null`.

### US-010

1. [integration] `GET /mcp-oauth/callback?state=unknown` answers 302 with `Location: /?mcpOAuth=failed&mcpOAuthError=expired`.
2. [integration] A callback whose pending row's `expiresAt` is in the past answers 302 with `Location: /?mcpOAuth=failed&mcpOAuthError=expired`.
3. [integration] A callback whose pending row's `expiresAt` is in the past leaves no pending row for its state.
4. [integration] A callback by a signed-in user other than the starting user answers 302 with `Location: /<slug>/settings?tab=project&mcpOAuth=failed&mcpOAuthError=wrong_user&mcpServer=<serverId>`.
5. [integration] A callback by a different user leaves no pending row for its state.
6. [integration] A callback by a different user leaves the server without a session.
7. [integration] A callback by the starting user after their `project.mcp.connect` grant was removed answers 302 with `mcpOAuthError=not_found`.
8. [integration] A callback by the starting user after their grant was removed invokes `finishMcpOAuthSignIn` zero times.
9. [integration] A callback with `finishMcpOAuthSignIn` stubbed to throw `McpOAuthSignInError` answers 302 with `mcpOAuthError=refused`.
10. [integration] A callback with `finishMcpOAuthSignIn` stubbed to throw leaves the server without a session.
11. [integration] A callback whose query carries `error=access_denied` answers a `Location` whose `mcpOAuthError` is `refused`.
12. [integration] A callback whose query carries `error=access_denied` answers a `Location` without the text `access_denied`.
13. [integration] A refused callback (by a different user), run with the audit-coverage guard in throw mode, answers 302 and records no audit entry.
14. [integration] A callback whose server's `endpointChangedAt` is later than its pending row's `createdAt` leaves the server without a session.
15. [integration] A callback reached after the vault was turned off answers 302 with `mcpOAuthError=refused`.

### US-011

1. [integration] `DELETE /projects/:slug/mcp-servers/:serverId/oauth` on a server with a session answers 204.
2. [integration] After that call the server has no session row.
3. [integration] After that call the server has no pending sign-in row.
4. [integration] That call writes one audit entry with key `project.mcp.connect` and summary `disconnected oauth for mcp server <serverId>`.
5. [integration] `DELETE .../oauth` on a server with no session and one pending row answers 204.
6. [integration] That call leaves the server with no pending row.
7. [integration] That call, run with the audit-coverage guard in throw mode, records no audit entry.
8. [integration] `DELETE .../oauth` by a user without `project.mcp.connect` answers 403.
9. [integration] `DELETE .../oauth` for a `serverId` the project does not hold answers 404 `projects.mcpServerNotFound`.

### US-012

1. [unit] `ensureFresh` on an `authorization_code` session whose token expires 10 minutes after the clock invokes `refreshMcpOAuthSession` zero times.
2. [unit] `ensureFresh` on an `authorization_code` session whose token expires 60 s after the clock invokes `refreshMcpOAuthSession` once with the opened entry, `serverUrl` equal to the server's url and `clientName: 'koda'`.
3. [unit] That refresh receives the `fetch` that `createMcpOAuthFetch` returned for the instance's `mcpPrivateHosts()` value.
4. [unit] `ensureFresh` with a `refusedFingerprint` equal to the stored token's fingerprint, a token expiring 10 minutes after the clock and `lastAttemptAt` 60 s ago, invokes `refreshMcpOAuthSession` once.
5. [unit] `ensureFresh` with a `refusedFingerprint` equal to the stored token's fingerprint, a token expiring 10 minutes after the clock and `lastAttemptAt` 10 s ago, invokes `refreshMcpOAuthSession` zero times.
6. [unit] After a refresh answering `tokens.access_token: 'at-2'`, the session's `{ accessTokenFingerprint, status, lastError }` equals `{ fingerprint('at-2'), 'connected', null }`.
7. [unit] After a refresh answering `tokens.access_token: 'at-2'`, the session's `encryptedAccessToken` opens to `'at-2'`.
8. [unit] When `refreshMcpOAuthSession` rejects with `McpAuthRequiredError` before the deadline signal fired, the session's `{ status, lastError, encryptedEntry, encryptedAccessToken }` equals `{ 'sign_in_required', 'refresh_refused', null, null }`.
9. [unit] When `refreshMcpOAuthSession` rejects after the deadline signal fired, the session's `status` stays `connected`.
10. [unit] A refresh attempt sets the session's `lastAttemptAt` to the clock's time.
11. [integration] Two concurrent `ensureFresh` calls on one `authorization_code` session whose token expires 60 s after the clock invoke a stubbed `refreshMcpOAuthSession` once.
12. [unit] `ensureFresh` on a session with `status: 'sign_in_required'` invokes `refreshMcpOAuthSession` zero times.
13. [integration] `ensureFresh` performing a refresh inside an audit-coverage scope in throw mode resolves without `UnauditedWriteError`.
14. [unit] `ensureFresh` with `refreshMcpOAuthSession` rejecting with a `TypeError` resolves without throwing.
15. [unit] `ensureFresh` on an `authorization_code` session whose `encryptedEntry` cannot be opened leaves the session's `{ status, lastError }` equal to `{ 'sign_in_required', 'unreadable' }`.

### US-013

1. [unit] `ensureFresh` on a `client_credentials` server with no session invokes `mintMcpClientCredentialsToken` once with `clientId`, `issuer`, `scope`, `serverUrl` and `clientSecret` equal to the issued vault key of `mcp-<serverId>`.
2. [unit] That mint receives the `fetch` that `createMcpOAuthFetch` returned for the instance's `mcpPrivateHosts()` value.
3. [unit] After a first mint answering `accessToken: 'cc-1'` and an `expiresAt`, a session exists whose `{ accessTokenFingerprint, accessTokenExpiresAt, status, connectedById }` equals `{ fingerprint('cc-1'), <that expiresAt>, 'connected', null }`.
4. [unit] After a mint answering `accessToken: 'cc-1'`, the session's `encryptedAccessToken` opens to `'cc-1'`.
5. [unit] `ensureFresh` on a `client_credentials` session whose cached token expires 10 minutes after the clock invokes `mintMcpClientCredentialsToken` zero times.
6. [unit] `ensureFresh` on a `client_credentials` server whose vault key `mcp-<serverId>` is missing invokes `mintMcpClientCredentialsToken` zero times.
7. [unit] When `mintMcpClientCredentialsToken` rejects with `McpAuthRequiredError` before the deadline, the session's `{ status, lastError, encryptedAccessToken }` equals `{ 'sign_in_required', 'client_credentials_refused', null }`.
8. [unit] When `mintMcpClientCredentialsToken` rejects after the deadline signal fired, the session's `status` and `encryptedAccessToken` are unchanged.
9. [unit] `ensureFresh` on a `client_credentials` session in `sign_in_required` with `lastAttemptAt` 10 s ago invokes `mintMcpClientCredentialsToken` zero times.
10. [unit] `ensureFresh` on a `client_credentials` session in `sign_in_required` with `lastAttemptAt` 60 s ago invokes `mintMcpClientCredentialsToken` once.
11. [unit] A successful mint on a session in `sign_in_required` leaves its `{ status, lastError }` equal to `{ 'connected', null }`.
12. [unit] A mint attempt sets the session's `lastAttemptAt` to the clock's time.
13. [integration] `ensureFresh` performing a mint inside an audit-coverage scope in throw mode resolves without `UnauditedWriteError`.
14. [unit] `ensureFresh` on a static server invokes `mintMcpClientCredentialsToken` and `refreshMcpOAuthSession` zero times.
15. [integration] When the server's `oauthIssuer` is changed by a PATCH after `ensureFresh` read the server and before `lockSession` took the session, the session keeps `status: 'sign_in_required'`.

### US-014

1. [unit] `currentGrant` on a connected `authorization_code` session whose access token `'at-1'` expires 10 minutes after `now` answers `{ kind: 'token', key: 'at-1', expiresAt: <that expiry>, fingerprint: <its fingerprint> }`.
2. [unit] `currentGrant` on a connected `client_credentials` session whose access token `'cc-1'` expires 10 minutes after `now` answers `{ kind: 'token', key: 'cc-1', expiresAt: <that expiry>, fingerprint: <its fingerprint> }`.
3. [unit] `currentGrant` on a connected session whose access token has no expiry answers `kind: 'token'` with `expiresAt: null`.
4. [unit] `currentGrant` on an `authorization_code` server with no session answers `{ kind: 'sign_in_required' }`.
5. [unit] `currentGrant` on an `authorization_code` session with `status: 'sign_in_required'` answers `{ kind: 'sign_in_required' }`.
6. [unit] `currentGrant` on a `client_credentials` session with `status: 'sign_in_required'` answers `{ kind: 'sign_in_required' }`.
7. [unit] `currentGrant` on a `client_credentials` server with no session answers `{ kind: 'none' }`.
8. [unit] `currentGrant` on a connected session whose token expires 60 s after `now` answers `{ kind: 'none' }`.
9. [unit] `currentGrant` on a static server answers `{ kind: 'not_oauth' }`.
10. [unit] `currentGrant` for a server id the project does not hold answers `{ kind: 'not_oauth' }`.
11. [unit] `currentGrant` performs no write.
12. [unit] `currentGrant` on a connected session whose `encryptedAccessToken` cannot be opened answers `{ kind: 'sign_in_required' }`.

### US-015

1. [unit] `SyncService.sync` with a provider request `mcp-docs` and `currentGrant` stubbed to answer `{ kind: 'token', key: 'at-1', expiresAt: now + 30 min, fingerprint: 'f1' }` answers a `ProviderKeyGrant` equal to `{ jobId, providerId: 'mcp-docs', key: 'at-1', expiresAt: <now + PROVIDER_KEY_LEASE_MS, ISO>, account: 'koda:oauth:docs', fingerprint: 'f1' }`.
2. [unit] With `currentGrant` answering a token that expires `now + 5 min`, the grant's `expiresAt` is `now + 4 min`.
3. [unit] With `currentGrant` answering a token with `expiresAt: null`, the grant's `expiresAt` is `now + PROVIDER_KEY_LEASE_MS`.
4. [unit] `SyncService.sync` with that request invokes the stubbed `ensureFresh` once with the job's project id, `'docs'` and the request's `refusedFingerprint`.
5. [unit] `SyncService.sync` invokes `ensureFresh` before the transaction manager's `run`.
6. [unit] With `currentGrant` answering `{ kind: 'sign_in_required' }`, `SyncService.sync` answers a `ProviderKeyError` for `mcp-docs` with reason `sign_in_required`.
7. [unit] With `currentGrant` answering `{ kind: 'none' }`, `SyncService.sync` answers a `ProviderKeyError` for `mcp-docs` with reason `none`.
8. [unit] With `currentGrant` answering `{ kind: 'not_oauth' }`, a provider request `mcp-docs` is answered with the vault key that `resolve` and `issueKey` give.
9. [unit] A provider request `openrouter` invokes `ensureFresh` and `currentGrant` zero times.
10. [unit] A provider request `mcp-docs` whose fence check fails invokes `ensureFresh` zero times.
11. [unit] A provider request `mcp-docs` whose job is not in a runner-held state invokes `ensureFresh` zero times.
12. [unit] With the vault off, a provider request `mcp-docs` invokes `ensureFresh` zero times.
13. [unit] With the vault off, a provider request `mcp-docs` answers a `ProviderKeyError` with reason `vault_off`.
14. [unit] With `ensureFresh` stubbed never to resolve, `SyncService.sync` resolves within `MCP_OAUTH_PREPASS_BUDGET_MS` on the injected clock.
15. [unit] A provider request `mcp-docs` for a THREAD job whose credential scope is `null` invokes `currentGrant` zero times.

### US-016

1. [integration] `findProjectMcp` for a project with an enabled OAuth server answers that server's entry with `auth: 'oauth'`.
2. [integration] `findProjectMcp` for a project with an enabled OAuth server answers that server's entry with `tokenHeader: null`.
3. [integration] `findProjectMcp` for a static server answers an entry without an `auth` key.
4. [unit] `withThreadMcp` with capabilities `{ threadMcpOAuth: true, threadMcpComposer: true }` keeps an `auth: 'oauth'` server.
5. [unit] `withThreadMcp` with capabilities lacking `threadMcpOAuth` drops an `auth: 'oauth'` server.
6. [unit] `withThreadMcp` with capabilities lacking `threadMcpOAuth` invokes `warn` once, with the dropped server's id and `'oauth'`.
7. [unit] `withThreadMcp` with capabilities lacking both flags, on a server with `transport: 'sse'` and `auth: 'oauth'`, invokes `warn` once, with its id and `'sse'`.
8. [unit] `withThreadMcp` with capabilities lacking `threadMcpOAuth` keeps a static server.
9. [unit] Placement for a native SESSION thread on a runner lacking `threadMcpOAuth` logs one `warn` reading `job <jobId> omitted OAuth MCP server <serverId>: runner lacks threadMcpOAuth`.

### US-017

1. [unit] `NaxCapabilityProbe.probe()` reports `threadMcpOAuth: true`.
2. [unit] `cleanThreadMcp` on a server entry carrying `auth: 'oauth'` and `tokenHeader: null` yields an entry with `auth: 'oauth'`.
3. [unit] `cleanThreadMcp` drops a server entry carrying `auth: 'oauth'` and `tokenHeader: 'X-Token'`.
4. [unit] `cleanThreadMcp` drops a server entry carrying `auth: 'basic'`.
5. [unit] `cleanThreadMcp` on a server entry without `auth` yields an entry without an `auth` key.

### US-018

1. [unit] `buildSyncRequest` with a provider request carrying `refusedFingerprint: 'f1'` answers a sync request whose provider request has `refusedFingerprint: 'f1'`.
2. [unit] `ProviderKeyCache.apply` with an error reason `sign_in_required` settles the waiting request with `{ kind: 'denied', reason: 'sign_in_required' }`.
3. [unit] `ProviderKeyCache.apply` with an error reason `sign_in_required` for a provider already served a grant settles with reason `sign_in_required`, not `revoked`.
4. [unit] `ProviderKeyCache.want('j1', 1, 'mcp-docs', { refusedFingerprint: 'f1' })` followed by `requests()` answers a request with `refusedFingerprint: 'f1'`.
5. [unit] After `want` with `refusedFingerprint: 'f1'` on an entry whose cached grant has fingerprint `'f1'` and 5 minutes left, `state()` answers `pending`.
6. [unit] `want` with `refusedFingerprint: 'f1'` on an entry whose request is already queued without one makes `requests()` carry `refusedFingerprint: 'f1'` for it.
7. [unit] `providerOAuthKey(job, 'mcp-docs', { refused: false })` with a cached grant that has 5 minutes left answers `{ kind: 'key', key, fingerprint }` with that grant's key and fingerprint.
8. [unit] `providerOAuthKey(job, 'mcp-docs', { refused: true })` with a cached grant of fingerprint `'f1'` that has 5 minutes left queues a request with `refusedFingerprint: 'f1'`.
9. [unit] `providerOAuthKey` answers `{ kind: 'sign_in_required' }` when the sync answers error reason `sign_in_required`.
10. [unit] `providerOAuthKey` answers `{ kind: 'unavailable' }` when the sync answers error reason `none`.
11. [unit] `providerOAuthKey` answers `{ kind: 'unavailable' }` when no answer arrives within `tuning.providerOAuthKeyWaitMs` on the injected clock.
12. [unit] `providerKeyReply` for a provider whose sync answer is `sign_in_required` answers `{ ok: false, reason: 'none' }`.
13. [unit] A thread run started through `ThreadJobRun` with a credential provider that has `providerOAuthKey` hands its session factory `providerKeys` whose `oauthKey('mcp-docs', { refused: true })` invokes `providerOAuthKey` with the job row, `'mcp-docs'` and `{ refused: true }`.
14. [unit] After the run is halted, `providerKeys.oauthKey('mcp-docs', { refused: false })` invokes `providerOAuthKey` zero times.
15. [unit] `providerOAuthKey` answers `{ kind: 'unavailable' }` when `releaseProviderKeys` for the job's epoch runs while it waits.

### US-019

1. [unit] `buildThreadMcp` with a project server `auth: 'oauth'` calls `createMcpPool` with an `auth` resolver that answers a hook for that server id.
2. [unit] That `auth` resolver answers `undefined` for a static project server's id.
3. [unit] `buildThreadMcp` with an OAuth project server invokes `tokens(serverId)` zero times for it.
4. [unit] `buildThreadMcp` with an OAuth project server passes `createMcpPool` a `servers` entry for it whose `headers` have no `Authorization` key.
5. [unit] The hook's `token()` answers `'at-1'` when `oauthTokens('docs', { refused: false })` answers `{ kind: 'key', key: 'at-1', fingerprint: 'f1' }`.
6. [unit] The hook's `token()` rejects with `McpAuthRequiredError` whose message is `sign-in required: connect it in the project settings (MCP servers)` when `oauthTokens` answers `{ kind: 'sign_in_required' }`.
7. [unit] The hook's `token()` rejects with an error that is not an `McpAuthRequiredError` and whose message is `no access token from koda for MCP server docs` when `oauthTokens` answers `{ kind: 'unavailable' }`.
8. [unit] The hook's `onUnauthorized()` invokes `oauthTokens('docs', { refused: true })` once.
9. [unit] After `onUnauthorized()` received `{ kind: 'key', key: 'at-2', fingerprint: 'f2' }`, the next `token()` answers `'at-2'`.
10. [unit] The hook's `onUnauthorized()` rejects with `McpAuthRequiredError` when `oauthTokens` answers `{ kind: 'sign_in_required' }`.
11. [unit] `serverStatus` for a project server whose latest pool event is `connect-failed` with `authRequired: true` and reason `R` answers an entry equal to `{ id, source: 'project', transport: 'http', state: 'dropped', reason: <R sanitized>, signInRequired: true }`.
12. [unit] `serverStatus` for a `connect-failed` event without `authRequired` answers an entry without a `signInRequired` key.
13. [unit] `buildJobMcpInput` wires `oauthTokens('docs', { refused: false })` to `ThreadProviderKeys.oauthKey('mcp-docs', { refused: false })`.
14. [unit] `buildJobMcpInput` with provider keys lacking `oauthKey` makes `oauthTokens` answer `{ kind: 'unavailable' }`.
15. [integration] A native thread session against a local MCP HTTP fixture on an allowlisted host, which answers 401 to bearer `'at-1'` and serves tools for bearer `'at-2'`, with `oauthTokens` answering `'at-1'` then `'at-2'`, writes an `mcp_status` entry with `state: 'attached'` for that server.

### US-020

1. [unit] `SettingsMcpCard` renders an Authentication select (`data-testid="mcp-auth-kind"`) whose selected value is `static` on a new server.
2. [unit] With Authentication `oauth`, the card renders the grant select (`data-testid="mcp-oauth-grant"`).
3. [unit] With Authentication `oauth`, the card renders the client id input (`data-testid="mcp-oauth-client-id"`).
4. [unit] With Authentication `oauth`, the card renders no vault token header input.
5. [unit] With grant `client_credentials`, the card renders the issuer input (`mcp-oauth-issuer`).
6. [unit] With grant `client_credentials`, the card renders a hint containing the vault key name `mcp-<serverId>`.
7. [unit] With grant `authorization_code`, the card renders no issuer input.
8. [unit] Saving a new static server posts a body without an `authKind` key.
9. [unit] Saving a new OAuth server with grant `authorization_code`, client id `c1` and an empty scope posts a body containing `authKind: 'oauth'`, `oauthGrant: 'authorization_code'`, `oauthClientId: 'c1'` and `tokenHeader: null`.
10. [unit] Editing an OAuth server and emptying its scope sends `oauthScope: null` in the PATCH body.
11. [unit] Editing an OAuth server, switching Authentication to `static` and leaving the token header empty sends a PATCH body containing `authKind: 'static'` and `tokenHeader: null`.
12. [unit] Saving a `client_credentials` server with no issuer shows the `projects.settings.mcp.oauth.issuerRequired` message.
13. [unit] Saving a `client_credentials` server with no issuer sends no request.
14. [unit] Saving a `client_credentials` server with no client id shows the `projects.settings.mcp.oauth.clientIdRequired` message.
15. [unit] Editing an existing OAuth server with `oauthClientId: 'c1'` fills the client id input with `c1`.

### US-021

1. [unit] An OAuth server with `oauthStatus.state: 'connected'` and `connectedByName: 'Ada'` renders a badge (`data-testid="mcp-oauth-status"`) whose text is the `projects.settings.mcp.oauth.connectedBy` message for `Ada`.
2. [unit] An OAuth server with `oauthStatus.state: 'sign_in_required'` renders the `projects.settings.mcp.oauth.needsSignIn` badge text.
3. [unit] An OAuth server with `oauthStatus.state: 'not_connected'` renders the `projects.settings.mcp.oauth.notConnected` badge text.
4. [unit] A static server renders no `mcp-oauth-status` badge.
5. [unit] An `authorization_code` server in `not_connected` renders a Connect button (`data-testid="mcp-oauth-connect"`).
6. [unit] An `authorization_code` server in `sign_in_required` renders a Reconnect button (`data-testid="mcp-oauth-reconnect"`).
7. [unit] An `authorization_code` server in `connected` renders a Reconnect button.
8. [unit] A `client_credentials` server renders no Connect button and no Reconnect button.
9. [unit] A server in `connected` renders a Disconnect button (`data-testid="mcp-oauth-disconnect"`).
10. [unit] A server in `not_connected` renders no Disconnect button.
11. [unit] With `project.mcp.connect` absent from the project permissions, an `authorization_code` server in `connected` renders no Reconnect button.
12. [unit] With `project.mcp.connect` absent from the project permissions, a server in `connected` renders no Disconnect button.

### US-022

1. [unit] Clicking Connect posts to `/projects/<slug>/mcp-servers/<serverId>/oauth/connect`.
2. [unit] After the connect post answers `{ authorizationUrl: 'https://auth.example.com/a' }`, the card calls `window.location.assign` with `'https://auth.example.com/a'`.
3. [unit] A connect refusal shows a toast with `extractApiError` of the error.
4. [unit] A connect refusal calls `window.location.assign` zero times.
5. [unit] Clicking Disconnect and accepting the confirm dialog sends `DELETE /projects/<slug>/mcp-servers/<serverId>/oauth`.
6. [unit] After that delete answers, the card fetches `/projects/<slug>/mcp-servers` again.
7. [unit] Clicking Disconnect and declining the confirm dialog sends no request.
8. [unit] The settings page opened with `?tab=project&mcpOAuth=connected&mcpServer=docs` shows a success toast with the `projects.settings.mcp.oauth.connectedToast` message for `docs`.
9. [unit] The settings page opened with `?mcpOAuth=failed&mcpOAuthError=wrong_user&mcpServer=docs` shows an error toast with the `projects.settings.mcp.oauth.error.wrong_user` message.
10. [unit] The settings page opened with `?mcpOAuth=failed&mcpOAuthError=bogus` shows an error toast with the `projects.settings.mcp.oauth.error.generic` message.
11. [unit] After showing the toast, the settings page calls `router.replace` with a query equal to `{ tab: 'project' }`.
12. [unit] The settings page opened without `mcpOAuth` shows no toast and calls `router.replace` zero times for it.
13. [unit] After the connect post answers `{ authorizationUrl: 'javascript:alert(1)' }`, the card calls `window.location.assign` zero times.

### US-023

1. [unit] `ThreadMcpStatus` renders a server with `state: 'dropped'` and `signInRequired: true` with the `fleet.threads.mcp.needsSignIn` text.
2. [unit] With `slug: 'proj'` and `project.update` in that project's permissions, that server row renders a link (`data-testid="mcp-sign-in-link"`) to `/proj/settings?tab=project`.
3. [unit] With `slug: 'proj'` and no `project.update`, that row renders no `mcp-sign-in-link`.
4. [unit] With `slug` empty, that row renders no `mcp-sign-in-link`.
5. [unit] With `slug` empty, the component passes `useProjectPermissionsFor` a getter that answers `null`.
6. [unit] `ThreadTimeline` with `slug: 'proj'` renders `ThreadMcpStatus` with `slug` `'proj'`.
7. [unit] A dropped server without `signInRequired` renders its `reason` and no `fleet.threads.mcp.needsSignIn` text.
