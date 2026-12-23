# Account passkeys: design

Issue: #734. Status: approved by the owner on 2026-12-22.

## 1. Intent

Signing in to koda takes a password and, with 2FA on, a code. The owner wants to stop typing them: **one tap on a passkey signs you in**. A passkey also resists phishing, because the browser only offers it on the site it was made for.

**Goals**

- Sign in with one tap (Touch ID, Windows Hello, a phone, a security key), with no email, password or code.
- Add, name, list and remove your own passkeys in account settings.
- An admin can remove a user's passkeys when a device is lost.
- A later move to the nathapp IAM passkey service must not force anyone to register again (section 9).

**Non-goals**

- Passkeys for agents, runners and the CLI. They use API keys.
- A passkey as a second step after the password.
- Using a passkey in place of the password for other account actions (2FA settings, password change, managing passkeys).
- Accounts without a password.
- Renaming a passkey after it is added; an email when one is added.

**Anti-goals**: this fails, even if it works technically, when

- a person can be locked out because the domain changed or a device died;
- the login page shows a passkey button that cannot work at that address;
- signing in with a password becomes slower or harder than it is today.

## 2. Decisions

| Decision | By |
|:--|:--|
| A passkey replaces the password and the code at sign-in | Owner, 2026-12-22 |
| Built in koda (approach A), keeping a move to approach B possible | Owner, 2026-12-22 |
| Adding or removing a passkey needs the password, plus a 2FA code when 2FA is on | Proposed in the table the owner accepted |
| Passkeys survive a password change and a password reset | Same |
| The domain comes from `WEB_PUBLIC_URL`; without a usable one the feature is hidden | Same |
| An admin removes all of a user's passkeys at once, which signs that user out everywhere | Same |

## 3. Approaches

- **A. koda's own passkeys on `@simplewebauthn/server` (chosen).** The library does the cryptography; koda adds storage, routes, audit and screens in the style of its 2FA login. Cost: koda owns the checks around the library (single-use challenges, cloned-key detection).
- **B. The passkey service of `@nathapp/nestjs-iam` with koda adapters.** The checks exist and are tested. Not now: registration cannot require a passkey that works without an email, and it ignores the configured user verification (platform issue #241). It also pins library version 13, and brings in the whole IAM package.
- **C. The full nathapp IAM model.** Replaces koda's users, sessions and 2FA. Far larger than this feature.

## 4. Behaviour

### Sign in

```
Email     [ you@example.com        ]   <- the browser may offer a passkey here
Password  [                        ]
[ Sign in ]
----------------- or -----------------
[ Sign in with a passkey ]
```

1. The page asks the API for sign-in options. The answer names no account, so it reveals nothing about who has one.
2. The browser shows its passkey prompt, from the button or from the email field's autofill.
3. The device checks a fingerprint, face or PIN. koda **requires** this check unless an admin turned the rule off (section 7, rule 1); it is what makes one tap worth two factors.
4. The API verifies the answer and issues the same session a password sign-in issues. The user continues to the page they came from.

A passkey sign-in satisfies "Require two-factor authentication for all users". It never leads to the code step or the enrollment step. The password route does not change: an account with no authenticator app must still enroll when it signs in by password on such an instance.

A cancelled prompt shows nothing and leaves the form usable. Any refusal shows one message: "That passkey did not work. Try again or use your password." It is the same for an unknown passkey, a disabled account and a failed check.

### Account settings

A new **Passkeys** tab:

```
Passkeys
Sign in with your fingerprint, face or PIN instead of your password.

MacBook Touch ID      Added Dec 22, 2026   Last used today        [Remove]
iPhone                Added Dec 23, 2026   Never used             [Remove]

[Add a passkey]
```

- **Add** asks for a name (prefilled from the browser and system, for example "Chrome on macOS"), the password, and a 2FA code when 2FA is on. Then the browser prompt appears. A device that already holds a passkey for this account is refused by the browser, and the page says so.
- **Remove** asks for the password, and a code when 2FA is on. Current sessions stay signed in.
- At most 20 passkeys per account.
- A recovery code is accepted wherever a 2FA code is, as in the 2FA settings.

### Password reset

A reset keeps passkeys and, as today, ends every session. When the account has any, the sign-in page shows after the reset: "Your password was changed. Passkeys on this account still work. Remove any you do not recognise in Account > Passkeys."

Known trade-off: someone who once had the password (and the code) could have added a passkey, and a reset alone does not remove it. The notice and the list are the answer.

### Admin

The Users page shows how many passkeys each user has and offers **Remove passkeys** when there is at least one. It follows Reset 2FA exactly: not on yourself, only an owner on an owner, approval-gated, audited, and it ends all of the user's sessions. Reset 2FA does not touch passkeys.

### Where it is available

The passkey domain and the accepted address both come from `WEB_PUBLIC_URL`, never from request headers.

| `WEB_PUBLIC_URL` | Result |
|:--|:--|
| `https://` with a domain name | Available |
| `http://localhost` or `https://localhost`, any port | Available, for development and tests |
| Unset, an IP address, or `http://` with any other host | Unavailable |

When it is unavailable, the login page shows no passkey option, and the account tab says that the server has no address passkeys can use. When it is available but the page is open at a different address (for example `localhost` while the domain is configured), the login page also hides it, and the account tab links to the right address. A browser without passkey support is treated the same way, with its own sentence.

Changing the domain makes existing passkeys unusable. Everyone still has a password, so nobody is locked out. The deployment README says this next to `WEB_PUBLIC_URL`.

## 5. API

| Route | Who | Purpose |
|:--|:--|:--|
| `GET /auth/passkeys/availability` | public | `{ available, origin }` |
| `POST /auth/login/passkey/options` | public | Sign-in options and a `challengeId` |
| `POST /auth/login/passkey` | public | Verifies the answer; returns the same body as `POST /auth/login` with a session |
| `GET /auth/passkeys` | own account | List: `id, name, createdAt, lastUsedAt` |
| `POST /auth/passkeys/options` | own account, step-up | Registration options and a `challengeId` |
| `POST /auth/passkeys` | own account | Verifies the new passkey and stores it with its name |
| `POST /auth/passkeys/:id/remove` | own account, step-up | Removes one (a POST, because it carries the password in its body) |
| `POST /auth/passkeys/step-up/options` | own account | Options and a `challengeId` for proving with an own passkey that the person is present |
| `GET`, `PATCH /admin/security/passkeys` | as the 2FA setting; turning the rule off also needs a proof of identity | Whether passkey sign-in requires the PIN |
| `POST /admin/users/:id/remove-passkeys` | as Reset 2FA | Removes all of a user's passkeys |

- **Permissions.** The three sign-in routes use the public key `session.login`. The account routes use new keys `auth.passkey.read` and `auth.passkey.manage`, granted like `auth.twoFactor.read` and `auth.twoFactor.manage`. The admin route uses `user.update` with a new variant beside `resetTwoFactor`.
- **Own account** means a user principal with a session, like the 2FA routes. An agent key gets 401.
- **Step-up** is `CurrentPasswordGuard`, then the 2FA check only when the account has 2FA on. The core `TwoFactorForceGuard` refuses accounts without 2FA, so this needs a small guard that skips it for them. The password is checked first, so a wrong one never spends a code.
- **Password reset confirm** answers `{ hasPasskeys }` after a successful reset (today it answers an empty body), and the web passes it on to the sign-in page for the notice in section 4. Only someone who used a valid reset link learns it.
- **Registration proves the step-up once**, when it asks for options. The challenge it returns belongs to that user and session, so `POST /auth/passkeys` needs no second proof.
- **Throttling.** Sign-in and step-up routes use the login limit. Changing the PIN rule does too. Availability and sign-in options are read on every visit to the login page, so they, and the step-up options, use the looser limit of `registration-status` (30 per minute); otherwise opening the page would use up password attempts.
- **Errors.** Every refused sign-in is 401 with one message. 409 covers a passkey that is already registered and the limit of 20. 503 answers any passkey route except availability, the list and the two removals when the feature is unavailable; removal must keep working.

## 6. Data

**`Passkey`**: `id`, `userId` (cascade), `credentialId` (unique), `publicKey` (base64url text), `counter` (big integer), `transports` (JSON list), `aaguid` (nullable), `name`, `createdAt`, `lastUsedAt` (nullable). Index on `userId`.

**`PasskeyChallenge`**: `id`, `kind` (`signIn`, `registration` or `stepUp`), `challenge`, `userId` and `sessionId` (set for registration and step-up), `expiresAt`, `createdAt`. Index on `expiresAt`.

- A challenge lives 5 minutes and works once. Using it deletes the row in one conditional statement, before the answer is verified, so two requests cannot share it and a failed answer cannot be retried.
- Creating a challenge also deletes expired ones. The table stays small although the options route is public.
- Challenges are rows and not memory, so an API restart does not break an open login page.

## 7. Rules the build must keep

1. Adding a passkey always requires user verification, in the options **and** in the check. Sign-in requires it too unless an admin turns the rule off in Admin > Security (`requirePasskeyVerification`, on by default, also when no row exists); then the options say `preferred` and the check accepts an answer without it. The check reads the setting itself, so turning the rule on also covers prompts already open. Turning the rule off needs one fresh proof of identity: a passkey with its PIN, a two-factor or recovery code, or the password (`@RequiresIdentityProof()`, reusable for other sensitive changes).
2. Registration sets `residentKey: 'required'`. A passkey that needs an email first cannot do a one-tap sign-in.
3. The expected origin and domain are the configured ones.
4. The user handle in the passkey is the UTF-8 user id. When a sign-in answer carries a handle, it must match the passkey's owner.
5. **Cloned keys:** when either the stored or the new counter is above 0, the new one must be higher. Otherwise the sign-in is refused and logged as a warning with the passkey id. Many passkeys always report 0, which is fine. The update is conditional on the stored value, so two parallel answers cannot both pass.
6. **Session issue follows the password route:** in one transaction, lock the user row, check that the account is enabled and the passkey still exists, then write the session. A removal or a disable that commits first therefore wins.
7. Adding a passkey takes the same user lock, and re-checks that the account is enabled, the session is active and the limit holds.
8. The admin removal reuses the lock order and owner rule of `UsersAdminService.resetTwoFactor`, deletes passkeys and open registration and step-up challenges, and revokes sessions with a new reason `passkeys-removed`.
9. **Audit:** add and remove record `auth.passkey.manage`, the admin removal records `user.update`, and a passkey sign-in records `session.login` with the user as actor. Password sign-ins record no entry today and that does not change; issue #734 asks for this one. Challenge rows, the counter and `lastUsedAt` are bookkeeping with their own reasons.
10. Logs, audit summaries and errors never contain a challenge, a public key or a full credential id.

## 8. Web

- `@simplewebauthn/browser` runs the browser side.
- The BFF gets one new route for `POST /api/auth/login/passkey`, which sets the cookies like the password route. The other calls use the existing proxy.
- Autofill needs `autocomplete="username webauthn"` on the email field and a pending request started on page load, only where the browser supports it. Pressing the button cancels that request and starts a normal one. Submitting the password form also cancels it.
- Options expire after 5 minutes. The page renews the autofill request before that, and gets fresh options for each press of the button.
- All text is in English and Chinese, including the labels of the new permission keys.
- The new tab and the dialogs follow the existing 2FA section. The sessions list needs no change.

## 9. Keeping approach B open

A move to the IAM service must be a server change that nobody notices. So:

- **The library sits behind one interface**, `PasskeyCeremony`, with four methods: create and verify registration options, create and verify sign-in options. Nothing else imports `@simplewebauthn/server`.
- **Stored values match IAM's formats:** base64url public key, the same counter meaning, transports as a list, UTF-8 user id as the handle, and the same domain. Its credential table can be filled from `Passkey`; IAM also needs a hash of the credential id and a tenant id, and both can be computed during the copy.
- **koda keeps** its sessions, challenges, step-up and audit in either case.

Look at B again when platform #241 is released and IAM accepts the library version koda uses. Move only if it removes koda code and keeps every rule in section 7.

## 10. Testing

- **Already shown (2026-12-22):** `@simplewebauthn/server` 14.2.1 works under Bun 1.4.5 and inside koda's API image, with a software authenticator. Registration and sign-in pass; a missing user verification, a counter that goes back and a wrong origin are refused. Real devices are still to be checked.
- **API integration tests on Postgres,** using a software authenticator helper: the happy paths, each rule in section 7, and the races (two answers for one challenge, sign-in against removal, sign-in against disable).
- **Enforcement:** with 2FA required for everyone, a passkey sign-in succeeds with no enrollment, and the password route still asks for it.
- **Browser tests** with Chromium's virtual authenticator: add, sign in by button, remove, the hidden state at a wrong address, and a cancelled prompt.
- **Live check** on koda-test at `https://localhost:8033` with a virtual authenticator. The owner then tries Touch ID and a phone on koda-prod after a release.

## 11. Left to the builder

File layout, DTO names, exact wording within the meaning above, the default passkey name logic, and how the page schedules the renewal in section 8.
