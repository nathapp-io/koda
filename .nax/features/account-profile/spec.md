# SPEC: Account profile (edit display name, inline password rules)

## Summary

Feature 1 of 3 for UI audit item R3-50 (`docs/ux/redesign/AUDIT-2026-11.md`, ruled 2026-11-30: a full account page). The owner split R3-50 into three features shipped in order: **account-profile** (this spec), then account-sessions (device, IP and last-active per session; sign out one or all others), then account-2fa (TOTP with recovery codes through `@nathapp/nestjs-auth-2fa`, plus an admin-enforced option).

This feature delivers:

1. **API.** `PATCH /api/auth/me` lets the signed-in user change their own display name, behind a new own-scope permission key `auth.me.update`.
2. **Web.** `/settings/account` gains a Profile section (email shown read-only, editable display name) above the existing Change password section, and the password form shows the API's five password rules inline, checked live, and enforces them before submitting.

## Motivation

- **R3-50:** the account page offers only "Change password": no name, no sessions, no 2FA, and no password rules. A user cannot correct their own display name; only the account creator can set it at registration.
- **Password rule mismatch:** the web form checks only "at least 8 characters", while the API (`PASSWORD_COMPLEXITY` in `apps/api/src/auth/dto/register.dto.ts`) also requires a lowercase letter, an uppercase letter, a digit and a symbol. A password that passes the form fails on submit with a generic validation message, and the user never sees the rules.

## Design

### Integration

Read only (verified, unchanged):

- `apps/api/src/auth/auth.controller.ts`: `GET /auth/me` (`@UseGuards(RequiresGuard)`, `@Requires('auth.me.read')`) answers `JsonResponse.Ok(await this.authService.userResponse(validatedUser))`. `POST /auth/password` declares `@Requires('session.password.change')`.
- `apps/api/src/auth/auth.service.ts`: `AuthService.userResponse(user: UserDomain): Promise<UserResponseDto>`; `AuthService.changePassword` records its audit entry through `this.audit.audited(async () => { ... }, () => ({ key, resourceType: 'user', resourceId, projectId: null, summary }))` and then invalidates `userAuthStateCacheKey(user.id)`.
- `apps/api/src/auth/dto/auth-response.dto.ts`: `UserResponseDto { id, email, name, role, disabled, createdAt, updatedAt }`, built by `UserResponseDto.from(user, role)`.
- `apps/api/src/auth/dto/register.dto.ts`: `PASSWORD_COMPLEXITY = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z\d]).+$/`; `RegisterDto.name` is optional, `@IsString` + `@MinLength(1)`, no maximum.
- `apps/api/src/auth/prisma-auth.repository.ts`: `findUserById(id)`.
- `apps/web/composables/useAuth.ts`: `const user = useState<AuthUser | null>('koda_user', ...)`, `AuthUser { id; email; name?; ... }`.

Changed (the baseline only locates the code; implement the target):

- `apps/api/src/permissions/catalog.ts`
  - Baseline: `IMPLICIT_KEYS` holds `'auth.me.read'`, `'session.logout'`, `'session.password.change'`, `'approval.request.cancel'`, ...; keys outside the inventory TSV are declared in `NEW_KEY_SCOPES` (for example `'approval.request.cancel': 'any'`).
  - Target: `IMPLICIT_KEYS` also holds `'auth.me.update'`, and `NEW_KEY_SCOPES` has `'auth.me.update': 'any'` (the same shape as `approval.request.cancel`; `INVENTORY_SCOPE_ROWS` is generated from the TSV and is not edited). An implicit key is held by every authenticated principal on its own data and cannot be removed by role edits. `RequiresGuard` and `AuditRecorder.record` both refuse a key missing from the catalog, so the key lands in the same story as the route and the audit call.
- `apps/web/pages/settings/account.vue`
  - Baseline: one Change password form whose zod schema checks `newPassword: z.string().min(8, ...)`.
  - Target: a Profile section, then the Change password section. The password schema enforces all five rules through `passwordRuleChecks`, and the rule list renders under the new-password input.

### API: update the display name

`PATCH /api/auth/me`, body `UpdateProfileDto { name: string }` (new file `apps/api/src/auth/dto/update-profile.dto.ts`):

- `name`: trimmed by `@Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))` (a non-string passes through untouched so `@IsString` answers 400, never a 500), `@IsString` (message `common.validation.isString`), then `@MinLength(1)` (message `common.validation.minLength|{"min":1}`) and `@MaxLength(100)` (message `common.validation.maxLength|{"max":100}`).
- The route is authenticated (no `@Public()`), declares `@UseGuards(RequiresGuard)` + `@Requires('auth.me.update')`, and answers `JsonResponse.Ok(UserResponseDto)` (200) with the updated user.

`AuthService.updateProfile(principal: KodaPrincipal, dto: UpdateProfileDto): Promise<UserResponseDto>`:

1. A principal that is not a user principal (`isUserPrincipal` false: an agent or runner) → `AuthException({}, 'auth')` (401). Load the user with `authRepo.findUserById(principal.id)`; missing or `disabled` → `AuthException({}, 'auth')` (401). Unlike `changePassword`, a user principal without `sessionId` is accepted: a name change does not touch sessions.
2. In one `audit.audited(...)` call, write the trimmed name through a new repository method `PrismaAuthRepository.updateUserName(userId: string, name: string): Promise<UserDomain>`. The audit entry is `{ key: 'auth.me.update', resourceType: 'user', resourceId: user.id, projectId: null, summary: 'profile updated' }`. A refused request (400 or 401) writes no audit entry.
3. Answer `this.userResponse(updated)`. No cache is invalidated: the cached user auth state (`userAuthStateCacheKey`) does not hold the name.

Only `name` is written: an `email` or any other field in the body never reaches the repository.

### Web: account page

`apps/web/pages/settings/account.vue` renders an `<h1>` with the new key `auth.account.pageTitle` ("Account"; `useHead` uses it too), then, in order:

1. **Profile** (`<h2>` key `auth.account.profileTitle`, "Profile"): the email as read-only text labelled `auth.account.email`, and a form (`id="profile-form"`) with an input labelled `auth.account.displayName` prefilled from `useAuth().user.value?.name ?? ''`. The zod schema trims and requires 1 to 100 characters (messages `auth.account.nameRequired` and `auth.account.nameTooLong`). The Save button (`auth.account.saveProfile`) is disabled while the trimmed value equals the current name or while submitting. Submitting calls `$api.patch('/auth/me', { name })` with the trimmed name; on success, when `user.value` is set, it replaces the shared user state with `{ ...user.value, name: response.name }` (so pages that read the user's name, such as the approvals and threads lists, show the new name without a reload) and toasts `auth.account.profileUpdated`. On failure it toasts `extractApiError(error)` and keeps the typed value.
2. **Change password** (the existing form, now `id="password-form"`, under an `<h2>` that keeps the existing key `auth.account.title`, so its text "Change password" / "修改密码" is unchanged): the zod schema for `newPassword` refines through `passwordRuleChecks(value)` and fails with `auth.account.rulesUnmet` ("Meet every password rule") when any rule is unmet; this replaces the old `min(8)` check on this page. The `auth.account.minimum` key stays: `pages/reset-password/[token].vue` still uses it. Under the new-password input a list titled `auth.account.rulesTitle` shows the five rules (`auth.account.rules.length`, `.lower`, `.upper`, `.digit`, `.symbol`), each followed by `auth.account.ruleMet` or `auth.account.ruleNotMet` as visible text as the user types.

`apps/web/lib/password-rules.ts` (new) exports `passwordRuleChecks(password: string): { length: boolean; lower: boolean; upper: boolean; digit: boolean; symbol: boolean }`. `length` is `password.length >= 8`; `lower`, `upper` and `digit` test `[a-z]`, `[A-Z]` and `\d`; `symbol` tests `[^A-Za-z\d]`, the same classes `PASSWORD_COMPLEXITY` uses. The web cannot import from `apps/api`, so the classes are restated here.

All new copy goes in `apps/web/i18n/locales/en.json` and `zh.json` under `auth.account`. Page tests that assert copy assert these key names (the page harness stubs `t` as the key); a test that checks Chinese builds `t` from `zh.json`.

### Failure Handling

| Case | Behaviour |
|---|---|
| `PATCH /auth/me` with a blank or whitespace-only `name` | 400 validation error naming `name`; the stored name is unchanged |
| `PATCH /auth/me` with `name` longer than 100 characters after trimming | 400 validation error naming `name`; the stored name is unchanged |
| `PATCH /auth/me` with `name` missing or not a string | 400 validation error naming `name` |
| `PATCH /auth/me` without credentials | 401 |
| `PATCH /auth/me` by an agent API key | 401 `AuthException`; no user row changes |
| `PATCH /auth/me` by a disabled user | 401 `AuthException`; the stored name is unchanged |
| Web: the PATCH fails | toast `extractApiError(error)`; the input keeps the typed value |

## Out of Scope

- Changing the email address: the account page shows it read-only, and no route changes it.
- Active sessions (list, device, IP, last active, sign out): feature 2, account-sessions.
- Two-factor authentication: feature 3, account-2fa.
- A maximum length for `RegisterDto.name` at registration: registration keeps its current rule; only `PATCH /auth/me` caps the name at 100.
- Showing the password rules on the reset-password and registration pages: only `/settings/account` gets the rule list in this feature.
- Avatars, time zone, language preference and any other profile field besides the display name.
- Agent or runner profiles: `PATCH /auth/me` is for user principals only.
- A dedicated rate limit for `PATCH /auth/me`: it uses the API's default throttle.
- US-001 only: concurrent writes of the same user's name are last-write-wins; no version check.
- US-002 only: the disabled check is a read before the write, with no row lock; a user disabled between that read and the write can still change their name once.
- US-002 only: session revocation and token expiry on `PATCH /auth/me` are the existing JWT guard's job and are not re-tested by this feature.

## Stories

### US-001: `PATCH /auth/me` updates the caller's display name

Workdir: `apps/api`. No dependencies.

Add `UpdateProfileDto` (trimmed `name`, 1 to 100 characters), `AuthService.updateProfile`, `PrismaAuthRepository.updateUserName` and the `PATCH /auth/me` route answering `UserResponseDto`, declared with `@UseGuards(RequiresGuard)` + `@Requires('auth.me.update')`. Add `auth.me.update` to `IMPLICIT_KEYS` and `NEW_KEY_SCOPES` (`'any'`), record the `auth.me.update` audit entry on success, and regenerate `openapi.json` from the repo root with `bun run generate`. Only `name` is written.

### US-002: Who may call `PATCH /auth/me`, and what refusals leave behind

Workdir: `apps/api`. Depends on US-001.

Pin the route's access behaviour: unauthenticated calls, agent API keys and disabled users get 401; a user changes only their own row; a role-less user is allowed; a user token without a session id is allowed; refusals write no audit entry.

### US-003: Profile section on the account page

Workdir: `apps/web`. Depends on US-001.

Add the Profile section (read-only email, Display name form) above Change password on `/settings/account`, calling `PATCH /auth/me` and updating the shared user state, with en/zh copy.

### US-004: Inline password rules on the account page

Workdir: `apps/web`. Depends on US-003.

Add `lib/password-rules.ts`, the live five-rule list under New password, and the schema refinement that blocks a new password failing any rule, with en/zh copy. It edits the page and tests US-003 also edits, so it runs after US-003.

### Context Files

**US-001**
- `apps/api/src/auth/auth.controller.ts`
- `apps/api/src/auth/auth.service.ts`
- `apps/api/src/auth/dto/register.dto.ts`
- `apps/api/src/auth/prisma-auth.repository.ts`
- `apps/api/src/permissions/catalog.ts`

**US-002**
- `apps/api/src/auth/auth.service.ts`
- `apps/api/test/integration/auth/profile-update.integration.spec.ts` — created by US-001, extended here
- `apps/api/test/integration/auth/password-change.integration.spec.ts`

**US-003**
- `apps/web/pages/settings/account.vue`
- `apps/web/composables/useAuth.ts`
- `apps/web/composables/useApi.ts`
- `apps/web/tests/pages/account.spec.ts`

**US-004**
- `apps/web/pages/settings/account.vue`
- `apps/api/src/auth/dto/register.dto.ts`
- `apps/web/tests/pages/account.spec.ts`
- `apps/web/pages/reset-password/[token].vue` — still uses `auth.account.minimum`, which therefore stays

### Creates

**US-001**
- `apps/api/src/auth/dto/update-profile.dto.ts`
- `apps/api/test/integration/auth/profile-update.integration.spec.ts`

**US-003**
- `apps/web/tests/pages/account-profile.spec.ts`

**US-004**
- `apps/web/lib/password-rules.ts`
- `apps/web/tests/lib/password-rules.spec.ts`

### Modifies

**US-001**
- `openapi.json` — regenerated by `bun run generate` from the repo root to add the new route and `UpdateProfileDto`; never edited by hand.
- `apps/api/src/permissions/catalog.spec.ts` — its `IMPLICIT_KEY_LIST`, `NEW_KEY_SCOPES` mirror and `NEW_KEY_LIST` pin the exact implicit keys and new-key scopes; each gains `auth.me.update` (scope `'any'`), and the invariants stay that `IMPLICIT_KEYS` equals the list and the catalog length equals the inventory keys plus the new keys.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — the seeded-role matrix has one cell per catalog key; regenerated by running the role-matrix spec in vitest update mode (the `-u` flag), it gains the `auth.me.update` cells as `["implicit","implicit"]`, like `approval.request.cancel`, and no other cell changes.
- `apps/api/src/permissions/role-matrix.spec.ts` — each matrix row asserts `toHaveLength(253)` cells, one per catalog key; with `auth.me.update` the count becomes 254, and the invariant stays that every row has exactly one cell per catalog key in catalog order.
- `apps/api/src/auth/auth.controller.spec.ts` — the "US-010 permission keys on the auth routes" table gains the row `['updateMe', 'auth.me.update']`, so every auth route still declares its key with mode `all` enforced by the guard.

**US-002**
- `apps/api/src/auth/auth.service.spec.ts` — the repository mock gains `updateUserName`, and the disabled-user and sessionless-user `updateProfile` unit cases (US-002 ACs 10 and 11) are added; existing `changePassword` cases are unchanged.

**US-003**
- `docs/ux/redesign/MASTER-PLAN.md` — the slice 16 row in the Status table records that the account-profile part of R3-50 is done while sessions and 2FA stay open (the web context requires the plan's Status table be updated in the same PR).
- `docs/ux/redesign/AUDIT-2026-11.md` — the R3-50 row records that the account-profile part is done while sessions and 2FA stay open.
- `apps/web/tests/pages/account.spec.ts` — the page now renders the Profile form first and calls `useAuth` and `useApi`: the harness gains stubs for both (a signed-in user with an email and a name, and an `$api` with a `patch`); the `submit` helper must target the password form (`#password-form`) instead of the first `form`; and the AC-7 "clears fields" assertion must read only the three password inputs. The signed-in user in the harness has a non-empty name, so the profile Save button starts enabled for a changed value. The invariants stay: a matching password submits only `currentPassword` and `newPassword`, a mismatch blocks submission, and a success clears the password fields.
- `apps/web/tests/i18n/passwords-locale-parity.spec.ts` — its AC-11 pins the exact `auth.account` key set in en and zh; it gains `pageTitle`, `profileTitle`, `email`, `displayName`, `nameRequired`, `nameTooLong`, `saveProfile` and `profileUpdated`, and the invariant stays that both locales define exactly that set, each non-empty.

**US-004**
- `apps/web/tests/pages/account.spec.ts` — its `fill` helper types `new-password` and defaults `confirm` to `new-password`, which fails the five password rules this story enforces; both the typed new password and the default `confirm` change to `New-password1`, and the AC-5 expectation changes to that value. This story's page ACs (4 to 9) are appended to this file. The invariant stays: a valid, matching new password submits only `currentPassword` and `newPassword`.
- `apps/web/tests/i18n/passwords-locale-parity.spec.ts` — the pinned `auth.account` key set keeps `minimum` and gains `rulesTitle`, `rulesUnmet`, `ruleMet`, `ruleNotMet` and the nested `rules` object (`length`, `lower`, `upper`, `digit`, `symbol`); the invariant stays that en and zh define exactly the same set, each non-empty.

### Seams

- US-003 calls the route US-001 creates through `$api.patch('/auth/me', { name })`. The wire shape is a JSON object with one string field `name`, already trimmed; the answer is `UserResponseDto`, and the page reads `name` from it.

## Acceptance Criteria

### US-001

1. [integration] A signed-in user sending `PATCH /api/auth/me` with `{ "name": "  Ann Lee  " }` gets 200 and a body whose `name` is `Ann Lee`.
2. [integration] After that request, the user's stored `name` is `Ann Lee`.
3. [integration] After that request, `GET /api/auth/me` with the same token answers `name` `Ann Lee`.
4. [integration] `PATCH /api/auth/me` with `{ "name": "   " }` answers 400 with a validation error for `name`.
5. [integration] After a `PATCH /api/auth/me` with `{ "name": "   " }`, the stored name is unchanged.
6. [integration] `PATCH /api/auth/me` with a 101-character `name` answers 400 with a validation error for `name`.
7. [integration] `PATCH /api/auth/me` with a 100-character `name` stores those 100 characters.
8. [integration] `PATCH /api/auth/me` with a 100-character `name` wrapped in two leading and two trailing spaces answers 200 and stores the 100 characters without the spaces.
9. [integration] `PATCH /api/auth/me` with `{}` answers 400 with a validation error for `name`.
10. [integration] `PATCH /api/auth/me` with `{ "name": 42 }` answers 400 with a validation error for `name`.
11. [integration] After `PATCH /api/auth/me` with `{ "name": "Ann", "email": "other@koda.test", "disabled": true, "passwordHash": "x" }`, the stored user's `{ email, disabled, passwordHash }` equals its value before the request.
12. [integration] A successful `PATCH /api/auth/me` records one audit entry with key `auth.me.update`, `resourceType` `user`, `resourceId` the user's id and `projectId` null.
13. [unit] `AuthController.updateMe` declares `@Requires('auth.me.update')` with mode `all`, enforced by the guard.

**Verification note:** `openapi.json` is regenerated with `bun run generate` from the repo root (the generated CLI client under `apps/cli/src/generated/` is gitignored, so only `openapi.json` changes in git); `bun run type-check` in `apps/api` is the static gate.

### US-002

1. [integration] `PATCH /api/auth/me` without an `Authorization` header answers 401.
2. [integration] `PATCH /api/auth/me` with an agent API key answers 401.
3. [integration] After a `PATCH /api/auth/me` with an agent API key, no user row's `name` has changed.
4. [integration] `PATCH /api/auth/me` by a user whose `disabled` is true answers 401 (the user is disabled before the token's first use, so no cached auth state outlives the change).
5. [integration] After that refused request, the disabled user's stored `name` is unchanged.
6. [integration] After user A sends `PATCH /api/auth/me` with `{ "name": "Ann" }`, user B's stored `name` is unchanged.
7. [integration] A user with no role bindings gets 200 from `PATCH /api/auth/me`, because `auth.me.update` is an implicit key.
8. [integration] A `PATCH /api/auth/me` answered 400 records no audit entry with key `auth.me.update`.
9. [integration] A `PATCH /api/auth/me` with an agent API key records no audit entry with key `auth.me.update`.
10. [unit] `AuthService.updateProfile` called for a user whose row has `disabled` true throws `AuthException` and writes nothing.
11. [unit] `AuthService.updateProfile` called with a user principal that has no `sessionId` writes the name and answers the updated user.

**Out of scope:** session revocation and token expiry for this route are enforced by the existing JWT guard and are not re-tested here; rate limiting uses the API default (feature Out of Scope).

### US-003

1. [unit] The account page renders the `auth.account.pageTitle` heading, then the Profile `<h2>` (`auth.account.profileTitle`), then the Change password `<h2>` (`auth.account.title`).
2. [unit] The Profile section shows the signed-in user's email as text and a Display name input whose value is the user's current `name`.
3. [unit] Submitting the profile form with Display name `  Ann Lee  ` calls `$api.patch` once with path `/auth/me` and body `{ name: 'Ann Lee' }`.
4. [unit] After that PATCH resolves with `{ name: 'Ann Lee' }`, `useAuth().user.value.name` is `Ann Lee`.
5. [unit] After that PATCH resolves, a success toast with the message key `auth.account.profileUpdated` is shown.
6. [unit] Submitting the profile form with a whitespace-only Display name shows the `auth.account.nameRequired` message on the input.
7. [unit] Submitting the profile form with a whitespace-only Display name makes no `$api.patch` call.
8. [unit] Submitting the profile form with a 101-character Display name makes no `$api.patch` call.
9. [unit] The profile Save button is disabled while the trimmed Display name equals the current name.
10. [unit] When the PATCH rejects with an API error, the page toasts `extractApiError` of that error.
11. [unit] When the PATCH rejects, the Display name input keeps the typed value.
12. [unit] With `t` built from `zh.json`, the Profile section's title, email label, Display name label and Save button each render the Chinese value of their `auth.account` key.

### US-004

1. [unit] `passwordRuleChecks('Abcdef1!')` returns `{ length: true, lower: true, upper: true, digit: true, symbol: true }`.
2. [unit] `passwordRuleChecks('abc')` returns `{ length: false, lower: true, upper: false, digit: false, symbol: false }`.
3. [unit] `passwordRuleChecks('ABCDEFGH')` returns `{ length: true, lower: false, upper: true, digit: false, symbol: false }`.
4. [unit] Typing `abc` into New password marks the lowercase rule with `auth.account.ruleMet` and the length, uppercase, digit and symbol rules with `auth.account.ruleNotMet`.
5. [unit] Each rule's met or not-met state is rendered as visible text inside its list item, so a screen reader reads it with the rule.
6. [unit] Submitting the password form with the matching new password `password1` shows the `auth.account.rulesUnmet` message on New password.
7. [unit] Submitting the password form with the matching new password `password1` calls `changePassword` zero times.
8. [unit] Submitting the password form with the matching new password `New-password1` calls `changePassword` once with that `newPassword`.
9. [unit] With `t` built from `zh.json`, the five rule labels render the Chinese values of `auth.account.rules.length`, `.lower`, `.upper`, `.digit` and `.symbol`.
