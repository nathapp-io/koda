# SPEC: Sign in with a passkey

Closes: #734

## Summary

A person can sign in to koda with one tap on a passkey (Touch ID, Windows Hello, a phone or a security key). The passkey replaces both the password and the two-factor code. People add, name, list and remove their own passkeys in account settings, and an admin can remove all of a user's passkeys when a device is lost. Password sign-in stays.

## Motivation

Signing in takes a password and, with 2FA on, a code. The owner wants to stop typing them. A passkey is also resistant to phishing, because the browser offers it only on the site it was created for. account-2fa left passkeys out of scope on purpose (#734).

## Design

Approved design: `docs/superpowers/specs/2026-12-22-account-passkeys-design.md`. This spec is self-contained.

### Approach

koda runs its own passkeys on `@simplewebauthn/server` 14 (API) and `@simplewebauthn/browser` 14 (web). It does not use `@nathapp/nestjs-iam`. Both packages are already in `apps/api/package.json` and `apps/web/package.json` when the run starts.

A later move to the nathapp IAM passkey service must not make anyone register again. That is why the library sits behind one interface and why the stored formats below are fixed.

### Where passkeys work

New `apps/api/src/auth/passkeys/passkey-relying-party.ts`:

```ts
export interface PasskeyRelyingParty { rpId: string; origin: string }
/** Null when passkeys cannot work at this address. */
export function passkeyRelyingParty(webPublicUrl: string | null): PasskeyRelyingParty | null;
```

- The input is `webPublicUrl` of `EMAIL_CFG`, which holds `WEB_PUBLIC_URL`. Request headers are never read.
- `https` with a host name, and `http` or `https` with the host `localhost`, give a relying party. `rpId` is the host name without the port; `origin` is the URL origin, with the port and without a path.
- Null, an IPv4 or IPv6 host, and `http` with any other host give null. Passkeys are then **unavailable**.

### Data model (US-001)

```prisma
model Passkey {
  id           String    @id @default(cuid())
  userId       String
  user         User      @relation(fields: [userId], references: [id], onDelete: Cascade)
  credentialId String    @unique
  publicKey    String
  counter      BigInt    @default(0)
  transports   Json      @default("[]")
  aaguid       String?
  name         String
  createdAt    DateTime  @default(now())
  lastUsedAt   DateTime?

  @@index([userId])
}

model PasskeyChallenge {
  id        String   @id @default(cuid())
  kind      String   // signIn | registration
  challenge String
  userId    String?  // registration only
  user      User?    @relation(fields: [userId], references: [id], onDelete: Cascade)
  sessionId String?  // registration only
  expiresAt DateTime
  createdAt DateTime @default(now())

  @@index([userId])
  @@index([expiresAt])
}
```

- `credentialId` and `publicKey` are base64url text. `counter` is the authenticator's signature counter. The domain type carries it as a number.
- One migration adds both tables. `User` gains the two relations.

### Storage (US-001, extended by later stories)

`PasskeyStoreModule` is a leaf module (it imports `PrismaModule` only, like `TwoFactorStoreModule`). It exports one service, `PasskeyStore`. The Prisma repository behind it stays private to the module.

```ts
type ChallengeOwner = { kind: 'signIn' } | { kind: 'registration'; userId: string; sessionId: string };

// US-001
issueChallenge(owner: ChallengeOwner, challenge: string, now: Date): Promise<{ id: string; expiresAt: Date }>;
/** Spends the challenge and answers its value, or null. */
consumeChallenge(id: string, owner: ChallengeOwner, now: Date): Promise<string | null>;
```

- A challenge lives 5 minutes. `issueChallenge` also deletes expired challenges, because the sign-in options route is public.
- `consumeChallenge` matches the id, the kind, an expiry after `now` and, for a registration, the user and the session. It deletes the row, and only the caller whose delete removed the row gets the value. It runs before the answer is checked, in its own statement, so a failed answer spends the challenge too.

Later stories add the passkey methods they need to `PasskeyStore`. `UsersModule` and `PasswordResetModule` import `PasskeyStoreModule`, never `PasskeysModule`.

### The ceremony (US-002)

`apps/api/src/auth/passkeys/passkey-ceremony.ts` declares the interface and the `PASSKEY_CEREMONY` token. Its implementation, `simple-webauthn.ceremony.ts`, is the only file that imports `@simplewebauthn/server`.

```ts
export interface PasskeyRegistration {
  credentialId: string; publicKey: string; counter: number; transports: string[]; aaguid: string | null;
}
export interface PasskeyCeremony {
  registrationOptions(rp: PasskeyRelyingParty, input: { userId: string; userName: string; excludeCredentialIds: readonly string[] }): Promise<{ options: object; challenge: string }>;
  /** Null for any answer that does not verify, including a malformed one. */
  verifyRegistration(rp: PasskeyRelyingParty, input: { response: unknown; challenge: string }): Promise<PasskeyRegistration | null>;
  signInOptions(rp: PasskeyRelyingParty): Promise<{ options: object; challenge: string }>;
  verifySignIn(rp: PasskeyRelyingParty, input: { response: unknown; challenge: string; credentialId: string; publicKey: string }): Promise<{ newCounter: number } | null>;
}
```

- User verification is `required` in both sets of options and in both checks. It is what makes one tap worth two factors.
- Registration requires a discoverable credential (`residentKey: 'required'`), because sign-in names no account.
- The user handle is the UTF-8 bytes of the user id. The relying party name is `Koda`.
- `verifySignIn` reports the counter and does not judge it. The library refuses a counter that is not above the stored one, so the ceremony gives it a stored counter of 0. The comparison belongs to the sign-in service, which has to log it.
- A failed check makes the library either throw or answer `verified: false`, for example for a wrong signature. The ceremony turns both into null.
- `transports` is an empty list when the answer names none. `aaguid` is stored as the library answers it, also when it is all zeros.

### Account routes (US-003 to US-005)

New `PasskeysController` (`@Controller('auth/passkeys')`) in `PasskeysModule`:

| Route | Key | Guards after `RequiresGuard` | Body | Success |
|:---|:---|:---|:---|:---|
| `POST /auth/passkeys/options` | `auth.passkey.manage` | available, password, factor | `{ password, "2fa"?, recoveryCode? }` | 200 `{ challengeId, options }` |
| `POST /auth/passkeys` | `auth.passkey.manage` | available | `{ challengeId, name, credential }` | 201 `PasskeyDto` |
| `GET /auth/passkeys` | `auth.passkey.read` | none | none | 200 `PasskeyDto[]`, oldest first |
| `POST /auth/passkeys/:id/remove` | `auth.passkey.manage` | password, factor | `{ password, "2fa"?, recoveryCode? }` | 200 `{}` |

- `PasskeyDto` is `{ id, name, createdAt, lastUsedAt }`.
- `auth.passkey.read` and `auth.passkey.manage` are new implicit keys with scope `any`, exactly like `auth.twoFactor.read` and `auth.twoFactor.manage`. US-003 has no route for `auth.passkey.read` yet, so it lists that key in `PENDING_SURFACE_KEYS`; US-004 adds the route and removes the entry.
- Every route answers 401 `auth` to a principal that is not a user with a session, like the 2FA routes.
- **available** is a small guard that answers 503 `auth.passkeysUnavailable` when there is no relying party. It runs before the password and the factor, so an unavailable server never spends a code. The list and the removal work without it.
- **password** is the existing `CurrentPasswordGuard`. It runs before the factor, so a wrong password never spends a code.
- **factor** is the existing `TwoFactorStepUpGuard`, then a new guard that lets an account without 2FA through and otherwise delegates to the core `TwoFactorForceGuard`. The core guard alone refuses accounts without 2FA.
- The two routes with a password use the login throttle (`AUTH_LOGIN_LIMIT`, `AUTH_LOGIN_TTL_MS`).
- The step-up is proven once, at the options. The challenge belongs to that user and session, so `POST /auth/passkeys` asks for no second proof.
- `name` is trimmed and 1 to 100 characters long.
- An account holds at most 20 passkeys. The options route refuses at 20, after the factor guard, and storing checks the limit again under the lock.

Storing a passkey runs in one transaction: lock the user row (the lock `AuthService.changePassword` takes), check that the account is enabled and the session is active, check the limit, insert, and record the audit entry.

### Sign-in routes (US-001, US-006, US-007)

All three are public (`@Public()`, `@Requires('session.login')`, `RequiresGuard`):

| Route | Throttle | Body | Success |
|:---|:---|:---|:---|
| `GET /auth/passkeys/availability` | 30 per minute | none | 200 `{ available: boolean, origin: string or null }` |
| `POST /auth/login/passkey/options` | 30 per minute | none | 200 `{ challengeId, options }` |
| `POST /auth/login/passkey` | login throttle | `{ challengeId, credential }` | 200 `AuthResponseDto` |

`GET availability` is on `PasskeysController`. The two login routes are on a new `PasskeyLoginController` (`@Controller('auth/login/passkey')`) in `PasskeysModule`, never on `AuthController`: `PasskeysModule` imports `AuthModule` for `AuthService.issueSession`, so `AuthModule` must not import it back.

The login page reads the first two on every visit, so they must not use up password attempts.

`PasskeySignInService.verify(rp, { challengeId, credential }, now)` (US-006) does these steps in order. Any failure is the same `AuthException({}, 'auth.passkeyInvalid')` (401):

1. Spend the challenge.
2. Find the passkey by the credential id in the answer.
3. When the answer carries a user handle (`response.userHandle`), its base64url-decoded UTF-8 value must equal the owner's user id.
4. Check the answer with `PasskeyCeremony.verifySignIn`.
5. When the stored or the new counter is above 0, the new one must be higher than the stored one. A refusal here also logs a warning with the passkey's `id`: it can mean a cloned key.

It answers `{ passkey, newCounter }`.

`PasskeySignInService.signIn(rp, input, client, now)` (US-007) calls `verify`. Then it runs one transaction as the action-context actor `{ type: 'USER', id: <owner> }`:

1. Lock the user row. A missing or disabled account is refused.
2. Update the passkey's counter and `lastUsedAt` on the condition that the row still exists and still has the counter `verify` read. No row changed means refused.
3. Issue the session with `AuthService.issueSession`.
4. Record the audit entry.

So a removal, a disable or a parallel answer that commits first wins. These refusals are also `auth.passkeyInvalid`.

A passkey sign-in never leads to the code step or the enrollment step, also when the instance requires 2FA. `AuthService.login` does not change.

### Admin removal (US-008)

`POST /admin/users/:id/remove-passkeys` on the admin users controller mirrors `POST /admin/users/:id/2fa/reset`: `@ApprovalGated()`, `@Requires('user.update')`, and a new variant `removePasskeys: 'rest:admin-users.remove-passkeys'`. `UsersAdminService.removePasskeys(actor, userId)` follows `resetTwoFactor` step by step: the same lock order, the same self and owner rules, the same deferred eviction of cached sessions. Inside the transaction it deletes the user's passkeys and registration challenges, revokes every session with the new reason `passkeys-removed` (also named in the comment on `AuthSession.revokedReason` in the Prisma schema), and records the audit entry. It answers `UserAdminDto`. `resetTwoFactor` does not change, so it leaves passkeys alone.

### Password reset (US-005)

A reset or a change of the password keeps passkeys. `PasswordResetService.confirm` answers `{ hasPasskeys: boolean }`, and the route returns it. Only a caller with a valid reset link learns it.

### Audit and bookkeeping

| Write | Record |
|:---|:---|
| Passkey added | audit `auth.passkey.manage`, resource `user`, summary `passkey added: <name>` |
| Passkey removed | audit `auth.passkey.manage`, resource `user`, summary `passkey removed: <name>` |
| Admin removal | audit `user.update`, resource `user`, summary `passkeys removed` |
| Passkey sign-in | audit `session.login`, resource `user`, summary `signed in with a passkey` |
| Challenge rows | bookkeeping reason `auth.passkey-challenge` |

Password sign-ins record no entry today, and that does not change. Logs, audit summaries and error answers never contain a challenge, a public key or a credential id.

### Integration

Symbols this feature reads and does not change:

- `EMAIL_CFG` and `IEmailConfig.webPublicUrl` in `apps/api/src/config/email.config.ts`.
- `CurrentPasswordGuard`, `TwoFactorStepUpGuard`, `TwoFactorForceGuard` and `TwoFactorService.isEnabled(userId)`, all exported by `TwoFactorModule`. A module whose controller uses `TwoFactorForceGuard` also imports `TwoFactorStoreModule`, as `AuthModule` does.
- `AuthService.issueSession(user, client, fence?)`, exported by `AuthModule`. It joins an open transaction.
- `PrismaAuthRepository.lockUser(userId)` and `findUserById(id)`, exported by `AuthRepositoryModule`.
- `AuthSessionService.isActive(sessionId, now)` and `revokeAllForUser(userId, reason, now)`.
- `sessionClientFrom(req)` in `apps/api/src/auth/sessions/refresh-client.ts`.
- `AuditRecorder.audited` and `record`; `bookkeeping(reason, fn)`; `runWithActionContext(input, fn)`.
- `sessionDeviceLabel(describeSessionDevice(userAgent), t)` in `apps/web/lib/session-device.ts`.
- `forwardToApi`, `unwrapAuth` and `setAuthCookies` in `apps/web/server/utils/api.ts`.

Symbols this feature changes. Each baseline exists only to locate the code; the target is what to build.

- `SessionRevokeReason` in `apps/api/src/auth/sessions/auth-session.domain.ts` (US-008)
  - Baseline: six reasons, the last is `two-factor-reset`.
  - Target: adds `passkeys-removed`.
- `PasswordResetService.confirm(dto, now)` (US-005)
  - Baseline: answers nothing.
  - Target: answers `{ hasPasskeys: boolean }`.
- `UserAdminRecord` and `UserAdminDto` (US-008)
  - Baseline: `id, email, name, disabled, twoFactorEnabled, createdAt, updatedAt`.
  - Target: adds `passkeyCount: number`.
- `USER_ROUTE_VARIANTS` in `apps/api/src/users/user-route.commands.ts` (US-008)
  - Baseline: `create`, `update`, `resetTwoFactor`.
  - Target: adds `removePasskeys` with its command.
- `useAuth()` in `apps/web/composables/useAuth.ts` (US-009)
  - Baseline: no passkey function.
  - Target: adds `signInWithPasskey(input: { challengeId: string; credential: unknown }): Promise<void>`, which posts to `/api/auth/login/passkey` and sets `user`.
- `confirmReset` in `apps/web/composables/usePasswordActions.ts` (US-013)
  - Baseline: its answer is not typed or used.
  - Target: answers `{ hasPasskeys: boolean }`.
- `useAdminUsers()` and `AdminUser` in `apps/web/composables/useAdminUsers.ts` (US-013)
  - Baseline: `resetTwoFactor(id)`; no passkey field.
  - Target: adds `passkeyCount: number` and `removePasskeys(id)`, which answers the same outcome type as `resetTwoFactor`.

### Web

**Login (US-009, US-010).** `components/PasskeySignIn.vue` owns everything about passkeys on the login page. `pages/login.vue` renders it in the password step, below the form, so it goes away when the code or enrollment step starts.

- `apps/web/lib/passkey-browser.ts` is the only file that imports `@simplewebauthn/browser`. It offers support checks, a registration prompt, a sign-in prompt (with or without autofill), a cancel function, and two tests on an error: "the person cancelled or the prompt was replaced" and "this device already has a passkey for the account".
- The button shows only when the API says `available`, `origin` equals the page's own origin, and the browser supports WebAuthn. A failed availability call hides it.
- Pressing the button gets fresh options and opens the normal prompt.
- The email input's `autocomplete` becomes `username webauthn` (US-009); the browser library refuses autofill unless `webauthn` is the last value.
- `login.vue` calls no method on the component. It passes one prop, `passwordPending`, which is true while a password submit is in progress, and it listens to the component's `signed-in` and `error` events. The existing login tests replace child components with plain stubs, so a method call would break them.
- **Autofill (US-010).** When the button is allowed to show and the browser supports passkey autofill, the component starts an autofill prompt on mount.
  - It renews the prompt with fresh options every 4 minutes, before the 5-minute expiry.
  - Only one prompt exists at a time. Pressing the button or submitting the password form first cancels the autofill prompt and stops its renewal.
  - A start that the button, a submit or leaving overtakes before its prompt opened never opens it.
  - A failed request for autofill options shows no error. The next attempt is the next 4-minute tick.
  - When the button's prompt or the password form ends without a sign-in and the password step is still shown, autofill starts again.
  - Leaving the password step or the page cancels the prompt and stops the renewal.
  - An autofill prompt that was cancelled or replaced shows no error. An answer the API refuses shows the same error as the button, and autofill starts again.
- After a success the page continues exactly like a password sign-in: success toast, then `safeRedirectPath(route.query.redirect)`.
- `server/api/auth/login/passkey.post.ts` mirrors `2fa.post.ts`: it sets the httpOnly cookies and returns only the user. The options and availability calls use the generic proxy.

**Account (US-011, US-012).** `components/AccountPasskeys.vue` in a new `passkeys` tab after the two-factor tab. It lists, adds and removes passkeys, and shows a short text when there are none. The add form has the name (prefilled with `sessionDeviceLabel(...)`), the password and, when `GET /auth/2fa` says `enabled`, a code field with the same recovery-code toggle as `AccountTwoFactor.vue`. Remove asks for the same proof.

**Reset and admin (US-013).** The reset page adds `&passkeys=1` to its redirect when the account has passkeys, and the login page then shows a second sentence. The Users page gets a Passkeys column and a Remove passkeys action that follows Reset 2FA.

All texts are in `en.json` and `zh.json`. Key texts:

| Key | en |
|:---|:---|
| `auth.passkeys.signIn` | Sign in with a passkey |
| `auth.passkeys.failed` | That passkey did not work. Try again or use your password. |
| `auth.passkeys.unavailable` | This server has no address that passkeys can use. |
| `auth.passkeys.otherAddress` | Passkeys work only at this address: |
| `auth.passkeys.unsupported` | This browser does not support passkeys. |
| `auth.passkeys.alreadyOnDevice` | This device already has a passkey for your account. |
| `auth.passkeys.resetNotice` | Passkeys on this account still work. Remove any you do not recognise in Account > Passkeys. |

API messages (`apps/api/src/i18n/{en,zh}/auth.json` and `users.json`). Each 401 text sits under the code `40000`, like `twoFactorChallengeInvalid`; the others sit under their status, and the 400 text also under `-2`, like `sessionCurrent`:

| Key | Status | en |
|:---|:---|:---|
| `auth.passkeysUnavailable` | 503 | Passkeys are not available on this server |
| `auth.passkeyInvalid` | 401 | That passkey did not work |
| `auth.passkeyChallengeInvalid` | 401 | This request has expired; start again |
| `auth.passkeyNotVerified` | 400 | The passkey could not be verified |
| `auth.passkeyAlreadyRegistered` | 409 | This passkey is already registered |
| `auth.passkeyLimit` | 409 | You can have at most 20 passkeys |
| `auth.passkeyNotFound` | 404 | Passkey not found |
| `users.noPasskeys` | 409 | This user has no passkeys |

### Failure Handling

| Situation | Behaviour | Story |
|:---|:---|:---|
| No relying party | 503 `auth.passkeysUnavailable` on options, store and sign-in. The list and both removals work. | US-003, US-004, US-005, US-006, US-007, US-008 |
| A registration challenge that is unknown, expired, spent, or of another user or session | 401 `auth.passkeyChallengeInvalid` | US-004 |
| A new passkey that does not verify | 400 `auth.passkeyNotVerified`, nothing stored | US-004 |
| Any refused sign-in | 401 `auth.passkeyInvalid`, the same body for every reason | US-006, US-007 |
| 2FA is on but its encryption key is unset | The core guard's 503 `auth.twoFactorUnavailable`: the factor is never skipped | US-003 |
| The person cancels the browser prompt | No error message; the form stays usable | US-009, US-012 |
| The options call for autofill fails | No error message; tried again after 4 minutes | US-010 |
| The availability call fails on the login page | No passkey option; the password form works | US-009 |

### Test notes

- US-002 creates `apps/api/src/auth/passkeys/test-helpers/software-authenticator.ts`: a P-256 key pair that answers registration and sign-in options in memory. It encodes every field as a browser does, so `userHandle` is base64url. It can leave out user verification, use another origin, and set the counter and the user handle. Later API stories use it.
- Integration specs set `process.env.WEB_PUBLIC_URL` before `bootHttpApp(...)` and restore it. `password-reset-confirm.integration.spec.ts` shows the pattern. "Unavailable" cases boot with the variable deleted.
- `AUTH_LOGIN_LIMIT` is 5 per minute per handler. Call `resetThrottle(app)` in `beforeEach` and between requests where a case needs more.
- `test/helpers/wait-for-blocked-write.ts` serves the lock-order cases.
- API contract changes regenerate the root `openapi.json` with `bun run api:export-spec`.

## Out of Scope

- Passkeys for agents, runners and the CLI. They keep using API keys.
- A passkey as a second step after the password.
- Using a passkey in place of the password for other account actions: 2FA settings, password change, and adding or removing passkeys.
- Accounts without a password.
- Renaming a passkey after it is added.
- Sending an email when a passkey is added or removed.
- Removing passkeys automatically on a password change or a password reset.
- Any use of `@nathapp/nestjs-iam` or `@nathapp/nestjs-iam-prisma`.
- Audit entries for password sign-ins.
- Adding or upgrading npm dependencies: `@simplewebauthn/server` and `@simplewebauthn/browser` are added by a manual commit before the run.
- The changeset file and the `WEB_PUBLIC_URL` paragraph in `deployments/example/README.md`: a person writes both on this branch, no story does.
- The Playwright journey with a virtual authenticator, and the `WEB_PUBLIC_URL` it needs in `apps/web/playwright.config.ts`: a person writes both on this branch after the run, because the story gates do not run Playwright.
- A scheduled cleanup job for expired `PasskeyChallenge` rows: issuing a challenge deletes them.
- Attestation checks and rules about which authenticator models are allowed.
- US-001 only: protecting the availability answer from repeated reads beyond its throttle. It holds only the public address.

## Stories

Thirteen stories, one capability: together they let a person sign in with a passkey and manage it. The count comes from the 15-criteria limit and from the split between the API and the web package.

### US-001: Passkey tables, relying party and availability

Workdir: `apps/api`

No dependencies.

Add the two tables, `passkeyRelyingParty`, the leaf `PasskeyStoreModule` with the challenge methods of `PasskeyStore`, the bookkeeping reason `auth.passkey-challenge`, and `PasskeysModule` with `GET /auth/passkeys/availability`.

### US-002: The passkey ceremony

Workdir: `apps/api`

Depends on US-001.

Add `PasskeyCeremony`, its implementation on `@simplewebauthn/server`, and the software authenticator test helper. US-003, US-004 and US-006 call it.

### US-003: Registration options behind the step-up

Workdir: `apps/api`

Depends on US-002.

Add the two permission keys, the availability guard, the factor guard and `POST /auth/passkeys/options`.

### US-004: Store and list passkeys

Workdir: `apps/api`

Depends on US-003.

Add `POST /auth/passkeys` and `GET /auth/passkeys`.

### US-005: Remove a passkey, and tell a reset about passkeys

Workdir: `apps/api`

Depends on US-004.

Add `POST /auth/passkeys/:id/remove`, and `hasPasskeys` on the password reset answer.

### US-006: Sign-in options and the check of an answer

Workdir: `apps/api`

Depends on US-004.

Add `POST /auth/login/passkey/options` and `PasskeySignInService.verify`. US-007 calls `verify`.

### US-007: Sign in with a passkey

Workdir: `apps/api`

Depends on US-005, US-006.

Add `POST /auth/login/passkey` and `PasskeySignInService.signIn`.

### US-008: An admin removes a user's passkeys

Workdir: `apps/api`

Depends on US-007.

Add the gated route, its command, `UsersAdminService.removePasskeys`, and `passkeyCount` on the admin user.

### US-009: The passkey button on the login page

Workdir: `apps/web`

Depends on US-007.

Add the browser wrapper, the BFF route, `signInWithPasskey`, and `PasskeySignIn.vue` with its button on the login page.

### US-010: Passkey autofill on the login page

Workdir: `apps/web`

Depends on US-009.

Offer passkeys in the email field's autofill, renew that prompt, and keep it apart from the button and the password form.

### US-011: The Passkeys section in account settings

Workdir: `apps/web`

Depends on US-010.

Add `AccountPasskeys.vue` with its tab, the list, and what it shows when passkeys cannot be used.

### US-012: Add and remove passkeys in account settings

Workdir: `apps/web`

Depends on US-011.

Add the add form and the remove form to `AccountPasskeys.vue`.

### US-013: Reset notice and the admin Users page

Workdir: `apps/web`

Depends on US-008, US-012.

Show the notice after a password reset, and add the Passkeys column and the Remove passkeys action.

### Context Files

**US-001**
- `apps/api/src/auth/two-factor/two-factor-store.module.ts` — the leaf module to mirror
- `apps/api/src/auth/two-factor/prisma-two-factor.repository.ts` — conditional writes and the purge in `createChallenge`
- `apps/api/src/config/email.config.ts` — `EMAIL_CFG` and `webPublicUrl`
- `apps/api/src/action-context/audit-coverage.reasons.ts` — the bookkeeping reasons
- `apps/api/src/auth/auth.controller.ts` — `registrationStatus`, the public read to mirror

**US-002**
- `apps/api/src/auth/passkeys/passkey-relying-party.ts` — created by US-001
- `apps/api/src/auth/two-factor/koda-two-factor-setting.provider.ts` — an adapter around a library in this code base

**US-003**
- `apps/api/src/auth/two-factor/two-factor.controller.ts` — the guard order and the own-account rule to mirror
- `apps/api/src/auth/two-factor/two-factor.module.ts` — which guards are exported
- `apps/api/src/permissions/catalog.ts` — `IMPLICIT_KEYS` and `NEW_KEY_SCOPES`
- `apps/api/test/integration/auth/two-factor-recovery-codes.integration.spec.ts` — step-up tests to mirror
- `apps/api/src/auth/passkeys/passkey-ceremony.ts` — created by US-002

**US-004**
- `apps/api/src/auth/auth.service.ts` — `changePassword`, the transaction to mirror
- `apps/api/src/common/utils/prisma-errors.ts` — `isUniqueViolation`
- `apps/api/src/auth/passkeys/passkey.store.ts` — created by US-001
- `apps/api/src/auth/passkeys/test-helpers/software-authenticator.ts` — created by US-002
- `apps/api/test/helpers/wait-for-blocked-write.ts` — how a test waits for a row lock

**US-005**
- `apps/api/src/auth/password-reset/password-reset.service.ts` — `confirm`
- `apps/api/src/auth/password-reset/password-reset.module.ts` — its imports
- `apps/api/src/auth/passkeys/passkeys.controller.ts` — created by US-001, extended by US-003 and US-004
- `apps/api/test/integration/auth/password-reset-confirm.integration.spec.ts` — reset fixtures

**US-006**
- `apps/api/src/auth/passkeys/passkey-ceremony.ts` — created by US-002
- `apps/api/src/auth/passkeys/passkey.store.ts` — created by US-001
- `apps/api/src/auth/passkeys/test-helpers/software-authenticator.ts` — created by US-002
- `apps/api/src/auth/auth.controller.ts` — the public login routes to mirror

**US-007**
- `apps/api/src/auth/auth.service.ts` — `issueSession` and `completeTwoFactorEnrollment`, a session issued inside a transaction
- `apps/api/src/auth/passkeys/passkey-sign-in.service.ts` — created by US-006
- `apps/api/src/audit/audit-recorder.service.ts` — `record`
- `apps/api/src/action-context/action-context.ts` — `runWithActionContext`
- `apps/api/test/integration/auth/two-factor-enrollment-login.integration.spec.ts` — enforced 2FA fixtures

**US-008**
- `apps/api/src/users/users-admin.service.ts` — `resetTwoFactor`, the method to mirror
- `apps/api/src/users/admin-users.controller.ts` — the reset route
- `apps/api/src/users/user-route.commands.ts` — the variants
- `apps/api/src/users/prisma-users.repository.ts` — `factorInclude` and `toRecord`
- `apps/api/test/integration/users/admin-two-factor-reset.integration.spec.ts` — the tests to mirror

**US-009**
- `apps/web/pages/login.vue` — the page that hosts the component
- `apps/web/composables/useAuth.ts` — `verifyTwoFactor`, the function to mirror
- `apps/web/server/api/auth/login/2fa.post.ts` — the BFF route to mirror
- `apps/web/composables/useRegistrationStatus.ts` — a public read that fails closed
- `apps/web/tests/server/login-two-factor-route.spec.ts` — BFF route tests to mirror

**US-010**
- `apps/web/components/PasskeySignIn.vue` — created by US-009, extended here
- `apps/web/lib/passkey-browser.ts` — created by US-009
- `apps/web/pages/login.vue` — the email input and the password submit
- `apps/web/tests/pages/login-passkey.spec.ts` — created by US-009, the mount to reuse

**US-011**
- `apps/web/pages/settings/account.vue` — the tabs
- `apps/web/components/AccountSessions.vue` — a list section with load, retry and dates
- `apps/web/components/PasskeySignIn.vue` — created by US-009, how it reads the availability
- `apps/web/lib/passkey-browser.ts` — created by US-009
- `apps/web/tests/pages/account-two-factor.spec.ts` — how a section is mounted in tests

**US-012**
- `apps/web/components/AccountPasskeys.vue` — created by US-011, extended here
- `apps/web/components/AccountTwoFactor.vue` — the password and code form and the recovery toggle to mirror
- `apps/web/lib/session-device.ts` — the default name
- `apps/web/lib/passkey-browser.ts` — created by US-009
- `apps/web/tests/pages/account-passkeys.spec.ts` — created by US-011, the mount to reuse

**US-013**
- `apps/web/pages/reset-password/[token].vue` — the redirect after a reset
- `apps/web/pages/login.vue` — the reset notice
- `apps/web/pages/admin/users.vue` — `confirmResetTwoFactor`, the action to mirror
- `apps/web/composables/useAdminUsers.ts` — `resetTwoFactor`
- `apps/web/tests/pages/admin-users-two-factor.spec.ts` — the tests to mirror

### Creates

**US-001**
- `apps/api/prisma/migrations/20270129090000_passkeys/migration.sql` — both tables
- `apps/api/src/auth/passkeys/passkey-relying-party.ts` — `passkeyRelyingParty`
- `apps/api/src/auth/passkeys/passkey-relying-party.spec.ts` — its unit tests
- `apps/api/src/auth/passkeys/prisma-passkey.repository.ts` — the private repository
- `apps/api/src/auth/passkeys/passkey.store.ts` — `PasskeyStore`
- `apps/api/src/auth/passkeys/passkey-store.module.ts` — the leaf module
- `apps/api/src/auth/passkeys/passkeys.module.ts` — `PasskeysModule`
- `apps/api/src/auth/passkeys/passkeys.controller.ts` — the availability route
- `apps/api/test/integration/auth/passkey-store.integration.spec.ts` — challenges and availability on Postgres

**US-002**
- `apps/api/src/auth/passkeys/passkey-ceremony.ts` — the interface and the token
- `apps/api/src/auth/passkeys/simple-webauthn.ceremony.ts` — the implementation
- `apps/api/src/auth/passkeys/simple-webauthn.ceremony.spec.ts` — its tests with the real library
- `apps/api/src/auth/passkeys/test-helpers/software-authenticator.ts` — the test authenticator

**US-003**
- `apps/api/src/auth/passkeys/passkeys-available.guard.ts` — the 503 guard
- `apps/api/src/auth/passkeys/two-factor-when-enabled.guard.ts` — the factor guard
- `apps/api/test/integration/auth/passkey-options.integration.spec.ts` — the options route

**US-004**
- `apps/api/test/integration/auth/passkey-register.integration.spec.ts` — store and list

**US-005**
- `apps/api/test/integration/auth/passkey-remove.integration.spec.ts` — removal and the reset answer

**US-006**
- `apps/api/src/auth/passkeys/passkey-login.controller.ts` — `PasskeyLoginController` with the options route
- `apps/api/src/auth/passkeys/passkey-sign-in.service.ts` — `PasskeySignInService`
- `apps/api/test/integration/auth/passkey-sign-in-verify.integration.spec.ts` — options and `verify`

**US-007**
- `apps/api/test/integration/auth/passkey-sign-in.integration.spec.ts` — the sign-in route

**US-008**
- `apps/api/test/integration/users/admin-remove-passkeys.integration.spec.ts` — the admin route

**US-009**
- `apps/web/lib/passkey-browser.ts` — the browser wrapper
- `apps/web/components/PasskeySignIn.vue` — the login option
- `apps/web/server/api/auth/login/passkey.post.ts` — the BFF route
- `apps/web/tests/server/login-passkey-route.spec.ts` — the BFF route tests
- `apps/web/tests/pages/login-passkey.spec.ts` — the login page tests

**US-010**
- `apps/web/tests/pages/login-passkey-autofill.spec.ts` — its tests

**US-011**
- `apps/web/components/AccountPasskeys.vue` — the account section
- `apps/web/tests/pages/account-passkeys.spec.ts` — its tests

**US-012**
- `apps/web/tests/pages/account-passkeys-forms.spec.ts` — the form tests

**US-013**
- `apps/web/tests/pages/admin-users-passkeys.spec.ts` — the Users page tests

### Modifies

**US-001**
- `apps/api/src/action-context/audit-coverage.bookkeeping.spec.ts` — it compares the keys of `BOOKKEEPING_REASONS` with the closed list `EXPECTED_REASON_IDS`. The list gains `auth.passkey-challenge`.
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — the API rules keep one lifecycle suite for all endpoints. It gains cases for the availability route; every existing expectation stays.

**US-003**
- `apps/api/src/permissions/catalog.spec.ts` — it keeps its own lists of the implicit keys and of `NEW_KEY_SCOPES` and asserts exact equality and length. Both lists gain `auth.passkey.read` and `auth.passkey.manage` with scope `any`; every other expectation stays.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — the snapshot lists every key for every role. It gains the two keys, with the values `auth.twoFactor.read` and `auth.twoFactor.manage` have in each block.
- `apps/api/src/permissions/role-matrix.spec.ts` — it pins the number of catalog columns at 270. The number becomes 272; every other expectation stays.
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — it gains a success and an error case for the options route; every existing expectation stays.

**US-004**
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — it gains a success and an error case for storing and listing; every existing expectation stays.

**US-005**
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — the case "POST /api/auth/password-reset/confirm — sets the password and issues no session" asserts that the answer's data equals an empty object. It becomes `{ hasPasskeys: false }`. The suite also gains a success and an error case for the removal route.
- `apps/api/src/auth/password-reset/password-reset.service.spec.ts` — it builds `PasswordResetService` with positional arguments in two places. The service takes one more collaborator, so both pass a stub that counts no passkeys; the existing expectations stay.
- `apps/api/src/auth/password-reset/password-reset.controller.spec.ts` — its `confirm` stub resolves to nothing and the case checks the route's answer. The stub resolves to `{ hasPasskeys: false }` and the expected data becomes that object.
- `apps/api/test/integration/auth/password-reset-confirm.integration.spec.ts` — any assertion that the confirm answer's data is an empty object becomes `{ hasPasskeys: false }`; every other expectation stays.

**US-006**
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — it gains a case for the sign-in options route; every existing expectation stays.

**US-007**
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — it gains a success and an error case for the passkey sign-in; every existing expectation stays.

**US-008**
- `apps/api/test/integration/users/admin-two-factor-reset.integration.spec.ts` — it asserts the exact seven keys of an admin user and the exact list record. Both gain `passkeyCount`, with the value 0; every other expectation stays.
- `apps/api/src/approvals/approval-openapi.contract.spec.ts` — it compares the operations with a 202 response with the closed list `gatedOperations` and pins its length at 169. The list gains the POST operation of the new admin route and the length becomes 170.
- `apps/api/test/integration/permissions/permission-contract.integration.spec.ts` — it pins the number of gated routes of the booted app at 169. The number becomes 170.
- `apps/api/src/users/user-route.commands.spec.ts` — it asserts the exact `USER_ROUTE_VARIANTS` object. The object gains `removePasskeys: 'rest:admin-users.remove-passkeys'`.
- `apps/api/src/users/users-admin.service.spec.ts` — it builds `UsersAdminService` with nine positional arguments and a full `UserAdminRecord` fixture. The service takes one more collaborator, and the fixture gains `passkeyCount: 0`; the existing expectations stay.
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — it gains a success and an error case for the admin route; every existing expectation stays.

**US-009**
- `apps/web/tests/pages/login.spec.ts` — it mounts `login.vue` with a fixed list of components and globals. The list gains `PasskeySignIn`; the existing expectations stay.
- `apps/web/tests/pages/login-accessibility.spec.ts` — same fixed list; same change.
- `apps/web/tests/pages/login-redirect.spec.ts` — same fixed list; same change.
- `apps/web/tests/pages/login-two-factor.spec.ts` — same fixed list; same change.
- `apps/web/tests/pages/login-two-factor-enroll.spec.ts` — same fixed list; same change.

**US-011**
- `apps/web/tests/pages/account.spec.ts` — it mounts `account.vue` with a fixed list of section stubs. The list gains `AccountPasskeys`; the existing expectations stay.
- `apps/web/tests/pages/account-profile.spec.ts` — same fixed list; same change.
- `apps/web/tests/pages/account-sessions.spec.ts` — same fixed list, in two places; same change.
- `apps/web/tests/pages/account-section-url.spec.ts` — same fixed list; same change.
- `apps/web/tests/pages/account-two-factor.spec.ts` — same fixed list where it mounts the page; same change.
- `apps/web/tests/e2e/account-password.e2e.spec.ts` — it asserts that the account page has 4 tabs. The number becomes 5. Its check that the tab list does not overflow at 375 px stays and must still hold.

**US-013**
- `apps/web/tests/pages/password-reset.spec.ts` — its `confirmReset` stub resolves to nothing. It resolves to `{ hasPasskeys: false }`; the expected redirect after a reset stays.
- `apps/web/tests/pages/admin-users-two-factor.spec.ts` — its row fixture has no `passkeyCount`. The fixture gains `passkeyCount: 0`; the existing expectations stay.
- `apps/web/tests/pages/admin-users-status.spec.ts` — same fixture gap; same change.
- `apps/web/tests/composables/useAdminUsers.spec.ts` — same fixture gap; same change.

### Seams

- US-003 and US-004 call `PasskeyCeremony` (US-002) and `PasskeyStore` (US-001). US-004 AC-1 proves the chain through both routes with the software authenticator.
- US-007 calls `PasskeySignInService.verify` (US-006). US-007 AC-1 proves it through `POST /auth/login/passkey`.
- US-009 and US-010 read the availability, options and sign-in answers of US-001, US-006 and US-007.
- US-013 reads `hasPasskeys` (US-005) and `passkeyCount` (US-008).

## Acceptance Criteria

### US-001

1. [unit] `passkeyRelyingParty('https://koda.example.test')` returns `{ rpId: 'koda.example.test', origin: 'https://koda.example.test' }`.
2. [unit] `passkeyRelyingParty('https://koda.example.test:8443/app')` returns `{ rpId: 'koda.example.test', origin: 'https://koda.example.test:8443' }`.
3. [unit] `passkeyRelyingParty('http://localhost:3103')` returns `{ rpId: 'localhost', origin: 'http://localhost:3103' }`.
4. [unit] `passkeyRelyingParty(null)` returns null.
5. [unit] `passkeyRelyingParty('https://192.168.1.10')` returns null.
6. [unit] `passkeyRelyingParty('https://[::1]:8443')` returns null.
7. [unit] `passkeyRelyingParty('http://koda.example.test')` returns null.
8. [integration] With `WEB_PUBLIC_URL` set to `https://koda.example.test`, `GET /auth/passkeys/availability` without credentials answers 200 with data `{ available: true, origin: 'https://koda.example.test' }`.
9. [integration] With `WEB_PUBLIC_URL` unset, `GET /auth/passkeys/availability` answers 200 with data `{ available: false, origin: null }`.
10. [integration] `PasskeyStore.issueChallenge` deletes a stored `PasskeyChallenge` whose `expiresAt` is before `now`.
11. [integration] `PasskeyStore.issueChallenge` answers an `expiresAt` 5 minutes after `now`.
12. [integration] Two concurrent `PasskeyStore.consumeChallenge` calls for one challenge answer its value exactly once and null once.
13. [integration] `PasskeyStore.consumeChallenge` answers null for a challenge whose `expiresAt` is before `now`.
14. [integration] `PasskeyStore.consumeChallenge` with owner kind `signIn` answers null for a `registration` challenge.
15. [integration] `PasskeyStore.consumeChallenge` with the right user and another `sessionId` answers null for a `registration` challenge.

**Out of scope:**
- Hashing the stored challenge. It is a public random value that is useless without the authenticator's private key.

### US-002

1. [unit] `registrationOptions(...)` answers options whose `authenticatorSelection.residentKey` is `required`.
2. [unit] `registrationOptions(...)` answers options whose `authenticatorSelection.userVerification` is `required`.
3. [unit] `registrationOptions(...)` with `userId` `u1` answers options whose `user.id` is the base64url form of the UTF-8 bytes of `u1`.
4. [unit] `registrationOptions(...)` with `excludeCredentialIds` `['a1', 'b2']` answers options whose `excludeCredentials` carry exactly those two ids.
5. [unit] `signInOptions(...)` answers options that name no credential in `allowCredentials`.
6. [unit] `signInOptions(...)` answers options whose `userVerification` is `required`.
7. [unit] `verifyRegistration(...)` with a valid answer of the software authenticator resolves to its credential id as `credentialId`.
8. [unit] A sign-in answer verifies with `verifySignIn(...)` when it is given the `publicKey` that `verifyRegistration(...)` answered for the same authenticator.
9. [unit] `verifyRegistration(...)` resolves to null for an answer without user verification.
10. [unit] `verifyRegistration(...)` resolves to null for an answer made at another origin.
11. [unit] `verifyRegistration(...)` resolves to null for the malformed answer `{}`.
12. [unit] `verifySignIn(...)` resolves to null for an answer without user verification.
13. [unit] `verifySignIn(...)` resolves to null for an answer signed by another key.
14. [unit] `verifySignIn(...)` resolves to null for an answer made at another origin.
15. [unit] `verifySignIn(...)` resolves to `{ newCounter: 3 }` for a valid answer with counter 3.

### US-003

1. [integration] `POST /auth/passkeys/options` with the right password, for an account without 2FA, answers 200 with a `challengeId` and `options`.
2. [integration] `POST /auth/passkeys/options` answers `options.excludeCredentials` with the credential id of a passkey the account already has.
3. [integration] `POST /auth/passkeys/options` with a wrong password answers 403 with the `auth.currentPasswordWrong` message.
4. [integration] `POST /auth/passkeys/options` without a password answers 403 with the `auth.currentPasswordWrong` message.
5. [integration] For an account with 2FA on, `POST /auth/passkeys/options` with the right password and no code answers 403 with `ret` 40005.
6. [integration] For an account with 2FA on, `POST /auth/passkeys/options` with the right password and a valid TOTP in `2fa` answers 200.
7. [integration] For an account with 2FA on, `POST /auth/passkeys/options` with the right password and an unused `recoveryCode` answers 200.
8. [integration] For an account with 2FA on, `POST /auth/passkeys/options` with a wrong password and an unused `recoveryCode` leaves that code unused.
9. [integration] For an account with 2FA on and `TWO_FACTOR_ENCRYPTION_KEY` unset, `POST /auth/passkeys/options` with the right password answers 503.
10. [integration] `POST /auth/passkeys/options` with an agent API key answers 401.
11. [integration] For an account with 20 passkeys, `POST /auth/passkeys/options` answers 409 with the `auth.passkeyLimit` message.
12. [integration] With `WEB_PUBLIC_URL` unset, `POST /auth/passkeys/options` answers 503 with the `auth.passkeysUnavailable` message.
13. [integration] With `WEB_PUBLIC_URL` unset and 2FA on, `POST /auth/passkeys/options` with the right password and an unused `recoveryCode` leaves that code unused.
14. [integration] The sixth `POST /auth/passkeys/options` from one client within a minute answers 429.

### US-004

1. [integration] `POST /auth/passkeys` with the challenge of `POST /auth/passkeys/options`, a name and the software authenticator's answer answers 201 with a `PasskeyDto` for that name that was never used.
2. [integration] `GET /auth/passkeys` answers exactly the caller's passkeys, oldest first, when another user has passkeys too.
3. [integration] Each row of `GET /auth/passkeys` has exactly the fields `id`, `name`, `createdAt` and `lastUsedAt`.
4. [integration] `POST /auth/passkeys` with a challenge issued to another session of the same user answers 401 with the `auth.passkeyChallengeInvalid` message.
5. [integration] `POST /auth/passkeys` with an answer made at another origin answers 400 with the `auth.passkeyNotVerified` message.
6. [integration] After `POST /auth/passkeys` refused an answer with 400, a valid answer for the same challenge answers 401 with the `auth.passkeyChallengeInvalid` message.
7. [integration] `POST /auth/passkeys` with a credential id that is already stored answers 409 with the `auth.passkeyAlreadyRegistered` message.
8. [integration] For an account with 19 passkeys, two concurrent valid `POST /auth/passkeys` requests leave the account with exactly 20.
9. [integration] When the account is disabled while `POST /auth/passkeys` waits for the user row lock, the account gets no new passkey.
10. [integration] When the caller's session is revoked while `POST /auth/passkeys` waits for the user row lock, the account gets no new passkey.
11. [integration] A stored passkey leaves one audit entry with key `auth.passkey.manage` and summary `passkey added: <name>`.
12. [integration] `POST /auth/passkeys` with the name `"   "` answers 400.
13. [integration] `POST /auth/passkeys` with a name of 101 characters answers 400.
14. [integration] With `WEB_PUBLIC_URL` unset, `POST /auth/passkeys` answers 503 with the `auth.passkeysUnavailable` message.
15. [integration] With `WEB_PUBLIC_URL` unset, `GET /auth/passkeys` answers 200.

### US-005

1. [integration] After `POST /auth/passkeys/:id/remove` with the right password, `GET /auth/passkeys` no longer lists that passkey.
2. [integration] `POST /auth/passkeys/:id/remove` with a wrong password keeps the passkey.
3. [integration] For an account with 2FA on, `POST /auth/passkeys/:id/remove` with the right password and no code answers 403 with `ret` 40005.
4. [integration] `POST /auth/passkeys/:id/remove` with the id of another user's passkey answers 404 with the `auth.passkeyNotFound` message.
5. [integration] With `WEB_PUBLIC_URL` unset, `POST /auth/passkeys/:id/remove` with the right password answers 200.
6. [integration] After `POST /auth/passkeys/:id/remove`, `GET /auth/me` with the caller's access token still answers 200.
7. [integration] A removal leaves one audit entry with key `auth.passkey.manage` and summary `passkey removed: <name>`.
8. [integration] `GET /auth/passkeys` with an agent API key answers 401.
9. [integration] `POST /auth/passkeys/:id/remove` with an agent API key answers 401.
10. [integration] `POST /auth/password-reset/confirm` for an account with a passkey answers 200 with data `{ hasPasskeys: true }`.
11. [integration] `POST /auth/password-reset/confirm` for an account without a passkey answers 200 with data `{ hasPasskeys: false }`.
12. [integration] `POST /auth/password-reset/confirm` keeps the account's stored passkeys.
13. [integration] `POST /auth/password` with the right current password keeps the account's stored passkeys.
14. [integration] The sixth `POST /auth/passkeys/:id/remove` from one client within a minute answers 429.

### US-006

1. [integration] `POST /auth/login/passkey/options` without credentials answers 200 with a `challengeId` and `options`.
2. [integration] With a passkey stored for some account, `POST /auth/login/passkey/options` answers `options` that name no credential.
3. [integration] With `WEB_PUBLIC_URL` unset, `POST /auth/login/passkey/options` answers 503 with the `auth.passkeysUnavailable` message.
4. [integration] Thirty `POST /auth/login/passkey/options` requests from one client within a minute answer 200, and the next one answers 429.
5. [integration] `PasskeySignInService.verify` with a valid answer resolves to the stored passkey's `id` and the answer's counter as `newCounter`.
6. [integration] `PasskeySignInService.verify` rejects an unknown `challengeId` with `auth.passkeyInvalid`.
7. [integration] `PasskeySignInService.verify` rejects a second answer for a challenge that already succeeded with `auth.passkeyInvalid`.
8. [integration] After `PasskeySignInService.verify` refused an answer made at another origin, it rejects a valid answer for the same challenge with `auth.passkeyInvalid`.
9. [integration] Of two concurrent `PasskeySignInService.verify` calls with one valid answer, exactly one resolves.
10. [integration] `PasskeySignInService.verify` rejects a credential id that is not stored with `auth.passkeyInvalid`.
11. [integration] `PasskeySignInService.verify` rejects a valid answer whose user handle names another user with `auth.passkeyInvalid`.
12. [integration] `PasskeySignInService.verify` resolves for a valid answer without a user handle.
13. [integration] With a stored counter of 5, `PasskeySignInService.verify` rejects an answer with counter 5 with `auth.passkeyInvalid`.
14. [integration] That counter refusal logs one warning that contains the passkey's `id` and not its credential id.
15. [integration] With a stored counter of 0, `PasskeySignInService.verify` resolves for an answer with counter 0.

### US-007

1. [integration] `POST /auth/login/passkey` with the challenge of `POST /auth/login/passkey/options` and a valid answer answers 200 with an `accessToken` that `GET /auth/me` accepts for the passkey's owner.
2. [integration] With "Require two-factor authentication for all users" on, `POST /auth/login/passkey` for an account without 2FA answers 200 with an `accessToken`.
3. [integration] For an account with 2FA on, `POST /auth/login/passkey` answers 200 with an `accessToken`.
4. [integration] With "Require two-factor authentication for all users" on, `POST /auth/login` with the password of an account that has a passkey and no 2FA answers `enrollmentRequired: true`.
5. [integration] `POST /auth/login/passkey` for a disabled account answers 401 with the same body as for an unknown credential.
6. [integration] After `POST /auth/login/passkey` with counter 7, the stored passkey's counter is 7.
7. [integration] After `POST /auth/login/passkey`, `GET /auth/passkeys` shows a `lastUsedAt` for that passkey.
8. [integration] Two concurrent `POST /auth/login/passkey` requests with different challenges and the same counter above 0 answer 200 exactly once.
9. [integration] When the passkey is removed while `POST /auth/login/passkey` waits for the user row lock, the request answers 401 and starts no session.
10. [integration] When the account is disabled while `POST /auth/login/passkey` waits for the user row lock, the request answers 401 and starts no session.
11. [integration] A passkey sign-in leaves one audit entry with key `session.login`, the owner as `USER` actor and summary `signed in with a passkey`.
12. [integration] With `WEB_PUBLIC_URL` unset, `POST /auth/login/passkey` answers 503 with the `auth.passkeysUnavailable` message.
13. [integration] The sixth `POST /auth/login/passkey` from one client within a minute answers 429.

### US-008

1. [integration] `POST /admin/users/:id/remove-passkeys` by a global admin deletes the user's stored passkeys.
2. [integration] After that removal, the user's earlier access token answers 401 on `GET /auth/me`.
3. [integration] After that removal, the user's session rows have `revokedReason` `passkeys-removed`.
4. [integration] That removal deletes the user's open registration challenges.
5. [integration] `POST /admin/users/:id/remove-passkeys` on the caller's own id answers 403 with the `users.self` message.
6. [integration] `POST /admin/users/:id/remove-passkeys` on an owner by an admin who is not an owner answers 403 with the `users.owner` message.
7. [integration] `POST /admin/users/:id/remove-passkeys` on an unknown id answers 404.
8. [integration] `POST /admin/users/:id/remove-passkeys` on a user without passkeys answers 409 with the `users.noPasskeys` message.
9. [integration] The removal leaves one audit entry with key `user.update` and summary `passkeys removed`.
10. [integration] `POST /admin/users/:id/remove-passkeys` by an agent whose approval policy for `user.update` has mode `human` answers 202.
11. [integration] While that request is pending, the user keeps the stored passkeys.
12. [integration] Approving that held request deletes the user's passkeys.
13. [integration] `GET /admin/users` shows `passkeyCount: 2` for a user with two passkeys.
14. [integration] `POST /admin/users/:id/remove-passkeys` without the `user.update` key answers 403.
15. [integration] With `WEB_PUBLIC_URL` unset, `POST /admin/users/:id/remove-passkeys` by a global admin answers 200 with `passkeyCount: 0`.

### US-009

1. [unit] When the API accepts the answer, the BFF route `POST /api/auth/login/passkey` sets the `koda_token` and `koda_refresh` cookies.
2. [unit] When the API accepts the answer, the BFF route `POST /api/auth/login/passkey` answers exactly `{ user }`.
3. [unit] When the API answers 401, the BFF route `POST /api/auth/login/passkey` answers 401.
4. [unit] When the API answers 401, the BFF route `POST /api/auth/login/passkey` sets no cookie.
5. [unit] `useAuth().signInWithPasskey(...)` sets `user` to the user the BFF route returned.
6. [unit] The login page shows the passkey button when the API answers `available: true`, `origin` equals the page origin and the browser supports WebAuthn.
7. [unit] The login page shows no passkey button when the API answers `available: false`.
8. [unit] The login page shows no passkey button when `origin` differs from the page origin.
9. [unit] The login page shows no passkey button when the browser does not support WebAuthn.
10. [unit] The login page shows no passkey button when the availability call fails.
11. [unit] Pressing the passkey button opens the browser prompt with the options that `POST /auth/login/passkey/options` answered.
12. [unit] After a successful passkey sign-in, the login page navigates to the safe `redirect` path of its URL.
13. [unit] When the person cancels the button's prompt, the login page shows no error.
14. [unit] When the API refuses the answer, the login page shows the `auth.passkeys.failed` text in its alert.
15. [unit] The login page's email input has the `autocomplete` value `username webauthn`.

### US-010

1. [unit] On a browser with passkey autofill, mounting the login page starts one autofill prompt.
2. [unit] On a browser without passkey autofill, mounting the login page requests no sign-in options.
3. [unit] When the autofill prompt answers and the API accepts it, the login page navigates to the safe `redirect` path of its URL.
4. [unit] When the API refuses an autofill answer, the login page shows the `auth.passkeys.failed` text in its alert.
5. [unit] Four minutes after an autofill prompt started, the login page starts a new one with fresh options.
6. [unit] Pressing the passkey button cancels the pending autofill prompt.
7. [unit] While the button's prompt is open for more than four minutes, no autofill prompt starts.
8. [unit] After the person cancels the button's prompt, an autofill prompt starts again.
9. [unit] Submitting the password form cancels the pending autofill prompt.
10. [unit] After the API refuses the password, an autofill prompt starts again.
11. [unit] After the API refuses an autofill answer, an autofill prompt starts again.
12. [unit] When the passkey button is pressed while the autofill options request is still open, that request's answer opens no prompt.
13. [unit] When the options request for autofill fails, the login page shows no error.
14. [unit] Unmounting the login page cancels the pending autofill prompt.
15. [unit] Four minutes after the login page was unmounted, no new sign-in options were requested.

### US-011

1. [unit] `/settings/account?section=passkeys` shows the Passkeys section.
2. [unit] The section lists the name of each passkey that `GET /auth/passkeys` answered.
3. [unit] A listed passkey with a `lastUsedAt` shows that date.
4. [unit] A listed passkey with `lastUsedAt` null shows the "never used" text.
5. [unit] When the API answers `available: false`, the section shows the `auth.passkeys.unavailable` text.
6. [unit] When the API answers `available: false`, the section shows no add button.
7. [unit] When `origin` differs from the page origin, the section links to `<origin>/settings/account?section=passkeys`.
8. [unit] When `origin` differs from the page origin, the section shows no add button.
9. [unit] When the browser does not support WebAuthn, the section shows the `auth.passkeys.unsupported` text.
10. [unit] When the browser does not support WebAuthn, the section shows no add button.
11. [unit] When the API answers `available: false`, the passkeys of the account are still listed.
12. [unit] When the list cannot be loaded, the section shows a Retry button that requests `GET /auth/passkeys` again.

### US-012

1. [unit] The add form's name starts as the label `sessionDeviceLabel` gives for the browser's user agent.
2. [unit] Submitting the add form opens the browser prompt with the options that `/auth/passkeys/options` answered for the entered password.
3. [unit] After the browser prompt answered, the add form posts that answer with the entered name to `/auth/passkeys`.
4. [unit] After `/auth/passkeys` stored the passkey, the section lists it.
5. [unit] With 2FA on, the add form sends the entered code as `2fa`.
6. [unit] With 2FA on and the recovery toggle set, the add form sends the entered code as `recoveryCode`.
7. [unit] When the browser reports that the device already has a passkey for the account, the section shows the `auth.passkeys.alreadyOnDevice` text.
8. [unit] When the person cancels the browser prompt, the add form stays open.
9. [unit] When the person cancels the browser prompt, no error toast appears.
10. [unit] Submitting the remove form posts the password to `/auth/passkeys/<id>/remove`.
11. [unit] With 2FA on, the remove form sends the entered code as `2fa`.
12. [unit] After a removal, the section no longer lists that passkey.
13. [unit] When the API refuses a removal, the section shows the API's message and keeps the passkey listed.
14. [unit] When the API answers `available: false`, a listed passkey still has its Remove button.

### US-013

1. [unit] After a reset whose answer has `hasPasskeys: true`, the reset page navigates to `/login?reset=1&passkeys=1`.
2. [unit] After a reset whose answer has `hasPasskeys: false`, the reset page navigates to `/login?reset=1`.
3. [unit] `/login?reset=1&passkeys=1` shows the `auth.passkeys.resetNotice` text.
4. [unit] `/login?reset=1` does not show the `auth.passkeys.resetNotice` text.
5. [unit] The Users page shows each user's `passkeyCount`.
6. [unit] A viewer with `user.update` sees Remove passkeys on another user with `passkeyCount: 1`.
7. [unit] The Users page shows no Remove passkeys action for a user with `passkeyCount: 0`.
8. [unit] The Users page shows no Remove passkeys action on the viewer's own row.
9. [unit] Confirming Remove passkeys posts to `/admin/users/<id>/remove-passkeys` and replaces the row with the answered user.
10. [unit] When the API queues the removal for approval, the Users page shows the queued notice and no success message.
11. [unit] Declining the confirmation sends no request.
