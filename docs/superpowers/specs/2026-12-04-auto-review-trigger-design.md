# Auto-review trigger: every X minutes or instant

Date: 2026-12-04. Gap SSOT rows G5 (review is not event-driven) and D5 (bot triggers).

## Intent

Fleet auto-review already exists: a repo opts in on Fleet > Repos, and a poller reviews its open PRs
every 5 minutes. The owner ruled (D5, 2026-12-04):

- Auto-review stays **off by default**; a repo opts in.
- The poller stays.
- When a review starts is **configurable**: every X minutes, or instant (the moment a PR is opened or
  gets new commits).
- The setting is **per repo**, and a repo that sets nothing follows an **instance-wide default**.
- Instant works by webhook. The live check waits until koda is reachable from GitHub/GitLab (koda-test
  runs on a Mac with no public address today); build it now, check it later.
- GitLab: the admin pastes the webhook URL and secret into GitLab by hand. No automatic hook
  registration.

Why: once threads open draft PRs (G1, #583) and flows reach PRs, waiting up to 5 minutes for the first
review is slow for active repos, and a fixed 5 minutes is wasteful for quiet ones.

## How it works today (code, main `8dd8c57c8`)

- `FleetPrReviewPoller` (`apps/api/src/fleet/reviews/fleet-pr-review.poller.ts`) runs
  `FleetPrReviewPass.run(now)` every `FLEET_PR_REVIEW_POLL_MS` (default 300000), single-flight, only when
  `FLEET_SWEEP_ENABLED` and `FLEET_PR_REVIEW_ENABLED` are true.
- The pass reads one page of 50 auto-review repos (`listAutoReviewRepos`), and per repo: `EnablerGate`
  re-checks the enabler (turns auto-review off when they lost access), lists open PRs (GitHub App
  installation token, or GitLab read credential), then `ReviewHeadDispatcher.dispatchRepo` claims each
  new head (`FleetPrReview` row) and dispatches a review job as the enabler. One pass dispatches at most
  `FLEET_PR_REVIEW_MAX_DISPATCH` (10).
- `dispatchRepo` uses `pollMs` a second time: a pending claim older than `pollMs` is stale and may be
  reopened (`reopenStaleClaim`).
- Per-repo settings live on `FleetRepo` (`autoReview` default false, profiles, `autoReviewMaxCostUsd`,
  enabler fields), written by `PATCH /fleet/repos/:id/auto-review` (`fleet.repo.review.configure`, global,
  approval-gated); UI `apps/web/components/fleet/RepoAutoReview.vue`.
- There is no inbound route for the koda GitHub App's events and no setting for its webhook secret. The
  existing `POST /projects/:slug/vcs-webhook` serves a project's ticket-sync `VcsConnection` only. GitLab
  fleet repos have a stored read/write credential (`FleetRepoGitlabCredential`) and no hook.

## Approaches considered

1. **Webhook kicks a normal pass for that one repo (CHOSEN).** A signed PR event for an instant repo runs
   the same per-repo step the poller runs (gate, list open PRs, claim, dispatch). Re-check of the
   enabler, cost cap, claim dedupe and dispatch cap come for free; the poller still runs as backup.
   Cost: one PR list call per event.
2. Webhook dispatches the review directly for the head SHA in the payload. Slightly faster, but trusts
   the payload and duplicates the dispatcher's claim logic. Dropped.
3. "Instant" as a 30-second poll. Works without inbound access, but 50 repos x 120 polls/hour exceeds the
   App's hourly API budget and is not instant. Dropped.

## Design

### Settings model

- New singleton table `FleetReviewSetting` (`id` = `"default"`, like `InstanceSecuritySetting`):
  `trigger` (`interval` | `instant`, default `interval`), `intervalMinutes` (int, default 5),
  `updatedAt`. A missing row reads as `interval` / 5.
- `FleetRepo` gains `autoReviewTrigger` (`interval` | `instant` | null) and
  `autoReviewIntervalMinutes` (int | null). Null means "follow the instance default". Both null by
  default; `autoReview` stays default false.
- Allowed interval: 1 to 1440 minutes.
- **Effective trigger** of a repo = its own trigger, else the instance trigger.
- **Effective backup interval** (when the poller checks the repo):
  - trigger `interval`: the repo's own minutes, else the instance minutes;
  - trigger `instant`: the instance `intervalMinutes` (the backup), which defaults to 5. The
    instance minutes are kept even when the instance trigger is `instant`, so there is always a backup
    interval.
- `FleetRepo` gains `autoReviewLastPolledAt` (DateTime | null), written when a pass finishes a repo
  (poller or webhook), success or a per-repo failure.

### Poller

- The timer ticks every 60 s (`FLEET_PR_REVIEW_POLL_MS` is no longer the review interval; it becomes the
  tick, default 60000, still overridable for tests). `FLEET_PR_REVIEW_ENABLED` stays the instance kill
  switch for both poller and webhook.
- Each tick reads the auto-review repos that are **due**: `autoReviewLastPolledAt` is null or older than
  `now - effective backup interval`. Ordered by `autoReviewLastPolledAt` ascending (nulls first), then id,
  page of 50 (keeps today's page warning). This replaces "first 50 by id", so repos past the first page no
  longer starve.
- Per repo: exactly today's step (gate, list, dispatch), then stamp `autoReviewLastPolledAt`.
- The dispatch cap of 10 stays per tick.
- The stale-claim window is decoupled from any interval (call, builder check): new config
  `FLEET_PR_REVIEW_CLAIM_STALE_MS`, default 300000 (today's value), used by both
  `ReviewHeadDispatcher.dispatchRepo` and `FleetReviewClaimService` (busy check, stale cut-off and the
  `findReviewJobIdBetween` window), which both read `prReviewPollMs` today. A claim is meant to die within
  seconds; a repo set to 1440 minutes must not block a dead claim for a day.
- `FLEET_PR_REVIEW_POLL_MS` is replaced by `FLEET_PR_REVIEW_TICK_MS` (default 60000). If the old variable
  is still set, the API logs one warning at boot naming the new setting and ignores it (call: koda-test does
  not set it; no seeding from it).
- Repo ordering needs a repository/service change (`listAutoReviewRepos` takes only a limit today) and an
  index on `(autoReview, autoReviewLastPolledAt)`.

### Webhook routes (instant)

Two routes, unauthenticated, signature-checked, no approval gate. Both answer fast: verify, look up,
schedule the repo pass in the background, return 202. Unknown repo, auto-review off, or trigger
`interval` returns 202 with nothing done (do not reveal which repos exist). A bad signature returns 401.

- `POST /fleet/webhooks/github`: the koda GitHub App's webhook URL. Verifies `X-Hub-Signature-256` over
  the raw body with `GITHUB_APP_WEBHOOK_SECRET` (new, validated in `fleet.config.ts` and
  `env.validation.ts` beside `GITHUB_APP_ID` / `GITHUB_APP_SLUG`; timing-safe, same helper as the VCS
  route); a missing secret means the route answers 404 (instant off for GitHub). The sender is the same
  `koda-fleet` App that mints the installation tokens; the `installation.id` check rejects an event for a
  repo whose row names another installation. Handles `X-GitHub-Event:
  pull_request` with action `opened`, `reopened`, `synchronize`, `ready_for_review`; every other event or
  action returns 202. Repo lookup: provider `github`, host `https://github.com`, owner/name from
  `repository.full_name` (case-insensitive match on the canonical row), and the payload's
  `installation.id` must equal the row's `githubInstallationId`.
- `POST /fleet/webhooks/gitlab/:repoId`: one URL per repo. Verifies `X-Gitlab-Token` against that repo's
  webhook secret (timing-safe). Handles `object_kind: merge_request` with `object_attributes.action`
  `open`, `reopen`, or `update` when `object_attributes.oldrev` is present (new commits); plus a draft
  flip to ready if the payload shows it. Other events return 202.
- Webhook URLs shown in the UI are built from new `FLEET_WEBHOOK_PUBLIC_URL` (the API's public base),
  defaulting to `WEB_PUBLIC_URL` + `/api` (call). Whether the Nuxt `/api` proxy keeps the raw body
  byte-exact for the signature is checked in the deferred live check; if it does not, set
  `FLEET_WEBHOOK_PUBLIC_URL` to the API directly. No URL configured = the UI says instant needs a public
  URL.
- New `FleetRepoWebhookSecret` (or a column on `FleetRepoGitlabCredential`): an encrypted random secret
  per GitLab repo, created on first reveal, regenerable. Shown once on the repo's auto-review card with
  the URL; regenerate replaces it.
- **Repo pass on webhook** (calls, builder check):
  - `FleetPrReviewPass` gets a per-repo entry (`runRepo(repoId)`) beside `run(now)`; both run inside the
    same `system.pr-review.dispatch` writer scope, on behalf of the enabler. The webhook does not apply the
    "due" filter.
  - One per-repo lock service is shared by the poller and the webhook: a repo's pass never runs twice at
    once from either source. A webhook for a repo that is running marks it dirty, and it runs once more when
    the current pass ends; the poller skips a repo that is running.
  - The dispatch cap becomes one shared limiter: at most `FLEET_PR_REVIEW_MAX_DISPATCH` (10) review
    dispatches per rolling 60 s across poller and webhook passes together, so a webhook burst cannot exceed
    today's rate.
  - Head race: the GitHub/GitLab event carries the new head SHA. If that SHA is not yet in the listed open
    PRs (the list API can lag the event), the webhook pass re-lists once after 10 s; if still missing, it
    leaves it to the poller backup.
  - Drafts stay skipped (`skips()`); `ready_for_review` / GitLab draft-to-ready work because the re-list
    then shows the PR as non-draft.
  - Stamps `autoReviewLastPolledAt` after the pass, success or per-repo failure (so a failing repo is
    retried at its backup interval, not every tick).
- No debounce beyond single-flight + the claim on head SHA: a burst of pushes yields at most one running
  pass plus one follow-up, and each head is claimed once.

### API and permissions

- `GET /fleet/review-settings`, `PATCH /fleet/review-settings`: read/update the instance default.
  Read: `fleet.repo.read` (whoever can see the repos page). Update: `fleet.repo.review.configure`
  (global, approval-gated), the key that already configures a repo's auto-review. No new permission keys.
- `PATCH /fleet/repos/:id/auto-review` DTO gains optional `trigger` (`interval` | `instant` | null) and
  `intervalMinutes` (1..1440 | null); explicit null = follow the instance default, omitted = keep.
- `POST /fleet/repos/:id/gitlab-webhook-secret` (GitLab repos only; `fleet.repo.review.configure`,
  approval-gated): creates or regenerates the secret, returns URL + secret once. `GET` of the repo shows
  only whether a secret exists.
- Audit: instance default changes and per-repo trigger changes go through the existing audit as the
  auto-review configure action does; webhook-started passes are system actions (`system.pr-review.dispatch`,
  as the poller), on behalf of the enabler.

### Web

- Fleet > Repos: a "Review timing" card at the top for the instance default (radio: every [X] minutes /
  instant; note that instant also checks every X minutes as a backup).
- Repo auto-review card (`RepoAutoReview.vue`): "Timing: follow default (every 5 min) / every [X]
  minutes / instant". When instant: GitHub shows the one App webhook URL and says the secret is set in
  koda's environment; GitLab shows its URL and a "Show secret / Regenerate" button.

## Goals, non-goals, anti-goals

- Goals: per-repo timing with an instance default; instant reviews by webhook; poller kept as backup.
- Non-goals: a PR comment command (G6, D5 option b); automatic GitLab hook registration; reviewing on
  events other than PR open/reopen/new commits/ready; a public ingress or tunnel for koda-test.
- Anti-goals: an event that bypasses the enabler re-check, the cost cap or the claim dedupe; turning
  auto-review on by default; a webhook route that reveals which repos exist.

## Constraints

- Webhook live check is deferred: koda-test is not reachable from GitHub/GitLab. Unit + integration
  tests with signed payloads cover the routes.
- Raw-body signature check must use the same signed-bytes path as the VCS route (`signedBytesOf`).
- Migration adds nullable columns and a new table only; existing repos behave as today (instance
  default interval 5).

## Calls made after the builder check (owner to confirm)

1. Stale-claim window fixed at 5 min via its own setting, not tied to the repo interval.
2. One shared dispatch limit (10 per rolling minute) across poller and webhook.
3. Webhook re-lists once after 10 s when the event's head is not listed yet; otherwise the backup covers it.
4. `FLEET_PR_REVIEW_POLL_MS` retired with a boot warning; tick is `FLEET_PR_REVIEW_TICK_MS` (60 s).
5. Secret env `GITHUB_APP_WEBHOOK_SECRET`; webhook base URL `FLEET_WEBHOOK_PUBLIC_URL`, default
   `WEB_PUBLIC_URL/api`.
6. A failed pass still stamps the last-polled time.

## Left to the builder

- Exact Prisma names, migration timestamp, module wiring for the webhook controller.
- Where the GitLab secret lives (new table vs column), as long as it is encrypted like the tokens.
- How the per-repo single-flight is held (in-process map is fine: one API process).
