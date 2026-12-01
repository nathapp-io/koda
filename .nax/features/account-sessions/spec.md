# SPEC: Account sessions (device, IP, last active; sign out one or all others)

## Summary

Feature 2 of 3 for UI audit item R3-50 (`docs/ux/redesign/AUDIT-2026-11.md`, ruled 2026-11-30: a full account page). The owner split R3-50 into three features shipped in order: account-profile (merged, #559), **account-sessions** (this spec), then account-2fa.

This feature delivers:

1. **API, capture.** Every session start (login, register, invite acceptance) records the client's User-Agent and IP on the `AuthSession` row, and every refresh rotation records the session's last-active time and latest IP.
2. **API, list and revoke.** `GET /api/auth/sessions` lists the caller's live sessions. `DELETE /api/auth/sessions/:id` signs out one other session. `POST /api/auth/sessions/revoke-others` signs out every other session. Two new implicit own-data keys gate them: `session.read` and `session.revoke`.
3. **Web.** `/settings/account` gains a Sessions section: one row per live session with device ("Chrome on Mac OS", parsed with `ua-parser-js` 1.x), IP, last active and signed-in time. The current session is marked "This device". Every other session has a Sign out button, and a "Sign out all other sessions" button sits below the list.

## Motivation

- **R3-50:** the account page has no session view. A user who signed in on a shared or lost machine cannot see it or end it; the only remedy today is changing the password, which ends every other session as a side effect.
- **Data gap:** `AuthSession` stores only `userId`, `createdAt`, `expiresAt` and revocation fields. The client's User-Agent exists only as a sha256 hash on `RefreshToken.usedUaHash` (for lost-response recovery), so there is nothing to show a user about which device a session belongs to.

## Design

### Owner decisions (2026-11-30)

- Device text is parsed on the web with `ua-parser-js` **1.x** (MIT). Version 2.x is AGPL-3.0 and is not allowed. The API stores the raw User-Agent, capped at 512 characters.
- "Last active" is set at sign-in and updated on each refresh rotation (about every 15 minutes, the access-token lifetime). Ordinary API requests do not write it.
- From the list a user can sign out any **other** session and all other sessions at once. The current session is marked and is ended with the existing Sign out (`POST /auth/logout`), never from the list.
- Users manage only their own sessions. An admin view of another user's sessions is out of scope.

### Integration

Read only (verified, unchanged):

- `apps/api/src/auth/sessions/refresh-client.ts`: `RefreshRequestLike { headers: Record<string, string | string[] | undefined>; socket?: { remoteAddress?: string } }`; `refreshClientFrom(req)` reads the first User-Agent header value and the IP from `getClientIp(req)` (`@nathapp/nestjs-common`, trusted-proxy aware, falls back to `socket.remoteAddress`).
- `apps/api/src/auth/sessions/auth-session.service.ts`: `AuthSessionService.revokeAllForUser(userId, reason, now, exceptSessionId?): Promise<string[]>` (returns the revoked ids); `isActive(sessionId, now)`.
- `apps/api/src/auth/sessions/prisma-auth-session.repository.ts`: `revokeOwnedSession(sessionId, userId, reason, now): Promise<boolean>` (true only when the row belongs to `userId` and was live); `revokeActiveSessionsOfUser(...)`.
- `apps/api/src/auth/token-version.cache.ts`: `authSessionCacheKey(id)`, `withAuthSessionCacheLock(id, fn)`. `JwtAuthProvider` caches each session's activity for 60 s under `authSessionCacheKey(sid)`; every revoke evicts it with `withAuthSessionCacheLock(id, () => this.cache.invalidate(authSessionCacheKey(id)))` (see `AuthService.logout` and `AuthService.changePassword`).
- `apps/api/src/auth/principal/koda-principal.types.ts`: `isUserPrincipal(principal)`; a user principal carries `sessionId` only when its access token has a `sid` claim.
- `apps/api/src/auth/auth.service.ts`: `AuthService.logout` and `changePassword` record audit entries through `this.audit.audited(work, () => ({ key, resourceType: 'user', resourceId, projectId: null, summary }))`.
- `apps/web/lib/local-dates.ts`: `useLocalDates(i18n).dateTime(iso)`.
- `apps/web/composables/useConfirm.ts`: `useConfirm().confirm({ title, body?, confirmLabel?, destructive? }): Promise<boolean>`.
- `apps/web/composables/useAppToast.ts`: `useAppToast()` returns `{ success, error }` only.

Changed (the baseline only locates the code; implement the target):

- `apps/api/prisma/schema.prisma`, model `AuthSession`
  - Baseline: `id, userId, createdAt, expiresAt, revokedAt, revokedReason, tokens`; the `revokedReason` comment lists `logout | reuse | password-change | password-reset`.
  - Target: adds `userAgent String?`, `ip String?`, `lastActiveAt DateTime @default(now())`; the `revokedReason` comment also lists `user-revoke`.
- New migration `apps/api/prisma/migrations/20261220090000_auth_session_client/migration.sql`: `ALTER TABLE "AuthSession" ADD COLUMN "userAgent" TEXT, ADD COLUMN "ip" TEXT, ADD COLUMN "lastActiveAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;` followed by `UPDATE "AuthSession" SET "lastActiveAt" = "createdAt";` so existing rows read their sign-in time as last active.
- `apps/api/src/auth/sessions/auth-session.domain.ts`
  - Baseline: `AuthSessionDomain { id, userId, createdAt, expiresAt, revokedAt, revokedReason }`; `NewAuthSession { id, userId, expiresAt }`; `SessionRevokeReason = 'logout' | 'reuse' | 'password-change' | 'password-reset'`.
  - Target: `AuthSessionDomain` adds `userAgent: string | null; ip: string | null; lastActiveAt: Date`; `NewAuthSession` adds `userAgent: string | null; ip: string | null`; `SessionRevokeReason` adds `'user-revoke'`.
- `apps/api/src/auth/sessions/refresh-client.ts`
  - Target: adds `export interface SessionClient { userAgent: string | null; ip: string | null }`, `export const SESSION_USER_AGENT_MAX = 512`, and `export function sessionClientFrom(req: RefreshRequestLike): SessionClient`. It takes the first User-Agent header value, keeps its first 512 UTF-16 code units (`slice(0, 512)`), maps an absent or empty value to `null`, and reads the IP from `getClientIp(req)`, mapping an absent or empty value to `null`.
- `apps/api/src/auth/sessions/auth-session.service.ts`
  - Baseline: `start(input: { userId; sessionId; tokenId; expiresAt }, fence?)`; `rotate(...)` calls `this.sessions.slideExpiry(sessionId, nextExpiresAt, now)`.
  - Target: `start(input: { userId; sessionId; tokenId; expiresAt; client: SessionClient }, fence?)` writes `userAgent` and `ip` from `input.client`. `rotate` calls `slideExpiry(sessionId, nextExpiresAt, now, input.client.ip)`. New `listActive(userId: string, now: Date): Promise<AuthSessionDomain[]>` (US-003) and `revokeLive(sessionId: string, userId: string, reason: SessionRevokeReason, now: Date): Promise<boolean>` (US-004).
- `apps/api/src/auth/sessions/prisma-auth-session.repository.ts`
  - Baseline: `slideExpiry(sessionId, expiresAt, now)` updates `expiresAt` only.
  - Target: `slideExpiry(sessionId, expiresAt, now, ip: string | null)` also sets `lastActiveAt: now`, and sets `ip` only when `ip` is not null. `createSession` writes `userAgent` and `ip`. `toDomain` maps the three new columns. New `listActiveSessionsOfUser(userId, now)`: live rows only (`revokedAt: null`, `expiresAt > now`), ordered by `lastActiveAt` descending, then `id` ascending. New `revokeOwnedLiveSession(sessionId, userId, reason, now): Promise<boolean>`: one conditional update on `{ id, userId, revokedAt: null, expiresAt > now }`; the affected count is the answer. The existing `revokeOwnedSession` (used by logout) is unchanged.
- `apps/api/src/auth/auth.service.ts`
  - Baseline: `register(dto)`, `login(dto)`, `issueSession(user, fence?)`.
  - Target: `register(dto, client: SessionClient)`, `login(dto, client: SessionClient)`, `issueSession(user, client: SessionClient, fence?)` pass `client` to `authSessions.start`. New `listSessions(principal, now)` (US-003), `revokeSession(principal, sessionId)` (US-004) and `revokeOtherSessions(principal)` (US-005).
- `apps/api/src/auth/auth.controller.ts`: `register` and `login` add `@Req() req: RefreshRequestLike` and pass `sessionClientFrom(req)`. The three new session routes are added (US-003, US-004, US-005).
- `apps/api/src/projects/invites/invite-acceptance.service.ts`: `accept(token, dto)` becomes `accept(token, dto, client: SessionClient)` and calls `this.auth.issueSession(user, client)`. `apps/api/src/projects/invites/public-invites.controller.ts` `accept` adds `@Req() req: RefreshRequestLike` and passes `sessionClientFrom(req)`.
- `apps/api/src/permissions/catalog.ts`: `IMPLICIT_KEYS` and `NEW_KEY_SCOPES` (`'any'`) gain `session.read` (US-003) and `session.revoke` (US-004), the same shape as `auth.me.update`. `RequiresGuard` and `AuditRecorder.record` both refuse a key missing from the catalog, so each key lands in the same story as its route and audit call.
- `apps/web/pages/settings/account.vue`
  - Baseline: one `<section class="max-w-md space-y-8">` holding the title, Profile and Change password.
  - Target: the outer section widens to `max-w-3xl`; the Profile and Change password blocks each keep `max-w-md`; the new `AccountSessions` component renders after the Change password block at the full section width.

### API: session routes

All three routes are on `AuthController` (`@Controller('auth')`), declare `@UseGuards(RequiresGuard)`, and use the implicit keys below. Each refuses with `AuthException({}, 'auth')` (401) when the principal is not a user principal or carries no `sessionId` (an agent API key, or a legacy access token without `sid`), the same refusal `changePassword` uses.

| Route | Key | Success |
|:---|:---|:---|
| `GET /auth/sessions` | `session.read` | 200, `SessionDto[]` |
| `DELETE /auth/sessions/:id` | `session.revoke` | 200, `{}` |
| `POST /auth/sessions/revoke-others` | `session.revoke` | 200, `{ revoked: number }` |

`SessionDto` (new, `apps/api/src/auth/dto/session.dto.ts`) has exactly six fields: `id: string`, `userAgent: string | null`, `ip: string | null`, `createdAt: string` (ISO), `lastActiveAt: string` (ISO), and `current: boolean` (true only for the row whose id is the caller's `sessionId`).

`DELETE /auth/sessions/:id`:

1. `:id` equal to the caller's `sessionId` answers `ValidationAppException({}, 'auth.sessionCurrent')` (400) and writes nothing.
2. Otherwise, inside `this.audit.audited(...)`, call `authSessions.revokeLive(id, principal.id, 'user-revoke', now)`. When it answers false (unknown id, another user's session, already revoked, or expired), throw `NotFoundAppException({}, 'auth.sessionNotFound')` (404) inside the audited work, so the transaction rolls back and no audit entry is written.
3. On success the audit entry is `{ key: 'session.revoke', resourceType: 'user', resourceId: principal.id, projectId: null, summary: 'session revoked' }`. After commit, the revoked session's activity cache is evicted with `withAuthSessionCacheLock`.

`POST /auth/sessions/revoke-others`: inside `this.audit.audited(...)`, call `authSessions.revokeAllForUser(principal.id, 'user-revoke', now, principal.sessionId)`. The audit entry is `{ key: 'session.revoke', resourceType: 'user', resourceId: principal.id, projectId: null, summary: 'other sessions revoked: <n>' }`, recorded even when `n` is 0. After commit, each revoked id's activity cache is evicted. The response is `{ revoked: n }`.

API i18n (`apps/api/src/i18n/en/auth.json` and `zh/auth.json`): `sessionNotFound: { "404": "Session not found" }` (zh `会话不存在`), and `sessionCurrent: { "-2": "Use Sign out to end the current session", "400": "Use Sign out to end the current session" }` (zh: the same two codes, each `请使用“退出登录”结束当前会话`), following the `invites.roleRequired` shape.

### Web: Sessions section

New `apps/web/lib/session-device.ts`: `describeSessionDevice(userAgent: string | null): { browser: string | null; os: string | null }`. It returns `new UAParser(userAgent).getResult()` browser name and OS name, each mapped from `undefined` to `null`, and both `null` for a null or empty input. Verified against `ua-parser-js@1.0.41`:

| User-Agent | browser | os |
|:---|:---|:---|
| `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36` | `Chrome` | `Mac OS` |
| `Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0` | `Firefox` | `Windows` |
| `koda-cli/1.0` | `null` | `null` |

New `apps/web/components/AccountSessions.vue`, rendered by `pages/settings/account.vue` below Change password. The component renders its own `h2` heading `t('auth.account.sessions.title')`; the page adds no heading for it. `lib/session-device.ts` imports the parser as `import { UAParser } from 'ua-parser-js'`. Every request path that carries an id is built with `apiPath` (`apps/web/lib/api-path.ts`), for example ``apiPath`/auth/sessions/${id}` ``.

- On mount it calls `$api.get('/auth/sessions')` and renders one row (`data-testid="account-session-row"`) per returned session, in API order.
- Row device label:
  - browser and os both present: `t('auth.account.sessions.device', { browser, os })` ("{browser} on {os}");
  - only one present: that value alone;
  - neither: `t('auth.account.sessions.unknownDevice')`.
- Row details: the IP, or `t('auth.account.sessions.unknownIp')` when null; `t('auth.account.sessions.lastActive', { time: dateTime(lastActiveAt) })` and `t('auth.account.sessions.signedIn', { time: dateTime(createdAt) })`, both through `useLocalDates`.
- The `current` row shows a badge `t('auth.account.sessions.thisDevice')` and no Sign out button. Every other row has a Sign out button (`data-testid="account-session-revoke"`) labelled `t('auth.account.sessions.revoke')`.
- Row Sign out: `useConfirm().confirm({ title: t('auth.account.sessions.revokeTitle'), body: <device label>, confirmLabel: t('auth.account.sessions.revoke'), destructive: true })`. On true, `$api.delete('/auth/sessions/<id>')`, then `toast.success(t('auth.account.sessions.revoked'))` and reload the list. On an error, `toast.error(extractApiError(err))` and keep the row.
- "Sign out all other sessions" button (`data-testid="account-sessions-revoke-others"`, labelled `t('auth.account.sessions.revokeOthers')`) renders only when at least one non-current session is listed. It confirms with `title: t('auth.account.sessions.revokeOthersTitle')`, `confirmLabel: t('auth.account.sessions.revokeOthers')`, `destructive: true`; on true, `$api.post('/auth/sessions/revoke-others')`, then `toast.success(t('auth.account.sessions.othersRevoked', { count: revoked }))` and reload. On an error, `toast.error(extractApiError(err))`.
- A failed list load shows `t('auth.account.sessions.loadFailed')` with `role="alert"` and a Retry button labelled `t('common.retry')` (existing key, en "Retry", zh "重试") that calls the list again.

Web i18n keys, each added by the story that first renders it (en and zh, targeted inserts under `auth.account.sessions`):

| Story | Keys |
|:---|:---|
| US-006 | `device`, `unknownDevice` |
| US-007 | `title`, `unknownIp`, `lastActive`, `signedIn`, `thisDevice`, `loadFailed`, `revoke` |
| US-008 | `revokeTitle`, `revoked`, `revokeOthers`, `revokeOthersTitle`, `othersRevoked` |

`apps/web/tests/i18n/used-keys-exist.spec.ts` requires every literal `t('...')` key in source to exist in both locales, which is why each key lands with its first use.

Web tests mount with `tests/helpers/mount-sfc.ts` (`mountSfc(webFile(...), { components, globals })`, as `tests/pages/account-profile.spec.ts` does). It registers only real `components/fleet/*`, so `Button` and `Badge` come from `components:` stubs, and the page test stubs `AccountSessions`. `globals` supplies `useApi` (a stubbed `$api`), `useAppToast` (a recorder), `useConfirm` (a stub whose `confirm` is a spy) and `useI18n`, whose `t` is a spy that records `(key, params)` and returns the key, so an AC on a translated label asserts the key together with its parameters.

### Failure Handling

| Failure | Behaviour | Owner |
|:---|:---|:---|
| Request has no User-Agent / no resolvable IP | Stored as `null`; the web shows "Unknown device" / "Unknown IP" | US-001, US-007 |
| User-Agent over 512 characters | First 512 characters stored | US-001 |
| Refresh presents no IP | `lastActiveAt` updated, stored `ip` kept | US-002 |
| Session list or revoke by an agent or a token without `sid` | 401 `auth` | US-003, US-004, US-005 |
| Revoke of the current session | 400 `auth.sessionCurrent`, nothing written | US-004 |
| Revoke of an unknown, foreign, revoked or expired session | 404 `auth.sessionNotFound`, nothing written, no audit entry | US-004 |
| Web list load fails | Inline alert with Retry | US-007 |
| Web revoke fails | Error toast, row kept | US-008 |

## Out of Scope

- An admin view to list or revoke another user's sessions; users manage only their own.
- Updating `lastActiveAt` on ordinary API requests; it moves only at sign-in and on refresh rotation.
- Revoking the current session from the Sessions list; the existing Sign out (`POST /auth/logout`) ends it.
- `ua-parser-js` 2.x or later (AGPL-3.0); only the MIT-licensed 1.x line (`~1.0.41`) may be added.
- Storing the User-Agent hash or IP of a refresh token (`RefreshToken.usedUaHash`, `usedIp`) differently; the lost-response recovery binding is unchanged.
- Geolocating IP addresses or showing a location.
- Paginating or capping `GET /auth/sessions`; a user has few live sessions, and expired ones are excluded.
- Deleting expired or revoked `AuthSession` rows (retention).
- Showing sessions in the CLI; the generated CLI client is gitignored and only `openapi.json` is regenerated.
- Notifying the user (email or in-app) when a session is revoked or a new sign-in happens.
- Backfilling `userAgent` or `ip` for sessions created before this feature; they show "Unknown device" and "Unknown IP" until they end.
- A new race test for a refresh rotation racing a `user-revoke`; the existing conditional updates already decide it (`slideExpiry` writes nothing on a revoked session, and the revoke writes only a live row), as for logout.
- Keeping `lastActiveAt` and `ip` unchanged for a parallel refresh inside the 30-second reuse grace window or a lost-response recovery; `slideExpiry` runs first in every rotation that finds the session live, so those paths update them too.

## Stories

### US-001: Record the client on each new session

No dependencies. Workdir: `apps/api`.

Add the three `AuthSession` columns and the migration, `SessionClient` and `sessionClientFrom`, and pass the client from login, register and invite acceptance into `AuthSessionService.start`, which writes `userAgent` and `ip`.

### US-002: Refresh rotation updates last active and IP

Depends on US-001. Workdir: `apps/api`.

`AuthSessionService.rotate` passes `client.ip` to `slideExpiry`, which also sets `lastActiveAt` to the rotation's `now` and the IP when one was presented.

### US-003: List the caller's live sessions

Depends on US-001. Workdir: `apps/api`.

`GET /auth/sessions` with the implicit key `session.read`, the `SessionDto`, `AuthSessionService.listActive` and the repository query.

### US-004: Revoke one other session

Depends on US-003. Workdir: `apps/api`.

`DELETE /auth/sessions/:id` with the implicit key `session.revoke`, the `user-revoke` reason, `AuthSessionService.revokeLive` and `revokeOwnedLiveSession`, the audit entry, cache eviction, and the two API i18n messages.

### US-005: Revoke all other sessions

Depends on US-004. Workdir: `apps/api`.

`POST /auth/sessions/revoke-others` (key `session.revoke` from US-004), its audit entry and cache eviction.

### US-006: Web device description helpers

No dependencies. Workdir: `apps/web`.

Adds ua-parser-js `~1.0.41` (dependency) and @types/ua-parser-js (devDependency) to `apps/web/package.json`, and `lib/session-device.ts` with `describeSessionDevice(userAgent: string | null): { browser: string | null; os: string | null }` and `sessionDeviceLabel(device: { browser: string | null; os: string | null }, t: (key: string, params?: Record<string, unknown>) => string): string`. The label is `t('auth.account.sessions.device', { browser, os })` when both are present, the one value alone when only one is present, and `t('auth.account.sessions.unknownDevice')` when neither is. Adds those two keys in en and zh.

### US-007: Web Sessions section lists sessions

Depends on US-003, US-006. Workdir: `apps/web`.

`AccountSessions.vue` with the list, device labels, details, the This device badge and the load-failure state, rendered on the account page; the `auth.account.sessions` display keys in en and zh.

### US-008: Web Sessions section sign-out actions

Depends on US-005, US-007. Workdir: `apps/web`.

Row Sign out and "Sign out all other sessions" with confirmation, toasts and reload; the action keys in en and zh; records R3-50 progress in the audit doc and master plan.

### US-009: Endpoint e2e coverage for the session routes

Depends on US-005. Workdir: `apps/api`.

Adds a happy path and one error case for each of the three routes to `test/e2e/api-endpoint/endpoint.e2e.spec.ts`, as the api-testing rule requires for endpoint changes. Cases that revoke run as a freshly registered user (the pattern of the password-change lifecycle case in that file), never with the suite's shared user token.

### Context Files

**US-001**
- `apps/api/src/auth/sessions/auth-session.service.ts`
- `apps/api/src/auth/sessions/refresh-client.ts`
- `apps/api/src/auth/auth.service.ts`
- `apps/api/src/projects/invites/invite-acceptance.service.ts`
- `apps/api/test/integration/auth/session-issuance.integration.spec.ts`

**US-002**
- `apps/api/src/auth/sessions/auth-session.service.ts`
- `apps/api/src/auth/sessions/prisma-auth-session.repository.ts`
- `apps/api/test/integration/auth/refresh-rotation.integration.spec.ts`

**US-003**
- `apps/api/src/auth/auth.controller.ts`
- `apps/api/src/permissions/catalog.ts`
- `apps/api/test/integration/auth/profile-update.integration.spec.ts`
- `apps/api/test/integration/projects/project-role-permissions.integration.spec.ts`

**US-004**
- `apps/api/src/auth/auth.service.ts`
- `apps/api/src/auth/token-version.cache.ts`
- `apps/api/test/integration/auth/session-logout.integration.spec.ts`
- `apps/api/src/i18n/en/invites.json`
- `apps/api/test/integration/auth/session-list.integration.spec.ts` — created by US-003, used here for fixtures

**US-005**
- `apps/api/src/auth/auth.service.ts`
- `apps/api/test/integration/auth/session-revoke.integration.spec.ts` — created by US-004, used here for fixtures

**US-006**
- `apps/web/lib/local-dates.ts`

**US-007**
- `apps/web/pages/settings/account.vue`
- `apps/web/tests/pages/account-profile.spec.ts`
- `apps/web/tests/helpers/mount-sfc.ts`
- `apps/web/lib/session-device.ts` — created by US-006, used here

**US-009**
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts`
- `apps/api/src/auth/auth.controller.ts`

**US-008**
- `apps/web/components/AccountSessions.vue` — created by US-007, extended here
- `apps/web/tests/pages/account-sessions.spec.ts` — created by US-007, extended here
- `apps/web/composables/useConfirm.ts`
- `apps/web/tests/helpers/mount-sfc.ts`

### Creates

**US-001**
- `apps/api/prisma/migrations/20261220090000_auth_session_client/migration.sql`
- `apps/api/src/auth/sessions/session-client.spec.ts`
- `apps/api/test/integration/auth/session-client.integration.spec.ts`

**US-002**
- `apps/api/test/integration/auth/session-last-active.integration.spec.ts`

**US-003**
- `apps/api/src/auth/dto/session.dto.ts`
- `apps/api/test/integration/auth/session-list.integration.spec.ts`

**US-004**
- `apps/api/test/integration/auth/session-revoke.integration.spec.ts`

**US-005**
- `apps/api/test/integration/auth/session-revoke-others.integration.spec.ts`

**US-006**
- `apps/web/lib/session-device.ts`
- `apps/web/tests/lib/session-device.spec.ts`

**US-007**
- `apps/web/components/AccountSessions.vue`
- `apps/web/tests/pages/account-sessions.spec.ts`

**US-008**
None.

**US-009**
None.

### Modifies

**US-001**
- `apps/api/prisma/schema.prisma` — `AuthSession` gains `userAgent`, `ip` and `lastActiveAt`.
- `apps/api/src/auth/sessions/auth-session.domain.ts` — `AuthSessionDomain` and `NewAuthSession` gain the client fields.
- `apps/api/src/auth/sessions/auth-session.service.ts` — `start` takes a required `client` and passes it to `createSession`.
- `apps/api/src/auth/sessions/prisma-auth-session.repository.ts` — `createSession` and `toDomain` carry the new columns.
- `apps/api/src/auth/sessions/refresh-client.ts` — adds `SessionClient`, `SESSION_USER_AGENT_MAX` and `sessionClientFrom`.
- `apps/api/src/auth/sessions/auth-session.service.spec.ts` — its `start` calls and `createSession` expectations pin the old input; they gain `client: { userAgent: null, ip: null }` (or a named client), and every other assertion stays.
- `apps/api/test/integration/auth/auth-sessions.integration.spec.ts` — its `sessions.start({ userId, sessionId, tokenId, expiresAt })` fixture call omits the now-required `client`; it gains `client: { userAgent: null, ip: null }`, and every assertion stays.
- `apps/api/test/integration/auth/session-logout.integration.spec.ts` — its three `sessions.start({ ... })` fixture calls omit the now-required `client`; each gains `client: { userAgent: null, ip: null }`, and every assertion stays.
- `apps/api/src/auth/auth.service.ts` — `login`, `register` and `issueSession` take a `SessionClient`.
- `apps/api/src/auth/auth.service.spec.ts` — its `login`, `register` and `issueSession` calls and its `authSessions.start` expectations pin the old arguments; they gain the client argument and the `client` field, and every other assertion stays.
- `apps/api/src/auth/auth.controller.ts` — `login` and `register` read the request and pass `sessionClientFrom(req)`.
- `apps/api/src/auth/auth.controller.spec.ts` — its login and register handler calls and their service expectations pin one argument; they gain the request and the client argument.
- `apps/api/src/projects/invites/invite-acceptance.service.ts` — `accept` takes a `SessionClient` and passes it to `issueSession`.
- `apps/api/src/projects/invites/public-invites.controller.ts` — `accept` reads the request and passes `sessionClientFrom(req)`.
- `apps/api/src/projects/invites/invite-acceptance.service.spec.ts` — its `accept` calls and `issueSession` expectations pin the old arguments; they gain the client argument.
- `apps/api/src/projects/invites/public-invites.controller.spec.ts` — its accept handler calls pin two arguments; they gain the request.

**US-002**
- `apps/api/src/auth/sessions/auth-session.service.ts` — `rotate` passes `input.client.ip` to `slideExpiry`.
- `apps/api/src/auth/sessions/prisma-auth-session.repository.ts` — `slideExpiry` takes `ip` and also sets `lastActiveAt`.
- `apps/api/src/auth/sessions/auth-session.service.spec.ts` — its `slideExpiry` expectations pin three arguments; they gain the client IP, and every other assertion stays.

**US-003**
- `apps/api/src/auth/sessions/auth-session.service.ts` — adds `listActive`.
- `apps/api/src/auth/sessions/prisma-auth-session.repository.ts` — adds `listActiveSessionsOfUser`.
- `apps/api/src/auth/auth.service.ts` — adds `listSessions`.
- `apps/api/src/auth/auth.controller.ts` — adds the GET /auth/sessions route.
- `apps/api/src/permissions/catalog.ts` — `session.read` joins `IMPLICIT_KEYS` and `NEW_KEY_SCOPES` as `'any'`.
- `apps/api/src/permissions/catalog.spec.ts` — its `IMPLICIT_KEY_LIST` and `NEW_KEY_SCOPES` mirrors pin the old catalog; both gain `session.read`.
- `apps/api/src/permissions/role-matrix.spec.ts` — the AC-2 per-row cell count pins 254; it becomes 255.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — the matrix snapshot gains the `session.read` column; regenerate it with the role-matrix spec's update mode.
- `openapi.json` — regenerate with bun run api:export-spec for the new route and `SessionDto`.

**US-004**
- `apps/api/src/auth/sessions/auth-session.domain.ts` — `SessionRevokeReason` gains `'user-revoke'`.
- `apps/api/prisma/schema.prisma` — the `AuthSession.revokedReason` comment lists `user-revoke`.
- `apps/api/src/auth/sessions/auth-session.service.ts` — adds `revokeLive`.
- `apps/api/src/auth/sessions/prisma-auth-session.repository.ts` — adds `revokeOwnedLiveSession`.
- `apps/api/src/auth/auth.service.ts` — adds `revokeSession`.
- `apps/api/src/auth/auth.controller.ts` — adds the DELETE /auth/sessions/:id route.
- `apps/api/src/i18n/en/auth.json` — adds `sessionNotFound` and `sessionCurrent`.
- `apps/api/src/i18n/zh/auth.json` — adds `sessionNotFound` and `sessionCurrent`.
- `apps/api/src/permissions/catalog.ts` — `session.revoke` joins `IMPLICIT_KEYS` and `NEW_KEY_SCOPES` as `'any'`.
- `apps/api/src/permissions/catalog.spec.ts` — its `IMPLICIT_KEY_LIST` and `NEW_KEY_SCOPES` mirrors gain `session.revoke`.
- `apps/api/src/permissions/role-matrix.spec.ts` — the AC-2 per-row cell count pins 255; it becomes 256.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — the matrix snapshot gains the `session.revoke` column; regenerate it with the role-matrix spec's update mode.
- `openapi.json` — regenerate with bun run api:export-spec for the new route.

**US-005**
- `apps/api/src/auth/auth.service.ts` — adds `revokeOtherSessions`.
- `apps/api/src/auth/auth.controller.ts` — adds the POST /auth/sessions/revoke-others route.
- `openapi.json` — regenerate with bun run api:export-spec for the new route.

**US-006**
- `apps/web/package.json` — adds ua-parser-js ~1.0.41 to dependencies and @types/ua-parser-js to devDependencies.
- `bun.lock` — lockfile update from bun install for the two packages.
- `apps/web/i18n/locales/en.json` — adds `auth.account.sessions.device` and `auth.account.sessions.unknownDevice` (targeted insert, file not reformatted).
- `apps/web/i18n/locales/zh.json` — adds the same two keys in Chinese (targeted insert, file not reformatted).
- `apps/web/tests/i18n/passwords-locale-parity.spec.ts` — its closed-world list of `auth.account` keys (`Object.keys(locale.auth.account).sort()`) pins the current 23 keys; append `sessions` to the expected list, and every other assertion stays.

**US-007**
- `apps/web/pages/settings/account.vue` — widens the outer section to `max-w-3xl`, keeps `max-w-md` on the Profile and Change password blocks, and renders `AccountSessions` after Change password.
- `apps/web/i18n/locales/en.json` — adds `title`, `unknownIp`, `lastActive`, `signedIn`, `thisDevice`, `loadFailed` and `revoke` under `auth.account.sessions` (targeted insert, file not reformatted).
- `apps/web/i18n/locales/zh.json` — adds the same seven keys in Chinese (targeted insert, file not reformatted).

**US-008**
- `apps/web/i18n/locales/en.json` — adds `revokeTitle`, `revoked`, `revokeOthers`, `revokeOthersTitle` and `othersRevoked` under `auth.account.sessions` (targeted insert).
- `apps/web/i18n/locales/zh.json` — adds the same five keys in Chinese (targeted insert).
- `docs/ux/redesign/AUDIT-2026-11.md` — the R3-50 row records that account-sessions is done and account-2fa remains.
- `docs/ux/redesign/MASTER-PLAN.md` — the R3-50 entry records account-sessions as done.

**US-009**
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — adds cases for the three session routes; existing cases stay.

### Seams

- US-002 and US-003 read the `userAgent`, `ip` and `lastActiveAt` fields that US-001 adds to `AuthSessionDomain`; US-003's login-then-list AC proves a login's captured client reaches the list.
- US-007 consumes `GET /auth/sessions` (`SessionDto`, US-003) and `sessionDeviceLabel` (US-006); US-008 consumes `DELETE /auth/sessions/:id` (US-004) and `POST /auth/sessions/revoke-others` (US-005). The web tests stub `$api` and assert the exact paths and the response shape `{ revoked: number }`.

## Acceptance Criteria

### US-001

1. [unit] `sessionClientFrom` with headers `{ 'user-agent': 'Mozilla/5.0 Test' }` and `socket.remoteAddress` `'203.0.113.7'` returns `userAgent` `'Mozilla/5.0 Test'`.
2. [unit] `sessionClientFrom` with headers `{ 'user-agent': 'Mozilla/5.0 Test' }` and `socket.remoteAddress` `'203.0.113.7'` returns `ip` `'203.0.113.7'`.
3. [unit] `sessionClientFrom` with a `user-agent` header given as the array `['first-agent', 'second-agent']` returns `userAgent` `'first-agent'`.
4. [unit] `sessionClientFrom` with a 600-character User-Agent returns a `userAgent` equal to that string's first 512 characters.
5. [unit] `SESSION_USER_AGENT_MAX` equals 512.
6. [unit] `sessionClientFrom` with no `user-agent` header and no `socket` returns `{ userAgent: null, ip: null }`.
7. [unit] `sessionClientFrom` with `user-agent` `''` returns `userAgent` `null`.
8. [unit] `AuthSessionService.start` with `client` `{ userAgent: 'ua-x', ip: '192.0.2.1' }` calls the repository's `createSession` with `userAgent` `'ua-x'` and `ip` `'192.0.2.1'`.
9. [integration] `POST /api/auth/login` with valid credentials and header `user-agent: koda-session-test/1.0` creates an `AuthSession` row whose `userAgent` is `'koda-session-test/1.0'`.
10. [integration] `POST /api/auth/login` with valid credentials creates an `AuthSession` row whose `ip` is not null.
11. [integration] `POST /api/auth/login` with valid credentials creates an `AuthSession` row whose `lastActiveAt` is within 1 second of its `createdAt`.
12. [integration] `POST /api/auth/register` with header `user-agent: koda-register-test/1.0` creates an `AuthSession` row whose `userAgent` is `'koda-register-test/1.0'`.
13. [integration] `POST /api/invites/<token>/accept` for a pending invite with header `user-agent: koda-invite-test/1.0` creates an `AuthSession` row for the new user whose `userAgent` is `'koda-invite-test/1.0'`.

Verification note: the migration is applied by `bunx prisma migrate deploy` in CI; from `apps/api`, `bunx prisma migrate diff --from-migrations prisma/migrations --to-schema-datamodel prisma/schema.prisma --shadow-database-url <test database url>` reports no difference.

### US-002

1. [unit] `AuthSessionService.rotate` with `client.ip` `'198.51.100.4'` calls the repository's `slideExpiry` with the session id, the next expiry, the rotation's `now` and `'198.51.100.4'`.
2. [integration] `PrismaAuthSessionRepository.slideExpiry` on a live session with `ip` `'198.51.100.4'` sets the row's `lastActiveAt` to the given `now`.
3. [integration] `PrismaAuthSessionRepository.slideExpiry` on a live session with `ip` `'198.51.100.4'` sets the row's `ip` to `'198.51.100.4'`.
4. [integration] `PrismaAuthSessionRepository.slideExpiry` on a live session whose stored `ip` is `'192.0.2.9'`, called with `ip` `null`, leaves the stored `ip` `'192.0.2.9'`.
5. [integration] `PrismaAuthSessionRepository.slideExpiry` on a live session called with `ip` `null` sets the row's `lastActiveAt` to the given `now`.
6. [integration] `PrismaAuthSessionRepository.slideExpiry` on a revoked session returns false.
7. [integration] `PrismaAuthSessionRepository.slideExpiry` on a revoked session leaves the row's `lastActiveAt` unchanged.
8. [integration] For a session whose `lastActiveAt` was set to 1 hour ago, a successful `POST /api/auth/refresh` with its refresh token sets the row's `lastActiveAt` to a time no earlier than the moment the request was sent.

### US-003

1. [integration] `GET /api/auth/sessions` with a user access token answers with an array in which each entry has exactly the keys `id`, `userAgent`, `ip`, `createdAt`, `lastActiveAt` and `current`.
2. [integration] After `POST /api/auth/login` with header `user-agent: koda-list-test/1.0`, `GET /api/auth/sessions` with that login's access token returns an entry with `current` true whose `userAgent` is `'koda-list-test/1.0'`.
3. [integration] `GET /api/auth/sessions` returns `current` false for every entry other than the session named by the caller's access token.
4. [integration] `GET /api/auth/sessions` omits a session of the caller whose `revokedAt` is set.
5. [integration] `GET /api/auth/sessions` omits a session of the caller whose `expiresAt` is in the past.
6. [integration] `GET /api/auth/sessions` omits every session of another user.
7. [integration] `GET /api/auth/sessions` returns the caller's three live sessions ordered by `lastActiveAt` from newest to oldest.
8. [integration] `GET /api/auth/sessions` returns two sessions with equal `lastActiveAt` in ascending `id` order.
9. [integration] `GET /api/auth/sessions` returns `createdAt` and `lastActiveAt` as ISO-8601 strings.
10. [integration] `GET /api/auth/sessions` with an agent API key answers 401.
11. [integration] `GET /api/auth/sessions` with a user access token signed without a `sid` claim (`app.get(JwtStrategyProvider).sign({ sub, email, role, tokenVersion })`) answers 401.
12. [integration] `GET /api/auth/sessions` answers 200 for a user who holds no role binding.
13. [unit] `PERMISSION_CATALOG` has an entry `session.read` with scope `any`.
14. [unit] `IMPLICIT_KEYS` contains `session.read`.

### US-004

1. [integration] `DELETE /api/auth/sessions/<id>` for another live session of the caller answers 200.
2. [integration] A successful `DELETE /api/auth/sessions/<id>` sets that row's `revokedReason` to `'user-revoke'`.
3. [integration] When `GET /api/auth/me` with a second session's access token has answered 200, and `DELETE /api/auth/sessions/<second session id>` then succeeds, `GET /api/auth/me` with that access token answers 401.
4. [integration] After a successful `DELETE /api/auth/sessions/<id>`, `POST /api/auth/refresh` with the revoked session's refresh token answers 401.
5. [integration] A successful `DELETE /api/auth/sessions/<id>` writes one audit entry with key `session.revoke`, `resourceType` `'user'`, `resourceId` the caller's user id and summary `'session revoked'`.
6. [integration] `DELETE /api/auth/sessions/<id>` with the caller's own current session id answers 400.
7. [integration] After `DELETE /api/auth/sessions/<id>` with the caller's own current session id, `GET /api/auth/me` with the caller's access token answers 200.
8. [integration] `DELETE /api/auth/sessions/<id>` naming another user's live session answers 404.
9. [integration] After `DELETE /api/auth/sessions/<id>` naming another user's live session, that session's row has `revokedAt` null.
10. [integration] `DELETE /api/auth/sessions/<id>` naming an already revoked session of the caller answers 404.
11. [integration] `DELETE /api/auth/sessions/<id>` naming an already revoked session of the caller writes no audit entry.
12. [integration] `DELETE /api/auth/sessions/<id>` naming a session of the caller whose `expiresAt` is in the past and whose `revokedAt` is null answers 404.
13. [integration] `DELETE /api/auth/sessions/<id>` with an agent API key answers 401.
14. [integration] `DELETE /api/auth/sessions/<id>` with a user access token signed without a `sid` claim answers 401.

### US-005

1. [integration] `POST /api/auth/sessions/revoke-others` for a caller with three live sessions answers 200 with `{ revoked: 2 }`.
2. [integration] `POST /api/auth/sessions/revoke-others` for a caller with three live sessions sets `revokedReason` `'user-revoke'` on the two sessions other than the caller's.
3. [integration] When `GET /api/auth/me` with another session's access token has answered 200, and `POST /api/auth/sessions/revoke-others` then succeeds, `GET /api/auth/me` with that access token answers 401.
4. [integration] After `POST /api/auth/sessions/revoke-others`, `GET /api/auth/me` with the caller's own access token answers 200.
5. [integration] `POST /api/auth/sessions/revoke-others` leaves every live session of another user with `revokedAt` null.
6. [integration] `POST /api/auth/sessions/revoke-others` that revokes two sessions writes one audit entry with key `session.revoke`, `resourceType` `'user'`, `resourceId` the caller's user id and summary `'other sessions revoked: 2'`.
7. [integration] `POST /api/auth/sessions/revoke-others` for a caller whose only other session has expired answers `{ revoked: 0 }`.
8. [integration] `POST /api/auth/sessions/revoke-others` for a caller with no other session writes one audit entry with summary `'other sessions revoked: 0'`.
9. [integration] `POST /api/auth/sessions/revoke-others` with an agent API key answers 401.
10. [integration] `POST /api/auth/sessions/revoke-others` with a user access token signed without a `sid` claim answers 401.

### US-006

1. [unit] `describeSessionDevice` with the Chrome-on-macOS User-Agent from the Design table returns `{ browser: 'Chrome', os: 'Mac OS' }`.
2. [unit] `describeSessionDevice` with the Firefox-on-Windows User-Agent from the Design table returns `{ browser: 'Firefox', os: 'Windows' }`.
3. [unit] `describeSessionDevice('koda-cli/1.0')` returns `{ browser: null, os: null }`.
4. [unit] `describeSessionDevice(null)` returns `{ browser: null, os: null }`.
5. [unit] `describeSessionDevice('')` returns `{ browser: null, os: null }`.
6. [unit] `sessionDeviceLabel({ browser: 'Chrome', os: 'Mac OS' }, t)` calls `t` with `'auth.account.sessions.device'` and `{ browser: 'Chrome', os: 'Mac OS' }` and returns `t`'s result.
7. [unit] `sessionDeviceLabel({ browser: 'Chrome', os: null }, t)` returns `'Chrome'`.
8. [unit] `sessionDeviceLabel({ browser: null, os: 'Windows' }, t)` returns `'Windows'`.
9. [unit] `sessionDeviceLabel({ browser: null, os: null }, t)` returns `t('auth.account.sessions.unknownDevice')`.

### US-007

1. [unit] Mounting `AccountSessions` calls `$api.get` with `'/auth/sessions'`.
2. [unit] Mounting `AccountSessions` with `$api.get` resolving two sessions renders two `account-session-row` rows.
3. [unit] A row whose `userAgent` is the Chrome-on-macOS string from the Design table calls `t` with `'auth.account.sessions.device'` and `{ browser: 'Chrome', os: 'Mac OS' }`.
4. [unit] A row whose `userAgent` is `null` renders the text `auth.account.sessions.unknownDevice`.
5. [unit] A row whose `ip` is `'203.0.113.7'` renders the text `203.0.113.7`.
6. [unit] A row whose `ip` is `null` renders the text `auth.account.sessions.unknownIp`.
7. [unit] After mount, a row calls `t` with `'auth.account.sessions.lastActive'` and a `time` parameter equal to `useLocalDates`' `dateTime` of that row's `lastActiveAt`.
8. [unit] After mount, a row calls `t` with `'auth.account.sessions.signedIn'` and a `time` parameter equal to `useLocalDates`' `dateTime` of that row's `createdAt`.
9. [unit] The row with `current` true renders the text `auth.account.sessions.thisDevice`.
10. [unit] The row with `current` true renders no `account-session-revoke` button.
11. [unit] A row with `current` false renders an `account-session-revoke` button.
12. [unit] When `$api.get('/auth/sessions')` rejects, the component renders `auth.account.sessions.loadFailed` inside an element with `role="alert"`.
13. [unit] When the list load has failed, clicking the `common.retry` button calls `$api.get('/auth/sessions')` a second time.
14. [unit] Mounting the `/settings/account` page renders the `AccountSessions` component after the `password-form` form.

### US-008

1. [unit] Clicking a row's `account-session-revoke` button calls `useConfirm().confirm` with `destructive` true and `title` `auth.account.sessions.revokeTitle`.
2. [unit] The row confirm's `body` is that row's `sessionDeviceLabel` text.
3. [unit] The row confirm's `confirmLabel` is `auth.account.sessions.revoke`.
4. [unit] When that confirm resolves true, the component calls `$api.delete` with `'/auth/sessions/<that row id>'`.
5. [unit] After that delete resolves, the component calls `toast.success` with `auth.account.sessions.revoked`.
6. [unit] After that delete resolves, the component calls `$api.get('/auth/sessions')` again.
7. [unit] When that confirm resolves false, `$api.delete` is not called.
8. [unit] When `$api.delete` rejects, the component calls `toast.error` with the `extractApiError` text and the row stays rendered.
9. [unit] With only the current session listed, no `account-sessions-revoke-others` button renders.
10. [unit] With a non-current session listed, clicking `account-sessions-revoke-others` and confirming calls `$api.post` with `'/auth/sessions/revoke-others'`.
11. [unit] After that post resolves with `{ revoked: 2 }`, the component calls `t` with `'auth.account.sessions.othersRevoked'` and `{ count: 2 }` and passes the result to `toast.success`.
12. [unit] After that post resolves, the component calls `$api.get('/auth/sessions')` again.
13. [unit] When `$api.post('/auth/sessions/revoke-others')` rejects, the component calls `toast.error` with the `extractApiError` text.
14. [unit] Every key under `auth.account.sessions` in `apps/web/i18n/locales/en.json` also exists in `apps/web/i18n/locales/zh.json`, and the reverse.

### US-009

1. [integration] In the endpoint e2e suite, `GET /api/auth/sessions` with the suite's user access token answers 200 with an array.
2. [integration] In the endpoint e2e suite, `GET /api/auth/sessions` without an `Authorization` header answers 401.
3. [integration] In the endpoint e2e suite, a freshly registered user who has signed in a second time can `DELETE /api/auth/sessions/<the first session's id>` with the second session's access token and receives 200.
4. [integration] In the endpoint e2e suite, `DELETE /api/auth/sessions/<an id that does not exist>` with a freshly registered user's access token answers 404.
5. [integration] In the endpoint e2e suite, `POST /api/auth/sessions/revoke-others` with a freshly registered user's access token answers 200.
6. [integration] In the endpoint e2e suite, `POST /api/auth/sessions/revoke-others` without an `Authorization` header answers 401.
