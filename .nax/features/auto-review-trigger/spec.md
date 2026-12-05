# SPEC: Auto-review trigger: every X minutes or instant

## Summary

Fleet auto-review stays opt-in per repo (default off). When a review starts becomes configurable: every X minutes, or
instant. An instance-wide default (`FleetReviewSetting`, `interval` / 5 minutes) applies to every repo that sets
nothing; a repo can pick its own trigger and interval. The poller ticks every 60 s and checks only the repos that are
due, oldest-checked first. Instant works by webhook: a signed GitHub `pull_request` event (koda-fleet App) or GitLab
`merge_request` event (one URL and pasted secret per repo) runs the same per-repo pass the poller runs, for that one
repo, while the poller stays as a backup. Design: `docs/superpowers/specs/2026-12-04-auto-review-trigger-design.md`
(approved 2026-12-04).

## Motivation

Gap G5 / ruling D5 in the koda + nax coding-agent gap SSOT. Owner rulings (2026-12-04): auto-review default off and
opted into per repo; keep the poller; make the timing configurable as every X minutes or instant; set per repo with an
instance-wide default; instant by webhook, built now and live-checked later (koda-test is not reachable from GitHub or
GitLab); GitLab hooks are pasted by hand. Today one env-wide 5-minute poll (`FLEET_PR_REVIEW_POLL_MS`) serves every
repo, the same value doubles as the stale-claim window, and the pass reads the first 50 repos by id, so repos past
that page wait.

Deliberate differences from the design doc, settled while writing this spec: the two public webhook routes declare a
new public catalog key `fleet.webhook.ingest` (every public route declares one, as `vcs.webhook.ingest`; it is not a
role permission); the GitLab secret route uses `fleet.repo.credentials.update` with redeem, as the GitLab credential
rotation route does, because it returns a credential; the GitHub App webhook URL is shown on the instance card only.

## Design

### Wire shapes

All non-webhook routes answer through `JsonResponse.Ok` like the other fleet controllers; the shapes below are the
`data` payload.

- `GET /fleet/review-settings` → `{ "trigger": "interval" | "instant", "intervalMinutes": <1..1440>,
  "githubWebhookUrl": "<url>" | null, "githubWebhookConfigured": <boolean>, "webhookBaseUrl": "<url>" | null }`.
  `githubWebhookUrl` is `<webhookBaseUrl>/fleet/webhooks/github` when the base is set, else null.
  `githubWebhookConfigured` is true when `GITHUB_APP_WEBHOOK_SECRET` is set.
- `PATCH /fleet/review-settings` body `{ "trigger"?: "interval" | "instant", "intervalMinutes"?: <integer 1..1440> }`;
  omitted = keep; any other type or range is a 400 (`ValidationAppException`). Answers the same shape as GET.
- `PATCH /fleet/repos/:id/auto-review` body gains optional `"trigger": "interval" | "instant" | null` and
  `"intervalMinutes": <integer 1..1440> | null`. Omitted = keep; explicit null = follow the instance default. Both are
  applied whether `enabled` is true or false. Invariant: a stored `autoReviewIntervalMinutes` is non-null only while the
  stored `autoReviewTrigger` is `"interval"`. So a body `trigger` of `"instant"` or null clears the stored minutes, and a
  non-null body `intervalMinutes` is a 400 (`ValidationAppException`) unless the resulting trigger (the body's, else the
  stored one) is `"interval"`.
- `FleetRepoDto` gains `autoReviewTrigger: "interval" | "instant" | null`, `autoReviewIntervalMinutes: number | null`,
  `autoReviewLastPolledAt: string | null` (ISO), and `gitlabWebhookSecretSet: boolean` (false for GitHub rows).
- `POST /fleet/repos/:id/gitlab-webhook-secret` → `{ "url": "<base>/fleet/webhooks/gitlab/<id>", "secret": "<43-char
  base64url>" }`, a new random 32-byte secret each call, replacing any earlier one. A GitHub row, a GitLab row with no
  credential row, or no webhook base URL is a 400 (`ValidationAppException`, reasons `repo_not_gitlab`,
  `gitlab_credentials_required`, `webhook_url_unset`). An unset VCS encryption key keeps today's
  `RepoCheckException` (422) from `GitLabRepoCredentials`.
- `POST /fleet/webhooks/github` and `POST /fleet/webhooks/gitlab/:repoId`: every accepted request answers HTTP 202
  (`@HttpCode(202)`) with `JsonResponse.Ok({ received: true })`, whatever was done. A body that is malformed after a
  valid signature (not an object, or missing a field the steps below read) is accepted: 202, nothing done.

### Settings and effective timing

- New singleton table `FleetReviewSetting` (`id` `"default"`, `trigger` default `"interval"`, `intervalMinutes`
  default 5, `updatedAt`), as `InstanceSecuritySetting`. A missing row reads as `interval` / 5. It is read and written
  only through `PrismaFleetReviewSettingRepository` behind `FLEET_REVIEW_SETTING_REPOSITORY`.
- `FleetRepo` gains `autoReviewTrigger String?`, `autoReviewIntervalMinutes Int?`, `autoReviewLastPolledAt DateTime?`
  and an index on `(autoReview, autoReviewLastPolledAt)`. On `FleetRepoRecord` the three fields are optional and read
  as null when absent. `FleetRepoGitlabCredential` gains `encryptedWebhookSecret String?`, written and read only by
  `GitLabRepoCredentials` with `encryptToken` / `decryptToken` and the VCS encryption key, as the tokens are.
- `effectiveReviewTiming(repo, setting)` in `apps/api/src/fleet/reviews/review-timing.ts` returns
  `{ trigger, backupIntervalMinutes }`: `trigger` = the repo's own, else the instance's;
  `backupIntervalMinutes` = the repo's `autoReviewIntervalMinutes` when the effective trigger is `interval` and the
  repo sets one, else the instance `intervalMinutes`.

### Config

In `fleet.config.ts` / `env.validation.ts`:

- `FLEET_PR_REVIEW_TICK_MS` → `prReviewTickMs`, default 60000, allowed 10000..3600000.
- `FLEET_PR_REVIEW_CLAIM_STALE_MS` → `prReviewClaimStaleMs`, default 300000, allowed 60000..86400000.
- `GITHUB_APP_WEBHOOK_SECRET` → `githubAppWebhookSecret: string | null`, at least 16 characters when set.
- `FLEET_WEBHOOK_PUBLIC_URL` → `webhookPublicUrl: string | null`: the API's public base INCLUDING its `/api` prefix
  (e.g. `https://koda.example/api`), an http(s) URL, one trailing slash stripped.
- `FLEET_PR_REVIEW_POLL_MS` keeps its existing Joi rule and is ignored; `prReviewLegacyPollMsSet` is true when it is
  set, and the poller logs one warning at module init naming `FLEET_PR_REVIEW_TICK_MS` when it is.
- `prReviewPollMs` is removed from `IFleetConfig`.
- `fleetWebhookBaseUrl(fleet, email)` in `apps/api/src/fleet/reviews/review-webhook-url.ts` returns
  `webhookPublicUrl` when set, else `` `${webPublicUrl}/api` `` when `IEmailConfig.webPublicUrl` is set, else null.

### Poller and pass

- `FleetPrReviewPoller` sets its interval to `prReviewTickMs`; it still starts only when `sweepEnabled` and
  `prReviewEnabled` are both true.
- `FleetPrReviewPass` constructor dependencies after this feature: today's seven, plus `FleetReviewSettingsService`
  (US-003), `ReviewRepoScheduler`, `ReviewDispatchLimiter` and the `REVIEW_SLEEP` token (US-004).
- `FleetPrReviewPass.run(now)` reads the setting with `FleetReviewSettingsService.get()`, then
  `FleetReposService.listDueAutoReviewRepos(now, setting, 50)`. The repository implements the due rule in SQL
  (`$queryRaw` is allowed in the repository): auto-review repos whose project is not deleted, with today's provider and
  credential filter, whose `autoReviewLastPolledAt` is null or not after `now - backupIntervalMinutes`, where
  `backupIntervalMinutes` mirrors `effectiveReviewTiming` (`COALESCE` of the repo's minutes when its effective trigger is
  `interval`, else the instance minutes); ordered by `autoReviewLastPolledAt` ascending with nulls first, then id,
  `LIMIT` 50. The full-page warning stays.
- After a repo's step (gate, list, dispatch), `FleetReposService.markAutoReviewPolled(repoId, now)` stamps
  `autoReviewLastPolledAt`, on success and on a per-repo failure, EXCEPT when the step was cut short by the dispatch
  limit (it started with `remaining` 0, or it made `remaining` attempts): that repo stays due for the next tick. A
  failed stamp is logged at warn level with the repo id and the pass continues with the next repo.
- `FleetPrReviewPass.runRepo(repoId, hint)` (hint `{ prNumber, headSha } | null`) loads the repo with
  `FleetReposService.findAutoReviewRepo(id)` (a full `FleetRepoRecord` or null), returns without work when it is null
  or `autoReview` is false, and otherwise runs the same step inside the same `system.pr-review.dispatch` writer scope
  on behalf of the enabler, then stamps as above. When `hint` is set and the first PR list has no PR with that number
  and head SHA, it awaits the injected `REVIEW_SLEEP(10000)` (default a `setTimeout` promise) and lists once more, then
  dispatches from the second list.
- `ReviewDispatchLimiter` (`review-dispatch-limiter.ts`): `remaining(now)` = `prReviewMaxDispatch` minus attempts
  recorded at a time later than `now - 60000`; `record(now)` adds one attempt. Entries at or before `now - 60000` are
  pruned on every call, so it holds at most `prReviewMaxDispatch` entries. The poller and `runRepo` both take
  `remaining` from it and record every dispatch attempt (the existing `onAttempt` hook). It replaces the per-pass cap.
- `ReviewRepoScheduler` (`review-repo-scheduler.ts`), in-process: `tryRun(repoId, fn)` runs `fn` unless that repo is
  running (returns false then); `request(repoId, hint)` runs `runRepo(repoId, hint)` in the background now, or, when the
  repo is running, marks it dirty and runs `runRepo(repoId, latestHint)` once after the current run ends. A repo's entry
  is deleted when its last run ends, so the map holds only running repos. The scheduler holds no reference to the pass
  (that would be a constructor cycle): `FleetPrReviewPass.onModuleInit` calls
  `scheduler.bind((repoId, hint) => this.runRepo(repoId, hint))`, and `request` runs the bound runner. A failed background run is logged at warn
  level with the repo id and error name and never rejects to the caller.
- `ReviewHeadDispatcher.dispatchRepo` options: `pollMs` is renamed `claimStaleMs` and receives `prReviewClaimStaleMs`;
  `FleetReviewClaimService` reads `prReviewClaimStaleMs` for its busy check, stale cut-off and
  `findReviewJobIdBetween` window.
- Removal of `prReviewPollMs`, the `pollMs` option, `listAutoReviewRepos` and `findAutoReviewPage` is verified by
  `bunx turbo type-check` and lint, not by an AC. US-003 mixes this rename with additions; accepted, the rename is
  mechanical.

### Webhooks

Both controllers live in `FleetReviewsModule`, are `@Public()` with `RequiresGuard` and
`@Requires('fleet.webhook.ingest')` (new catalog key, access `public`, added beside `vcs.webhook.ingest` in
`PUBLIC_KEYS` and the scope map), run their work inside `runAsSystem('pr-review', …)`, and use
`signedBytesOf(request)`. Neither uses `WebhookReplayGuard`. Secrets are compared with
`safeEqualSecret(expected, received)` in `apps/api/src/fleet/reviews/review-webhook-signature.ts`: false for different
lengths, else `crypto.timingSafeEqual`; `verifyHubSignature(bytes, header, secret)` there checks `sha256=<hex HMAC>`.
Secrets are never logged.

`POST /fleet/webhooks/github` (`FleetGithubReviewWebhookController`):

1. No `githubAppWebhookSecret` → 404.
2. `X-Hub-Signature-256` failing `verifyHubSignature` over the signed bytes → 401.
3. Missing `X-GitHub-Event` header → 400.
4. `prReviewEnabled` or `sweepEnabled` false → 202, nothing done.
5. Event not `pull_request`, or `action` not one of `opened`, `reopened`, `synchronize`, `ready_for_review` → 202.
6. Repo lookup `FleetReposService.findGithubRepoByFullName(full_name)`: provider `github`, host `https://github.com`,
   owner/name from `repository.full_name` compared case-insensitively; no row, `autoReview` false,
   `githubInstallationId` not equal to `installation.id`, or an effective trigger of `interval` → 202, nothing done.
7. Otherwise `ReviewRepoScheduler.request(repo.id, { prNumber: pull_request.number, headSha: pull_request.head.sha })`
   (not awaited) → 202.

`POST /fleet/webhooks/gitlab/:repoId` (`FleetGitlabReviewWebhookController`):

1. Unknown repo id, a non-GitLab row, no stored webhook secret, a secret that fails to decrypt, or `X-Gitlab-Token`
   failing `safeEqualSecret` against the stored secret → 401, the same answer for each.
2. `prReviewEnabled` or `sweepEnabled` false → 202.
3. Body `object_kind` other than `merge_request` → 202 (the body decides; the `X-Gitlab-Event` header is not read).
4. `object_attributes.action` `open` or `reopen`; or `update` with `object_attributes.oldrev` present; or `update` with
   `changes.draft` `{ previous: true, current: false }` → step 5. Any other action → 202.
5. `autoReview` false or an effective trigger of `interval` → 202; otherwise
   `ReviewRepoScheduler.request(repoId, { prNumber: object_attributes.iid, headSha: object_attributes.last_commit.id })`
   → 202.

### Settings routes, module placement and permissions

- `FleetReviewSettingsService` (`get()`, `update(principal, dto)`), `PrismaFleetReviewSettingRepository` and
  `FleetReviewSettingsController` live in `FleetReposModule` (`apps/api/src/fleet/repos/`), which already imports
  `ApprovalEngineModule` and owns `FleetRepoRouteCommands`; `FleetReposModule` exports the service, so
  `FleetReviewsModule` (which imports `FleetReposModule`) reads it without a cycle.
- `GET /fleet/review-settings`: `fleet.repo.read`, global. `PATCH /fleet/review-settings`:
  `fleet.repo.review.configure`, `@ApprovalGated()`, with a route command variant `reviewSettings` in
  `FLEET_REPO_ROUTE_VARIANTS`; the write and an audit entry (key `fleet.repo.review.configure`, resource type
  `fleet-review-setting`, resource id `default`) share one `txManager` transaction.
- `POST /fleet/repos/:id/gitlab-webhook-secret`: `fleet.repo.credentials.update`, `@ApprovalGated({ redeem: true })`
  with variant `gitlabWebhookSecret`, audited with key `fleet.repo.credentials.update` and summary
  `webhook secret regenerated`; the secret is never written to the audit entry or a log. The route command declares
  `redeem: {}` with no `redact` and no `toResult`, so the approval request stores no result and the secret exists only
  in the redeeming response. A pending approval is redeemed the way the GitLab credential rotation is.
- New API error strings go in `apps/api/src/i18n/{en,zh}/fleet.json`.

### Web

- Fleet > Repos (`pages/admin/fleet/repos.vue`) loads `GET /fleet/review-settings` once and passes it to
  `ReviewTimingCard` and to each `RepoAutoReview` as the `reviewSettings` prop.
- `ReviewTimingCard`: radio "Every [X] minutes" / "Instant", the minutes input (1..1440), Save. Under "Instant":
  "Repos still check every X minutes as a backup." The card shows the GitHub webhook URL when `githubWebhookUrl` is set
  with the note "Content type: application/json; events: Pull requests", "Set GITHUB_APP_WEBHOOK_SECRET to receive
  GitHub events" when `githubWebhookConfigured` is false, and "Instant needs a public webhook URL
  (FLEET_WEBHOOK_PUBLIC_URL, including /api)" when `webhookBaseUrl` is null. Save is hidden without
  `fleet.repo.review.configure`; an approval request answer shows the existing pending notice.
- Repo auto-review dialog (`RepoAutoReview.vue`): a "Timing" select "Follow default (<instance default>)" / "Every [X]
  minutes" / "Instant". An untouched select sends neither `trigger` nor `intervalMinutes` (today's body); a changed
  select sends both. "Effective trigger" in the dialog means the repo's SAVED `autoReviewTrigger` resolved against
  `reviewSettings`, not the unsaved select. For a GitLab repo with effective trigger `instant`: the URL
  `<webhookBaseUrl>/fleet/webhooks/gitlab/<id>` and a "Create secret" (or "Regenerate secret" when
  `gitlabWebhookSecretSet`) button, shown only with `fleet.repo.credentials.update`, which shows the returned secret once with a copy button and the note "Paste into
  GitLab > Settings > Webhooks > Secret token; select Merge request events." An approval request answer shows the
  pending notice, as `RepoGitlabCredentialsDialog` does.
- Strings in `apps/web/i18n/locales/{en,zh}.json` under `fleet.repos.reviewTiming.*` and
  `fleet.repos.autoReview.timing.*`.

### Integration

Read-only symbols (verified 2026-12-04, main `8dd8c57c8`):

- `signedBytesOf(request)` and `InboundWebhookRequest` in `apps/api/src/webhook-security/inbound-webhook-request.ts`;
  raw bytes are captured for `application/json` bodies only.
- `VcsWebhookController.handleWebhook` is the public-route precedent (`@Public()`, `RequiresGuard`,
  `@Requires('vcs.webhook.ingest')`, `runAsSystem`); `VcsWebhookService.verifySignature` is the HMAC precedent.
- `SYSTEM_ACTOR_IDS` (`action-context.ts`) already holds `pr-review`.
- `EnablerGate.check(repo)`; `GitHubAppClient.mintInstallationToken` / `listOpenPullRequests`;
  `GitLabRepoCredentials.call(repo, 'read', fn)`; `GitLabAccessChecker.listOpenMergeRequests`; `OpenPullRequest`
  (`number`, `headSha`, `draft`, `headRepoFullName`, `updatedAt`); `skips(repo, pr)` drops drafts.
- `encryptToken` / `decryptToken` (`apps/api/src/common/utils/encryption.util.ts`); `IEmailConfig.webPublicUrl`
  (`EMAIL_CFG`).
- `InstanceSecurityService` / `PrismaTwoFactorRepository` is the singleton-setting precedent.
- `RepoGitlabCredentialsDialog.vue` is the web pending-approval precedent for a redeemable route.

Changed symbols. The baseline only locates the code; implement the target.

- `IFleetConfig` (`apps/api/src/config/fleet.config.ts`). Baseline: `prReviewPollMs`. Target: `prReviewTickMs`,
  `prReviewClaimStaleMs`, `prReviewLegacyPollMsSet`, `githubAppWebhookSecret`, `webhookPublicUrl`; no
  `prReviewPollMs`.
- `FleetPrReviewPass` (`fleet-pr-review.pass.ts`). Baseline: `run(now)` over `listAutoReviewRepos(50)` with a per-pass
  cap and seven constructor dependencies. Target: `run(now)` over the due list through the scheduler and limiter, plus
  `runRepo(repoId, hint)`, with the added dependencies listed above.
- `FleetReposService.listAutoReviewRepos(limit)` / `IFleetRepoRepository.findAutoReviewPage(limit)`. Target:
  `listDueAutoReviewRepos(now, setting, limit)` / `findDueAutoReviewPage(now, setting, limit)`, plus
  `markAutoReviewPolled(id, at)`, `findAutoReviewRepo(id)` and `findGithubRepoByFullName(fullName)`.
- `ReviewHeadDispatcher.dispatchRepo(repo, prs, opts)`. Target: `opts.claimStaleMs` replaces `opts.pollMs`.
- `FleetReviewClaimService` config. Target: `Pick<IFleetConfig, 'prReviewClaimStaleMs'>`.
- `UpdateAutoReviewDto` and `FleetReposService.configureAutoReview`. Target: optional `trigger` and `intervalMinutes`.
- `FleetRepoDto` / `FleetRepoRecord`. Target: the four new read fields.
- `FLEET_REPO_ROUTE_VARIANTS`. Target: adds `reviewSettings` (US-002) and `gitlabWebhookSecret` (US-006).
- `RepoAutoReview.vue` props. Target: `{ repo, reviewSettings }`.

### Failure Handling

| Case | Behaviour |
|---|---|
| GitHub secret unset | GitHub route 404 |
| Bad GitHub signature, including a body changed after signing | 401 |
| Missing `X-GitHub-Event` | 400 |
| GitLab token wrong, repo unknown, not GitLab, no secret, or decrypt failure | 401, same answer |
| Event for an unknown, disabled or `interval` repo | 202, nothing done |
| Malformed body after a valid signature | 202, nothing done |
| Kill switch off | 202, nothing done |
| Event head not in the PR list | one re-list after 10 s, then the poller backup |
| Background `runRepo` throws | warn log with repo id and error name; caller unaffected |
| Repo step fails (gate, list, dispatch) | warn as today; `autoReviewLastPolledAt` still stamped |
| Step cut short by the dispatch limit | not stamped; the repo stays due |
| Stamp write fails | warn log with repo id; the pass continues |
| Secret route on a GitHub row / no credential row / no base URL | 400 |
| Legacy `FLEET_PR_REVIEW_POLL_MS` set | one warning at poller init; value ignored |

## Out of Scope

- A PR or issue comment command to call the bot (G6, D5 option b).
- Registering the GitLab webhook automatically; the admin pastes the URL and secret.
- Rejecting replayed webhook deliveries; a replay only runs an idempotent per-repo pass under the shared dispatch limit.
- A public ingress or tunnel for koda-test; the webhook live check waits until koda is reachable.
- Reviewing on events other than PR opened, reopened, new commits and ready for review.
- Running the review pass in more than one API process; the scheduler and limiter are in-process.
- Turning auto-review on by default or changing who may enable it.
- A CLI command or a regenerated CLI client (`apps/cli/src/generated/`); only `openapi.json` is regenerated, as in earlier fleet features. The CLI does not call these routes.
- Showing webhook delivery history in the UI.
- Redeeming an approved secret request from the auto-review dialog; it is redeemed where the GitLab credential rotation is.
- US-004 only: debouncing a burst of events beyond the per-repo single-flight with one follow-up run and the head-SHA claim.
- US-005 only: GitHub events from a second App sharing the secret are rejected only by the `installation.id` check.
- US-005 only: asserting that secrets never appear in log output; the code never passes a secret to a logger.
- US-006 only: asserting that secrets never appear in log output; the code never passes a secret to a logger.

## Stories

This is one capability (configurable auto-review timing with instant webhooks) across eight stories, split by package
and the size gate; it ships as one PR.

### US-001: Settings schema, config and effective timing

No dependencies. Workdir: `apps/api`.

Adds `FleetReviewSetting`, the `FleetRepo` timing columns and index, `FleetRepoGitlabCredential.encryptedWebhookSecret`
with a migration; the new config keys and the legacy-key flag; `effectiveReviewTiming`; `fleetWebhookBaseUrl`.

### US-002: Instance default routes and per-repo timing

Depends on US-001. Workdir: `apps/api`.

`PrismaFleetReviewSettingRepository`, `FleetReviewSettingsService`, `GET` / `PATCH /fleet/review-settings` (route
command variant `reviewSettings`), the `trigger` / `intervalMinutes` fields on the auto-review DTO and service with the
minutes invariant, and the four new `FleetRepoDto` fields.

### US-003: Due-repo poller and stale-claim window

Depends on US-001, US-002. Workdir: `apps/api`.

The 60 s tick, `listDueAutoReviewRepos` (SQL due rule), `markAutoReviewPolled` with the limit exception, the
legacy-key warning, and `claimStaleMs` in the dispatcher and claim service.

### US-004: Per-repo scheduler, shared limiter and runRepo

Depends on US-003. Workdir: `apps/api`.

`ReviewRepoScheduler`, `ReviewDispatchLimiter`, `REVIEW_SLEEP`, `findAutoReviewRepo`, `FleetPrReviewPass.runRepo` with
the one re-list, and the poller using both.

### US-005: GitHub webhook route

Depends on US-002, US-004. Workdir: `apps/api`.

The `fleet.webhook.ingest` catalog key, `review-webhook-signature.ts`, `findGithubRepoByFullName` and
`POST /fleet/webhooks/github`.

### US-006: GitLab webhook route and secret

Depends on US-005. Workdir: `apps/api`.

`POST /fleet/webhooks/gitlab/:repoId`, the secret store in `GitLabRepoCredentials`, and
`POST /fleet/repos/:id/gitlab-webhook-secret` (route command variant `gitlabWebhookSecret`).

### US-007: Web instance review timing card

Depends on US-002. Workdir: `apps/web`.

The "Review timing" card on Fleet > Repos and the `useFleetRepos` calls for the settings routes.

### US-008: Web repo timing and GitLab secret

Depends on US-006, US-007. Workdir: `apps/web`.

The timing select in the auto-review dialog, the `reviewSettings` prop, and the GitLab webhook URL plus
create/regenerate secret.

### Context Files

**US-001**
- `apps/api/prisma/schema.prisma` — `FleetRepo`, `FleetRepoGitlabCredential`, `InstanceSecuritySetting`.
- `apps/api/src/config/fleet.config.ts` — `IFleetConfig` and the env reader.
- `apps/api/src/config/env.validation.ts` — the Joi keys beside `FLEET_PR_REVIEW_*` and `GITHUB_APP_*`.
- `apps/api/src/config/email.config.ts` — `IEmailConfig.webPublicUrl`.

**US-002**
- `apps/api/src/fleet/repos/fleet-repos.controller.ts` — the auto-review route and its decorators.
- `apps/api/src/fleet/repos/fleet-repos.service.ts` — `configureAutoReview`.
- `apps/api/src/fleet/repos/fleet-repo-route.commands.ts` — `FLEET_REPO_ROUTE_VARIANTS` and the auto-review command.
- `apps/api/src/auth/two-factor/instance-security.service.ts` — the singleton settings read precedent.
- `apps/api/src/auth/two-factor/prisma-two-factor.repository.ts` — the singleton upsert precedent.

**US-003**
- `apps/api/src/fleet/reviews/fleet-pr-review.poller.ts` — the timer.
- `apps/api/src/fleet/reviews/fleet-pr-review.pass.ts` — `run`, `pollRepo`.
- `apps/api/src/fleet/repos/prisma-fleet-repo.repository.ts` — `findAutoReviewPage` and its filters.
- `apps/api/src/fleet/reviews/review-head-dispatcher.ts` — `dispatchRepo`, `reopenStaleClaim`.
- `apps/api/src/fleet/reviews/fleet-review-claim.service.ts` — `claimHead`.

**US-004**
- `apps/api/src/fleet/reviews/fleet-pr-review.pass.ts` — `pollRepo`, `githubList`, the writer scope.
- `apps/api/src/fleet/reviews/fleet-pr-review.poller.ts` — the single-flight poll.
- `apps/api/src/fleet/reviews/fleet-reviews.module.ts` — providers and imports.
- `apps/api/src/fleet/reviews/review-head-dispatcher.ts` — `onAttempt`, `remaining`.

**US-005**
- `apps/api/src/vcs/vcs-webhook.controller.ts` — public webhook route precedent.
- `apps/api/src/vcs/vcs-webhook.service.ts` — `verifySignature`.
- `apps/api/src/webhook-security/inbound-webhook-request.ts` — `signedBytesOf`.
- `apps/api/src/permissions/catalog.ts` — `vcs.webhook.ingest` entries.

**US-006**
- `apps/api/src/fleet/git-broker/gitlab-repo-credentials.ts` — the only reader and writer of the credential table.
- `apps/api/src/fleet/git-broker/prisma-gitlab-credential.repository.ts` — credential rows.
- `apps/api/src/fleet/repos/fleet-repos.controller.ts` — the GitLab credential rotation route (`redeem: true`).
- `apps/api/src/common/utils/encryption.util.ts` — `encryptToken` / `decryptToken`.
- `apps/api/src/fleet/reviews/fleet-github-review-webhook.controller.ts` — created by US-005; the GitHub route the GitLab controller mirrors.

**US-007**
- `apps/web/pages/admin/fleet/repos.vue` — the repos page.
- `apps/web/composables/useFleetRepos.ts` — `setAutoReview` pending/saved pattern.
- `apps/web/lib/fleet-types.ts` — `FleetRepo`.

**US-008**
- `apps/web/components/fleet/RepoAutoReview.vue` — the dialog.
- `apps/web/components/fleet/RepoGitlabCredentialsDialog.vue` — the pending-approval precedent.
- `apps/web/composables/useFleetRepos.ts` — the settings calls added by US-007.
- `apps/web/lib/fleet-types.ts` — `FleetRepo` and `FleetReviewSettings`.

### Creates

**US-001**
- `apps/api/src/fleet/reviews/review-timing.ts` — `effectiveReviewTiming`, `ReviewTrigger`, `FleetReviewSettingValue`.
- `apps/api/src/fleet/reviews/review-webhook-url.ts` — `fleetWebhookBaseUrl`.
- `apps/api/prisma/migrations/20261228090000_auto_review_trigger/migration.sql` — the table, columns and index.

**US-002**
- `apps/api/src/fleet/repos/domain/fleet-review-setting.domain.ts` — `IFleetReviewSettingRepository`, `FLEET_REVIEW_SETTING_REPOSITORY`.
- `apps/api/src/fleet/repos/prisma-fleet-review-setting.repository.ts` — `PrismaFleetReviewSettingRepository`.
- `apps/api/src/fleet/repos/fleet-review-settings.service.ts` — `FleetReviewSettingsService`.
- `apps/api/src/fleet/repos/fleet-review-settings.controller.ts` — the two settings routes.
- `apps/api/src/fleet/repos/dto/review-settings.dto.ts` — request and response DTOs.

**US-004**
- `apps/api/src/fleet/reviews/review-repo-scheduler.ts` — `ReviewRepoScheduler`.
- `apps/api/src/fleet/reviews/review-dispatch-limiter.ts` — `ReviewDispatchLimiter`, `REVIEW_SLEEP`.

**US-005**
- `apps/api/src/fleet/reviews/review-webhook-signature.ts` — `safeEqualSecret`, `verifyHubSignature`.
- `apps/api/src/fleet/reviews/fleet-github-review-webhook.controller.ts` — `FleetGithubReviewWebhookController`.

**US-006**
- `apps/api/src/fleet/reviews/fleet-gitlab-review-webhook.controller.ts` — `FleetGitlabReviewWebhookController`.

**US-007**
- `apps/web/components/fleet/ReviewTimingCard.vue` — the instance default card.

### Modifies

**US-001**
- `apps/api/prisma/schema.prisma` — adds FleetReviewSetting, the three FleetRepo auto-review timing columns with the (autoReview, autoReviewLastPolledAt) index, and FleetRepoGitlabCredential.encryptedWebhookSecret.
- `apps/api/src/config/fleet.config.ts` — replaces prReviewPollMs with prReviewTickMs, prReviewClaimStaleMs and prReviewLegacyPollMsSet, and adds githubAppWebhookSecret and webhookPublicUrl.
- `apps/api/src/config/env.validation.ts` — adds the Joi rules for FLEET_PR_REVIEW_TICK_MS, FLEET_PR_REVIEW_CLAIM_STALE_MS, GITHUB_APP_WEBHOOK_SECRET and FLEET_WEBHOOK_PUBLIC_URL; the FLEET_PR_REVIEW_POLL_MS rule stays as it is.
- `apps/api/src/config/env.validation.spec.ts` — gains cases for the new FLEET_PR_REVIEW_TICK_MS, FLEET_PR_REVIEW_CLAIM_STALE_MS, GITHUB_APP_WEBHOOK_SECRET and FLEET_WEBHOOK_PUBLIC_URL rules; the FLEET_PR_REVIEW_POLL_MS cases stay.
- `apps/api/src/config/fleet.config.spec.ts` — assertions on prReviewPollMs move to prReviewTickMs (default 60000) and prReviewClaimStaleMs (default 300000).
- `apps/api/src/common/test-helpers/fleet-config.ts` — the test config default replaces prReviewPollMs with prReviewTickMs, prReviewClaimStaleMs, prReviewLegacyPollMsSet false, githubAppWebhookSecret null and webhookPublicUrl null.

**US-002**
- `apps/api/src/fleet/repos/dto/update-auto-review.dto.ts` — adds optional trigger and intervalMinutes, where explicit null is allowed and means follow the instance default.
- `apps/api/src/fleet/repos/fleet-repos.service.ts` — configureAutoReview validates and writes trigger and intervalMinutes under the minutes invariant.
- `apps/api/src/fleet/repos/dto/fleet-repo.dto.ts` — adds autoReviewTrigger, autoReviewIntervalMinutes, autoReviewLastPolledAt and gitlabWebhookSecretSet.
- `apps/api/src/fleet/repos/domain/fleet-repo.domain.ts` — the record and patch types carry the optional timing fields, and GitLabCredentialView gains webhookSecretSet: boolean.
- `apps/api/src/fleet/repos/prisma-fleet-repo.repository.ts` — maps the new columns, and derives webhookSecretSet from encryptedWebhookSecret !== null without carrying the ciphertext into the view.
- `apps/api/src/fleet/repos/fleet-repos.module.ts` — registers and exports FleetReviewSettingsService, registers the setting repository and FleetReviewSettingsController.
- `apps/api/src/fleet/repos/fleet-repo-route.commands.ts` — adds the reviewSettings variant and its approval-gated route command.
- `apps/api/src/fleet/repos/fleet-repo-route.commands.spec.ts` — its variant count assertion goes from 9 to 10 and its cases table gains reviewSettings.
- `apps/api/src/fleet/fleet-openapi.contract.spec.ts` — the UpdateAutoReviewDto property list gains intervalMinutes and trigger.
- `apps/api/src/i18n/en/fleet.json` — adds the review-settings and timing validation messages.
- `apps/api/src/i18n/zh/fleet.json` — adds the review-settings and timing validation messages.
- `openapi.json` — regenerated for the settings routes and the DTO fields.

**US-003**
- `apps/api/src/fleet/reviews/fleet-pr-review.poller.ts` — interval from prReviewTickMs and the one legacy-key warning.
- `apps/api/src/fleet/reviews/fleet-pr-review.poller.spec.ts` — its PollerConfig Pick and stub replace prReviewPollMs with prReviewTickMs and prReviewLegacyPollMsSet, and its interval assertion moves to prReviewTickMs.
- `apps/api/src/fleet/reviews/fleet-pr-review.pass.ts` — reads the setting and the due list, and stamps autoReviewLastPolledAt per repo.
- `apps/api/src/fleet/reviews/fleet-pr-review.pass.spec.ts` — its listAutoReviewRepos stubs become listDueAutoReviewRepos, the constructor gains the FleetReviewSettingsService stub, and the config stub drops prReviewPollMs.
- `apps/api/src/fleet/reviews/fleet-pr-review.pass.gitlab.spec.ts` — its listAutoReviewRepos stub becomes listDueAutoReviewRepos and the constructor gains the FleetReviewSettingsService stub.
- `apps/api/src/fleet/repos/fleet-repos.service.ts` — listAutoReviewRepos becomes listDueAutoReviewRepos and markAutoReviewPolled is added.
- `apps/api/src/fleet/repos/fleet-repos.service.spec.ts` — its listAutoReviewRepos case becomes listDueAutoReviewRepos.
- `apps/api/src/fleet/repos/prisma-fleet-repo.repository.ts` — findAutoReviewPage becomes findDueAutoReviewPage (SQL due rule) and markAutoReviewPolled is added.
- `apps/api/src/fleet/repos/domain/fleet-repo.domain.ts` — the repository interface renames findAutoReviewPage and adds markAutoReviewPolled.
- `apps/api/src/fleet/reviews/review-head-dispatcher.ts` — opts.pollMs renamed claimStaleMs.
- `apps/api/src/fleet/reviews/review-head-dispatcher.spec.ts` — its pollMs option becomes claimStaleMs with the same values.
- `apps/api/src/fleet/reviews/review-head-dispatcher.outcomes.spec.ts` — its pollMs option becomes claimStaleMs with the same values.
- `apps/api/src/fleet/reviews/fleet-review-claim.service.ts` — reads prReviewClaimStaleMs.
- `apps/api/src/fleet/reviews/fleet-review-claim.service.spec.ts` — its config stub uses prReviewClaimStaleMs with the same values.
- `apps/api/test/integration/fleet/fleet-repo-auto-review.integration.spec.ts` — its repo-page assertions move to the due-ordered listing.

**US-004**
- `apps/api/src/fleet/reviews/fleet-pr-review.pass.ts` — adds runRepo and binds it to the scheduler at onModuleInit, runs each repo through ReviewRepoScheduler.tryRun and takes remaining from ReviewDispatchLimiter.
- `apps/api/src/fleet/reviews/fleet-pr-review.pass.spec.ts` — the constructor gains the scheduler, limiter and sleep stubs, and the per-pass prReviewMaxDispatch cap assertions move to the shared limiter.
- `apps/api/src/fleet/reviews/fleet-pr-review.pass.gitlab.spec.ts` — the constructor gains the scheduler, limiter and sleep stubs.
- `apps/api/src/fleet/reviews/fleet-reviews.module.ts` — registers ReviewRepoScheduler, ReviewDispatchLimiter and REVIEW_SLEEP.
- `apps/api/src/fleet/reviews/fleet-reviews.module.spec.ts` — the compiled module now resolves ReviewRepoScheduler and ReviewDispatchLimiter.
- `apps/api/src/fleet/repos/fleet-repos.service.ts` — adds findAutoReviewRepo.
- `apps/api/src/fleet/repos/prisma-fleet-repo.repository.ts` — adds the by-id full record read for findAutoReviewRepo.
- `apps/api/src/fleet/repos/domain/fleet-repo.domain.ts` — the repository interface gains the by-id full record read.

**US-005**
- `apps/api/src/permissions/catalog.ts` — adds fleet.webhook.ingest to PUBLIC_KEYS and the scope map with access public.
- `apps/api/src/permissions/catalog.spec.ts` — its closed-world key map gains 'fleet.webhook.ingest': ['public'] and the public-key loop includes it.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — regenerated: each role lists fleet.webhook.ingest as vcs.webhook.ingest is listed.
- `apps/api/src/fleet/reviews/fleet-reviews.module.ts` — registers FleetGithubReviewWebhookController.
- `apps/api/src/fleet/reviews/fleet-reviews.module.spec.ts` — the compiled module now includes FleetGithubReviewWebhookController.
- `apps/api/src/fleet/repos/fleet-repos.service.ts` — adds findGithubRepoByFullName.
- `apps/api/src/fleet/repos/prisma-fleet-repo.repository.ts` — adds the case-insensitive GitHub owner/name read.
- `apps/api/src/fleet/repos/domain/fleet-repo.domain.ts` — the repository interface gains the GitHub owner/name read.
- `openapi.json` — regenerated for the webhook route.

**US-006**
- `apps/api/src/fleet/reviews/fleet-reviews.module.ts` — registers FleetGitlabReviewWebhookController.
- `apps/api/src/fleet/reviews/fleet-reviews.module.spec.ts` — the compiled module now includes FleetGitlabReviewWebhookController.
- `apps/api/src/fleet/git-broker/gitlab-repo-credentials.ts` — adds regenerateWebhookSecret and readWebhookSecret.
- `apps/api/src/fleet/git-broker/prisma-gitlab-credential.repository.ts` — reads and writes encryptedWebhookSecret.
- `apps/api/src/fleet/repos/fleet-repos.controller.ts` — adds POST /fleet/repos/:id/gitlab-webhook-secret.
- `apps/api/src/fleet/repos/fleet-repos.service.ts` — adds regenerateGitlabWebhookSecret with its audit entry.
- `apps/api/src/fleet/repos/fleet-repo-route.commands.ts` — adds the gitlabWebhookSecret variant and its redeemable route command.
- `apps/api/src/fleet/repos/fleet-repo-route.commands.spec.ts` — its variant count assertion goes from 10 to 11 and its cases table gains gitlabWebhookSecret.
- `apps/api/src/i18n/en/fleet.json` — adds the webhook secret route messages.
- `apps/api/src/i18n/zh/fleet.json` — adds the webhook secret route messages.
- `openapi.json` — regenerated for the two routes.

**US-007**
- `apps/web/pages/admin/fleet/repos.vue` — loads the review settings, renders ReviewTimingCard above the table and passes reviewSettings to RepoAutoReview.
- `apps/web/composables/useFleetRepos.ts` — adds getReviewSettings and setReviewSettings.
- `apps/web/lib/fleet-types.ts` — adds FleetReviewSettings and the four FleetRepo fields.
- `apps/web/tests/pages/admin-fleet-repos.spec.ts` — its $api get stubs also serve GET /fleet/review-settings.
- `apps/web/i18n/locales/en.json` — adds fleet.repos.reviewTiming strings.
- `apps/web/i18n/locales/zh.json` — adds fleet.repos.reviewTiming strings.

**US-008**
- `apps/web/components/fleet/RepoAutoReview.vue` — adds the reviewSettings prop, the timing select and the GitLab webhook block.
- `apps/web/composables/useFleetRepos.ts` — adds createGitlabWebhookSecret, and AutoReviewBody gains optional trigger and intervalMinutes.
- `apps/web/i18n/locales/en.json` — adds fleet.repos.autoReview.timing strings.
- `apps/web/i18n/locales/zh.json` — adds fleet.repos.autoReview.timing strings.
- `apps/web/tests/components/repo-auto-review.spec.ts` — mounts with the reviewSettings prop; its exact saved-body assertions stay valid because an untouched timing select sends no timing fields.

### Seams

- US-002 → US-003: `FleetReviewSettingsService.get()` feeds the due list (US-003 AC-6).
- US-003 → US-004: `markAutoReviewPolled` is stamped by `runRepo` too (US-004 AC-10).
- US-004 → US-005: `ReviewRepoScheduler.request` from the GitHub route (US-005 AC-8).
- US-004 → US-006: `ReviewRepoScheduler.request` from the GitLab route (US-006 AC-5).
- US-001 → US-005, US-006: `effectiveReviewTiming` decides the instant check (US-005 AC-7, US-006 AC-9).
- US-002 → US-007: `GET` / `PATCH /fleet/review-settings` wire shape (US-007 AC-1, AC-4).
- US-006 → US-008: `POST /fleet/repos/:id/gitlab-webhook-secret` (US-008 AC-6).

## Acceptance Criteria

### US-001

1. [unit] `effectiveReviewTiming` for a repo with `autoReviewTrigger` null and `autoReviewIntervalMinutes` null, and a setting `{ trigger: "interval", intervalMinutes: 5 }`, returns `{ trigger: "interval", backupIntervalMinutes: 5 }`.
2. [unit] `effectiveReviewTiming` for a repo with `autoReviewTrigger` `"interval"` and `autoReviewIntervalMinutes` 30 returns `backupIntervalMinutes` 30.
3. [unit] `effectiveReviewTiming` for a repo with `autoReviewTrigger` `"instant"` and a setting with `intervalMinutes` 7 returns `{ trigger: "instant", backupIntervalMinutes: 7 }`.
4. [unit] `effectiveReviewTiming` for a repo with `autoReviewTrigger` null and a setting `{ trigger: "instant", intervalMinutes: 5 }` returns `trigger` `"instant"`.
5. [unit] Loading the fleet config with no review env set yields `prReviewTickMs` 60000.
6. [unit] Loading the fleet config with no review env set yields `prReviewClaimStaleMs` 300000.
7. [unit] Loading the fleet config with `FLEET_PR_REVIEW_POLL_MS=300000` yields `prReviewLegacyPollMsSet` true.
8. [unit] Env validation rejects `GITHUB_APP_WEBHOOK_SECRET` shorter than 16 characters.
9. [unit] Env validation rejects `FLEET_PR_REVIEW_TICK_MS=5000`.
10. [unit] Loading the fleet config with `FLEET_WEBHOOK_PUBLIC_URL=https://koda.example/api/` yields `webhookPublicUrl` `https://koda.example/api`.
11. [unit] `fleetWebhookBaseUrl` with `webhookPublicUrl` `https://hooks.example/api` and `webPublicUrl` `https://koda.example` returns `https://hooks.example/api`.
12. [unit] `fleetWebhookBaseUrl` with `webhookPublicUrl` null and `webPublicUrl` `https://koda.example` returns `https://koda.example/api`.
13. [unit] `fleetWebhookBaseUrl` with both null returns null.
14. [integration] After the migration, a `FleetRepo` created without timing fields reads `autoReviewTrigger` null.

### US-002

1. [integration] `GET /fleet/review-settings` with no `FleetReviewSetting` row answers `trigger` `"interval"`.
2. [integration] `GET /fleet/review-settings` with `webhookPublicUrl` `https://hooks.example/api` answers `githubWebhookUrl` `https://hooks.example/api/fleet/webhooks/github`.
3. [integration] An approved `PATCH /fleet/review-settings` with `{ "trigger": "instant" }` stores `trigger` `"instant"`.
4. [integration] `PATCH /fleet/review-settings` with `{ "intervalMinutes": 0 }` answers 400.
5. [integration] `PATCH /fleet/review-settings` by a caller without `fleet.repo.review.configure` answers 403.
6. [integration] An applied `PATCH /fleet/review-settings` records an audit entry with resource type `fleet-review-setting`.
7. [integration] `PATCH /fleet/repos/:id/auto-review` with `{ "enabled": true, "trigger": "interval", "intervalMinutes": 30 }` stores `autoReviewIntervalMinutes` 30.
8. [integration] `PATCH /fleet/repos/:id/auto-review` with `{ "enabled": true, "trigger": "instant", "intervalMinutes": 30 }` answers 400.
9. [integration] `PATCH /fleet/repos/:id/auto-review` with `{ "enabled": true, "trigger": "instant" }` on a repo storing `interval` / 30 stores `autoReviewIntervalMinutes` null.
10. [integration] `PATCH /fleet/repos/:id/auto-review` with `{ "enabled": true }` on a repo storing `autoReviewTrigger` `"instant"` keeps `"instant"`.
11. [integration] `PATCH /fleet/repos/:id/auto-review` with `{ "enabled": false }` keeps the stored `autoReviewTrigger`.
12. [integration] `GET /fleet/repos` answers `gitlabWebhookSecretSet` false for a GitHub repo.

### US-003

1. [unit] `FleetPrReviewPoller.onModuleInit` with `prReviewTickMs` 60000 schedules the poll every 60000 ms.
2. [integration] `listDueAutoReviewRepos(now, { trigger: "interval", intervalMinutes: 5 }, 50)` over one repo polled 6 minutes before `now` and one polled 2 minutes before `now` returns exactly the first.
3. [integration] `listDueAutoReviewRepos` returns a repo with `autoReviewIntervalMinutes` 1 polled 2 minutes ago when 60 repos with `autoReviewIntervalMinutes` 1440 were polled earlier than it, with limit 50.
4. [integration] `listDueAutoReviewRepos` returns a repo with `autoReviewLastPolledAt` null before a due repo polled 10 minutes ago.
5. [integration] `listDueAutoReviewRepos` omits a repo whose project is deleted.
6. [unit] `FleetPrReviewPass.run(now)` passes the value returned by `FleetReviewSettingsService.get()` to `listDueAutoReviewRepos`.
7. [unit] `FleetPrReviewPass.run(now)` calls `markAutoReviewPolled(repoId, now)` for a repo whose PR listing throws.
8. [unit] `FleetPrReviewPass.run(now)` does not call `markAutoReviewPolled` for a repo whose dispatch made as many attempts as its `remaining`.
9. [unit] `FleetPrReviewPass.run(now)` whose `markAutoReviewPolled` throws for the first repo still runs the second repo's step.
10. [unit] `FleetPrReviewPoller.onModuleInit` with `prReviewLegacyPollMsSet` true logs one warning that names `FLEET_PR_REVIEW_TICK_MS`.
11. [unit] `FleetPrReviewPass.run` passes `claimStaleMs` equal to `prReviewClaimStaleMs` to `ReviewHeadDispatcher.dispatchRepo`.
12. [unit] `FleetReviewClaimService.claimHead` with `prReviewClaimStaleMs` 300000 answers `busy` for a pending claim created 200000 ms before `now`.
13. [unit] `FleetReviewClaimService.claimHead` with `prReviewClaimStaleMs` 300000 treats a pending claim created 400000 ms before `now` as stale.

### US-004

1. [unit] `ReviewRepoScheduler.tryRun("r1", fn)` while a run for `"r1"` is in progress returns false.
2. [unit] `ReviewRepoScheduler.request("r1", hint)` with no run in progress calls the runner given to `bind` with `("r1", hint)` once.
3. [unit] Three `ReviewRepoScheduler.request("r1", …)` calls during one in-progress `"r1"` run lead to one follow-up call of the bound runner, whose hint is the last request's.
4. [unit] `ReviewRepoScheduler.request` whose bound runner rejects resolves without rejecting to the caller.
5. [unit] `ReviewDispatchLimiter.remaining(now)` with `prReviewMaxDispatch` 10 and 4 attempts recorded 30000 ms before `now` returns 6.
6. [unit] `ReviewDispatchLimiter.remaining(now)` with 10 attempts recorded 60000 ms before `now` returns 10.
7. [unit] `FleetPrReviewPass.run` passes `remaining` from `ReviewDispatchLimiter.remaining` to `dispatchRepo`.
8. [unit] `FleetPrReviewPass.run` calls `ReviewDispatchLimiter.record` once for each dispatch attempt reported through `onAttempt`.
9. [unit] `FleetPrReviewPass.run` does not call `dispatchRepo` for a repo for which `ReviewRepoScheduler.tryRun` returns false.
10. [unit] `FleetPrReviewPass.runRepo("r1", { prNumber: 7, headSha: "abc" })` whose first listing contains PR 7 at head `abc` calls `markAutoReviewPolled` for `"r1"`.
11. [unit] `FleetPrReviewPass.runRepo("r1", { prNumber: 7, headSha: "abc" })` whose first listing lacks head `abc` calls `REVIEW_SLEEP` with 10000.
12. [unit] `FleetPrReviewPass.runRepo("r1", { prNumber: 7, headSha: "abc" })` whose first listing lacks head `abc` and whose second listing contains it calls `dispatchRepo` with the second listing.
13. [unit] `FleetPrReviewPass.runRepo` for a repo whose `findAutoReviewRepo` returns `autoReview` false does not list PRs.
14. [unit] `FleetPrReviewPass.runRepo` calls `EnablerGate.check` with the repo before listing.

### US-005

1. [integration] `POST /fleet/webhooks/github` with `githubAppWebhookSecret` null answers 404.
2. [integration] `POST /fleet/webhooks/github` whose body differs from the bytes its `X-Hub-Signature-256` was computed over answers 401.
3. [integration] `POST /fleet/webhooks/github` correctly signed with no `X-GitHub-Event` header answers 400.
4. [integration] A correctly signed `X-GitHub-Event: push` delivery does not call `ReviewRepoScheduler.request`.
5. [integration] A correctly signed `pull_request` delivery with action `closed` does not call `ReviewRepoScheduler.request`.
6. [integration] A correctly signed `pull_request` `opened` delivery whose `installation.id` differs from the repo row's `githubInstallationId` does not call `ReviewRepoScheduler.request`.
7. [integration] A correctly signed `pull_request` `opened` delivery for an auto-review repo whose effective trigger is `interval` does not call `ReviewRepoScheduler.request`.
8. [integration] A correctly signed `pull_request` `synchronize` delivery with `number` 7 and `head.sha` `abc` for an auto-review repo whose effective trigger is `instant` calls `ReviewRepoScheduler.request(<repo id>, { prNumber: 7, headSha: "abc" })` once.
9. [integration] A correctly signed `pull_request` `opened` delivery whose `repository.full_name` differs only in letter case from the stored owner/name of an instant repo calls `ReviewRepoScheduler.request` once.
10. [integration] A correctly signed `pull_request` `opened` delivery for a repo with `autoReview` false does not call `ReviewRepoScheduler.request`.
11. [integration] With `prReviewEnabled` false, a correctly signed `pull_request` `opened` delivery for an instant repo does not call `ReviewRepoScheduler.request`.
12. [integration] A correctly signed `pull_request` `opened` delivery with no `pull_request` object answers 202 with `{ "received": true }`.
13. [unit] `safeEqualSecret("abcdef", "abc")` returns false.
14. [unit] The permission catalog lists `fleet.webhook.ingest` with access `public`.

### US-006

1. [integration] A redeemed `POST /fleet/repos/:id/gitlab-webhook-secret` on a GitLab repo answers a 43-character `secret`.
2. [integration] After a redeemed `POST /fleet/repos/:id/gitlab-webhook-secret`, the repo's stored `encryptedWebhookSecret` is not equal to the returned `secret`.
3. [integration] After a second redeemed `POST /fleet/repos/:id/gitlab-webhook-secret`, a delivery carrying the first secret answers 401.
4. [integration] `POST /fleet/repos/:id/gitlab-webhook-secret` on a GitHub repo answers 400.
5. [integration] `POST /fleet/webhooks/gitlab/:repoId` with the stored secret in `X-Gitlab-Token`, `object_kind` `merge_request`, action `open`, `iid` 7 and `last_commit.id` `abc`, for an auto-review repo whose effective trigger is `instant`, calls `ReviewRepoScheduler.request(<repo id>, { prNumber: 7, headSha: "abc" })` once.
6. [integration] `POST /fleet/webhooks/gitlab/:repoId` with a wrong `X-Gitlab-Token` answers 401.
7. [integration] `POST /fleet/webhooks/gitlab/:repoId` for a repo id with no stored secret answers 401.
8. [integration] A delivery to repo B's GitLab route carrying repo A's secret answers 401.
9. [integration] A valid-token `merge_request` `open` delivery for an auto-review repo whose effective trigger is `interval` does not call `ReviewRepoScheduler.request`.
10. [integration] A valid-token `merge_request` delivery with action `update` and no `oldrev` and no `changes.draft` does not call `ReviewRepoScheduler.request`.
11. [integration] A valid-token `merge_request` delivery with action `update` and `oldrev` present for an instant repo calls `ReviewRepoScheduler.request` once.
12. [integration] A valid-token `merge_request` delivery with action `update` and `changes.draft` `{ "previous": true, "current": false }` for an instant repo calls `ReviewRepoScheduler.request` once.
13. [integration] A valid-token delivery with `object_kind` `note` answers 202.
14. [integration] A redeemed `POST /fleet/repos/:id/gitlab-webhook-secret` records an audit entry with summary `webhook secret regenerated`.
15. [integration] The approval request behind a redeemed `POST /fleet/repos/:id/gitlab-webhook-secret` stores a null result.

### US-007

1. [unit] Mounting the Fleet > Repos page calls `GET /fleet/review-settings` and the review timing card shows "Every 5 minutes" selected for `{ trigger: "interval", intervalMinutes: 5 }`.
2. [unit] The review timing card with `trigger` `"instant"` shows the backup note with the instance `intervalMinutes`.
3. [unit] The review timing card with `githubWebhookUrl` `https://hooks.example/api/fleet/webhooks/github` shows that URL.
4. [unit] Saving the card with "Instant" selected sends `PATCH /fleet/review-settings` with body `{ "trigger": "instant", "intervalMinutes": 5 }`.
5. [unit] The card rejects a minutes value of 0 with an inline error and sends no request.
6. [unit] A save answered with an approval request shows the pending notice.
7. [unit] The card hides Save for a user without `fleet.repo.review.configure`.
8. [unit] The card with `webhookBaseUrl` null shows the public-URL note.
9. [unit] The card with `githubWebhookConfigured` false shows the `GITHUB_APP_WEBHOOK_SECRET` note.

### US-008

1. [unit] The auto-review dialog for a repo with `autoReviewTrigger` null, given `reviewSettings` `{ trigger: "interval", intervalMinutes: 5 }`, shows "Follow default" selected and labelled with every 5 minutes.
2. [unit] Saving the dialog with "Every 30 minutes" selected sends `PATCH /fleet/repos/<id>/auto-review` with `trigger` `"interval"` and `intervalMinutes` 30.
3. [unit] Saving the dialog with "Instant" selected sends `trigger` `"instant"` and `intervalMinutes` null.
4. [unit] Saving the dialog after changing the select from "Instant" to "Follow default" sends `trigger` null and `intervalMinutes` null.
5. [unit] The dialog for a GitLab repo whose effective trigger is `instant` shows the URL `<webhookBaseUrl>/fleet/webhooks/gitlab/<id>`.
6. [unit] Clicking "Create secret" sends `POST /fleet/repos/<id>/gitlab-webhook-secret` and shows the returned secret with a copy button.
7. [unit] The button reads "Regenerate secret" when `gitlabWebhookSecretSet` is true.
8. [unit] Clicking "Create secret" answered with an approval request shows the pending notice and no secret.
9. [unit] The dialog for a GitHub repo whose effective trigger is `instant` shows no secret button.
10. [unit] The secret is no longer shown after the dialog is closed and reopened.
