# SPEC: Two-factor checks through the core guard (koda #565)

Closes: #565

## Summary

koda checks a second factor through its own `TwoFactorCodeGuard`, which wraps the library `TwoFactorForceGuard` to accept a recovery code and to open an action context for the writes a verification makes. `@nathapp/nestjs-auth-2fa` 4.9 covers both: a `recoveryCodes: { store }` module option with recovery-code helpers, and a `TwoFactorChallengeStore` interface for sign-in challenges. This feature moves koda onto them. The sign-in challenge store implements the core interface, `RecoveryCodeService` becomes the core recovery store, the three code routes use `TwoFactorForceGuard` directly behind a small principal check, and the wrapper and the local recovery-code helpers are deleted. API only; the client contract is unchanged except for the two edge cases ruled below.

## Motivation

koda #565: one second-factor check, the library's, instead of an app wrapper that re-implements the recovery branch and the request bookkeeping. The wrapper (`apps/api/src/auth/two-factor/two-factor-code.guard.ts`) and the local helpers (`recovery-codes.ts`) duplicate what core 4.9 ships, and every future core fix to the guard (outcome events, attempt limits, enrollment answers) would have to be mirrored by hand.

## Design

### Owner decisions (2026-12-02)

- Scope: the required items of #565 plus moving the sign-in challenge store onto the core `TwoFactorChallengeStore` interface.
- Adopt core behaviour on the two edge cases where it differs from the wrapper: a body carrying both `recoveryCode` and `2fa` answers 403 `40006`, an empty-string `recoveryCode` answers 403 `40006`, and a non-string `recoveryCode` (`null`, a number) answers 403 `40006` (the wrapper used the recovery code in the first case and fell through to the TOTP check in the second).
- Following from "adopt core": a sign-in whose factor was removed between the two steps (disable or admin reset) and that then presents a recovery code answers 403 `40008` from `TwoFactorForceGuard` instead of the 401 the handler's factor fence gave; no session is issued either way.
- The TOTP replay claim written during a code check is attributed to the SYSTEM `anonymous` actor (the replay store opens that context because no request context exists inside a guard); it is bookkeeping, not an audited action, so no audit entry changes.
- The optional sign-in contract change of #565 (answer the password step with 403 `40005` and the challenge in `data`) is dropped: core keeps the error envelope as `JsonResponse.Error(code, message)` and instead standardises the 200 challenge reply (`TwoFactorChallengeResponse` and `toTwoFactorChallengeResponse`, core #175), whose `twoFactorRequired`, `challengeToken` and ISO `expiresAt` fields koda's `/auth/login` reply already carries.

### Already on the branch before the run

The seed commit on `feat/two-factor-core-guard` bumps every `@nathapp/nestjs-*` dependency of `apps/api` from `~4.8.0` to `~4.9.0` and fixes what the bump changed: core 4.9 answers an untranslated message with the HTTP status text and sets an `AppException`'s `message` to its i18n key, and `TwoFactorForceGuard` answers a user with no enabled factor with 403 `40008` (enrollment required) instead of `40005`. The seed adds i18n entries (`exception.40007`..`40009`, `projects.40003`, `rag.graphifyDisabled.-2`, `vcs_webhook.40000`) and updates the tests that pinned the old messages. All unit (13400), integration and e2e tests pass on it. No story repeats this work.

### Integration

Symbols read only (verified 2026-12-02 against `@nathapp/nestjs-auth-2fa` 4.9.0 and koda `main` `fcd83571b`):

- `@nathapp/nestjs-auth-2fa`: `TwoFactorForceGuard`; `TwoFactorRecoveryStore { consume(user: IPrincipal, code: string): Promise<boolean> }`; `TwoFactorRecoveryOptions { store; field?; isWellFormed? }` on `TwoFactorAuthModuleOptions.recoveryCodes`; `generateRecoveryCodes(options?)` (defaults: 10 codes, 2 groups of 5, alphabet `ABCDEFGHIJKLMNOPQRSTUVWXYZ234567`, separator `-`); `hashRecoveryCode(code, hasher?)` (default sha256 hex of `normalizeRecoveryCode(code)`); `normalizeRecoveryCode(input)` (removes whitespace and `-`, upper-cases); `recoveryCodeIsWellFormed(options?)`; `TwoFactorChallengeStore { issue(userId, { kind, ttlSeconds, binding? }): Promise<{ token; expiresAt }>; claimAttempt(token, kind, maxAttempts): Promise<TwoFactorChallenge | null>; consume(id): Promise<boolean> }`; `TwoFactorChallenge { id; userId; kind; binding?; attempts; expiresAt }`.
- Core guard behaviour relied on: with `recoveryCodes` configured and the user enrolled, a present `recoveryCode` field goes to `store.consume(user, code)`; the field present together with a `2fa` value, an empty or blank value, or a value `isWellFormed` rejects answers `TwoFactorInvalidException` (403 `40006`) without calling `consume`; `consume` returning false answers 403 `40006`; `consume` throwing answers `TwoFactorUnavailableException` (503 `40009`). No `recoveryCode` field: the `2fa` value is verified as TOTP (missing → 403 `40005`, wrong → 403 `40006`). A user with no enabled factor answers 403 `40008`.
- `apps/api/src/action-context/action-context.ts`: `runWithActionContext(input, fn)`, `currentContext()`.
- `apps/api/src/action-context/audit-coverage.ts`: `bookkeeping('auth.two-factor-verify', fn)`.
- `apps/api/src/auth/two-factor/prisma-two-factor.repository.ts`: `createChallenge`, `claimChallengeAttempt(tokenHash, enrollment, now, maxAttempts)`, `consumeChallenge(id, now)`, `lockEnabledFactor(userId)`, `consumeRecoveryCode(userId, codeHash)`, `replaceRecoveryCodes(userId, hashes, preserveCodeHash?)`, `countUnusedRecoveryCodes(userId)`; row type `TwoFactorChallengeRow { id; userId; passwordFingerprint; enrollment; attempts; expiresAt }`. No schema change.
- `apps/api/src/auth/two-factor/current-password.guard.ts` `CurrentPasswordGuard`, `apps/api/src/permissions/requires.guard.ts` `RequiresGuard`, `apps/api/src/auth/principal/koda-principal.types.ts` `isUserPrincipal`.

Symbols this feature changes. The baseline only locates the code; implement the target.

- `TwoFactorChallengeStore` class (`two-factor-challenge.store.ts`).
  Baseline: `class TwoFactorChallengeStore { create(userId, passwordHash, enrollment, now?): Promise<IssuedChallenge>; claimAttempt(token, enrollment: boolean, now?): Promise<ClaimedChallenge | null>; lockEnabledFactor(userId); consume(id, now?) }`, `ClaimedChallenge = TwoFactorChallengeRow`, `CHALLENGE_TTL_MS = 300000`.
  Target: `class PrismaTwoFactorChallengeStore implements TwoFactorChallengeStore` (the core interface) with `issue(userId, { kind, ttlSeconds, binding }, now?)`, `claimAttempt(token, kind, maxAttempts, now?): Promise<TwoFactorChallenge | null>`, `consume(id, now?)`, plus koda's `lockEnabledFactor(userId)`. Owns and exports `ChallengeKind = 'signIn' | 'enrollment'` (moved from the guard file; `two-factor-challenge.guard.ts` imports it and re-exports it so existing imports keep working), `CHALLENGE_TTL_SECONDS = 300`, `MAX_CHALLENGE_ATTEMPTS = 5`, `hashChallengeToken`, `passwordFingerprint`. A claimed challenge is the core `TwoFactorChallenge` whose `kind` is the row's kind and whose `binding` is the row's `passwordFingerprint`.
- `AuthService` (`auth.service.ts`): Baseline: `completeTwoFactorLogin(challenge: ClaimedChallenge, client)`, `startTwoFactorEnrollment(challenge: ClaimedChallenge)`, `completeTwoFactorEnrollment(challenge: ClaimedChallenge, code, client)`, reads `challenge.passwordFingerprint`, issues with `this.twoFactorChallenges.create(user.id, user.passwordHash, enrollment)`. Target: same methods taking the core `TwoFactorChallenge`, reading `challenge.binding`, issuing with `issue(user.id, { kind, ttlSeconds: CHALLENGE_TTL_SECONDS, binding: passwordFingerprint(user.passwordHash) })`.
- `TwoFactorChallengeGuard` (`two-factor-challenge.guard.ts`): Baseline: `claimAttempt(presented, kind === 'enrollment')`, `req.twoFactorChallenge: ClaimedChallenge`. Target: `claimAttempt(presented, kind, MAX_CHALLENGE_ATTEMPTS)`, `req.twoFactorChallenge: TwoFactorChallenge`.
- `RecoveryCodeService` (`recovery-code.service.ts`): Baseline: `consume(userId: string, code: string)`, helpers from `./recovery-codes`, provided and exported by `TwoFactorModule`. Target: `class RecoveryCodeService implements TwoFactorRecoveryStore` with `consume(user: IPrincipal, code: string): Promise<boolean>` (resolves false without touching the repository when `user.id` is undefined), helpers from `@nathapp/nestjs-auth-2fa`, provided and exported by `TwoFactorStoreModule` so the module factory can inject it. `TwoFactorModule` drops it from its own `providers` and from its `exports` (Nest refuses to export a provider a module neither declares nor gets from an exported import; nothing outside `TwoFactorModule` injects it). Tests build the `IPrincipal` argument as `{ id: userId } as IPrincipal`.
- `PrismaTotpReplayStore.consume(key, ttlMs)`: Baseline: wraps its writes in `bookkeeping` only (the wrapper supplied the action context). Target: also opens an action context with actor `{ type: 'SYSTEM', id: 'anonymous' }` and origin `rest` when `currentContext()` is undefined, and keeps the caller's context when one exists.
- `TwoFactorModule` factory (`two-factor.module.ts`): Baseline: injects `PrismaTotpReplayStore`; no `recoveryCodes`. Target: injects `PrismaTotpReplayStore` and `RecoveryCodeService` and adds `recoveryCodes: { store: recoveryCodeService, field: 'recoveryCode', isWellFormed: recoveryCodeIsWellFormed() }`.
- Routes `POST /auth/login/2fa` (`auth.controller.ts`), `POST /auth/2fa/disable` and `POST /auth/2fa/recovery-codes` (`two-factor.controller.ts`): Baseline guards `RequiresGuard, TwoFactorChallengeGuard, TwoFactorCodeGuard` and `RequiresGuard, CurrentPasswordGuard, TwoFactorCodeGuard`. Target: `RequiresGuard, TwoFactorChallengeGuard, TwoFactorStepUpGuard, TwoFactorForceGuard` and `RequiresGuard, CurrentPasswordGuard, TwoFactorStepUpGuard, TwoFactorForceGuard`.

New: `TwoFactorStepUpGuard` (`two-factor-step-up.guard.ts`), the principal check the wrapper did before verifying: no `req.user` → `AuthException({}, 'auth')` (401); a `req.twoFactorChallenge` whose `userId` differs from `req.user.id` → 401; no challenge and a principal that is not a user principal with a `sessionId` (an agent key, a token without a session) → 401; otherwise true. It reads only and writes nothing.

```ts
@Injectable()
export class TwoFactorStepUpGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<{ user?: KodaPrincipal | { id: string }; twoFactorChallenge?: TwoFactorChallenge }>();
    const principal = req.user;
    if (!principal) throw new AuthException({}, 'auth');
    if (req.twoFactorChallenge !== undefined) {
      if (req.twoFactorChallenge.userId !== principal.id) throw new AuthException({}, 'auth');
      return true;
    }
    if (!('actorType' in principal) || !isUserPrincipal(principal) || !principal.sessionId) throw new AuthException({}, 'auth');
    return true;
  }
}
```

The recovery store opens its own action context because guards run before the interceptor that opens the request's, and core calls the store from inside its guard: `consume(user, code)` runs `runWithActionContext({ actor: { type: 'USER', id: user.id }, origin: 'rest' }, () => bookkeeping('auth.two-factor-verify', () => repo.consumeRecoveryCode(user.id, hashRecoveryCode(code))))`.

### Failure Handling

| Case | Behaviour |
|:---|:---|
| `recoveryCode` and `2fa` both present | 403 `40006`, no code consumed (core) |
| `recoveryCode` empty or blank | 403 `40006`, no code consumed (core) |
| `recoveryCode` not 10 base32 characters after normalization | 403 `40006`, `consume` not called (`isWellFormed`) |
| recovery code unknown, already used, or another account's | 403 `40006` |
| `consume` called with a user whose `id` is undefined | resolves false, repository not called |
| recovery store throws (database down) | 503 `40009`, fail closed |
| no `recoveryCode`, no `2fa` | 403 `40005` |
| user with no enabled factor | 403 `40008` |
| agent key or session-less token on disable / recovery-codes | 401 from `CurrentPasswordGuard`, which runs first; `TwoFactorStepUpGuard` repeats the check as defence in depth and is unit-tested only |
| factor removed between the sign-in steps, recovery code presented | 403 `40008`, no session |
| challenge `issue` with a kind other than `signIn`/`enrollment` or without `binding` | throws `TypeError`, nothing stored |
| `claimAttempt` with an empty token or unknown kind | null, nothing claimed |

## Out of Scope

- The sign-in reply keeps its 200 challenge shape (`twoFactorRequired`, `enrollmentRequired`, `challengeToken`, `expiresAt`); adopting the core `toTwoFactorChallengeResponse` helper (core #175, unreleased) is a follow-up once it ships, and no 403 `40005` challenge reply is built.
- Web (`apps/web`) and CLI (`apps/cli`) are unchanged; no client sends both `recoveryCode` and `2fa`.
- The core `attempts` option (per-user attempt store) is not configured; the challenge attempt cap (`MAX_CHALLENGE_ATTEMPTS`) and the route throttles stay the brute-force limits.
- The core `outcomeListener` and `requirementResolver` options are not used; koda keeps `KodaTwoFactorSettingProvider` and no outcome events are recorded.
- The core `createChallengePrincipalResolver` and the module `principalResolver` option are not used; `TwoFactorChallengeGuard` stays the claim step on the three sign-in routes.
- The `@nathapp/nestjs-*` 4.9 bump and its i18n and test fixes are in the branch's seed commit; no story changes `package.json`, `bun.lock` or the i18n files.
- Database schema: no migration; the challenge row keeps its `enrollment` boolean and `passwordFingerprint` columns.
- The recovery-code format (10 codes, `XXXXX-XXXXX`, base32) and stored hashes (sha256 hex of the normalized code) are unchanged; existing codes keep verifying.

## Stories

### US-001: Sign-in challenge store on the core interface

No dependencies. Workdir: `apps/api`.

Renames `TwoFactorChallengeStore` to `PrismaTwoFactorChallengeStore` and makes it implement the core `TwoFactorChallengeStore`: `issue(userId, { kind, ttlSeconds, binding })` maps `kind` to the `enrollment` column and stores `binding` as `passwordFingerprint`; `claimAttempt(token, kind, maxAttempts)` returns a core `TwoFactorChallenge`; `consume(id)` is unchanged; `lockEnabledFactor` stays. `ChallengeKind` moves into the store file and the guard re-exports it. `AuthService`, `TwoFactorChallengeGuard`, `TwoFactorModule` and every spec that names the old class or calls `create(...)` move to the new names and read `challenge.binding` where they read `passwordFingerprint`. Sign-in outcomes do not change.

### US-002: Recovery codes as the core recovery store

Depends on US-001. Workdir: `apps/api`.

`RecoveryCodeService` implements the core `TwoFactorRecoveryStore` (`consume(user, code)` in its own USER action context, false for an undefined id) and uses the core helpers; `TwoFactorStoreModule` provides and exports it; `TwoFactorModule` drops it from its providers and exports, and its factory registers it under `recoveryCodes` with `field: 'recoveryCode'` and `isWellFormed: recoveryCodeIsWellFormed()`. `PrismaTotpReplayStore.consume` opens a SYSTEM `anonymous` action context when none exists. `TwoFactorService.regenerateRecoveryCodes` hashes the preserved code with the core `hashRecoveryCode`. The routes still use `TwoFactorCodeGuard` in this story; its recovery call becomes `consume({ id: principal.id } as IPrincipal, code)`.

### US-003: Code routes through the core force guard

Depends on US-002. Workdir: `apps/api`.

New `TwoFactorStepUpGuard`. `POST /auth/login/2fa` lists `RequiresGuard, TwoFactorChallengeGuard, TwoFactorStepUpGuard, TwoFactorForceGuard`; `POST /auth/2fa/disable` and `POST /auth/2fa/recovery-codes` list `RequiresGuard, CurrentPasswordGuard, TwoFactorStepUpGuard, TwoFactorForceGuard`. `TwoFactorModule` provides and exports `TwoFactorStepUpGuard`. `TwoFactorCodeGuard` is no longer applied to any route and is deleted by US-004.

### US-004: Delete the wrapper guard and the local recovery-code helpers

Depends on US-003. Workdir: `apps/api`.

**No-test:** deletion and import moves only; the type-check gate (`bun run type-check` and `bun run type-check:spec` in `apps/api`) proves nothing references the removed files, and the existing integration suites run unchanged.

Deletes `two-factor-code.guard.ts`, `two-factor-code.guard.spec.ts`, `recovery-codes.ts` and `recovery-codes.spec.ts`, removes `TwoFactorCodeGuard` from `TwoFactorModule` providers and exports, and moves every remaining import of `generateRecoveryCodes`, `hashRecoveryCode` or `normalizeRecoveryCode` from the local file to the core package.

### Context Files

**US-001**
- `apps/api/src/auth/two-factor/two-factor-challenge.store.ts`
- `apps/api/src/auth/two-factor/two-factor-challenge.guard.ts`
- `apps/api/src/auth/auth.service.ts`
- `apps/api/src/auth/two-factor/prisma-two-factor.repository.ts`
- `apps/api/src/auth/two-factor/two-factor-challenge.store.spec.ts`

**US-002**
- `apps/api/src/auth/two-factor/recovery-code.service.ts`
- `apps/api/src/auth/two-factor/two-factor-store.module.ts`
- `apps/api/src/auth/two-factor/two-factor.module.ts`
- `apps/api/src/auth/two-factor/prisma-totp-replay.store.ts`
- `apps/api/src/auth/two-factor/two-factor-code.guard.ts`

**US-003**
- `apps/api/src/auth/two-factor/two-factor-code.guard.ts`
- `apps/api/src/auth/two-factor/two-factor.controller.ts`
- `apps/api/src/auth/auth.controller.ts`
- `apps/api/test/integration/auth/two-factor-login.integration.spec.ts`
- `apps/api/test/integration/auth/two-factor-disable.integration.spec.ts`

**US-004**
- `apps/api/src/auth/two-factor/two-factor.module.ts`
- `apps/api/src/auth/two-factor/recovery-code.service.spec.ts`

### Creates

**US-003**
- `apps/api/src/auth/two-factor/two-factor-step-up.guard.ts` — `TwoFactorStepUpGuard`.
- `apps/api/src/auth/two-factor/two-factor-step-up.guard.spec.ts` — its unit spec.

### Modifies

**US-001**
- `apps/api/src/auth/two-factor/two-factor-challenge.store.ts` — the class becomes `PrismaTwoFactorChallengeStore implements TwoFactorChallengeStore` (core) with `issue`/`claimAttempt(token, kind, maxAttempts)`/`consume`; owns `ChallengeKind`; `CHALLENGE_TTL_MS` becomes `CHALLENGE_TTL_SECONDS = 300`; `IssuedChallenge` and `ClaimedChallenge` are replaced by the core return types.
- `apps/api/src/auth/two-factor/two-factor-challenge.store.spec.ts` — expectations on `create(userId, passwordHash, enrollment)` and `claimAttempt(token, enrollment)` move to `issue(userId, { kind, ttlSeconds, binding })` and `claimAttempt(token, kind, maxAttempts)`; a claimed row is asserted as `{ id, userId, kind, binding, attempts, expiresAt }` instead of the raw row.
- `apps/api/src/auth/two-factor/two-factor-challenge.guard.ts` — imports `ChallengeKind` from the store and re-exports it; calls `claimAttempt(presented, kind, MAX_CHALLENGE_ATTEMPTS)`; types `twoFactorChallenge` as the core `TwoFactorChallenge`.
- `apps/api/src/auth/two-factor/two-factor-challenge.guard.spec.ts` — the store double's `claimAttempt` is asserted with `(token, 'signIn' | 'enrollment', 5)` instead of `(token, boolean)`.
- `apps/api/src/auth/auth.service.ts` — issues with `issue(user.id, { kind, ttlSeconds: CHALLENGE_TTL_SECONDS, binding: passwordFingerprint(user.passwordHash) })` and compares the password fingerprint against `challenge.binding`.
- `apps/api/src/auth/auth.service.spec.ts` — the provided store token becomes `PrismaTwoFactorChallengeStore`; challenge doubles and fixtures carry `kind` and `binding` instead of `enrollment` and `passwordFingerprint`; expectations on `create(...)` move to `issue(...)` with the same user and kind; every assertion on which sign-ins succeed or are refused keeps its outcome.
- `apps/api/src/auth/session-activity-fence.spec.ts` — the provided store token becomes `PrismaTwoFactorChallengeStore`; its expectations are unchanged.
- `apps/api/src/auth/two-factor/two-factor.module.ts` — provides and exports `PrismaTwoFactorChallengeStore` in place of `TwoFactorChallengeStore`.
- `apps/api/src/auth/two-factor/two-factor-code.guard.ts` — its request type's `twoFactorChallenge` becomes the core `TwoFactorChallenge` (the `ClaimedChallenge` type it imported is removed); behaviour unchanged.
- `apps/api/src/auth/two-factor/two-factor.module.spec.ts` — resolves `PrismaTwoFactorChallengeStore` where it resolved `TwoFactorChallengeStore`.
- `apps/api/src/auth/auth.controller.ts` — `TwoFactorChallengedRequest` now carries the core `TwoFactorChallenge`; route behaviour unchanged.
- `apps/api/src/auth/auth.controller.spec.ts` — the provided store token becomes `PrismaTwoFactorChallengeStore`; request fixtures carry a core `TwoFactorChallenge` (`kind`, `binding`) instead of the row shape.
- `apps/api/test/integration/auth/two-factor-login.integration.spec.ts` — imports `PrismaTwoFactorChallengeStore`; its direct `create(userId, passwordHash, true)` call becomes `issue(userId, { kind: 'enrollment', ttlSeconds: CHALLENGE_TTL_SECONDS, binding: passwordFingerprint(passwordHash) })`; expectations unchanged.
- `apps/api/test/integration/auth/two-factor-disable.integration.spec.ts` — imports `PrismaTwoFactorChallengeStore` for its `consume` spy; expectations unchanged.
- `apps/api/test/integration/auth/two-factor-enable.integration.spec.ts` — resolves `PrismaTwoFactorChallengeStore` with `app.get`; expectations unchanged.
- `apps/api/test/integration/auth/two-factor-enrollment-login.integration.spec.ts` — imports `PrismaTwoFactorChallengeStore`; its `create(userId, passwordHash, false)` call becomes `issue(userId, { kind: 'signIn', ttlSeconds: CHALLENGE_TTL_SECONDS, binding: passwordFingerprint(passwordHash) })`; gains US-001 AC-11; existing expectations unchanged.

**US-002**
- `apps/api/src/auth/two-factor/recovery-code.service.ts` — implements `TwoFactorRecoveryStore`; `consume(user: IPrincipal, code)` opens a USER action context and `bookkeeping('auth.two-factor-verify')`, and resolves false for an undefined id; helpers come from the core package.
- `apps/api/src/auth/two-factor/recovery-code.service.spec.ts` — `consume(userId, code)` calls become `consume({ id: userId } as IPrincipal, code)`; the repository is still asserted to receive `(userId, sha256-hex of the normalized code)`.
- `apps/api/src/auth/two-factor/two-factor-store.module.ts` — provides and exports `RecoveryCodeService`.
- `apps/api/src/auth/two-factor/two-factor.module.ts` — the factory injects `RecoveryCodeService` and sets `recoveryCodes`; `RecoveryCodeService` leaves this module's `providers` and `exports`.
- `apps/api/src/auth/two-factor/two-factor.module.spec.ts` — the asserted factory options now include `recoveryCodes` with `field: 'recoveryCode'`; gains an assertion that `TwoFactorModule`'s exports do not include `RecoveryCodeService`.
- `apps/api/src/auth/two-factor/prisma-totp-replay.store.ts` — opens the SYSTEM `anonymous` action context when none exists.
- `apps/api/src/auth/two-factor/prisma-totp-replay.store.spec.ts` — gains the context cases; existing claim/replay expectations unchanged.
- `apps/api/src/auth/two-factor/two-factor-code.guard.ts` — its recovery call becomes `consume({ id: principal.id } as IPrincipal, recoveryCode)` so it compiles until US-004 deletes it.
- `apps/api/src/auth/two-factor/two-factor-code.guard.spec.ts` — the recovery double is asserted with a first argument whose `id` is the user id.
- `apps/api/src/auth/two-factor/two-factor.service.ts` — `regenerateRecoveryCodes` hashes the preserved code with the core `hashRecoveryCode`.
- `apps/api/test/integration/auth/two-factor-recovery-codes.integration.spec.ts` — the direct `RecoveryCodeService.consume(userId, code)` race calls become `consume({ id: userId } as IPrincipal, code)`; existing status-code expectations unchanged.

**US-003**
- `apps/api/src/auth/auth.controller.ts` — the sign-in completion route lists `RequiresGuard, TwoFactorChallengeGuard, TwoFactorStepUpGuard, TwoFactorForceGuard`.
- `apps/api/src/auth/auth.controller.spec.ts` — provides or overrides `TwoFactorStepUpGuard` and `TwoFactorForceGuard` in place of `TwoFactorCodeGuard`; any guard-list assertion for `completeTwoFactorLogin` expects the new list; the comment naming `TwoFactorCodeGuard` follows.
- `apps/api/src/auth/two-factor/two-factor.controller.ts` — disable and recovery-codes list `RequiresGuard, CurrentPasswordGuard, TwoFactorStepUpGuard, TwoFactorForceGuard`.
- `apps/api/src/auth/two-factor/two-factor.controller.spec.ts` — guard-list assertions expect `TwoFactorStepUpGuard, TwoFactorForceGuard` in place of `TwoFactorCodeGuard`; overridden guards in the testing module follow the new list.
- `apps/api/src/auth/two-factor/two-factor.module.ts` — provides and exports `TwoFactorStepUpGuard`.
- `apps/api/src/auth/two-factor/two-factor.module.spec.ts` — the asserted provider and export lists gain `TwoFactorStepUpGuard`.
- `apps/api/test/integration/auth/two-factor-login.integration.spec.ts` — AC-14 (factor deleted between steps, recovery code presented) now expects 403 with `ret` 40008 instead of 401, still with no session (owner decision: adopt core); gains the US-003 ACs.
- `apps/api/test/integration/auth/two-factor-disable.integration.spec.ts` — gains the US-003 ACs; existing expectations unchanged.

**US-004**
- `apps/api/src/auth/two-factor/two-factor.module.ts` — drops `TwoFactorCodeGuard` from providers and exports.
- `apps/api/src/auth/two-factor/two-factor.module.spec.ts` — the asserted provider and export lists drop `TwoFactorCodeGuard`.
- `apps/api/src/auth/two-factor/two-factor.controller.spec.ts` — drops the `TwoFactorCodeGuard` import and its override if any remain.
- `apps/api/src/auth/auth.controller.spec.ts` — drops any remaining `TwoFactorCodeGuard` import.
- `apps/api/src/auth/two-factor/recovery-code.service.spec.ts` — imports the recovery-code helpers from the core package.
- `apps/api/test/integration/auth/two-factor-disable.integration.spec.ts` — imports the recovery-code helpers from the core package.
- `apps/api/test/integration/auth/two-factor-enable.integration.spec.ts` — imports the recovery-code helpers from the core package.
- `apps/api/test/integration/auth/two-factor-login.integration.spec.ts` — imports the recovery-code helpers from the core package.
- `apps/api/test/integration/auth/two-factor-recovery-codes.integration.spec.ts` — imports the recovery-code helpers from the core package.
- `apps/api/test/integration/users/admin-two-factor-reset.integration.spec.ts` — imports the recovery-code helpers from the core package.

### Seams

- US-003 consumes `PrismaTwoFactorChallengeStore` and the core `TwoFactorChallenge` from US-001 through `TwoFactorChallengeGuard` on `POST /auth/login/2fa`; its integration ACs enter at that route.
- US-003 consumes the `recoveryCodes` registration of US-002: `RecoveryCodeService.consume(user, code)` is reached only by the core `TwoFactorForceGuard`. The seam AC enters at `POST /auth/2fa/disable` with a recovery code, spies `consume`, and asserts it was called once with a user whose `id` is the caller's and the presented code.

## Acceptance Criteria

### US-001

1. [unit] `PrismaTwoFactorChallengeStore.issue('u1', { kind: 'signIn', ttlSeconds: 300, binding: 'fp' }, now)` calls the repository's `createChallenge` with `userId: 'u1'`, `enrollment: false`, `passwordFingerprint: 'fp'`, `expiresAt` equal to `now` plus 300 s, and a `tokenHash` equal to `hashChallengeToken` of the returned `token`.
2. [unit] `issue('u1', { kind: 'enrollment', ttlSeconds: 300, binding: 'fp' })` calls `createChallenge` with `enrollment: true`.
3. [unit] `issue('u1', { kind: 'reset', ttlSeconds: 300, binding: 'fp' })` rejects with a `TypeError` and `createChallenge` is not called.
4. [unit] `issue('u1', { kind: 'signIn', ttlSeconds: 300 })` with no `binding` rejects with a `TypeError` and `createChallenge` is not called.
5. [unit] `claimAttempt(token, 'enrollment', 5, now)` calls the repository's `claimChallengeAttempt` with `(hashChallengeToken(token), true, now, 5)`.
6. [unit] When `claimChallengeAttempt` returns the row `{ id: 'c1', userId: 'u1', passwordFingerprint: 'fp', enrollment: false, attempts: 2, expiresAt }`, `claimAttempt(token, 'signIn', 5)` resolves `{ id: 'c1', userId: 'u1', kind: 'signIn', binding: 'fp', attempts: 2, expiresAt }`.
7. [unit] `claimAttempt('', 'signIn', 5)` resolves null and `claimChallengeAttempt` is not called.
8. [unit] `claimAttempt(token, 'reset', 5)` resolves null and `claimChallengeAttempt` is not called.
9. [unit] `PrismaTwoFactorChallengeStore` is assignable to the core `TwoFactorChallengeStore` type: a value of the class passes where a `TwoFactorChallengeStore` parameter is expected.
10. [unit] `TwoFactorChallengeGuard` on a route marked `TwoFactorChallengeKind('enrollment')` calls the store's `claimAttempt` with `(presentedToken, 'enrollment', 5)` and sets `req.twoFactorChallenge` to the returned challenge and `req.user` to `{ id }` of its `userId`.
11. [integration] A sign-in challenge (kind `signIn`) presented to `POST /api/auth/login/2fa/setup` answers 401 and the challenge row's `attempts` is unchanged.

Verification note: the existing sign-in suites (`two-factor-login`, `two-factor-enrollment-login`, `two-factor-disable` integration specs: challenge issue, binding fence, attempt cap, expiry, kind mismatch on the sign-in route) keep their outcomes against the renamed store.

**Out of scope:** US-001 only: TOTP replay and recovery-code single use are untouched by this story and pinned in US-003.

### US-002

1. [unit] `RecoveryCodeService.consume({ id: 'u1' }, 'abcde fghij')` calls the repository's `consumeRecoveryCode` with `('u1', sha256 hex of 'ABCDEFGHIJ')` and resolves what it returns.
2. [unit] `RecoveryCodeService.consume({ id: 'u1' }, code)` runs `consumeRecoveryCode` inside an action context whose actor is `{ type: 'USER', id: 'u1' }` and under the `auth.two-factor-verify` bookkeeping reason.
3. [unit] `RecoveryCodeService.consume({ id: undefined } as unknown as IPrincipal, code)` resolves false and `consumeRecoveryCode` is not called.
4. [unit] `RecoveryCodeService.replace('u1')` resolves 10 distinct codes matching `^[A-Z2-7]{5}-[A-Z2-7]{5}$` and passes `replaceRecoveryCodes` their `hashRecoveryCode` values in the same order.
5. [unit] `PrismaTotpReplayStore.consume(key, ttl)` called with no current action context runs its repository writes inside a context whose actor is `{ type: 'SYSTEM', id: 'anonymous' }`, and called inside a USER context runs them in that same context.
6. [unit] Compiling `TwoFactorModule` yields `TwoFactorAuthModule` options whose `recoveryCodes.store` is the `RecoveryCodeService` instance, whose `recoveryCodes.field` is `'recoveryCode'`, whose `recoveryCodes.isWellFormed('ABCDE-FGHIJ')` is true and `isWellFormed('abc')` is false, and no element of the array `Reflect.getMetadata('exports', TwoFactorModule)` returns is `RecoveryCodeService`.
7. [integration] The Nest application boots with `TwoFactorModule` exporting no `RecoveryCodeService`, and `POST /api/auth/2fa/recovery-codes` with the right password and a current TOTP answers 200 with ten codes (the existing regeneration path still hashes the preserved code with the core `hashRecoveryCode`).

**Out of scope:** US-002 only: routes keep `TwoFactorCodeGuard` until US-003; recovery-code behaviour over HTTP is pinned there.

### US-003

1. [unit] `TwoFactorStepUpGuard.canActivate` throws `AuthException` when `req.user` is undefined, and when `req.twoFactorChallenge.userId` differs from `req.user.id`.
2. [unit] `TwoFactorStepUpGuard.canActivate` throws `AuthException` with no challenge when `req.user` is an agent principal, and when it is a user principal without `sessionId`.
3. [unit] `TwoFactorStepUpGuard.canActivate` returns true for a user principal with a `sessionId` and no challenge, and for a challenge whose `userId` equals `req.user.id`.
4. [integration] Seam: `POST /api/auth/2fa/disable` with the right password and an unused recovery code answers 200, and a spy on `RecoveryCodeService.consume` records exactly one call whose first argument has the caller's `id` and whose second is the presented code.
5. [integration] `POST /api/auth/login/2fa` with a valid challenge and an unused recovery code answers 200 with session tokens, and that code's row has a `usedAt`.
6. [integration] Presenting the recovery code spent in a completed sign-in to `POST /api/auth/login/2fa` with a new valid challenge answers 403 with `ret` 40006 and issues no session.
7. [integration] `POST /api/auth/login/2fa` with a valid challenge, an unused recovery code and a `2fa` value answers 403 with `ret` 40006, and the recovery code's row has no `usedAt`.
8. [integration] `POST /api/auth/login/2fa` with a valid challenge and `recoveryCode: ''` answers 403 with `ret` 40006.
9. [integration] `POST /api/auth/login/2fa` with a valid challenge and `recoveryCode: 'not-a-code'` answers 403 with `ret` 40006, and a spy on `RecoveryCodeService.consume` records no call.
10. [integration] `POST /api/auth/login/2fa` with a valid challenge and neither `recoveryCode` nor `2fa` answers 403 with `ret` 40005.
11. [integration] `POST /api/auth/login/2fa` with a valid challenge and the same correct TOTP code used by a completed sign-in on an earlier challenge answers 403 with `ret` 40006 (replay refused).
12. [integration] `POST /api/auth/login/2fa` with a valid challenge and a well-formed recovery code while `RecoveryCodeService.consume` rejects with an error answers 503 with `ret` 40009 and issues no session.
13. [integration] `POST /api/auth/2fa/recovery-codes` with the right password and an unused recovery code answers 200 with ten new codes, and the presented code's row keeps its `usedAt` while every other old code is deleted.
14. [integration] `POST /api/auth/2fa/disable` with the right password, an unused recovery code and a `2fa` value answers 403 with `ret` 40006, the factor stays enabled and the recovery code's row has no `usedAt`.
15. [unit] `Reflect.getMetadata('__guards__', ...)` on `AuthController.completeTwoFactorLogin` equals `[RequiresGuard, TwoFactorChallengeGuard, TwoFactorStepUpGuard, TwoFactorForceGuard]`, and on `TwoFactorController.disable` and `TwoFactorController.regenerateRecoveryCodes` equals `[RequiresGuard, CurrentPasswordGuard, TwoFactorStepUpGuard, TwoFactorForceGuard]`, in that order.

**Out of scope:** US-003 only: the core per-user `attempts` store is not configured; brute force on the account routes stays bounded by the route throttle and on sign-in by the challenge attempt cap (pinned in US-001's existing suites). Agent keys and session-less tokens on the account routes are refused by `CurrentPasswordGuard` before `TwoFactorStepUpGuard` (existing suites); the step-up guard's checks are unit-tested only.

### US-004

**No-test:** deletion and import moves only; proven by the type-check gate.

1. [review] `apps/api/src/auth/two-factor/two-factor-code.guard.ts` and `two-factor-code.guard.spec.ts` are deleted.
2. [review] `apps/api/src/auth/two-factor/recovery-codes.ts` and `recovery-codes.spec.ts` are deleted.
3. [review] `TwoFactorModule` (`two-factor.module.ts`) lists no `TwoFactorCodeGuard` in `providers` or `exports`.
4. [review] Every remaining import of `generateRecoveryCodes`, `hashRecoveryCode` or `normalizeRecoveryCode` under `apps/api` names `@nathapp/nestjs-auth-2fa`.

Verification note: `bun run type-check` and `bun run type-check:spec` in `apps/api` pass with the files deleted.
