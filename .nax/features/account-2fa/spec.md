# SPEC: Account two-factor authentication (TOTP, recovery codes, admin enforcement and reset)

## Summary

This is feature 3 of 3 for UI audit item R3-50 (`docs/ux/redesign/AUDIT-2026-11.md`, ruled 2026-11-30: a full account page). account-profile (#559) and account-sessions (#561) are merged. This spec adds two-factor authentication with `@nathapp/nestjs-auth-2fa` `~4.8.0`.

This feature delivers:

1. **Personal 2FA (API).** A user turns on TOTP from the account page in four steps: password, a QR code and secret, a code from the authenticator app, then 10 one-time recovery codes shown once. Disabling 2FA or regenerating recovery codes needs the password and a current code (a TOTP or a recovery code).
2. **Two-step sign-in (API).** For a user with 2FA on, `POST /auth/login` with the right password answers with a 5-minute challenge token instead of a session. `POST /auth/login/2fa` with that token and a TOTP or recovery code issues the session.
3. **Admin enforcement and reset (API).**
   - A global admin can turn on "Require two-factor authentication for all users", a single instance setting. A user without 2FA then gets an enrollment challenge at sign-in and must enroll before receiving a session.
   - A global admin can also reset another user's 2FA, which ends that user's sessions.
4. **Web.**
   - The login page gains the code step and the enrollment step.
   - `/settings/account` gains a Two-factor authentication section.
   - The admin area gains a Security page with the toggle.
   - The Users page gains a 2FA column and a Reset 2FA action.

## Motivation

- **R3-50:** the account page has profile, password and sessions, but no second factor. A stolen password is enough to take over any account, including global admins, who can run fleet jobs and manage provider keys.
- **No enforcement lever:** an operator cannot require a second factor for everyone. The only way to help a user who lost their authenticator is to edit the database.

## Design

### Owner decisions (2026-12-01)

- **One feature.** Not split into personal and admin parts.
- **Library:** `@nathapp/nestjs-auth-2fa` `~4.8.0` (koda is on core 4.8 since #562). It is registered with `enabled: true` explicitly: in 4.8 an unset `enabled` enforces, and an explicit value keeps the intent visible.
- **Sign-in** is two-step with a short-lived challenge token: 5 minutes, at most 5 attempts in total, single use.
- **Admin enforcement** is one instance setting toggled in the admin UI. A user without 2FA enrolls at the next sign-in.
- **Lost authenticator:** 10 one-time recovery codes, plus a global-admin Reset 2FA that revokes the user's sessions and is audited.
- **Secret encryption:** TOTP secrets are encrypted with a new optional `TWO_FACTOR_ENCRYPTION_KEY` (64 hex), separate from the VCS and provider-credential keys. When it is unset, three things happen:
  - enrolling is refused with 503;
  - turning enforcement on is refused with 503;
  - the account page says why.
- **Code verification** uses the library `TwoFactorForceGuard` (body field `2fa`) wherever a user is known. Koda wraps it for three reasons. The library guards cannot accept recovery codes, and they need an authenticated `request.user` (core issue #157). They also keep no attempt budget (core issue #156). The wrapping works like this:
  - `TwoFactorCodeGuard` consumes a `recoveryCode` when the body has one. Otherwise it delegates to `TwoFactorForceGuard.canActivate`.
  - `TwoFactorChallengeGuard` turns a sign-in challenge token into `request.user` before `TwoFactorCodeGuard` runs, and counts the attempt on the challenge row.
  - Every route that takes a password or a code keeps the IP throttle `/auth/login` uses: `@Throttle({ default: { limit: AUTH_LOGIN_LIMIT, ttl: AUTH_LOGIN_TTL_MS } })`.
- **Defaults kept:**
  - Setup re-asks the password.
  - Disable and regenerate need the password plus a code.
  - Recovery codes are 10 codes of 10 base32 characters, shown as `XXXXX-XXXXX`, stored as sha256 and usable once.
  - Turning 2FA on or off does not end other sessions.

### Action context and audit coverage

Verified against `apps/api/src/action-context/`.

**Why this section exists:**
- `ActionContextInterceptor` runs after guards.
- A Prisma write outside an action context throws `ContextlessWriteError` in test and dev (`contextless-write.ts`).
- A write inside a request's audit scope that records no audit entry fails the scope check (`audit-coverage.ts`). The exception is a write run inside `bookkeeping(reason, fn)` with a catalogued reason (`audit-coverage.reasons.ts`).

**Three new bookkeeping reasons:**
- `auth.two-factor-verify`: the TOTP replay claim, a recovery-code `usedAt`, and the challenge attempt counter.
- `auth.two-factor-challenge`: a challenge row's create and its `consumedAt`.
- `auth.two-factor-setup`: the pending-secret upsert.

**Where each runs:**
- `TwoFactorCodeGuard` runs its recovery-code consume and its delegated `TwoFactorForceGuard.canActivate` call inside `runWithActionContext({ actor: { type: 'USER', id: request.user.id }, origin: 'rest' }, () => bookkeeping('auth.two-factor-verify', ...))`.
- `TwoFactorChallengeGuard` runs `claimAttempt` inside `runWithActionContext({ actor: { type: 'SYSTEM', id: 'anonymous' }, origin: 'rest' }, () => bookkeeping('auth.two-factor-verify', ...))`. That is the actor the interceptor gives a public route. At guard time no audit scope is open yet; the explicit context is what prevents `ContextlessWriteError`.
- Handlers already run inside a context:
  - The challenge create (in `login`) and `consume` run in `bookkeeping('auth.two-factor-challenge', ...)`.
  - Both setup routes run the upsert in `bookkeeping('auth.two-factor-setup', ...)`.
  - The session start already uses `auth.session-start`.
- On the challenge routes the guard sets `request.user = { id: challenge.userId }` before the interceptor reads it, so the handler, and the enrollment audit entry, run as actor `{ type: 'USER', id }`. That object has no `actorType`, so handlers on these routes must not call `isUserPrincipal` on it.

### Integration

**Read only (verified, unchanged).**

`@nathapp/nestjs-auth-2fa` 4.8.0 exports:
- `TwoFactorAuthModule.registerAsync({ imports, inject, useFactory, twoFactorSettingProvider })`.
  - Its factory and its setting provider see only that call's `imports`.
  - It provides the options, `TWO_FACTOR_PROVIDERS_MAP`, `TWO_FACTOR_AUTH_PROVIDER` and `TwoFactorSettingProvider`, but not the guards.
- `TwoFactorForceGuard`.
  - It injects `TWO_FACTOR_AUTH_MODULE_OPTIONS`, `TWO_FACTOR_PROVIDERS_MAP`, `TWO_FACTOR_AUTH_PROVIDER`, `TwoFactorSettingProvider` and `Reflector`.
  - It reads `request.user`, then the token from `guardOptions.field`.
  - No user, or no enabled setting: `TwoFactorRequiredException`.
  - Wrong code, or a provider `verify` that throws: `TwoFactorInvalidException`. The guard catches provider errors.
- `TWO_FACTOR_AUTH_PROVIDER` resolves to `OtpLibTwoFactorAuthProvider`, which offers:
  - `generateSecret()`;
  - `toKeyUri(secret, account)`;
  - `toDataUrl(secret, account): Promise<string>`;
  - `verify(token, { secret }): boolean | Promise<boolean>`. Always awaited. Replay protection claims the key `sha256(secret):step` through the replay store, so a code is accepted once per secret and 30-second step. The clock is `Date.now()`.
- Abstract `TwoFactorSettingProvider.getTwoFactorSettings(user): Promise<TwoFactorSetting[] | null>`, with `TwoFactorSetting { type: TwoFactorType; isSet: boolean; context: { secret?: string } }`.
- Abstract `TotpReplayStore.consume(key, ttlMs): boolean | Promise<boolean>`.
- Peer dependencies `otplib ^12.0.1` and `qrcode ^1.5.4`.

`@nathapp/nestjs-common` 4.8:
- `TwoFactorRequiredException`: HTTP 403, code 40005.
- `TwoFactorInvalidException`: HTTP 403, code 40006.
- Neither carries an i18n key, so its message comes from `apps/api/src/i18n/<lang>/exception.json` under the code.

Koda API:
- `apps/api/src/common/utils/encryption.util.ts`: `encryptToken(plaintext, masterKey)` / `decryptToken(ciphertext, masterKey)`.
- `apps/api/src/common/utils/prisma-errors.ts`: `isUniqueViolation(error, field)`.
- `apps/api/src/auth/auth-throttle.ts`: `AUTH_LOGIN_LIMIT`, `AUTH_LOGIN_TTL_MS`.
- `apps/api/src/auth/sessions/refresh-client.ts`: `sessionClientFrom(req)`, `RefreshRequestLike`.
- `apps/api/src/auth/sessions/auth-session.service.ts`: `revokeAllForUser(userId, reason, now, exceptSessionId?): Promise<string[]>`.
- `apps/api/src/auth/prisma-auth.repository.ts`: `lockUser(id)` (row lock; returns the user or null).
- `apps/api/src/auth/token-version.cache.ts`: `withAuthSessionCacheLock`, `authSessionCacheKey`, `userAuthStateCacheKey`.
- `apps/api/src/audit/audit-recorder.service.ts`: `audited(work, entriesOf)` and `record({ key, resourceType, resourceId, projectId, summary })`.
- `apps/api/src/action-context/action-context.ts` `runWithActionContext(input, fn)`; `apps/api/src/action-context/audit-coverage.ts` `bookkeeping(reason, fn)`.
- `apps/api/src/approvals/route/*`: `@ApprovalGated()`, `ApprovalRouteGate.run({ key, variant, projectId, input })`, `ApprovalPending`, `routeCommand(...)`, `parseRouteInput`, `parseBody`.
- `apps/api/src/permissions/permission.service.ts`: a global admin holds every key through `expandEntries(['*'], ...)`, so new global keys need no role change.
- The CombinedAuthGuard 503 pattern (`src/auth/guards/combined-auth.guard.ts`): `new AppException(HttpStatus.SERVICE_UNAVAILABLE, {}, '<i18n key>', HttpStatus.SERVICE_UNAVAILABLE)`.

Web:
- `apps/web/composables/useConfirm.ts`.
- `useAppToast.ts` (`success`, `error` only).
- `useApi.ts` (`extractApiError`).
- `apps/web/lib/api-path.ts` (`apiPath`).
- `apps/web/tests/helpers/mount-sfc.ts`.
- `apps/web/server/utils/api.ts` (`forwardToApi`, `unwrapAuth`, `setAuthCookies`).

**Changed** (the baseline only locates the code; implement the target):

- `apps/api/src/auth/auth.service.ts` `login(dto, client)`
  - Baseline: always returns `issueSession(...)` (`AuthResponseDto`).
  - Target: returns `AuthResponseDto | TwoFactorChallengeDto`. After the password and disabled checks it asks `TwoFactorService.isEnabled(user.id)`:
    - enabled: a sign-in challenge (US-006);
    - not enabled, `requireTwoFactor` true and `TWO_FACTOR_ENCRYPTION_KEY` set: an enrollment challenge (US-008). With the key unset, enforcement is skipped (logged as a warning), so a removed key cannot lock every user out;
    - otherwise: the session, as today.
- `apps/api/src/auth/sessions/auth-session.domain.ts` `SessionRevokeReason`
  - Baseline: `'logout' | 'reuse' | 'password-change' | 'password-reset' | 'user-revoke'`.
  - Target: adds `'two-factor-reset'` (US-009).
- `apps/api/src/users/domain/user-admin.domain.ts` `UserAdminRecord` and `apps/api/src/users/dto/user-admin.dto.ts` `UserAdminDto`
  - Baseline: `id, email, name, disabled, createdAt, updatedAt`.
  - Target: both add `twoFactorEnabled: boolean`. The repository's user reads include whether an enabled `UserTwoFactor` row exists (US-009).
- `apps/api/src/users/user-route.commands.ts` `USER_ROUTE_VARIANTS`
  - Baseline: `{ create: 'rest:admin-users.create', update: 'rest:admin-users.update' }`.
  - Target: adds `resetTwoFactor: 'rest:admin-users.reset-2fa'`, with its `routeCommand` registration (key `user.update`) (US-009).
- `apps/web/composables/useAuth.ts` `login(credentials)`
  - Baseline: `Promise<void>`; always sets `user`.
  - Target: `Promise<LoginOutcome>`, where `LoginOutcome = { status: 'signedIn' } | { status: 'twoFactor'; challengeToken: string; enrollmentRequired: boolean }`. It sets `user` only for `signedIn` (US-011).
- `apps/web/server/api/auth/login.post.ts`
  - Baseline: always unwraps tokens and sets cookies.
  - Target: when the unwrapped data has `twoFactorRequired: true`, it sets no cookie and returns `{ twoFactorRequired: true, enrollmentRequired, challengeToken, expiresAt }`. The `UnwrappedAuth` type in `server/utils/api.ts` gains those optional fields (US-011).
- `apps/web/layouts/default.vue`
  - Baseline: `showAdminNav` ORs the admin read keys; `adminCrumbLeaves` maps admin pages to crumb labels.
  - Target (US-015):
    - adds `canReadSecurity` (global `instance.security.read`) and includes it in `showAdminNav`;
    - adds the Security link after Users;
    - adds `security: 'nav.security'` to `adminCrumbLeaves`.

### Data model (US-001, US-007)

```prisma
model UserTwoFactor {
  userId          String    @id
  user            User      @relation(fields: [userId], references: [id], onDelete: Cascade)
  secretEncrypted String
  enabledAt       DateTime?
  createdAt       DateTime  @default(now())
  updatedAt       DateTime  @updatedAt
}

model TwoFactorRecoveryCode {
  id        String    @id @default(cuid())
  userId    String
  user      User      @relation(fields: [userId], references: [id], onDelete: Cascade)
  codeHash  String
  usedAt    DateTime?
  createdAt DateTime  @default(now())

  @@unique([userId, codeHash])
  @@index([userId])
}

model TwoFactorChallenge {
  id                  String    @id @default(cuid())
  userId              String
  user                User      @relation(fields: [userId], references: [id], onDelete: Cascade)
  tokenHash           String    @unique
  passwordFingerprint String
  enrollment          Boolean   @default(false)
  attempts            Int       @default(0)
  expiresAt           DateTime
  consumedAt          DateTime?
  createdAt           DateTime  @default(now())

  @@index([userId])
}

model TotpReplayClaim {
  key       String   @id
  expiresAt DateTime
}

// US-007
model InstanceSecuritySetting {
  id               String   @id @default("default")
  requireTwoFactor Boolean  @default(false)
  updatedAt        DateTime @updatedAt
}
```

- `User` gains `twoFactor UserTwoFactor?`, `twoFactorRecoveryCodes TwoFactorRecoveryCode[]` and `twoFactorChallenges TwoFactorChallenge[]`.
- A `UserTwoFactor` row with `enabledAt` null is a pending setup. 2FA is on only when `enabledAt` is set.
- Migrations:
  - `20261221100000_two_factor` (US-001): the four tables.
  - `20261221110000_instance_security_setting` (US-007).
  - Neither inserts a row. A missing `InstanceSecuritySetting` row reads as `requireTwoFactor: false`.

### Config, modules and data access (US-001)

**Config.** New `apps/api/src/config/two-factor.config.ts`, the same shape as `providerCredentialsConfig`:
- `TWO_FACTOR_CFG = 'twoFactor'` and `ITwoFactorConfig { encryptionKey: string | undefined }`, read from `TWO_FACTOR_ENCRYPTION_KEY`.
- Loaded through `APP_CONFIG_LOAD`.
- Provided as the `TWO_FACTOR_CFG` token by `ConfigBridgeModule` (`src/config/config-bridge.module.ts`, as `PROVIDER_CREDENTIALS_CFG` is).
- Validated in `env.validation.ts` with `TWO_FACTOR_ENCRYPTION_KEY: Joi.string().hex().length(64).optional()`.
- Documented in `apps/api/.env.example`.

**Data access.** All Prisma access for the four tables goes through `PrismaTwoFactorRepository`, which is module-private.

**`TwoFactorStoreModule`** (new leaf, `apps/api/src/auth/two-factor/two-factor-store.module.ts`):
- Provides and exports `PrismaTwoFactorRepository`, `PrismaTotpReplayStore` and `KodaTwoFactorSettingProvider`.
- Imports only `PrismaModule` and `ConfigBridgeModule`.
- It is a leaf because `TwoFactorAuthModule.registerAsync` must import it for its factory and setting provider. This is the same pattern as `AuthSessionsModule`.

**`TwoFactorModule`** (`two-factor.module.ts`):
- Imports `TwoFactorStoreModule`.
- Imports the library module with this call, or the equivalent `createClassTypeOrAsyncOptionsProvider` form that resolves the store module's instance:

  ```ts
  TwoFactorAuthModule.registerAsync({
    imports: [TwoFactorStoreModule],
    inject: [PrismaTotpReplayStore],
    useFactory: (replayStore) => ({
      enabled: true,
      type: TwoFactorType.TOTP,
      issuer: 'Koda',
      window: 1,
      replayProtection: true,
      replayStore,
      guardOptions: { from: 'body', field: '2fa' },
    }),
    twoFactorSettingProvider: { useExisting: KodaTwoFactorSettingProvider },
  })
  ```

- Re-exports `TwoFactorAuthModule`.
- Later stories add their providers and exports:
  - US-002: `TwoFactorService`, `RecoveryCodeService`, `CurrentPasswordGuard`.
  - US-004: `TwoFactorForceGuard`, `TwoFactorCodeGuard`.
  - US-006: `TwoFactorChallengeStore`, `TwoFactorChallengeGuard`.
  - US-007: `InstanceSecurityService`, the controller and the route commands. This also imports `ApprovalEngineModule` (for `ApprovalRouteGate` and the command registry) and `AuthRepositoryModule` (for `ActorPrincipalLoader`).
  - US-009: `TwoFactorService.clearForReset`.
- `AuthModule` and `UsersModule` import `TwoFactorModule`.

**`PrismaTotpReplayStore extends TotpReplayStore`.** `consume(key, ttlMs)`:
1. Deletes the row for `key` when its `expiresAt` is not after now.
2. Inserts `{ key, expiresAt: now + ttlMs }`.
3. A unique violation on `key` returns false; any other error propagates.

**`KodaTwoFactorSettingProvider.getTwoFactorSettings(user)`:**
- No `UserTwoFactor` row: `[]`.
- A row: `[{ type: TwoFactorType.TOTP, isSet: enabledAt !== null, context: { secret: decryptToken(secretEncrypted, key) } }]`.
- Key unset while a row exists: throws the 503 `auth.twoFactorUnavailable` exception.

### Test codes

- Integration and e2e specs compute codes with `otplib`'s `authenticator.generate(secret)` (or `authenticator.clone({ epoch }).generate(secret)`).
- Replay protection accepts a code once per secret and 30-second step. A test that needs a second accepted code advances the clock 30 seconds with `vi.useFakeTimers({ toFake: ['Date'] })` and `vi.setSystemTime(...)`, then restores real timers.
- Specs that need the encryption key set `TWO_FACTOR_ENCRYPTION_KEY` before `bootHttpApp(...)` and restore it afterwards. The provider-credential block in `test/e2e/api-endpoint/endpoint.e2e.spec.ts` follows this pattern.
- "Key unset" cases boot their own app with the variable deleted.
- `AUTH_LOGIN_LIMIT` is 5 per minute per handler, and the throttler is a global guard. Integration specs call `resetThrottle(app)` (`test/helpers/http-app.ts`) in `beforeEach`, and between requests when one case makes more than five calls to one throttled route.

### Recovery codes (US-002, US-003, US-004)

`apps/api/src/auth/two-factor/recovery-codes.ts`:

- `generateRecoveryCodes(): string[]` returns 10 distinct codes. Each is 10 characters from the RFC 4648 base32 alphabet (`A-Z2-7`), drawn from `crypto.randomBytes` and formatted `XXXXX-XXXXX`.
- `normalizeRecoveryCode(input: string): string` upper-cases the input and removes spaces and `-`.
- `hashRecoveryCode(code: string): string` is the sha256 hex of `normalizeRecoveryCode(code)`.

`RecoveryCodeService`:

- `replace(userId): Promise<string[]>` (US-003) deletes the user's codes, stores 10 new hashes in the caller's transaction, and returns the plaintext codes.
- `consume(userId, code): Promise<boolean>` (US-004) sets `usedAt` on the row `{ userId, codeHash: hashRecoveryCode(code), usedAt: null }` in one conditional update. It returns true only when one row changed.
- `remaining(userId): Promise<number>` (US-002) counts unused codes.

### API: account 2FA routes (US-002 to US-005)

New `TwoFactorController` (`@Controller('auth/2fa')`):
- Every route declares `@UseGuards(RequiresGuard, ...)`.
- Every route refuses with `AuthException({}, 'auth')` (401) when the principal is not a user principal or has no `sessionId`.
- Keys are implicit own-data keys with scope `any`: `auth.twoFactor.read` and `auth.twoFactor.manage`.
- Every POST carries the login `@Throttle`.

| Route | Story | Guards after RequiresGuard | Body | Success |
|:---|:---|:---|:---|:---|
| `GET /auth/2fa` | US-002 | none | none | 200 `TwoFactorStatusDto` |
| `POST /auth/2fa/setup` | US-002 | `CurrentPasswordGuard` | `{ password }` | 200 `TwoFactorSetupDto` |
| `POST /auth/2fa/enable` | US-003 | none | `{ "2fa": string }` | 200 `{ recoveryCodes: string[] }` |
| `POST /auth/2fa/recovery-codes` | US-004 | `CurrentPasswordGuard`, `TwoFactorCodeGuard` | `{ password, "2fa"?, recoveryCode? }` | 200 `{ recoveryCodes: string[] }` |
| `POST /auth/2fa/disable` | US-005 | `CurrentPasswordGuard`, `TwoFactorCodeGuard` | `{ password, "2fa"?, recoveryCode? }` | 200 `{}` |

**`TwoFactorStatusDto`:** `{ enabled: boolean; available: boolean; required: boolean; recoveryCodesRemaining: number }`.
- `available` is whether `TWO_FACTOR_ENCRYPTION_KEY` is set.
- `required` is the instance setting. US-007 adds this field; until then the DTO has the other three.

**`TwoFactorSetupDto`:** `{ secret: string; otpauthUrl: string; qrCodeDataUrl: string }`, from `generateSecret()`, `toKeyUri(secret, email)` and `toDataUrl(secret, email)`.

**`CurrentPasswordGuard`** (new):
- Refuses a principal that is not a user principal or has no `sessionId` with `AuthException({}, 'auth')` (401).
- Loads the user of `request.user.id` and compares `body.password` (a string) with bcrypt.
- A missing or wrong password throws `ForbiddenAppException({}, 'auth.currentPasswordWrong')`.
- It only reads, and it runs before `TwoFactorCodeGuard`, so a wrong password never consumes a code.

**`TwoFactorCodeGuard`** (new, US-004):
- When `body.recoveryCode` is a non-empty string, it calls `RecoveryCodeService.consume(request.user.id, recoveryCode)`. True allows the request; false throws `TwoFactorInvalidException`.
- Otherwise it returns `TwoFactorForceGuard.canActivate(context)`. The library guard reads `body["2fa"]`.
- Both branches run inside the context described under "Action context and audit coverage".

**Setup:**
- 503 `auth.twoFactorUnavailable` when the key is unset.
- 409 `auth.twoFactorAlreadyEnabled` when 2FA is on.
- Otherwise it upserts the `UserTwoFactor` row with `secretEncrypted: encryptToken(secret, key)` and `enabledAt: null`. A second setup replaces a pending secret.

**Enable:**
1. 409 `auth.twoFactorNotSetUp` when there is no pending row.
2. 409 `auth.twoFactorAlreadyEnabled` when 2FA is on.
3. `await provider.verify(body["2fa"], { secret })` false gives `TwoFactorInvalidException`. If verify throws (for example a replay-store failure), the error propagates as 5xx.
4. True runs one transaction that does three things:
   - Sets `enabledAt` with a conditional update on `{ userId, enabledAt: null }`. Zero rows changed means a concurrent enable won: 409 `auth.twoFactorAlreadyEnabled`.
   - Calls `RecoveryCodeService.replace`.
   - Audits `{ key: 'auth.twoFactor.manage', resourceType: 'user', resourceId, projectId: null, summary: 'two-factor enabled' }`.

**Regenerate:** `RecoveryCodeService.replace`, plus an audit entry with summary `'recovery codes regenerated'`.

**Disable:** deletes the `UserTwoFactor` row, every recovery code and the user's unconsumed challenges in one transaction. Audit summary `'two-factor disabled'`.

API i18n (`apps/api/src/i18n/{en,zh}/`):

| File and key | en | zh |
|:---|:---|:---|
| `exception.json` `40005` | `Enter your two-factor code` | `请输入两步验证码` |
| `exception.json` `40006` | `The two-factor code is incorrect` | `两步验证码不正确` |
| `auth.json` `twoFactorUnavailable` `{ "503": ... }` | `Two-factor authentication is not available on this server` | `此服务器未启用两步验证` |
| `auth.json` `twoFactorAlreadyEnabled` `{ "409": ... }` | `Two-factor authentication is already on` | `两步验证已开启` |
| `auth.json` `twoFactorNotSetUp` `{ "409": ... }` | `Start two-factor setup first` | `请先开始设置两步验证` |
| `auth.json` `twoFactorChallengeInvalid` `{ "40000": ... }` | `Your sign-in step has expired; sign in again` | `登录步骤已过期，请重新登录` |
| `users.json` `twoFactorNotEnabled` `{ "409": ... }` | `This user has no two-factor authentication` | `该用户未开启两步验证` |

### API: sign-in challenge (US-006, US-008)

`TwoFactorChallengeDto`: `{ twoFactorRequired: true; enrollmentRequired: boolean; challengeToken: string; expiresAt: string }`.

**`TwoFactorChallengeStore`** (data access through `PrismaTwoFactorRepository`):
- `create(userId, passwordHash, enrollment): Promise<{ token: string; expiresAt: Date }>`.
  - The token is 32 random bytes, base64url.
  - It stores `tokenHash` (sha256 hex), `passwordFingerprint` (sha256 hex of `passwordHash`), `enrollment`, and `expiresAt = now + 5 minutes`.
- `claimAttempt(token, enrollment, now): Promise<TwoFactorChallenge | null>` runs one conditional update, `attempts = attempts + 1`, on `{ tokenHash, enrollment, consumedAt: null, expiresAt > now, attempts < 5 }`. It returns the row when one row changed, else null.
- `consume(id, now): Promise<boolean>` sets `consumedAt` where `consumedAt` is null. It returns true only when one row changed.

**`TwoFactorChallengeGuard`** (new):
- The challenge kind comes from route metadata `@TwoFactorChallengeKind('signIn' | 'enrollment')`.
- It reads `body.challengeToken` (a string) and calls `claimAttempt`.
- Null throws `AuthException({}, 'auth.twoFactorChallengeInvalid')` (401).
- Otherwise it sets `request.user = { id: challenge.userId }` and `request.twoFactorChallenge = challenge`.
- Every call to an enrollment route counts as an attempt, including the setup call. Setup and enroll therefore share one challenge's 5-attempt budget.

Routes on `AuthController`, each with `@Public()`, `@Requires('session.login')` and the login `@Throttle`:

| Route | Guards | Body | Success |
|:---|:---|:---|:---|
| `POST /auth/login/2fa` (US-006) | `RequiresGuard`, `TwoFactorChallengeGuard` (signIn), `TwoFactorCodeGuard` | `{ challengeToken, "2fa"?, recoveryCode? }` | 200 `AuthResponseDto` |
| `POST /auth/login/2fa/setup` (US-008) | `RequiresGuard`, `TwoFactorChallengeGuard` (enrollment) | `{ challengeToken }` | 200 `TwoFactorSetupDto` |
| `POST /auth/login/2fa/enroll` (US-008) | `RequiresGuard`, `TwoFactorChallengeGuard` (enrollment) | `{ challengeToken, "2fa" }` | 200 `AuthResponseDto & { recoveryCodes: string[] }` |

**Completing a sign-in** (`AuthService.completeTwoFactorLogin(challenge, client)`):
1. `consume(challenge.id)`. False gives 401 `auth.twoFactorChallengeInvalid`.
2. `issueSession(user, client, fence)`. The fence takes `lockUser` and requires all of:
   - `!locked.disabled`;
   - `sha256(locked.passwordHash) === challenge.passwordFingerprint`;
   - for a sign-in (non-enrollment) challenge, the user still has 2FA on.

A password change, a disable or an admin reset between the two steps therefore refuses the session.

**Enrollment completion:**
1. Verifies the code against the pending secret with `await provider.verify(...)`. The library guard would refuse here, because the setting is not set yet.
2. Inside the user's action context, enables 2FA, replaces the recovery codes and audits `'two-factor enabled'`.
3. Completes the sign-in the same way.

### API: instance setting and admin reset (US-007, US-009)

**New global keys** in `NEW_KEY_SCOPES`: `instance.security.read` and `instance.security.update` (scope `global`). `update` is approvable at the default medium risk.

**New `InstanceSecurityController`** (`@Controller('admin/security')`):
- `GET` (`instance.security.read`) returns `{ requireTwoFactor: boolean }`.
- `PATCH` (`instance.security.update`), body `{ requireTwoFactor: boolean }`, returns the updated setting.
  - `@ApprovalGated()`, with variant `'rest:admin-security.update'` registered by `InstanceSecurityRouteCommands`.
  - Refuses `true` with 503 `auth.twoFactorUnavailable` when `TWO_FACTOR_ENCRYPTION_KEY` is unset.
  - Audits `{ key: 'instance.security.update', resourceType: 'instance', resourceId: 'default', projectId: null, summary: 'requireTwoFactor: <value>' }`.

**`InstanceSecurityService.requireTwoFactor(): Promise<boolean>`** reads the row; a missing row is false.

**`POST /admin/users/:id/2fa/reset`** on `AdminUsersController`: `@ApprovalGated()`, `@Requires('user.update')`, variant `USER_ROUTE_VARIANTS.resetTwoFactor`. `UsersAdminService.resetTwoFactor(actor, userId)`:
- Refusals:
  - actor = target: 403 `users.self`;
  - unknown user: 404 `users`;
  - target holds the owner binding and the actor does not: 403 `users.owner` (the disable rule);
  - no `UserTwoFactor` row with `enabledAt` set: 409 `users.twoFactorNotEnabled`.
- Otherwise, one transaction that first takes `lockUser(userId)`, then:
  - calls `TwoFactorService.clearForReset(userId)` (new, exported by `TwoFactorModule`, running in the caller's transaction through `PrismaTwoFactorRepository`), which deletes the `UserTwoFactor` row, the recovery codes and the user's unconsumed challenges;
  - calls `revokeAllForUser(userId, 'two-factor-reset', now)`;
  - audits `{ key: 'user.update', resourceType: 'user', resourceId: userId, projectId: null, summary: 'two-factor reset' }`.
- After commit, each revoked session's cache entry is evicted, deferred the way `UsersAdminService.update` does it (`if (!this.afterCommit.defer(evict)) await evict()`), so the approval-execution path never caches pre-commit state.
- Answers `UserAdminDto` with `twoFactorEnabled: false`.

**Gated route count.** The two gated routes raise the gated-operation count pinned in `approval-openapi.contract.spec.ts` and `permission-contract.integration.spec.ts`: from 150 to 151 (US-007), then to 152 (US-009).

### Web

**Login** (`pages/login.vue`, US-011 and US-013):

- `useAuth().login` returns the `LoginOutcome`.
- **Code step:** on `twoFactor` with `enrollmentRequired` false, the page swaps the password form for a code form (`data-testid="login-2fa-form"`). The form has:
  - an input `id="login-2fa-code"` (`inputmode="numeric"`, `autocomplete="one-time-code"`);
  - a "Use a recovery code" toggle (`data-testid="login-2fa-recovery-toggle"`) that switches the input to a recovery code (`id="login-2fa-recovery"`);
  - a Back link to the password form.

  Submit calls `useAuth().verifyTwoFactor(challengeToken, { code } | { recoveryCode })`. That posts to the new BFF route `server/api/auth/login/2fa.post.ts`, which forwards to `/auth/login/2fa`, sets the cookies and returns `{ user }`. The page then redirects as a normal sign-in does.
- **Enrollment step:** on `twoFactor` with `enrollmentRequired` true, the page shows the enrollment step (`data-testid="login-2fa-enroll"`):
  1. the explanation `t('auth.twoFactor.enrollRequired')`;
  2. `TwoFactorSetupPanel`, fed by `useAuth().startEnrollment(challengeToken)`, which posts `{ challengeToken }` to `/api/auth/login/2fa/setup` through the generic `/api/**` proxy. Pages call composables, never raw `$fetch` (`.nax/rules/web.md`);
  3. the code, which calls `useAuth().enrollTwoFactor(challengeToken, code)`. That goes to the BFF route `server/api/auth/login/2fa/enroll.post.ts`, which sets the cookies and returns `{ user, recoveryCodes }`;
  4. `RecoveryCodesPanel`, with a Continue button that redirects.
- **Errors:**
  - A 401 from either step returns to the password form, with `t('auth.twoFactor.challengeExpired')` in the existing `login-error` line.
  - A 403 shows the API message (`extractApiError`) in `login-error` and keeps the step.

**Account** (`components/AccountTwoFactor.vue`, US-012 and US-014). `pages/settings/account.vue` renders it after Change password and before `AccountSessions`.

- It loads `GET /auth/2fa`:
  - `available: false`: `t('auth.twoFactor.unavailable')` and no actions.
  - Off: status `t('auth.twoFactor.statusOff')` and a Set up button.
  - On: status `t('auth.twoFactor.statusOn')`, `t('auth.twoFactor.codesRemaining', { count })`, and Regenerate recovery codes and Turn off buttons.
- **Set up:**
  1. A password field, then `POST /auth/2fa/setup`.
  2. `TwoFactorSetupPanel`: a QR `<img>` with `alt=t('auth.twoFactor.qrAlt')`, the secret in a `<code>`, and a code input.
  3. `POST /auth/2fa/enable`.
  4. `RecoveryCodesPanel`: the 10 codes in a list, a Copy button (`navigator.clipboard.writeText` with the codes joined by newlines), and a Done button that reloads the status.

  Codes are kept only in component state.
- **Turn off and Regenerate:** a form with password and code, plus the recovery-code toggle. Turn off confirms through `useConfirm` (destructive) before posting.

**Admin** (US-015):

- New `pages/admin/security.vue`:
  - A switch bound to `requireTwoFactor` from `GET /admin/security`. Changing it calls `PATCH /admin/security`.
  - A 202 answer (approval pending) shows `t('admin.security.pending')` and keeps the old value.
  - The nav link and crumb, as described under Integration (`layouts/default.vue`).
  - An entry in `components/CommandPalette.vue`.
- `pages/admin/users.vue`:
  - A 2FA column showing `admin.users.twoFactorOn` / `admin.users.twoFactorOff` from `twoFactorEnabled`.
  - For rows with `twoFactorEnabled` that are not the caller, a Reset 2FA button (`data-testid="user-reset-2fa"`). It confirms with `title: t('admin.users.resetTwoFactorTitle')` (destructive), posts `apiPath\`/admin/users/${id}/2fa/reset\``, then toasts `t('admin.users.toast.twoFactorReset')`.

**Forms and gating.**
- The code, recovery-code and password forms use vee-validate with a zod schema, as `pages/login.vue` does (`.nax/rules/web.md` Forms).
- The palette entry is gated on global `instance.security.read`, like its admin siblings.
- The Security switch is disabled without global `instance.security.update`.
- The Reset 2FA button renders only with global `user.update`.

**Web i18n.** Keys live under:
- `auth.twoFactor.*` (login and account);
- `admin.security.*`;
- `admin.users.twoFactorOn`, `twoFactorOff`, `resetTwoFactor`, `resetTwoFactorTitle` and `toast.twoFactorReset`;
- `nav.security`.

Each key is added by the story that first renders it, in en and zh (targeted inserts). `tests/i18n/used-keys-exist.spec.ts` requires every literal key to exist in both locales. `auth.twoFactor` is a new group, so the closed list of `auth.account` keys in `tests/i18n/passwords-locale-parity.spec.ts` is untouched.

### Failure Handling

| Failure | Behaviour | Owner |
|:---|:---|:---|
| `TWO_FACTOR_ENCRYPTION_KEY` unset, setup requested | 503 `auth.twoFactorUnavailable`, nothing written | US-002 |
| Key unset while a user has a 2FA row | Settings provider throws 503 `auth.twoFactorUnavailable`; verification fails closed | US-001 |
| Key unset and an admin turns enforcement on | 503 `auth.twoFactorUnavailable`, setting unchanged | US-007 |
| Replay store write fails with a non-unique error | `PrismaTotpReplayStore.consume` rejects; the HTTP outcome is the library's and the route's existing error handling, not pinned here | US-001 |
| Same TOTP code reused within its window | 403, code 40006 | US-004 |
| Wrong or missing password on setup, regenerate or disable | 403 `auth.currentPasswordWrong`; no code consumed | US-002, US-004, US-005 |
| No code and no recovery code on a guarded route | 403, code 40005 | US-004 |
| Wrong TOTP, or a used or unknown recovery code | 403, code 40006 | US-003, US-004, US-006 |
| Enable without setup; setup or enable when already on; a concurrent enable that lost | 409 `auth.twoFactorNotSetUp` / `auth.twoFactorAlreadyEnabled` | US-002, US-003 |
| Challenge unknown, expired, consumed, of the other kind, or past 5 attempts | 401 `auth.twoFactorChallengeInvalid` | US-006, US-008 |
| Password changed, user disabled, or 2FA reset or disabled between the two sign-in steps | 401, no session | US-005, US-006 |
| Key unset while `requireTwoFactor` is on | Enforcement skipped at sign-in; users without 2FA get a session | US-008 |
| Admin reset of self / unknown user / owner by non-owner / user without 2FA | 403 `users.self` / 404 / 403 `users.owner` / 409 `users.twoFactorNotEnabled` | US-009 |
| Web code step answers 401 | Back to the password form with `auth.twoFactor.challengeExpired` | US-011 |
| Web status load fails | Inline alert with Retry | US-012 |
| Web security toggle answers 202 | Pending notice, value unchanged | US-015 |

## Out of Scope

- SMS, email OTP and passkey factors. Only TOTP plus recovery codes.
- "Remember this device", or trusted browsers that skip the code step.
- Enforcing 2FA on sessions that already exist when an admin turns on "Require two-factor authentication". They keep working until they end. The admin can end them by disabling the user or resetting 2FA.
- Enforcing 2FA on the session that `POST /auth/register` or `POST /api/invites/<token>/accept` issues. A user created that way enrolls at the next sign-in when enforcement is on.
- Enforcing 2FA on `POST /auth/refresh`. Refresh keeps the session the sign-in issued.
- Step-up 2FA on other sensitive routes: password change, provider keys, fleet dispatch.
- A per-user attempt budget across challenges or across step-up routes (core issue #156). Attempts are capped at 5 per challenge, and every code or password route keeps the per-IP login throttle.
- Agents and API keys. 2FA applies to human users only, and agent principals keep answering 401 on the account routes.
- Notifications (email or in-app) when 2FA is turned on, off or reset.
- Rotating the encryption key for stored TOTP secrets.
- A CLI flow for 2FA. The CLI uses API keys. Only `openapi.json` is regenerated, because the generated CLI client is gitignored and CI's `generate:cli` rebuilds it.
- Retention of consumed or expired `TwoFactorChallenge` rows and expired `TotpReplayClaim` rows. They are small and keyed by hash, and an expired replay key is replaced on its next use.
- A separate per-user "must use 2FA" flag. Enforcement is instance-wide only.
- US-006 only: a distinct "too many attempts" error. The sixth attempt answers the same 401 as an expired challenge.
- US-004 only: auditing a recovery-code use at sign-in or step-up. Only enable, disable, regenerate and reset are audited.
- US-008 only: a separate attempt budget for the enrollment setup call. Setup and enroll share one challenge's 5 attempts, so repeated QR requests use up the code tries.

## Stories

### US-001: 2FA foundation: dependencies, tables, key config, modules and replay store

No dependencies. Workdir: `apps/api`.

This story adds:
- the packages: `@nathapp/nestjs-auth-2fa ~4.8.0`, `otplib ^12.0.1` and `qrcode ^1.5.4` (dependencies), and `@types/qrcode` (devDependency);
- the four tables and migration `20261221100000_two_factor`;
- the `TWO_FACTOR_ENCRYPTION_KEY` config, with its validation, bridge and stub;
- `TwoFactorStoreModule` (the repository, `PrismaTotpReplayStore` and `KodaTwoFactorSettingProvider`);
- `TwoFactorModule`, which registers `TwoFactorAuthModule`;
- the `exception.json` messages for 40005 and 40006;
- the bookkeeping reason `auth.two-factor-verify`.

### US-002: Account 2FA status and setup

Depends on US-001. Workdir: `apps/api`.

This story adds:
- `TwoFactorController` with `GET /auth/2fa` and `POST /auth/2fa/setup`;
- the implicit keys `auth.twoFactor.read` and `auth.twoFactor.manage`;
- `CurrentPasswordGuard`;
- `recovery-codes.ts` and `RecoveryCodeService.remaining`;
- `TwoFactorService` (`isEnabled`, `status`, `setup`);
- the bookkeeping reason `auth.two-factor-setup`;
- the `auth.json` keys `twoFactorUnavailable`, `twoFactorAlreadyEnabled` and `twoFactorNotSetUp`.

### US-003: Account 2FA enable

Depends on US-002. Workdir: `apps/api`.

This story adds `POST /auth/2fa/enable`, `TwoFactorService.enable` with the conditional `enabledAt` write, `RecoveryCodeService.replace`, and the audit entry.

### US-004: Code guard and recovery-code regeneration

Depends on US-003. Workdir: `apps/api`.

This story adds:
- `TwoFactorCodeGuard`: it takes a recovery code, or else defers to the library `TwoFactorForceGuard`, inside its own action context;
- `RecoveryCodeService.consume`;
- `POST /auth/2fa/recovery-codes`.

### US-005: Turn off 2FA

Depends on US-004. Workdir: `apps/api`.

This story adds `POST /auth/2fa/disable` with `CurrentPasswordGuard` and `TwoFactorCodeGuard`, the deletion, and its audit entry.

### US-006: Two-step sign-in

Depends on US-004. Workdir: `apps/api`.

`login` answers a sign-in challenge for a user with 2FA on. This story adds:
- `TwoFactorChallengeStore` and `TwoFactorChallengeGuard`;
- `POST /auth/login/2fa`;
- `completeTwoFactorLogin` with the fence;
- `TwoFactorChallengeDto`;
- the bookkeeping reason `auth.two-factor-challenge`;
- the `auth.json` key `twoFactorChallengeInvalid`.

### US-007: Instance security setting

Depends on US-002. Workdir: `apps/api`.

This story adds:
- `InstanceSecuritySetting` and migration `20261221110000_instance_security_setting`;
- the global keys `instance.security.read` and `instance.security.update`;
- `InstanceSecurityController`, with GET and a gated PATCH that refuses `true` when the key is unset;
- `InstanceSecurityRouteCommands` and `InstanceSecurityService`;
- `TwoFactorStatusDto.required`.

It raises the gated-operation count from 150 to 151.

### US-008: Enrollment at sign-in when 2FA is required

Depends on US-006, US-007. Workdir: `apps/api`.

When `requireTwoFactor` is true, `login` answers an enrollment challenge for a user without 2FA. This story adds `POST /auth/login/2fa/setup` and `POST /auth/login/2fa/enroll`.

### US-009: Admin reset of a user's 2FA

Depends on US-003, US-007. Workdir: `apps/api`.

This story adds:
- `POST /admin/users/:id/2fa/reset` (gated, `user.update`);
- `UsersAdminService.resetTwoFactor`;
- the `two-factor-reset` revoke reason;
- `twoFactorEnabled` on the admin user record and DTO;
- the `users.json` key `twoFactorNotEnabled`.

It raises the gated-operation count from 151 to 152.

### US-010: Endpoint e2e coverage for the 2FA routes

Depends on US-005, US-006, US-008, US-009. Workdir: `apps/api`.

This story adds a happy path and one error case for each new route in `test/e2e/api-endpoint/endpoint.e2e.spec.ts`, as the api-testing rule requires for endpoint changes. The cases live in their own `describeIntegration` block, which boots an app with `TWO_FACTOR_ENCRYPTION_KEY` set. Cases that change 2FA state run as freshly registered users.

### US-011: Web sign-in code step

Depends on US-006. Workdir: `apps/web`.

This story adds:
- `useAuth().login` returning `LoginOutcome`, and `verifyTwoFactor`;
- the BFF `login.post.ts` passing a challenge through without cookies, with the `UnwrappedAuth` type extended;
- the new BFF route `server/api/auth/login/2fa.post.ts`;
- the code form on `pages/login.vue`, with the recovery-code toggle.

### US-012: Web account 2FA section: status and setup

Depends on US-003. Workdir: `apps/web`.

This story adds `AccountTwoFactor.vue` (status, unavailable, set up), `TwoFactorSetupPanel.vue` and `RecoveryCodesPanel.vue`, rendered on `/settings/account`.

### US-013: Web sign-in enrollment step

Depends on US-008, US-011, US-012. Workdir: `apps/web`.

This story adds:
- the enrollment step on `pages/login.vue`, reusing `TwoFactorSetupPanel` and `RecoveryCodesPanel`;
- `useAuth().startEnrollment` and `useAuth().enrollTwoFactor`;
- the BFF route `server/api/auth/login/2fa/enroll.post.ts`.

### US-014: Web account 2FA turn off and regenerate

Depends on US-004, US-005, US-012. Workdir: `apps/web`.

This story adds Turn off (with confirmation) and Regenerate recovery codes to `AccountTwoFactor.vue`. Both take the password plus a code or a recovery code.

### US-015: Web admin Security page and Reset 2FA

Depends on US-007, US-009. Workdir: `apps/web`.

This story adds:
- `pages/admin/security.vue` with the toggle, its nav link, crumb and palette entry;
- the 2FA column and Reset 2FA action on `pages/admin/users.vue`.

It also records R3-50 as done in the audit doc and the master plan.

### Context Files

**US-001**
- `apps/api/src/config/provider-credentials.config.ts`
- `apps/api/src/config/config-bridge.module.ts`
- `apps/api/src/auth/sessions/auth-sessions.module.ts`
- `apps/api/src/action-context/audit-coverage.reasons.ts`
- `apps/api/src/common/utils/encryption.util.ts`

**US-002**
- `apps/api/src/auth/auth.controller.ts`
- `apps/api/src/permissions/catalog.ts`
- `apps/api/test/integration/auth/profile-update.integration.spec.ts`
- `apps/api/src/auth/two-factor/two-factor.module.ts` — created by US-001, extended here (provides and exports TwoFactorService, RecoveryCodeService and CurrentPasswordGuard)
- `apps/api/src/auth/two-factor/prisma-two-factor.repository.ts` — created by US-001, extended here

**US-003**
- `apps/api/src/auth/two-factor/two-factor.controller.ts` — created by US-002, extended here (adds the enable route)
- `apps/api/src/auth/two-factor/two-factor.service.ts` — created by US-002, extended here (adds enable)
- `apps/api/src/auth/two-factor/recovery-code.service.ts` — created by US-002, extended here (adds replace)
- `apps/api/test/integration/auth/two-factor-setup.integration.spec.ts` — created by US-002, used for fixtures

**US-004**
- `apps/api/src/auth/two-factor/two-factor.controller.ts` — created by US-002, extended here (adds the recovery-codes route)
- `apps/api/src/auth/two-factor/recovery-code.service.ts` — created by US-002, extended here (adds consume)
- `apps/api/src/auth/two-factor/two-factor.module.ts` — created by US-001, extended here (provides and exports TwoFactorForceGuard and TwoFactorCodeGuard)
- `apps/api/src/action-context/action-context.ts`
- `apps/api/test/integration/auth/two-factor-enable.integration.spec.ts` — created by US-003, used for fixtures

**US-005**
- `apps/api/src/auth/two-factor/two-factor.controller.ts` — created by US-002, extended here (adds the disable route)
- `apps/api/src/auth/two-factor/two-factor.service.ts` — created by US-002, extended here (adds disable)
- `apps/api/src/auth/two-factor/two-factor-code.guard.ts` — created by US-004, used here

**US-006**
- `apps/api/src/auth/auth.service.ts`
- `apps/api/test/integration/auth/session-issuance.integration.spec.ts`
- `apps/api/src/auth/two-factor/two-factor-code.guard.ts` — created by US-004, used here
- `apps/api/src/auth/two-factor/two-factor.module.ts` — created by US-001, extended here (provides and exports TwoFactorChallengeStore and TwoFactorChallengeGuard)
- `apps/api/src/auth/two-factor/dto/two-factor.dto.ts` — created by US-002, extended here (adds TwoFactorChallengeDto)

**US-007**
- `apps/api/src/users/user-route.commands.ts`
- `apps/api/src/permissions/catalog.ts`
- `apps/api/src/auth/two-factor/two-factor.service.ts` — created by US-002, extended here (status adds required)
- `apps/api/src/auth/two-factor/two-factor.module.ts` — created by US-001, extended here (provides the instance security controller, service and route commands)
- `apps/api/src/auth/two-factor/dto/two-factor.dto.ts` — created by US-002, extended here (TwoFactorStatusDto adds required)

**US-008**
- `apps/api/src/auth/auth.service.ts`
- `apps/api/src/auth/two-factor/two-factor-challenge.guard.ts` — created by US-006, extended here
- `apps/api/src/auth/two-factor/instance-security.service.ts` — created by US-007, used here
- `apps/api/src/auth/two-factor/two-factor.service.ts` — created by US-002, extended here (setup and enable accept a user id for the challenge path)
- `apps/api/test/integration/auth/two-factor-login.integration.spec.ts` — created by US-006, used for fixtures

**US-009**
- `apps/api/src/users/users-admin.service.ts`
- `apps/api/src/users/user-route.commands.ts`
- `apps/api/src/auth/sessions/auth-session.service.ts`
- `apps/api/src/auth/prisma-auth.repository.ts`
- `apps/api/src/auth/two-factor/two-factor.service.ts` — created by US-002, extended here (adds clearForReset)

**US-010**
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts`
- `apps/api/src/auth/two-factor/two-factor.controller.ts` — created by US-002, used here

**US-011**
- `apps/web/pages/login.vue`
- `apps/web/composables/useAuth.ts`
- `apps/web/server/api/auth/login.post.ts`
- `apps/web/tests/server/invite-accept-route.spec.ts`
- `apps/web/tests/pages/login.spec.ts`

**US-012**
- `apps/web/pages/settings/account.vue`
- `apps/web/components/AccountSessions.vue`
- `apps/web/tests/pages/account-sessions.spec.ts`
- `apps/web/tests/helpers/mount-sfc.ts`

**US-013**
- `apps/web/pages/login.vue`
- `apps/web/components/TwoFactorSetupPanel.vue` — created by US-012, used here
- `apps/web/components/RecoveryCodesPanel.vue` — created by US-012, used here
- `apps/web/server/api/auth/login/2fa.post.ts` — created by US-011, pattern for the enroll route

**US-014**
- `apps/web/components/AccountTwoFactor.vue` — created by US-012, extended here (adds Turn off and Regenerate)
- `apps/web/tests/pages/account-two-factor.spec.ts` — created by US-012, extended here (adds the action cases)
- `apps/web/composables/useConfirm.ts`

**US-015**
- `apps/web/pages/admin/users.vue`
- `apps/web/composables/useAdminUsers.ts`
- `apps/web/layouts/default.vue`
- `apps/web/components/CommandPalette.vue`
- `apps/web/tests/pages/admin-users.spec.ts`

### Creates

**US-001**
- `apps/api/prisma/migrations/20261221100000_two_factor/migration.sql`
- `apps/api/src/config/two-factor.config.ts`
- `apps/api/src/config/two-factor.config.spec.ts`
- `apps/api/src/auth/two-factor/two-factor-store.module.ts`
- `apps/api/src/auth/two-factor/two-factor.module.ts`
- `apps/api/src/auth/two-factor/two-factor.module.spec.ts`
- `apps/api/src/auth/two-factor/prisma-two-factor.repository.ts`
- `apps/api/src/auth/two-factor/prisma-totp-replay.store.ts`
- `apps/api/src/auth/two-factor/prisma-totp-replay.store.spec.ts`
- `apps/api/src/auth/two-factor/koda-two-factor-setting.provider.ts`
- `apps/api/test/integration/auth/two-factor-store.integration.spec.ts`

**US-002**
- `apps/api/src/auth/two-factor/two-factor.controller.ts`
- `apps/api/src/auth/two-factor/two-factor.service.ts`
- `apps/api/src/auth/two-factor/current-password.guard.ts`
- `apps/api/src/auth/two-factor/recovery-codes.ts`
- `apps/api/src/auth/two-factor/recovery-codes.spec.ts`
- `apps/api/src/auth/two-factor/recovery-code.service.ts`
- `apps/api/src/auth/two-factor/dto/two-factor.dto.ts`
- `apps/api/src/auth/two-factor/two-factor.controller.spec.ts`
- `apps/api/test/integration/auth/two-factor-setup.integration.spec.ts`

**US-003**
- `apps/api/test/integration/auth/two-factor-enable.integration.spec.ts`

**US-004**
- `apps/api/src/auth/two-factor/two-factor-code.guard.ts`
- `apps/api/src/auth/two-factor/two-factor-code.guard.spec.ts`
- `apps/api/test/integration/auth/two-factor-recovery-codes.integration.spec.ts`

**US-005**
- `apps/api/test/integration/auth/two-factor-disable.integration.spec.ts`

**US-006**
- `apps/api/src/auth/two-factor/two-factor-challenge.store.ts`
- `apps/api/src/auth/two-factor/two-factor-challenge.guard.ts`
- `apps/api/test/integration/auth/two-factor-login.integration.spec.ts`

**US-007**
- `apps/api/prisma/migrations/20261221110000_instance_security_setting/migration.sql`
- `apps/api/src/auth/two-factor/instance-security.controller.ts`
- `apps/api/src/auth/two-factor/instance-security.service.ts`
- `apps/api/src/auth/two-factor/instance-security-route.commands.ts`
- `apps/api/test/integration/auth/instance-security.integration.spec.ts`

**US-008**
- `apps/api/test/integration/auth/two-factor-enrollment-login.integration.spec.ts`

**US-009**
- `apps/api/test/integration/users/admin-two-factor-reset.integration.spec.ts`

**US-010**
None.

**US-011**
- `apps/web/server/api/auth/login/2fa.post.ts`
- `apps/web/tests/server/login-two-factor-route.spec.ts`
- `apps/web/tests/pages/login-two-factor.spec.ts`

**US-012**
- `apps/web/components/AccountTwoFactor.vue`
- `apps/web/components/TwoFactorSetupPanel.vue`
- `apps/web/components/RecoveryCodesPanel.vue`
- `apps/web/tests/pages/account-two-factor.spec.ts`

**US-013**
- `apps/web/server/api/auth/login/2fa/enroll.post.ts`
- `apps/web/tests/pages/login-two-factor-enroll.spec.ts`

**US-014**
None.

**US-015**
- `apps/web/pages/admin/security.vue`
- `apps/web/tests/pages/admin-security.spec.ts`

### Modifies

**US-001**
- `apps/api/package.json` — adds @nathapp/nestjs-auth-2fa ~4.8.0, otplib ^12.0.1 and qrcode ^1.5.4 to dependencies and @types/qrcode to devDependencies.
- `bun.lock` — lockfile update from bun install for those packages.
- `apps/api/prisma/schema.prisma` — adds UserTwoFactor, TwoFactorRecoveryCode, TwoFactorChallenge, TotpReplayClaim and the three User relations.
- `apps/api/src/config/env.validation.ts` — adds TWO_FACTOR_ENCRYPTION_KEY (64 hex, optional).
- `apps/api/src/config/app-config.module.ts` — adds twoFactorConfig to APP_CONFIG_LOAD.
- `apps/api/src/config/config-bridge.module.ts` — provides the TWO_FACTOR_CFG token, as it provides PROVIDER_CREDENTIALS_CFG.
- `apps/api/src/common/test-helpers/global-stubs.module.ts` — provides a twoFactor config stub for module-compile tests, the way mockProviderCredentialsConfig is provided.
- `apps/api/.env.example` — documents TWO_FACTOR_ENCRYPTION_KEY.
- `apps/api/src/auth/auth.module.ts` — imports TwoFactorModule.
- `apps/api/src/action-context/audit-coverage.reasons.ts` — adds the reason auth.two-factor-verify with its sentence.
- `apps/api/src/action-context/audit-coverage.bookkeeping.spec.ts` — EXPECTED_REASON_IDS pins the catalogue exactly; it gains auth.two-factor-verify, and every assertion stays.
- `apps/api/src/i18n/en/exception.json` — adds 40005 and 40006.
- `apps/api/src/i18n/zh/exception.json` — adds 40005 and 40006.

**US-002**
- `apps/api/src/auth/auth.module.ts` — registers TwoFactorController.
- `apps/api/src/permissions/catalog.ts` — auth.twoFactor.read and auth.twoFactor.manage join IMPLICIT_KEYS and NEW_KEY_SCOPES as 'any'.
- `apps/api/src/permissions/catalog.spec.ts` — its IMPLICIT_KEY_LIST and NEW_KEY_SCOPES mirrors pin the old catalog; both gain the two keys.
- `apps/api/src/permissions/role-matrix.spec.ts` — the AC-2 per-row cell count pins 256; it becomes 258.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — the matrix snapshot gains the two columns; regenerate it with the role-matrix spec's update mode.
- `apps/api/src/action-context/audit-coverage.reasons.ts` — adds the reason auth.two-factor-setup with its sentence.
- `apps/api/src/action-context/audit-coverage.bookkeeping.spec.ts` — EXPECTED_REASON_IDS gains auth.two-factor-setup.
- `apps/api/src/i18n/en/auth.json` — adds twoFactorUnavailable, twoFactorAlreadyEnabled and twoFactorNotSetUp.
- `apps/api/src/i18n/zh/auth.json` — adds the same three keys.
- `openapi.json` — regenerate with bun run api:export-spec for the new routes and DTOs.

**US-003**
- `openapi.json` — regenerate with bun run api:export-spec for the new route.

**US-004**
- `openapi.json` — regenerate with bun run api:export-spec for the new route.

**US-005**
- `openapi.json` — regenerate with bun run api:export-spec for the new route.

**US-006**
- `apps/api/src/auth/auth.service.ts` — login answers a challenge for a user with 2FA on; adds completeTwoFactorLogin.
- `apps/api/src/auth/auth.controller.ts` — adds the sign-in code route under auth/login/2fa; the login route also documents the challenge response.
- `apps/api/src/auth/auth.service.spec.ts` — its module builds AuthService without the new collaborators; it gains stubs (TwoFactorService.isEnabled resolving false, TwoFactorChallengeStore), and the login success test narrows the union result (accessToken in result) before reading result.user; every assertion stays.
- `apps/api/src/auth/session-activity-fence.spec.ts` — it builds the real AuthService from an explicit provider list; it gains the same stubs, and every assertion stays.
- `apps/api/src/auth/auth.controller.spec.ts` — its controller module lacks the guards the new route uses; it gains stub providers for TwoFactorChallengeGuard and TwoFactorCodeGuard, and every assertion stays.
- `apps/api/src/action-context/audit-coverage.reasons.ts` — adds the reason auth.two-factor-challenge with its sentence.
- `apps/api/src/action-context/audit-coverage.bookkeeping.spec.ts` — EXPECTED_REASON_IDS gains auth.two-factor-challenge.
- `apps/api/src/i18n/en/auth.json` — adds twoFactorChallengeInvalid.
- `apps/api/src/i18n/zh/auth.json` — adds twoFactorChallengeInvalid.
- `openapi.json` — regenerate with bun run api:export-spec for the new route and DTO.

**US-007**
- `apps/api/prisma/schema.prisma` — adds InstanceSecuritySetting.
- `apps/api/src/permissions/catalog.ts` — instance.security.read and instance.security.update join NEW_KEY_SCOPES as 'global'.
- `apps/api/src/permissions/catalog.spec.ts` — its NEW_KEY_SCOPES mirror gains the two keys.
- `apps/api/src/permissions/role-matrix.spec.ts` — the AC-2 per-row cell count pins 258; it becomes 260.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — the matrix snapshot gains the two columns; regenerate it with the role-matrix spec's update mode.
- `apps/api/src/approvals/approval-openapi.contract.spec.ts` — the AC-5 gated-operation list and count pin 150; the security PATCH joins the list and the count becomes 151.
- `apps/api/test/integration/permissions/permission-contract.integration.spec.ts` — the AC-12 gated route count pins 150; it becomes 151.
- `openapi.json` — regenerate with bun run api:export-spec for the new routes.

**US-008**
- `apps/api/src/auth/auth.service.ts` — login answers an enrollment challenge when 2FA is required and the user has none; adds completeTwoFactorEnrollment.
- `apps/api/src/auth/auth.controller.ts` — adds the two enrollment routes under auth/login/2fa (setup and enroll).
- `apps/api/src/auth/auth.service.spec.ts` — its module gains an InstanceSecurityService stub resolving false, and every assertion stays.
- `apps/api/src/auth/session-activity-fence.spec.ts` — its provider list gains the InstanceSecurityService stub, and every assertion stays.
- `openapi.json` — regenerate with bun run api:export-spec for the new routes.

**US-009**
- `apps/api/src/auth/sessions/auth-session.domain.ts` — SessionRevokeReason gains 'two-factor-reset'.
- `apps/api/prisma/schema.prisma` — the AuthSession.revokedReason comment lists two-factor-reset.
- `apps/api/src/users/user-route.commands.ts` — adds USER_ROUTE_VARIANTS.resetTwoFactor and its route command.
- `apps/api/src/users/user-route.commands.spec.ts` — its registration assertions pin two variants; they gain rest:admin-users.reset-2fa.
- `apps/api/src/users/admin-users.controller.ts` — adds the gated reset route under admin/users/:id/2fa.
- `apps/api/src/users/users-admin.service.ts` — adds resetTwoFactor; list, create and update fill twoFactorEnabled.
- `apps/api/src/users/users-admin.service.spec.ts` — it constructs UsersAdminService with positional arguments, and its user() fixture and UserAdminDto expectations pin six fields; the constructor calls gain the new collaborators (TwoFactorService, AuthSessionService), and the fixture and expectations gain twoFactorEnabled.
- `apps/api/src/users/prisma-users.repository.ts` — user reads include whether an enabled UserTwoFactor row exists, and toRecord maps it.
- `apps/api/src/users/domain/user-admin.domain.ts` — UserAdminRecord gains twoFactorEnabled.
- `apps/api/src/users/dto/user-admin.dto.ts` — adds twoFactorEnabled.
- `apps/api/src/users/users.module.ts` — imports TwoFactorModule and the auth sessions module.
- `apps/api/src/approvals/approval-openapi.contract.spec.ts` — the gated-operation list and count pin 151; the reset POST joins the list and the count becomes 152.
- `apps/api/test/integration/permissions/permission-contract.integration.spec.ts` — the gated route count pins 151; it becomes 152.
- `apps/api/src/i18n/en/users.json` — adds twoFactorNotEnabled.
- `apps/api/src/i18n/zh/users.json` — adds twoFactorNotEnabled.
- `openapi.json` — regenerate with bun run api:export-spec for the new route and DTO field.

**US-010**
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — adds a describeIntegration block for the 2FA routes; existing cases stay.

**US-011**
- `apps/web/composables/useAuth.ts` — login returns LoginOutcome; adds verifyTwoFactor.
- `apps/web/server/api/auth/login.post.ts` — passes a challenge through without setting cookies.
- `apps/web/server/utils/api.ts` — the UnwrappedAuth type gains the optional challenge fields.
- `apps/web/pages/login.vue` — adds the code step.
- `apps/web/tests/pages/login.spec.ts` — its stubbed login is a bare jest.fn() resolving undefined; it resolves { status: 'signedIn' }, and every assertion stays.
- `apps/web/tests/pages/login-redirect.spec.ts` — its stubbed login resolves undefined; it resolves { status: 'signedIn' }, and every assertion stays.
- `apps/web/tests/pages/login-accessibility.spec.ts` — its stubbed login implementation resolves undefined; it resolves { status: 'signedIn' }, and every assertion stays.
- `apps/web/i18n/locales/en.json` — adds the code-step keys under auth.twoFactor (targeted insert, file not reformatted).
- `apps/web/i18n/locales/zh.json` — adds the same keys in Chinese (targeted insert, file not reformatted).

**US-012**
- `apps/web/pages/settings/account.vue` — renders AccountTwoFactor after the Change password block and before AccountSessions.
- `apps/web/tests/pages/account-profile.spec.ts` — its page mount stubs the account sections; it gains an AccountTwoFactor stub, and every assertion stays.
- `apps/web/tests/pages/account.spec.ts` — its page mount stubs the account sections; it gains an AccountTwoFactor stub, and every assertion stays.
- `apps/web/i18n/locales/en.json` — adds the status and setup keys under auth.twoFactor (targeted insert).
- `apps/web/i18n/locales/zh.json` — adds the same keys in Chinese (targeted insert).

**US-013**
- `apps/web/pages/login.vue` — adds the enrollment step.
- `apps/web/composables/useAuth.ts` — adds startEnrollment and enrollTwoFactor.
- `apps/web/i18n/locales/en.json` — adds the enrollment keys under auth.twoFactor (targeted insert).
- `apps/web/i18n/locales/zh.json` — adds the same keys in Chinese (targeted insert).

**US-014**
- `apps/web/i18n/locales/en.json` — adds the action keys under auth.twoFactor (targeted insert).
- `apps/web/i18n/locales/zh.json` — adds the same keys in Chinese (targeted insert).

**US-015**
- `apps/web/pages/admin/users.vue` — adds the 2FA column and the Reset 2FA action.
- `apps/web/composables/useAdminUsers.ts` — adds resetTwoFactor(id) and the twoFactorEnabled field on AdminUser.
- `apps/web/layouts/default.vue` — adds canReadSecurity, includes it in showAdminNav, adds the Security link after Users and the security crumb leaf.
- `apps/web/components/CommandPalette.vue` — adds the Security entry.
- `apps/web/tests/layouts/default-permission-nav.spec.ts` — its ADMIN_LINKS gate table lists every admin link with its key; it gains the security page with instance.security.read, and every assertion stays.
- `apps/web/tests/pages/admin-users.spec.ts` — its row fixtures lack twoFactorEnabled; they gain it, and every assertion stays.
- `apps/web/i18n/locales/en.json` — adds admin.security, the admin.users two-factor keys and nav.security (targeted insert).
- `apps/web/i18n/locales/zh.json` — adds the same keys in Chinese (targeted insert).
- `docs/ux/redesign/AUDIT-2026-11.md` — the R3-50 row records account-2fa as done and the row as fixed.
- `docs/ux/redesign/MASTER-PLAN.md` — the R3-50 entry records the account page arc as complete.

### Seams

- **US-004 guard delegation.** `TwoFactorCodeGuard` delegates TOTP to the library `TwoFactorForceGuard`. Its unit AC stubs the library guard and asserts the call. The integration ACs of US-004, US-005 and US-006 enter at the HTTP routes, which exercises the guard's action context under the test-mode contextless-write and audit-coverage checks.
- **US-006 and US-008.** Both consume `TwoFactorService.isEnabled` (US-002) and `InstanceSecurityService.requireTwoFactor` (US-007) from `POST /api/auth/login`. Their ACs assert the login response shape.
- **US-009.** It calls `AuthSessionService.revokeAllForUser` with `'two-factor-reset'`. Its AC asserts the effect through `GET /api/auth/me` with the target's token.
- **Web stories.** The web tests stub `$api` / `$fetch` / `forwardToApi` and assert the exact paths and bodies, including the body field name `2fa`.
  - US-011 consumes `POST /auth/login` (the challenge shape) and `POST /auth/login/2fa`.
  - US-013 consumes `POST /auth/login/2fa/setup` and `/enroll`.
  - US-012 and US-014 consume the `/auth/2fa/*` routes.
  - US-015 consumes `/admin/security` and `/admin/users/:id/2fa/reset`.

## Acceptance Criteria

### US-001

1. [unit] `twoFactorConfig()` with `TWO_FACTOR_ENCRYPTION_KEY` unset returns `encryptionKey` undefined.
2. [unit] `twoFactorConfig()` with `TWO_FACTOR_ENCRYPTION_KEY` set to 64 hex characters returns that value as `encryptionKey`.
3. [unit] The API env validation schema refuses a `TWO_FACTOR_ENCRYPTION_KEY` of 63 hex characters.
4. [unit] Compiling `ConfigBridgeModule` with the app config loaded resolves the `TWO_FACTOR_CFG` token to an object with an `encryptionKey` property.
5. [unit] Compiling `TwoFactorModule` (with `PrismaService` and the config mocked) resolves `TWO_FACTOR_AUTH_PROVIDER` to an instance of `OtpLibTwoFactorAuthProvider`.
6. [unit] Compiling `TwoFactorModule` resolves `TwoFactorSettingProvider` to an instance of `KodaTwoFactorSettingProvider`.
7. [unit] Compiling `TwoFactorModule` resolves `TWO_FACTOR_AUTH_MODULE_OPTIONS` with `enabled` true, `issuer` `'Koda'`, `guardOptions` `{ from: 'body', field: '2fa' }` and a `replayStore` that is an instance of `PrismaTotpReplayStore`.
8. [unit] `PrismaTotpReplayStore.consume` rejects with the original error when the repository insert fails with an error that is not a unique violation.
9. [integration] `PrismaTotpReplayStore.consume('k1', 60000)` resolves true the first time.
10. [integration] A second `PrismaTotpReplayStore.consume('k1', 60000)` within 60 seconds resolves false.
11. [integration] `PrismaTotpReplayStore.consume('k2', 60000)` resolves true when the stored `k2` row's `expiresAt` is in the past.
12. [integration] Two concurrent `PrismaTotpReplayStore.consume('k3', 60000)` calls resolve exactly one true.
13. [integration] `KodaTwoFactorSettingProvider.getTwoFactorSettings({ id })` for a user with no `UserTwoFactor` row resolves `[]`.
14. [integration] `getTwoFactorSettings` for a user whose row has `enabledAt` set and `secretEncrypted = encryptToken('JBSWY3DPEHPK3PXP', key)` resolves `[{ type: 'TOTP', isSet: true, context: { secret: 'JBSWY3DPEHPK3PXP' } }]`.
15. [integration] `getTwoFactorSettings` for a user with a row while the encryption key is unset rejects with HTTP status 503 and message key `auth.twoFactorUnavailable`.

Verification note: from `apps/api`, `prisma migrate diff` from the migrations to the schema shows no change for the four new tables. Run it with a shadow database, through a temporary `--config` whose datasource sets `shadowDatabaseUrl`.

### US-002

1. [integration] `GET /api/auth/2fa` for a user without 2FA answers `enabled` false, `available` true and `recoveryCodesRemaining` 0 when the encryption key is set.
2. [integration] `GET /api/auth/2fa` answers `available` false when the app was booted with the encryption key unset.
3. [integration] `POST /api/auth/2fa/setup` with the right password answers 200 with a `secret` of base32 characters and an `otpauthUrl` starting with `otpauth://totp/Koda:` followed by the URL-encoded user email.
4. [integration] `POST /api/auth/2fa/setup` answers a `qrCodeDataUrl` starting `data:image/png;base64,`.
5. [integration] After `POST /api/auth/2fa/setup`, the user's `UserTwoFactor` row has `enabledAt` null and a `secretEncrypted` that `decryptToken` with the key turns into the returned `secret`.
6. [integration] A second `POST /api/auth/2fa/setup` before enabling answers a different `secret` and replaces the stored one.
7. [integration] `POST /api/auth/2fa/setup` with a wrong password answers 403 and writes no `UserTwoFactor` row.
8. [integration] `POST /api/auth/2fa/setup` with the encryption key unset answers 503 and writes no row.
9. [integration] `POST /api/auth/2fa/setup` for a user whose row has `enabledAt` set answers 409 and leaves the stored secret unchanged.
10. [integration] `GET /api/auth/2fa` and `POST /api/auth/2fa/setup` with an agent API key both answer 401.
11. [integration] `POST /api/auth/2fa/setup` with a user access token signed without a `sid` claim answers 401.
12. [unit] The `POST /auth/2fa/setup` handler carries throttler metadata with limit `AUTH_LOGIN_LIMIT` and ttl `AUTH_LOGIN_TTL_MS`, read the way `auth.controller.spec.ts` reads the login route's.
13. [unit] `generateRecoveryCodes()` returns 10 distinct codes, each matching `^[A-Z2-7]{5}-[A-Z2-7]{5}$`.
14. [unit] `hashRecoveryCode('abcde-fghij')` equals `hashRecoveryCode('ABCDEFGHIJ')`.
15. [unit] `PERMISSION_CATALOG` has entries `auth.twoFactor.read` and `auth.twoFactor.manage` with scope `any`, and `IMPLICIT_KEYS` contains both.

### US-003

1. [integration] `POST /api/auth/2fa/enable` with `{ "2fa": <authenticator.generate(secret)> }` after setup answers 200 with 10 `recoveryCodes`, each matching `^[A-Z2-7]{5}-[A-Z2-7]{5}$`.
2. [integration] After a successful enable, the row's `enabledAt` is set.
3. [integration] After a successful enable, the user has 10 `TwoFactorRecoveryCode` rows whose `codeHash` values equal `hashRecoveryCode` of the returned codes.
4. [integration] After a successful enable, `GET /api/auth/2fa` answers `enabled` true and `recoveryCodesRemaining` 10.
5. [integration] `POST /api/auth/2fa/enable` with a wrong code answers 403 with code 40006 and message `The two-factor code is incorrect`, and `enabledAt` stays null.
6. [integration] `POST /api/auth/2fa/enable` with no prior setup answers 409.
7. [integration] `POST /api/auth/2fa/enable` for a user with 2FA already on answers 409 and leaves the recovery codes unchanged.
8. [integration] Two concurrent `POST /api/auth/2fa/enable` calls carrying valid codes from two adjacent time steps answer one 200 and one 409.
9. [integration] After those concurrent calls, the stored recovery-code hashes equal `hashRecoveryCode` of the codes the 200 response returned.
10. [integration] A successful enable writes one audit entry with key `auth.twoFactor.manage`, `resourceType` `'user'` and summary `'two-factor enabled'`.
11. [unit] The `POST /auth/2fa/enable` handler carries throttler metadata with limit `AUTH_LOGIN_LIMIT` and ttl `AUTH_LOGIN_TTL_MS`.

### US-004

1. [unit] `TwoFactorCodeGuard.canActivate` with a body that has no `recoveryCode` calls the library `TwoFactorForceGuard.canActivate` with the same execution context and returns its result.
2. [unit] `TwoFactorCodeGuard.canActivate` with `recoveryCode` `'ABCDE-FGHIJ'` calls `RecoveryCodeService.consume` with the request user's id and `'ABCDE-FGHIJ'`, and does not call `TwoFactorForceGuard.canActivate`.
3. [unit] `TwoFactorCodeGuard.canActivate` throws `TwoFactorInvalidException` when `RecoveryCodeService.consume` resolves false.
4. [unit] While `TwoFactorCodeGuard` runs `TwoFactorForceGuard.canActivate`, `currentContext()` reports actor `{ type: 'USER', id: <request user id> }`.
5. [integration] `POST /api/auth/2fa/recovery-codes` for a user with 2FA on, with the right password and a current TOTP, answers 200 with 10 new codes.
6. [integration] After a regeneration, `POST /api/auth/2fa/recovery-codes` refuses a recovery code from before it with 403 and code 40006.
7. [integration] `POST /api/auth/2fa/recovery-codes` with the right password and an unused recovery code answers 200, and that code's row has `usedAt` set.
8. [integration] After `POST /api/auth/2fa/recovery-codes` with a recovery code and a wrong password answers 403, that recovery code's row still has `usedAt` null.
9. [integration] `POST /api/auth/2fa/recovery-codes` with the right password and neither `2fa` nor `recoveryCode` answers 403 with code 40005 and message `Enter your two-factor code`.
10. [integration] Of two requests to `POST /api/auth/2fa/recovery-codes` with the same TOTP code, the second answers 403 with code 40006.
11. [integration] `POST /api/auth/2fa/recovery-codes` for a user without 2FA, with the right password and any 6-digit code, answers 403 with code 40005.
12. [integration] A successful regeneration writes one audit entry with key `auth.twoFactor.manage` and summary `'recovery codes regenerated'`.
13. [integration] `RecoveryCodeService.consume` called twice concurrently with the same unused code resolves true exactly once.
14. [unit] The `POST /auth/2fa/recovery-codes` handler carries throttler metadata with limit `AUTH_LOGIN_LIMIT` and ttl `AUTH_LOGIN_TTL_MS`.

### US-005

1. [integration] `POST /api/auth/2fa/disable` with the right password and a current TOTP answers 200.
2. [integration] After a successful disable, the user has no `UserTwoFactor` row and no `TwoFactorRecoveryCode` rows.
3. [integration] After a successful disable, `GET /api/auth/2fa` answers `enabled` false.
4. [integration] `POST /api/auth/2fa/disable` with the right password and an unused recovery code answers 200.
5. [integration] `POST /api/auth/2fa/disable` with a wrong password answers 403 and leaves the `UserTwoFactor` row in place.
6. [integration] `POST /api/auth/2fa/disable` with a wrong TOTP answers 403 with code 40006 and leaves the row in place.
7. [integration] A successful disable writes one audit entry with key `auth.twoFactor.manage` and summary `'two-factor disabled'`.
8. [integration] After a successful disable, `GET /api/auth/me` with the caller's access token answers 200.
9. [unit] The `POST /auth/2fa/disable` handler carries throttler metadata with limit `AUTH_LOGIN_LIMIT` and ttl `AUTH_LOGIN_TTL_MS`.
10. [integration] After a successful disable, `POST /api/auth/login/2fa` answers 401 for a sign-in challenge created before it.

### US-006

1. [integration] `POST /api/auth/login` with the right password for a user with 2FA on answers 200 with `twoFactorRequired` true, `enrollmentRequired` false, a `challengeToken`, an `expiresAt` 300 seconds (plus or minus 2) after the request and no `accessToken`, and creates no `AuthSession` row.
2. [unit] The `POST /auth/login/2fa` handler carries throttler metadata with limit `AUTH_LOGIN_LIMIT` and ttl `AUTH_LOGIN_TTL_MS`.
3. [integration] `POST /api/auth/login` for a user whose `UserTwoFactor` row has `enabledAt` null answers with an `accessToken`.
4. [integration] `POST /api/auth/login/2fa` with the challenge token and a current TOTP answers 200 with `accessToken` and `refreshToken`.
5. [integration] `POST /api/auth/login/2fa` with header `user-agent: koda-2fa-test/1.0` creates an `AuthSession` row whose `userAgent` is `'koda-2fa-test/1.0'`.
6. [integration] `POST /api/auth/login/2fa` with the challenge token and an unused recovery code answers 200 and sets that code's `usedAt`.
7. [integration] A second `POST /api/auth/login/2fa` with a challenge token that already completed a sign-in answers 401.
8. [integration] After five `POST /api/auth/login/2fa` attempts with wrong codes, with `resetThrottle(app)` before each request, a sixth with a current TOTP answers 401.
9. [integration] `POST /api/auth/login/2fa` with a challenge whose `expiresAt` is in the past answers 401.
10. [integration] `POST /api/auth/login/2fa` with an unknown challenge token answers 401 with message `Your sign-in step has expired; sign in again`.
11. [integration] `POST /api/auth/login/2fa` with a wrong TOTP answers 403 with code 40006.
12. [integration] When the user's password changes between `POST /api/auth/login` and `POST /api/auth/login/2fa`, the second answers 401 and creates no `AuthSession` row.
13. [integration] When the user is disabled between the two steps, `POST /api/auth/login/2fa` answers 401.
14. [integration] When the user's `UserTwoFactor` row is deleted between the two steps, `POST /api/auth/login/2fa` with a current recovery code answers 401 and creates no `AuthSession` row.
15. [integration] `POST /api/auth/login/2fa` with an enrollment challenge token created through `TwoFactorChallengeStore.create(userId, passwordHash, true)` answers 401.

### US-007

1. [integration] `GET /api/admin/security` as a global admin answers 200 with `{ requireTwoFactor: false }` when no setting row exists.
2. [integration] `PATCH /api/admin/security` with `{ requireTwoFactor: true }` as a global admin, with the encryption key set, answers 200 with `{ requireTwoFactor: true }`.
3. [integration] After that PATCH, `GET /api/admin/security` answers `{ requireTwoFactor: true }`.
4. [integration] `PATCH /api/admin/security` writes one audit entry with key `instance.security.update` and summary `'requireTwoFactor: true'`.
5. [integration] `PATCH /api/admin/security` with `{ requireTwoFactor: true }` while the encryption key is unset answers 503 and leaves the setting false.
6. [integration] `GET /api/admin/security` as a user without a global binding answers 403.
7. [integration] `PATCH /api/admin/security` as a user without a global binding answers 403 and leaves the setting unchanged.
8. [integration] `PATCH /api/admin/security` with `{ requireTwoFactor: 'yes' }` answers 400.
9. [integration] With a global approval policy requiring approval for `instance.security.update`, `PATCH /api/admin/security` answers 202 and leaves the setting unchanged.
10. [integration] `GET /api/auth/2fa` answers `required` true after the setting is turned on.
11. [unit] `PERMISSION_CATALOG` has entries `instance.security.read` and `instance.security.update` with scope `global`, and the `instance.security.update` entry has `approval.approvable` true.

### US-008

1. [integration] With `requireTwoFactor` true, `POST /api/auth/login` for a user without 2FA answers `twoFactorRequired` true and `enrollmentRequired` true, and no `accessToken`.
2. [integration] With `requireTwoFactor` false, `POST /api/auth/login` for a user without 2FA answers with an `accessToken`.
3. [integration] With `requireTwoFactor` true, `POST /api/auth/login` for a user with 2FA on answers `enrollmentRequired` false.
4. [integration] `POST /api/auth/login/2fa/setup` with an enrollment challenge answers 200 with `secret`, `otpauthUrl` and `qrCodeDataUrl`.
5. [integration] `POST /api/auth/login/2fa/enroll` with the enrollment challenge and a TOTP for the setup's secret answers 200 with `accessToken`, `refreshToken` and 10 `recoveryCodes`.
6. [integration] After that enroll, the user's `UserTwoFactor` row has `enabledAt` set.
7. [integration] `POST /api/auth/login/2fa/enroll` with a wrong code answers 403 with code 40006 and leaves `enabledAt` null.
8. [integration] `POST /api/auth/login/2fa/enroll` before `/setup` answers 409.
9. [integration] `POST /api/auth/login/2fa/setup` with a sign-in (non-enrollment) challenge answers 401.
10. [integration] A second `POST /api/auth/login/2fa/enroll` with a challenge that already completed answers 401.
11. [integration] When the user's password changes between `POST /api/auth/login` and `POST /api/auth/login/2fa/enroll`, the enroll answers 401 and creates no `AuthSession` row.
12. [integration] A successful enroll writes one audit entry with key `auth.twoFactor.manage`, summary `'two-factor enabled'`, and an actor that is the enrolling user (`actorType` user, `actorId` the user's id).
13. [integration] After five calls to `/auth/login/2fa/setup` with one enrollment challenge, `/auth/login/2fa/enroll` with that challenge and a valid code answers 401.
14. [integration] With `requireTwoFactor` true and the app booted with the encryption key unset, `POST /api/auth/login` for a user without 2FA answers with an `accessToken`.
15. [unit] The `POST /auth/login/2fa/setup` and `POST /auth/login/2fa/enroll` handlers each carry throttler metadata with limit `AUTH_LOGIN_LIMIT` and ttl `AUTH_LOGIN_TTL_MS`.

### US-009

1. [integration] `POST /api/admin/users/<id>/2fa/reset` as a global admin, for a user with 2FA on, answers 200 with `twoFactorEnabled` false.
2. [integration] After that reset, the target has no `UserTwoFactor` row and no `TwoFactorRecoveryCode` rows.
3. [integration] `GET /api/auth/me` with the target's access token answers 200 before the reset, and 401 after it.
4. [integration] After the reset, the target's sessions have `revokedReason` `'two-factor-reset'`.
5. [integration] The reset writes one audit entry with key `user.update`, `resourceId` the target's id and summary `'two-factor reset'`.
6. [integration] `POST /api/admin/users/<own id>/2fa/reset` answers 403 and leaves the caller's 2FA in place.
7. [integration] `POST /api/admin/users/<id>/2fa/reset` for a user without 2FA answers 409.
8. [integration] `POST /api/admin/users/<unknown id>/2fa/reset` answers 404.
9. [integration] `POST /api/admin/users/<owner id>/2fa/reset` by a global admin who is not the owner answers 403.
10. [integration] `POST /api/admin/users/<id>/2fa/reset` by a user without `user.update` answers 403.
11. [integration] With a global approval policy requiring approval for `user.update`, the reset answers 202 and leaves the target's 2FA in place.
12. [integration] `GET /api/admin/users` returns `twoFactorEnabled` true for a user with 2FA on and false for one without.
13. [integration] A sign-in challenge created for the target before the reset is answered 401 by `POST /api/auth/login/2fa` after the reset.

### US-010

1. [integration] In the 2FA endpoint e2e block, booted with the encryption key set, `GET /api/auth/2fa` with a fresh user's token answers 200, and without `Authorization` answers 401.
2. [integration] In that block, the fresh user's `POST /api/auth/2fa/setup` with the right password answers 200, and with a wrong one answers 403.
3. [integration] In that block, the fresh user's `POST /api/auth/2fa/enable` with a TOTP from the setup secret answers 200, and a repeat enable answers 409.
4. [integration] In that block, the enrolled user's `POST /api/auth/login` answers a challenge, and `POST /api/auth/login/2fa` with a TOTP from the next time step answers 200. An unknown challenge token answers 401.
5. [integration] In that block, the enrolled user's `POST /api/auth/2fa/recovery-codes` with password and a recovery code answers 200, and without any code answers 403.
6. [integration] In that block, the enrolled user's `POST /api/auth/2fa/disable` with password and a recovery code answers 200, and with a wrong password answers 403.
7. [integration] In that block, `GET /api/admin/security` as the admin answers 200, and as a non-admin answers 403.
8. [integration] In that block, `PATCH /api/admin/security` with `{ requireTwoFactor: false }` as the admin answers 200, and with `{ requireTwoFactor: 'yes' }` answers 400.
9. [integration] In that block, `POST /api/admin/users/<id>/2fa/reset` as the admin for an enrolled user answers 200, and for an unknown id answers 404.
10. [integration] In that block, with `requireTwoFactor` turned on by the admin, a fresh user's `POST /api/auth/login/2fa/setup` with the enrollment challenge answers 200, and `/enroll` with a TOTP answers 200. The block turns the setting off afterwards.

### US-011

1. [unit] The BFF `login.post.ts` handler, when `forwardToApi` answers `{ twoFactorRequired: true, enrollmentRequired: false, challengeToken: 'ch-1', expiresAt: '2026-12-01T00:05:00.000Z' }`, returns those four fields and does not call `setAuthCookies`.
2. [unit] The BFF `login.post.ts` handler, when `forwardToApi` answers tokens and a user, calls `setAuthCookies` and returns `{ user }`.
3. [unit] The BFF `login/2fa.post.ts` handler forwards the read body to `'/auth/login/2fa'` with method `POST`.
4. [unit] The BFF `login/2fa.post.ts` handler, on a 200 with tokens, calls `setAuthCookies` with them and returns `{ user }`.
5. [unit] The BFF `login/2fa.post.ts` handler, on a 401 from the API, throws a 401 error and does not call `setAuthCookies`.
6. [unit] When the BFF answers a challenge, `useAuth().login` resolves `{ status: 'twoFactor', challengeToken: 'ch-1', enrollmentRequired: false }` and leaves `user` null.
7. [unit] `useAuth().verifyTwoFactor('ch-1', { code: '123456' })` posts `{ challengeToken: 'ch-1', '2fa': '123456' }` to `'/api/auth/login/2fa'` and sets `user` from the answer.
8. [unit] `useAuth().verifyTwoFactor('ch-1', { recoveryCode: 'ABCDE-FGHIJ' })` posts `{ challengeToken: 'ch-1', recoveryCode: 'ABCDE-FGHIJ' }`.
9. [unit] When `login` resolves a sign-in challenge, `pages/login.vue` renders `login-2fa-form` and no password input.
10. [unit] The code input `login-2fa-code` has `autocomplete="one-time-code"` and `inputmode="numeric"`.
11. [unit] Clicking `login-2fa-recovery-toggle` replaces `login-2fa-code` with `login-2fa-recovery`.
12. [unit] Submitting the code form with `123456` calls `verifyTwoFactor` with the challenge token and `{ code: '123456' }`, then navigates as a password sign-in does.
13. [unit] When `verifyTwoFactor` rejects with status 401, the page shows the password form again and `login-error` shows `auth.twoFactor.challengeExpired`.
14. [unit] When `verifyTwoFactor` rejects with status 403, `login-error` shows the `extractApiError` text and the code form stays.

### US-012

1. [unit] Mounting `AccountTwoFactor` calls `$api.get` with `'/auth/2fa'`.
2. [unit] With status `{ enabled: false, available: true }`, it renders `auth.twoFactor.statusOff` and a Set up button (`data-testid="account-2fa-setup"`).
3. [unit] With status `{ enabled: true, available: true, recoveryCodesRemaining: 7 }`, it renders `auth.twoFactor.statusOn` and calls `t` with `'auth.twoFactor.codesRemaining'` and `{ count: 7 }`.
4. [unit] With status `available` false, it renders `auth.twoFactor.unavailable` and no `account-2fa-setup` button.
5. [unit] Clicking Set up, entering a password and submitting calls `$api.post` with `'/auth/2fa/setup'` and `{ password }`.
6. [unit] After setup resolves, `TwoFactorSetupPanel` renders the `secret` text and an `img` whose `src` is the `qrCodeDataUrl` and whose `alt` is `auth.twoFactor.qrAlt`.
7. [unit] Submitting the panel's code `654321` calls `$api.post` with `'/auth/2fa/enable'` and `{ '2fa': '654321' }`.
8. [unit] After enable resolves 10 codes, `RecoveryCodesPanel` renders 10 list items with the codes.
9. [unit] Clicking the panel's Copy button calls `navigator.clipboard.writeText` with the 10 codes joined by `\n`.
10. [unit] Clicking Done hides the codes and calls `$api.get('/auth/2fa')` again.
11. [unit] When enable rejects, `toast.error` is called with the `extractApiError` text and the setup panel stays.
12. [unit] When the status load rejects, the component renders `auth.twoFactor.loadFailed` with `role="alert"`, and clicking `common.retry` calls `$api.get('/auth/2fa')` again.
13. [unit] Mounting the `/settings/account` page renders `AccountTwoFactor` after the `password-form` form and before `AccountSessions`.

### US-013

1. [unit] The BFF `login/2fa/enroll.post.ts` handler forwards the body to `'/auth/login/2fa/enroll'`, calls `setAuthCookies` with the tokens and returns `{ user, recoveryCodes }`.
2. [unit] `useAuth().enrollTwoFactor('ch-2', '111222')` posts `{ challengeToken: 'ch-2', '2fa': '111222' }` to `'/api/auth/login/2fa/enroll'`, sets `user` and resolves the `recoveryCodes`.
3. [unit] When `login` resolves `{ status: 'twoFactor', enrollmentRequired: true, challengeToken: 'ch-2' }`, `pages/login.vue` renders `login-2fa-enroll` with `auth.twoFactor.enrollRequired`.
4. [unit] `useAuth().startEnrollment('ch-2')` posts `{ challengeToken: 'ch-2' }` to `'/api/auth/login/2fa/setup'`, and the enrollment step renders `TwoFactorSetupPanel` with what it resolves.
5. [unit] Submitting the panel's code calls `enrollTwoFactor` with `'ch-2'` and the code.
6. [unit] After `enrollTwoFactor` resolves, the page renders `RecoveryCodesPanel` with the codes and does not navigate yet.
7. [unit] Clicking the panel's Continue button navigates as a password sign-in does.
8. [unit] When `enrollTwoFactor` rejects with status 401, the page shows the password form with `auth.twoFactor.challengeExpired`.
9. [unit] When `enrollTwoFactor` rejects with status 403, `login-error` shows the `extractApiError` text and the setup panel stays.

### US-014

1. [unit] With 2FA on, clicking Turn off (`data-testid="account-2fa-disable"`) and submitting password and code calls `useConfirm().confirm` with `destructive` true and `title` `auth.twoFactor.disableTitle`.
2. [unit] When that confirm resolves true, the component calls `$api.post` with `'/auth/2fa/disable'` and `{ password, '2fa': code }`.
3. [unit] When that confirm resolves false, `$api.post` is not called.
4. [unit] After disable resolves, `toast.success` is called with `auth.twoFactor.disabled` and the status is reloaded.
5. [unit] With the recovery-code toggle on, the disable body carries `recoveryCode` and no `2fa` field.
6. [unit] When disable rejects, `toast.error` is called with the `extractApiError` text.
7. [unit] Clicking Regenerate (`data-testid="account-2fa-regenerate"`) and submitting password and code calls `$api.post` with `'/auth/2fa/recovery-codes'` and `{ password, '2fa': code }`.
8. [unit] After regenerate resolves, `RecoveryCodesPanel` renders the new codes.
9. [unit] When regenerate rejects, `toast.error` is called with the `extractApiError` text and no codes render.

### US-015

1. [unit] Mounting `pages/admin/security.vue` calls `$api.get` with `'/admin/security'` and shows the switch checked when `requireTwoFactor` is true.
2. [unit] Turning the switch on calls `$api.patch` with `'/admin/security'` and `{ requireTwoFactor: true }`.
3. [unit] After that patch resolves 200, `toast.success` is called with `admin.security.saved`.
4. [unit] When that patch answers 202, the page shows `admin.security.pending` and the switch returns to off.
5. [unit] When that patch rejects, `toast.error` is called with the `extractApiError` text and the switch returns to off.
6. [unit] When the caller holds only the global key `instance.security.read`, the default layout renders the admin group with a link to `/admin/security`.
7. [unit] The default layout renders no `/admin/security` link when the caller lacks `instance.security.read`.
8. [unit] On the route `/admin/security`, the default layout's breadcrumb shows `nav.sectionAdmin` followed by `nav.security`.
9. [unit] The command palette lists an entry that navigates to `/admin/security` only when the caller holds global `instance.security.read`.
10. [unit] `pages/admin/users.vue` renders `admin.users.twoFactorOn` for a row with `twoFactorEnabled` true and `admin.users.twoFactorOff` for one with false.
11. [unit] A row with `twoFactorEnabled` true and another user's id renders a `user-reset-2fa` button. The caller's own row and rows with `twoFactorEnabled` false render none.
12. [unit] Clicking `user-reset-2fa` calls `useConfirm().confirm` with `destructive` true and `title` `admin.users.resetTwoFactorTitle`.
13. [unit] When that confirm resolves true, the page calls `$api.post` with `'/admin/users/<id>/2fa/reset'` and then `toast.success` with `admin.users.toast.twoFactorReset`.
14. [unit] When the reset rejects, `toast.error` is called with the `extractApiError` text.
15. [unit] The Security switch is disabled when the caller lacks global `instance.security.update`.
