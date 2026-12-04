# SPEC: Thread publish opens a draft PR

## Summary

A REPO thread in `ask` or `full` mode can publish its code as a draft PR. When the person turns on "Push and open a
draft PR" in the Publish dialog, the runner commits as today, then pushes `feat/<feature>` without force and opens a
draft GitHub PR or GitLab MR through `gh` / `glab`. It reports the PR in the `published` line. The API records the
PR on the thread and, the first time the thread gets a PR, dispatches one `REVIEW` job on it on the publisher's
behalf. A later publish pushes to the same branch, so the PR updates; it opens no second PR and starts no second
review. Design: `docs/superpowers/specs/2026-12-04-thread-publish-pr-design.md` (approved 2026-12-04).

## Motivation

Gap G1 in the koda + nax coding-agent gap SSOT (ruling D1 option (a), 2026-11-30). Code an agent writes in a coding
thread stops at a local commit on `feat/<feature>` in the runner's clone; the only route out is Plan then Run, which
needs a spec. Owner decisions (2026-12-04): after the draft PR opens, start one bot review (the review, rulings and
fix loop belongs to D5); the runner pushes and opens the PR (approach A), reusing the repo-config job's `gh` / `glab`
code; the API dispatches the review when it records the publish result.

## Design

### Wire shapes

- Publish route body: `{ "openPr": true }` — `openPr` is an optional boolean, default `false`; any other type is a
  400. The approval-gated route input is `{ slug, projectId, id }` plus `openPr: true` only when the body's `openPr` is
  true.
- `THREAD_PUBLISH` command payload: `{}` when `openPr` is false (unchanged), and
  `{ "openPr": true, "prBody": "<text>" }` when true.
- `ThreadAssign` of a `PUBLISH` job: optional `openPr: true` and `prBody: string`, present only when the publish
  asked for a PR (a `SESSION` or `DISCARD` ASSIGN never carries them).
- `published` runner line: optional `pr` field, exactly one of
  `{ "url": "<http or https URL>", "number": <integer 1..2147483647>, "created": <boolean> }` or
  `{ "error": "no_credentials" | "push_rejected" | "push_failed" | "pr_failed", "detail"?: "<non-empty text>" }`.
- Runner capability flag `threadPublishPr: true`.
- `THREAD_PR_LIMITS = { maxBodyChars: 4000, maxUrlChars: 512, maxDetailChars: 500, maxNumber: 2147483647 }`. The API mirrors it at runtime in `apps/api/src/fleet/common/thread-jobs.ts` (API production code imports only types from the protocol package); `maxUrlChars` counts characters.
- Thread detail DTO fields: `prUrl`, `prNumber`, `prError`, `prReviewJobId`, `prReviewError` (all nullable).

### Integration

Read-only symbols (verified 2026-12-04):

- `publishThreadDocs(input)` in `apps/runner/src/thread/thread-publish.ts` — commits the worktree diff onto
  `refs/heads/feat/<feature>`; it calls `publishedLineFits` before committing.
- `CredentialProvider.acquire(job, options)` / `release(job)` in `apps/runner/src/credentials/broker.ts`; a successful
  acquire carries `credentials: { helper: string | null; binDir: string | null }`.
- `withoutCredentialVars(env)` in `apps/runner/src/credentials/credential-env.ts`.
- `NO_CREDENTIALS_REASON` and `isAuthFailure(stderr)` in `apps/runner/src/executor/git.ts`; `sanitizeDiagnostic` in
  `apps/runner/src/diagnostics.ts`; `PLAN_PUSH_BACKOFF_MS = [2000, 8000]` in `apps/runner/src/executor/plan-commit.ts`;
  `StoppedError`, `DeadlineError` and `raiseIfInterrupted` in `apps/runner/src/executor/config-job/types.ts`.
- The runner journal's `JobRow.assign` is the protocol `AssignPayload`, whose `repo` is
  `{ provider: 'github' | 'gitlab'; owner; name; defaultBranch; cloneUrl }` and whose `ref` is the thread's base.
- `FleetJobsService.dispatch(actorId, projectId, dto, opts)` in `apps/api/src/fleet/jobs/fleet-jobs.service.ts`, called
  as `ReviewHeadDispatcher` calls it; its permanent refusals are `ValidationAppException`, `NotFoundAppException` and
  `FleetDispatchException`.
- `mayDispatch(access, keys)` in `apps/api/src/fleet/schedules/schedule-access.ts`;
  `IFleetPrReviewRepository.findPrincipalAccess(ref)` and `PermissionService.effectiveKeys(ref, { projectId })` as
  `EnablerGate.check` uses them.
- `bookkeeping(reason, fn)` in `apps/api/src/action-context/audit-coverage.ts`, with reasons registered in
  `audit-coverage.reasons.ts` (`fleet.pr-review-bookkeeping` is the precedent).
- `THREAD_SPEC_PUBLISHED` in `apps/api/src/fleet/threads/ingest/thread-spec-published.event.ts`, emitted after the
  ingest transaction commits; `FleetFlowPublishListener` is the system-writer listener pattern.
- `IEmailConfig.webPublicUrl: string | null` (`EMAIL_CFG`, `apps/api/src/config/email.config.ts`).
- The web thread page is `pages/[project]/threads/[id].vue`, reached at `/<slug>/threads/<id>`; a job page is
  `/<slug>/fleet/jobs/<id>`; `safePrUrl(url)` in `apps/web/lib/fleet-jobs.ts` links https URLs only; the UI kit's
  toggle primitive is `components/ui/switch`.

Changed symbols. The baseline only locates the code; implement the target.

- `openPullRequest(input)` / `OpenPrInput` / `OpenPrResult` in `apps/runner/src/executor/config-job/open-pr.ts`.
  Baseline: no draft option; `OpenPrResult = { ok: true; url } | { ok: false; output }`.
  Target: `OpenPrInput.draft?: boolean` appends `--draft` to the create argv (both providers);
  `OpenPrResult = { ok: true; url; created: boolean } | { ok: false; output }`, `created` false when the URL came from
  the existing-PR lookup. Config jobs pass no `draft` and ignore `created`.
- `publishThreadDocs` input. Target: `PublishThreadDocsInput.reservePr?: boolean`; when true the pre-commit line-fit
  check includes a worst-case `pr`, measured in bytes (a 512-byte url and a 500-character detail of 4-byte characters).
- `publishedLineFits(paths, ignored)` in `apps/runner/src/thread/thread-published-line.ts`.
  Target: `publishedLineFits(paths, ignored, pr?)` also bounds the `pr` object's fields and its serialized bytes.
- `ThreadPublishResult` (thread-job-run.ts) and `ThreadPublishedLine` (thread-event-writer.ts). Target: the success
  member gains optional `pr`. `ThreadEventWriter.published` writes `pr` when present and its guard calls
  `publishedLineFits(paths, ignored, pr)`.
- `ThreadHostDeps` (thread-job-run.ts). Target: gains `publishPullRequest?: (input: ThreadPullRequestInput) =>
  Promise<ThreadPublishedPr>`, defaulting to `publishThreadPullRequest`, as `publish` defaults to `publishThreadDocs`.
- `ThreadLivePublish.command()` (thread-live-publish.ts). Target: `command(payload: unknown)`; the publish input is built
  per command, so a payload `{ openPr: true, prBody }` sets `reservePr` and calls the PR step after a successful publish.
  `ThreadJobRun.command('THREAD_PUBLISH', payload)` passes the payload.
- `parseAssign` thread section (`apps/runner/src/supervisor/assign-parser.ts`). Target: keeps `openPr` / `prBody`.
- `parseThreadLine` `published` case (`apps/api/src/fleet/threads/ingest/thread-line.ts`). Target: keeps a valid `pr`,
  drops an invalid one (the line is kept).
- `ThreadSpecPublishedEvent`. Target: adds `pr?: ThreadPublishedPr` and `previousPrNumber: number | null`.
- Publish call chain. Target: `ThreadsController.publish(id, ctx, principal, body: PublishThreadDto)` (body last); the
  route command calls `ThreadsService.publish(projectId, id, principal.id, canOperate, input.openPr === true)`;
  `ThreadsService.publish` forwards the fifth argument to `PrismaChatThreadRepository.publish(projectId, threadId,
  userId, canOperate, openPr)`.
- `RunnerCapabilities` (`packages/fleet-protocol/src/index.ts`) and `parseCapabilitiesCore`
  (`apps/api/src/fleet/common/capabilities-core.ts`): gain `threadPublishPr?: true`.
- `FleetJobsService.dispatch` `opts.auditKey` union: gains `'system.thread-pr-review.dispatch'`.

### Runner: push and PR

`apps/runner/src/thread/thread-push.ts` exports:

```ts
export interface ThreadPushInput {
  git: Git; worktree: string; feature: string; credentialHelper: string | null;
  timeoutMs: () => number; sleep: (ms: number) => Promise<void>;
}
export type ThreadPushOutcome =
  | { kind: 'pushed' } | { kind: 'rejected' } | { kind: 'no_credentials' } | { kind: 'failed'; detail: string };
export function pushThreadBranch(input: ThreadPushInput): Promise<ThreadPushOutcome>;
```

It runs `git push origin refs/heads/feat/<f>:refs/heads/feat/<f>` in the worktree, never with force
(`pushWithRetry` in commit-push.ts is not exported or changed), at most 3 attempts with the `PLAN_PUSH_BACKOFF_MS`
back-off through `sleep`, each attempt bounded by `timeoutMs()`. A stderr reporting `non-fast-forward` or `[rejected]`
is `rejected` with no retry; `isAuthFailure(stderr)` is `no_credentials`; any other failure after the attempts is
`failed` with `sanitizeDiagnostic` output cut to 500 characters.

`apps/runner/src/thread/thread-publish-pr.ts` exports `publishThreadPullRequest(input: ThreadPullRequestInput):
Promise<ThreadPublishedPr>`. The input: `git`, `credentials`, `row`, `worktree`, `feature`, `title`, `prBody`,
`runTool(argv, env)`, `baseEnv`, `isCancelled`, `sleep`, `timeoutMs`, `log`. The default `publishPullRequest` wiring in
`thread-job-run.ts` builds the inputs it does not get from the publish: `runTool` spawns the tool bounded by
`THREAD_PR_TIMEOUT_MS = 120000` and raises `StoppedError` when `isCancelled()` turns true; `baseEnv` is
`withoutCredentialVars(process.env)`; `isCancelled` is the job's cancel-or-halt check; `sleep` is the real timer. Steps:

1. `credentials.acquire(row, { wait: true, isCancelled })`; refused → `{ error: 'no_credentials' }`.
2. `pushThreadBranch` with the acquired helper; `rejected` → `push_rejected`, `no_credentials` → `no_credentials`,
   `failed` → `push_failed` with its detail. No PR step after a failed push.
3. `openPullRequest({ provider, repoSlug: owner/name, base: row.assign.ref, head: 'feat/<f>', title, body: prBody,
   draft: true })`, with `PATH` starting at the acquired `binDir`. `{ ok: true }` → `{ url, number, created }`,
   `number` read from `/pull/<n>` or `/merge_requests/<n>`. A URL with no such segment, a URL that is not http(s) or is
   longer than 512 bytes, or a number above `maxNumber` → `pr_failed` with detail "unexpected PR URL".
   `{ ok: false }` → `pr_failed` with the output cut to 500 characters. A `DeadlineError` → `pr_failed` with detail
   "timed out". A `StoppedError` propagates to the caller, which writes no line (the halted path).
4. `credentials.release(row)` in a `finally`; a throw is logged and never changes the outcome.

Both publish paths (the PUBLISH action in `thread-action-run.ts` and `ThreadLivePublish.execute`) pass
`reservePr: true` to `publishThreadDocs` when the publish asked for a PR, call `host.publishPullRequest` after it
succeeds, and put the outcome on the `published` line. A failed `publishThreadDocs` writes `publish_failed` and skips
the PR step. A live `THREAD_PUBLISH` payload is `{}` or `{ openPr: true, prBody }` with `prBody` a string of 1 to
4,000 characters; anything else is rejected with `{ result: 'rejected', detail: 'bad_payload' }`.

### API: publish

- `PublishThreadDto { openPr?: boolean }` (`apps/api/src/fleet/threads/dto/publish-thread.dto.ts`) is the publish
  route body.
- `openPr: true` on a `read` thread is a 400 `threads.openPrNotAllowed`; on a runner whose capabilities lack
  `threadPublishPr` it is a 409 `threads.runnerOutdated`. Both checks run before any command or job is created.
- An accepted `openPr` publish stores the caller on the thread (`prRequestedById`, `prRequestedByType`), builds the body
  with `buildThreadPrBody`, and sends `{ openPr: true, prBody }` on the live command, or stores `openPr` and `prBody` on
  the PUBLISH job's `FleetThreadTurn`, from which `PrismaFleetJobRepository` puts them on the ASSIGN.
- `buildThreadPrBody({ title, publisherName, slug, threadId, webPublicUrl })` in
  `apps/api/src/fleet/threads/thread-pr-body.ts` returns, in order: the title; "Published by <name>"; the line
  "Opened as a draft by koda from a thread."; and, when `webPublicUrl` is set, `<webPublicUrl>/<slug>/threads/<id>`.
  In the title and name, an `@` and a `#` followed by a digit are each followed by a zero-width space (U+200B), so the
  body mentions nobody and references no issue. When the result would pass `maxBodyChars`, the title is cut, never the
  other lines. The repository reads the project slug and the publisher's display name (a user's name, else the
  principal id for an agent); `IEmailConfig` is injected.

### API: record and review

- Ingest: a `published` line with `pr.url` sets `prUrl`, `prNumber` and clears `prError`; with `pr.error` it sets
  `prError` and leaves `prUrl` / `prNumber`; without `pr` it touches none of them. The event carries `pr` and the
  `prNumber` held before the line (`previousPrNumber`).
- `PrDispatchAccessService.mayDispatchOnBehalf(ref, projectId): Promise<boolean>` in
  `apps/api/src/fleet/reviews/pr-dispatch-access.service.ts`, exported by `FleetReviewsModule`: `mayDispatch` over
  `findPrincipalAccess(ref)` and `effectiveKeys(ref, { projectId })`.
- `ThreadsService.prContext(threadId)` returns `{ projectId, repoId, autoReviewProfiles, autoReviewMaxCostUsd,
  requestedBy: { id, type } | null }`, or `repoId: null` when the thread's repo no longer exists.
  `ThreadsService.recordPrReview(threadId, { jobId } | { error })` writes `prReviewJobId` or `prReviewError` inside
  `bookkeeping('fleet.thread-pr-bookkeeping', …)`.
- `ThreadPrReviewListener` (`apps/api/src/fleet/threads/thread-pr-review.listener.ts`,
  `@SystemWriter('system.thread-pr-review.dispatch')`, body under `runAsSystemWriter`) on `THREAD_SPEC_PUBLISHED`: when
  the event has `pr.url` and `previousPrNumber` is null, it reads `prContext`, checks `mayDispatchOnBehalf` for
  `requestedBy`, then calls `FleetJobsService.dispatch(requestedBy.id, projectId, { command: 'REVIEW', repoId,
  prNumber, profiles: autoReviewProfiles, maxCostUsd: Number(autoReviewMaxCostUsd) }, { auditKey:
  'system.thread-pr-review.dispatch' })` and records the job id. Skips record `prReviewError`: no `requestedBy` or no
  access → `not_allowed`; `repoId` null → `dispatch_refused`; `BudgetPausedException` → `budget_paused`;
  `ConflictAppException`, `ValidationAppException`, `NotFoundAppException`, `FleetDispatchException` →
  `dispatch_refused`; anything else → `dispatch_failed`, logged by class name only. The listener never throws.

### Web

- `ThreadPublishDialog` gets the thread and shows a switch `thread-publish-open-pr` (the UI kit's `Switch`), labelled
  by key `fleet.threads.handoff.publishDialog.openPr` ("Push and open a draft PR") or
  `fleet.threads.handoff.publishDialog.openPrExisting` ("Push to the draft PR") when `prUrl` is set, only for a REPO
  thread in `ask` or `full` mode, on by default. Confirm emits `confirm` with `{ openPr }` (`openPr` false when the
  switch is hidden). `ThreadActionBar` forwards it in its `publish` event; `pages/[project]/threads/[id].vue` passes it
  to `controller.publish(openPr)`, which posts `{ openPr: true }` when true and `{}` otherwise.
- `ThreadPrStatus` renders on the thread page for every reader (not inside the creator-only action bar): a link
  "Draft PR #<n>" to `safePrUrl(prUrl)` (plain text when it returns null), a link "Review job" to
  `/<slug>/fleet/jobs/<prReviewJobId>` when set, and one muted line each for `prError`
  (`fleet.threads.pr.errors.<code>`) and `prReviewError` (`fleet.threads.pr.reviewErrors.<code>`), in `en` and `zh`.

### Failure Handling

| Case | Behaviour | Story |
|:--|:--|:--|
| Credential acquire refused or timed out | `pr: { error: 'no_credentials' }`; local commit stands | US-008 |
| Push rejected as non-fast-forward | `push_rejected`; no retry, nothing force-pushed | US-007 |
| Push fails with an auth error | `no_credentials` | US-007 |
| Push fails otherwise after 3 attempts | `push_failed` with sanitized detail, at most 500 chars | US-007 |
| `gh` / `glab` create fails and no existing PR is found | `pr_failed` with detail, at most 500 chars | US-008 |
| PR URL without a number segment, not http(s), too long, or number above `maxNumber` | `pr_failed` "unexpected PR URL" | US-008 |
| `gh` / `glab` passes `THREAD_PR_TIMEOUT_MS` | `pr_failed` "timed out" | US-008 |
| An open PR already exists for the head branch | its URL with `created: false` | US-007 |
| Credential release throws | logged; outcome unchanged | US-008 |
| Paths fit the line but not with a worst-case `pr` | `publishThreadDocs` refuses before committing | US-009 |
| ASSIGN with `openPr` true and no `prBody`, or on a non-PUBLISH action | ASSIGN refused as malformed | US-009 |
| Live payload malformed | `{ result: 'rejected', detail: 'bad_payload' }` | US-009 |
| `publishThreadDocs` fails | `publish_failed`; no PR step | US-010 |
| The run is halted or cancelled during the PR step | no line is written | US-010 |
| `openPr` not a boolean | 400 | US-003 |
| `openPr: true` on a `read` thread | 400 `threads.openPrNotAllowed` | US-003 |
| `openPr: true` and the runner lacks `threadPublishPr` | 409 `threads.runnerOutdated` | US-003 |
| `published` line with an invalid `pr` | line kept, `pr` dropped | US-001 |
| `published` line with `pr.error` | `prError` set, `prUrl` kept, no review | US-002, US-005 |
| Publisher unknown, lacks `fleet.job.dispatch`, or is disabled | `prReviewError = 'not_allowed'` | US-006 |
| Thread's repo no longer exists | `prReviewError = 'dispatch_refused'` | US-006 |
| Budget pause | `prReviewError = 'budget_paused'` | US-006 |
| Dispatch refused (conflict, validation, not found, dispatch misfit) | `prReviewError = 'dispatch_refused'` | US-006 |
| Dispatch throws anything else | class name logged; `prReviewError = 'dispatch_failed'` | US-006 |
| `prUrl` that `safePrUrl` does not accept | rendered as text, not a link | US-012 |

## Out of Scope

- The review, rulings and fix loop after the first review; it belongs with ruling D5 (auto-review).
- Marking the PR ready for review, merging it, or closing it, including on Discard (the remote branch and PR stay).
- A PR for a `read` thread; its spec still goes Plan then Run.
- PROJECT and WORKSPACE threads; Publish stays refused for them.
- Force-pushing; a branch that moved on the remote is reported as `push_rejected`, never overwritten.
- A separate permission for `openPr`: `thread.publish` authorises the push and the draft PR (design §5.6), and the review is dispatched only when the publisher holds `fleet.job.dispatch`.
- Retrying a skipped review automatically; the existing manual Review action still works.
- Writing `FleetPrReview` claim rows for the thread review; the auto-review poller skips draft PRs.
- Changing Plan or Run. Whether `nax run`'s finish step reuses a thread's existing draft PR is checked in the live check after this feature merges, not by a story.
- Showing the review job's live state on the thread page; the page links to the job, whose own page shows the state.
- Rendering `openPr` on the approval card beyond storing it in the approval request input.
- Special handling of a first publish with no commits beyond the base; `gh` / `glab` refuses it and it is reported as `pr_failed`.
- Detecting that a previously opened PR was merged or closed; a later publish reports whatever PR `gh` / `glab` finds for the branch.
- Neutralising forge markdown in the PR body beyond `@` mentions and `#<digit>` references.
- A CLI command or generated CLI client change; only `openapi.json` is regenerated.
- US-006 only: concurrent ingest of two first-PR lines for one thread; one job attempt writes the stream, and the active-job index refuses a second REVIEW for the same PR as `dispatch_refused`.

## Stories

This is one capability across twelve stories (split by package and by the size gate); it ships as one PR.

### US-001: Protocol fields, capability and published-line parsing

No dependencies. Workdir: `apps/api`.

Adds the wire shapes in `packages/fleet-protocol` (`ThreadPublishedPr`, `ThreadPrError`, the `published` line's
optional `pr`, `ThreadPublishPayload`, `ThreadAssign.openPr` / `prBody`, `THREAD_PR_LIMITS`, the `threadPublishPr`
capability), validates the capability in `parseCapabilitiesCore`, and parses `pr` in `parseThreadLine`.

### US-002: Thread PR columns, ingest fold, event and DTO

Depends on US-001. Workdir: `apps/api`.

Adds the `ChatThread` columns `prUrl`, `prNumber`, `prError`, `prRequestedById`, `prRequestedByType`,
`prReviewJobId`, `prReviewError` and the `FleetThreadTurn` columns `openPr` (default false) and `prBody`, with a
migration; the write fold records the PR; `ThreadSpecPublishedEvent` carries `pr` and `previousPrNumber`; the thread
detail DTO exposes the five read fields.

### US-003: Publish route accepts and validates openPr

Depends on US-001, US-002. Workdir: `apps/api`.

`PublishThreadDto`, the publish call chain carrying `openPr`, the `read`-thread and outdated-runner refusals, the
stored publisher, and the unchanged `{}` payload without `openPr`.

### US-004: PR body and delivery to the runner

Depends on US-003. Workdir: `apps/api`.

`buildThreadPrBody`, and `openPr` + `prBody` on the live `THREAD_PUBLISH` command, on the PUBLISH job's turn and on
its ASSIGN.

### US-005: Thread PR review dispatch

Depends on US-002, US-004. Workdir: `apps/api`.

`PrDispatchAccessService`, the `system.thread-pr-review.dispatch` system key, the `fleet.thread-pr-bookkeeping`
reason, `ThreadsService.prContext` / `recordPrReview`, and `ThreadPrReviewListener` dispatching one `REVIEW` job for a
thread's first PR.

### US-006: Thread PR review skip outcomes

Depends on US-005. Workdir: `apps/api`.

The listener's skip reasons `not_allowed`, `budget_paused`, `dispatch_refused` and `dispatch_failed`.

### US-007: Runner draft PR option and no-force branch push

Depends on US-001. Workdir: `apps/runner`.

`openPullRequest`'s `draft` input and `created` result, and `pushThreadBranch`.

### US-008: Runner publishThreadPullRequest

Depends on US-007. Workdir: `apps/runner`.

Acquire, push, open the draft PR, release; map every outcome to `ThreadPublishedPr`.

### US-009: Runner publish request parsing and line limits

Depends on US-001. Workdir: `apps/runner`.

`parseAssign` keeps `openPr` / `prBody`; the live `THREAD_PUBLISH` payload is validated; `publishedLineFits` and
`publishThreadDocs` reserve room for `pr`; the runner advertises `threadPublishPr`.

### US-010: Runner publish paths open the PR and report it

Depends on US-008, US-009. Workdir: `apps/runner`.

Both publish paths pass `reservePr`, call `host.publishPullRequest`, and write `pr` on the `published` line.

### US-011: Web publish switch and openPr delivery

Depends on US-002, US-003. Workdir: `apps/web`.

The dialog switch, the PR fields on the web `ThreadDetailDto`, the action bar and page forwarding `{ openPr }`, and
`controller.publish(openPr)`.

### US-012: Web thread PR status

Depends on US-005, US-011. Workdir: `apps/web`.

`ThreadPrStatus` on the thread page: PR link, review job link, error lines, `en` and `zh` keys.

### Context Files

**US-001**
- `packages/fleet-protocol/src/threads.ts` — `ThreadAssign`, `ThreadRunnerLine`, `THREAD_PUBLICATION_LIMITS`.
- `packages/fleet-protocol/src/index.ts` — `RunnerCapabilities`.
- `apps/api/src/fleet/common/capabilities-core.ts` — how `threadMcp` is validated and kept.
- `apps/api/src/fleet/threads/ingest/thread-line.ts` — the `published` case and `isRound`.

**US-002**
- `apps/api/src/fleet/threads/ingest/thread-write-fold.ts` — `writeLinePatch` for `published`.
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts` — `foldWriteLine`, `writePatchData`, the event.
- `apps/api/src/fleet/threads/ingest/thread-spec-published.event.ts` — the event shape.
- `apps/api/src/fleet/threads/dto/thread.dto.ts` — the thread detail DTO.
- `apps/api/prisma/schema.prisma` — `ChatThread`, `FleetThreadTurn`.

**US-003**
- `apps/api/src/fleet/threads/threads.controller.ts` — the publish route.
- `apps/api/src/fleet/threads/thread-route.commands.ts` — the `thread.publish` route command.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `publish`.
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — the route coverage list.

**US-004**
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `publish`, `createThreadJob`.
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts` — the THREAD ASSIGN built from `FleetThreadTurn`.
- `apps/api/src/config/email.config.ts` — `IEmailConfig`, `EMAIL_CFG`.
- `apps/api/src/email/email-availability.ts` — how `webPublicUrl` is joined with a path.

**US-005**
- `apps/api/src/fleet/reviews/review-head-dispatcher.ts` — the REVIEW dispatch call and its bookkeeping.
- `apps/api/src/fleet/reviews/enabler-gate.ts` — the principal access check.
- `apps/api/src/fleet/flows/fleet-flow-publish.listener.ts` — the system-writer listener pattern.
- `apps/api/src/permissions/catalog.ts` — `NEW_KEY_SCOPES`, where recent system keys are registered.
- `apps/api/src/action-context/audit-coverage.reasons.ts` — bookkeeping reasons.

**US-006**
- `apps/api/src/fleet/threads/thread-pr-review.listener.ts` — created by US-005, extended here.
- `apps/api/src/fleet/reviews/review-head-dispatcher.ts` — how dispatch errors are classified.

**US-007**
- `apps/runner/src/executor/config-job/open-pr.ts` — `openPullRequest`, `existingUrl`.
- `apps/runner/src/executor/config-job/commit-push.ts` — the existing push retry loop.
- `apps/runner/src/executor/git.ts` — `isAuthFailure`, `NO_CREDENTIALS_REASON`.
- `apps/runner/src/executor/plan-commit.ts` — `PLAN_PUSH_BACKOFF_MS`.

**US-008**
- `apps/runner/src/thread/thread-push.ts` — created by US-007, called here.
- `apps/runner/src/executor/config-job/config-job.ts` — how `binDir` goes first on PATH for `gh` / `glab`.
- `apps/runner/src/executor/config-job/types.ts` — `StoppedError`, `DeadlineError`.
- `apps/runner/src/credentials/broker.ts` — `acquire`, `release`.
- `apps/runner/src/diagnostics.ts` — `sanitizeDiagnostic`.

**US-009**
- `apps/runner/src/supervisor/assign-parser.ts` — the thread section of `parseAssign`.
- `apps/runner/src/thread/thread-published-line.ts` — `publishedLineFits`.
- `apps/runner/src/thread/thread-publish.ts` — the pre-commit line-fit check.
- `apps/runner/src/thread/thread-live-publish.ts` — `command`.
- `apps/runner/src/capabilities/nax-probe.ts` — the capability report.

**US-010**
- `apps/runner/src/thread/thread-publish-pr.ts` — created by US-008, called here.
- `apps/runner/src/thread/thread-action-run.ts` — the PUBLISH action.
- `apps/runner/src/thread/thread-live-publish.ts` — `execute`.
- `apps/runner/src/thread/thread-job-run.ts` — `ThreadHostDeps`, the live publish wiring.
- `apps/runner/src/thread/thread-event-writer.ts` — `published`.

**US-011**
- `apps/web/components/fleet/threads/ThreadPublishDialog.vue` — the dialog.
- `apps/web/components/fleet/threads/ThreadActionBar.vue` — the publish event.
- `apps/web/pages/[project]/threads/[id].vue` — `onPublish`.
- `apps/web/lib/thread-controller.ts` — `publish`.
- `apps/web/components/ui/switch/Switch.vue` — the toggle primitive.

**US-012**
- `apps/web/pages/[project]/threads/[id].vue` — where the status renders.
- `apps/web/lib/fleet-jobs.ts` — `safePrUrl`.
- `apps/web/components/fleet/threads/ThreadJobCard.vue` — the job page link pattern.

### Creates

**US-002**
- `apps/api/prisma/migrations/20261225090000_thread_publish_pr/migration.sql` — the new columns.

**US-003**
- `apps/api/src/fleet/threads/dto/publish-thread.dto.ts` — `PublishThreadDto`.

**US-004**
- `apps/api/src/fleet/threads/thread-pr-body.ts` — `buildThreadPrBody`.

**US-005**
- `apps/api/src/fleet/reviews/pr-dispatch-access.service.ts` — `PrDispatchAccessService`.
- `apps/api/src/fleet/threads/thread-pr-review.listener.ts` — `ThreadPrReviewListener`.

**US-007**
- `apps/runner/src/thread/thread-push.ts` — `pushThreadBranch`, `ThreadPushInput`, `ThreadPushOutcome`.

**US-008**
- `apps/runner/src/thread/thread-publish-pr.ts` — `publishThreadPullRequest`, `ThreadPullRequestInput`.

**US-012**
- `apps/web/components/fleet/threads/ThreadPrStatus.vue` — the PR status block.

### Modifies

**US-001**
- `packages/fleet-protocol/src/threads.ts` — adds ThreadPublishedPr, ThreadPrError, ThreadPublishPayload, THREAD_PR_LIMITS, the optional `pr` on the `published` line and the optional ThreadAssign.openPr and prBody.
- `packages/fleet-protocol/src/index.ts` — adds the optional RunnerCapabilities.threadPublishPr flag and exports the new types.
- `apps/api/src/fleet/common/capabilities-core.ts` — validates threadPublishPr strictly and keeps it on the parsed capabilities.
- `apps/api/src/fleet/threads/ingest/thread-line.ts` — the `published` case keeps a valid `pr` and drops an invalid one.
- `apps/api/src/fleet/common/thread-jobs.ts` — mirrors THREAD_PR_LIMITS at runtime for parseThreadLine and buildThreadPrBody (API production code imports only types from @nathapp/fleet-protocol).

**US-002**
- `apps/api/prisma/schema.prisma` — adds the seven ChatThread PR columns and FleetThreadTurn.openPr (default false) and prBody.
- `apps/api/src/fleet/threads/ingest/thread-write-fold.ts` — a `published` line with `pr` sets or clears the PR columns.
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts` — reads prNumber before the fold, maps the PR patch keys and adds `pr` and `previousPrNumber` to the event.
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.spec.ts` — its closed-world event assertion (about line 138) now expects `previousPrNumber: null` and no `pr`; the other fields are unchanged.
- `apps/api/src/fleet/threads/ingest/thread-spec-published.event.ts` — adds `pr` and `previousPrNumber`.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — the row-to-record mapping carries the five PR read fields.
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — adds the PR fields to the thread record.
- `apps/api/src/fleet/threads/dto/thread.dto.ts` — adds the five nullable PR fields to the thread detail DTO.
- `openapi.json` — regenerated for the thread detail DTO.

**US-003**
- `apps/api/src/fleet/threads/threads.controller.ts` — the publish route takes a PublishThreadDto body as its last parameter and adds `openPr: true` to the gated input only when the body asks for it.
- `apps/api/src/fleet/threads/thread-route.commands.ts` — the publish route command parses an optional `openPr` and passes `input.openPr === true` as the fifth argument.
- `apps/api/src/fleet/threads/threads.service.ts` — `publish` takes and forwards `openPr`.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `publish` validates `openPr` and stores the publisher.
- `apps/api/src/fleet/threads/thread-route.commands.spec.ts` — its exact-call assertion on `threads.publish` (about line 169) now expects a fifth argument `false` for an input without `openPr`.
- `apps/api/src/fleet/threads/threads.service.spec.ts` — its exact-call assertions on the repository's `publish` (about lines 597 and 618) now expect a fifth argument `false`.
- `apps/api/src/fleet/threads/threads.controller.spec.ts` — the publish row (about line 76) keeps its `{ id }` input for a call with no body; a new row covers `{ openPr: true }`.
- `apps/api/src/i18n/en/threads.json` — adds `openPrNotAllowed`.
- `apps/api/src/i18n/zh/threads.json` — adds `openPrNotAllowed`.
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — the publish route entry covers the new body.
- `openapi.json` — regenerated for the publish route body.

**US-004**
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — sends `openPr` + `prBody` on the command or stores them on the turn; reads the slug and the publisher's display name; injects IEmailConfig.
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts` — the THREAD ASSIGN carries `openPr` and `prBody` from the turn.
- `apps/api/src/fleet/threads/thread-store.module.ts` — provides what the repository's new IEmailConfig injection needs.
- `apps/api/src/fleet/threads/prisma-chat-thread.publish.spec.ts` — its assertion that a live publish command carries `payload: {}` stays for `openPr` false; the `openPr` true case expects `{ openPr: true, prBody }`.

**US-005**
- `apps/api/src/fleet/reviews/fleet-reviews.module.ts` — provides and exports PrDispatchAccessService.
- `apps/api/src/fleet/threads/threads.module.ts` — imports FleetReviewsModule and registers ThreadPrReviewListener.
- `apps/api/src/fleet/threads/threads.service.ts` — adds `prContext(threadId)` and `recordPrReview(threadId, outcome)`.
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — adds the repository methods behind `prContext` and `recordPrReview`.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — implements those two repository methods.
- `apps/api/src/fleet/jobs/fleet-jobs.service.ts` — the `auditKey` union gains `system.thread-pr-review.dispatch`.
- `apps/api/src/permissions/catalog.ts` — adds `'system.thread-pr-review.dispatch': 'any'` to NEW_KEY_SCOPES; INVENTORY_SCOPE_ROWS and the inventory TSV are not touched.
- `apps/api/src/permissions/catalog.spec.ts` — its NEW_KEY_SCOPES mirror gains `'system.thread-pr-review.dispatch': 'any'`.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — regenerated for the new system key.
- `apps/api/src/permissions/system-writer.decorator.spec.ts` — its writer count grows by one and its class list gains ThreadPrReviewListener.
- `apps/api/src/action-context/audit-coverage.reasons.ts` — registers the `fleet.thread-pr-bookkeeping` reason.

**US-006**
None. US-006 extends `thread-pr-review.listener.ts`, which US-005 creates in this branch; no existing file changes.

**US-007**
- `apps/runner/src/executor/config-job/open-pr.ts` — adds the optional `draft` input and the `created` result field.

**US-008**
None. US-008 only creates `thread-publish-pr.ts`; the files it reads are unchanged.

**US-009**
- `apps/runner/src/supervisor/assign-parser.ts` — the thread section keeps `openPr` and `prBody` and refuses them when malformed or on a non-PUBLISH action.
- `apps/runner/src/thread/thread-published-line.ts` — `publishedLineFits` takes an optional `pr` and bounds it in bytes.
- `apps/runner/src/thread/thread-publish.ts` — `reservePr` adds a worst-case `pr` to the pre-commit line-fit check.
- `apps/runner/src/thread/thread-live-publish.ts` — `command(payload)` validates the payload.
- `apps/runner/src/capabilities/nax-probe.ts` — advertises `threadPublishPr: true`.
- `apps/runner/src/capabilities/nax-probe.spec.ts` — both exact capability objects gain `threadPublishPr: true`; every other flag is unchanged.

**US-010**
- `apps/runner/src/thread/thread-job-run.ts` — ThreadHostDeps gains `publishPullRequest` with its default wiring; ThreadPublishResult gains `pr`; THREAD_PUBLISH passes its payload.
- `apps/runner/src/thread/thread-action-run.ts` — the PUBLISH action passes `reservePr` and calls the PR step when `thread.openPr` is true.
- `apps/runner/src/thread/thread-live-publish.ts` — builds the publish input per command and calls the PR step in `execute`.
- `apps/runner/src/thread/thread-event-writer.ts` — ThreadPublishedLine gains `pr`; `published` writes it and its guard checks it.

**US-011**
- `apps/web/components/fleet/threads/ThreadPublishDialog.vue` — takes the thread, adds the switch, emits `{ openPr }`.
- `apps/web/components/fleet/threads/ThreadActionBar.vue` — passes the thread to the dialog and forwards `{ openPr }`.
- `apps/web/pages/[project]/threads/[id].vue` — `onPublish` passes `openPr` to `controller.publish`.
- `apps/web/lib/thread-controller.ts` — `publish(openPr?)` posts `{ openPr: true }` when true, `{}` otherwise.
- `apps/web/lib/thread-types.ts` — adds the five PR fields to ThreadDetailDto as optional nullable fields.
- `apps/web/i18n/locales/en.json` — adds `fleet.threads.handoff.publishDialog.openPr` and `openPrExisting`.
- `apps/web/i18n/locales/zh.json` — adds the same two keys.
- `apps/web/tests/components/thread-action-bar.spec.ts` — its publish-confirm assertion now expects the `publish` event to carry `{ openPr }`.

**US-012**
- `apps/web/pages/[project]/threads/[id].vue` — renders ThreadPrStatus for every reader.
- `apps/web/i18n/locales/en.json` — adds `fleet.threads.pr.link`, `fleet.threads.pr.reviewJob`, `fleet.threads.pr.errors.*` and `fleet.threads.pr.reviewErrors.*`.
- `apps/web/i18n/locales/zh.json` — adds the same keys.

### Seams

- US-007 → US-008: `pushThreadBranch` and the `openPullRequest` `draft` / `created` contract (US-008 AC-3 to AC-6).
- US-008 → US-010: `publishThreadPullRequest` through `ThreadHostDeps.publishPullRequest` (US-010 AC-1 to AC-4).
- US-009 → US-010: `reservePr` and the validated live payload reach `publishThreadDocs` and the PR step (US-010 AC-9, AC-10).
- US-002 → US-005: `ThreadSpecPublishedEvent.pr` / `previousPrNumber` from the ingest (US-005 AC-6, AC-7).
- US-004 → US-009 (wire): `{ openPr: true, prBody }` on the command and the ASSIGN (US-009 AC-1 to AC-7).
- US-011: the page forwards the action bar's `{ openPr }` to the controller (US-011 AC-9).

## Acceptance Criteria

### US-001

1. [unit] `parseCapabilitiesCore` keeps `threadPublishPr: true` when the raw report has `threadPublishPr: true`.
2. [unit] `parseCapabilitiesCore` returns no `threadPublishPr` key when the raw report has none.
3. [unit] `parseCapabilitiesCore` throws `CapabilityValidationError` when the raw report has `threadPublishPr: false`.
4. [unit] `parseThreadLine` on a `published` line with `pr: { url: "https://github.com/o/r/pull/7", number: 7, created: true }` returns the line with that `pr`.
5. [unit] `parseThreadLine` on a `published` line with `pr: { url: "http://git.local/g/r/-/merge_requests/3", number: 3, created: false }` returns the line with that `pr`.
6. [unit] `parseThreadLine` on a `published` line with `pr: { error: "pr_failed", detail: "gh failed" }` returns the line with that `pr`.
7. [unit] `parseThreadLine` on a `published` line whose `pr.error` is `"bogus"` returns the line without `pr`.
8. [unit] `parseThreadLine` on a `published` line whose `pr.url` is `"javascript:alert(1)"` returns the line without `pr`.
9. [unit] `parseThreadLine` on a `published` line whose `pr.url` is 513 characters long returns the line without `pr`.
10. [unit] `parseThreadLine` on a `published` line whose `pr` has both `url` and `error` returns the line without `pr`.
11. [unit] `parseThreadLine` on a `published` line whose `pr.number` is `2147483648` returns the line without `pr`.
12. [unit] `parseThreadLine` on a `published` line whose `pr.created` is `"yes"` returns the line without `pr`.
13. [unit] `parseThreadLine` on a `published` line whose `pr.detail` is an empty string returns the line without `pr`.
14. [unit] `parseThreadLine` on a `published` line with no `pr` returns a line with no `pr` key.
15. [unit] `THREAD_PR_LIMITS` imported from `@nathapp/fleet-protocol` equals `{ maxBodyChars: 4000, maxUrlChars: 512, maxDetailChars: 500, maxNumber: 2147483647 }`.

### US-002

1. [unit] `writeLinePatch` for a `published` line with `pr: { url, number: 7, created: true }` returns `prUrl` = url, `prNumber` = 7 and `prError` = null besides the existing published keys.
2. [unit] `writeLinePatch` for a `published` line with `pr: { error: "push_rejected" }` returns `prError` = `"push_rejected"` and no `prUrl` or `prNumber` key.
3. [unit] `writeLinePatch` for a `published` line without `pr` returns no `prUrl`, `prNumber` or `prError` key.
4. [integration] Ingesting a `published` line with `pr: { url, number: 7, created: true }` through `PrismaThreadIngestRepository` leaves the thread row with that `prUrl` and `prNumber` 7.
5. [integration] Ingesting a `published` line with `pr: { error: "push_failed" }` for a thread whose `prUrl` is set keeps `prUrl` and `prNumber` and sets `prError` = `"push_failed"`.
6. [integration] The `THREAD_SPEC_PUBLISHED` event after ingesting a `published` line with `pr` for a thread with no PR carries that `pr` and `previousPrNumber` = null.
7. [integration] The `THREAD_SPEC_PUBLISHED` event after ingesting a `published` line for a thread whose `prNumber` was 7 carries `previousPrNumber` = 7.
8. [integration] A `FleetThreadTurn` created without `openPr` reads back with `openPr` = false and `prBody` = null.
9. [integration] `GET /projects/:slug/threads/:id` for a thread stored with `prUrl`, `prNumber` 7, `prReviewJobId` "J1" answers those values under the same names.
10. [integration] `GET /projects/:slug/threads/:id` for a thread with no PR answers `prUrl`, `prNumber`, `prError`, `prReviewJobId` and `prReviewError` as null.

### US-003

1. [integration] `POST /projects/:slug/threads/:id/publish` with no body on a live REPO thread creates a `THREAD_PUBLISH` command with payload `{}`.
2. [integration] `POST /projects/:slug/threads/:id/publish` with `{ "openPr": "yes" }` answers 400 and creates no command or job.
3. [integration] `POST /projects/:slug/threads/:id/publish` with `{ "openPr": true }` on a `read` thread answers 400 with message key `threads.openPrNotAllowed` and creates no command or job.
4. [integration] `POST /projects/:slug/threads/:id/publish` with `{ "openPr": true }` when the thread runner's capabilities lack `threadPublishPr` answers 409 `threads.runnerOutdated` and creates no command or job.
5. [integration] An accepted `{ "openPr": true }` publish on a `full` thread stores the caller's id as `prRequestedById` and type as `prRequestedByType` on the thread.
6. [integration] A publish without `openPr` leaves `prRequestedById` unchanged.
7. [integration] An approval-gated publish with `{ "openPr": true }` stores `openPr: true` in the approval request input.
8. [unit] The `thread.publish` route command for input `{ slug, projectId, id, openPr: true }` calls `ThreadsService.publish` with `true` as its fifth argument.
9. [unit] `ThreadsController.publish` with body `{ openPr: true }` passes a gated input containing `openPr: true`.

### US-004

1. [unit] `buildThreadPrBody` with `webPublicUrl` "https://koda.example", slug "web" and thread id "T1" returns text containing `https://koda.example/web/threads/T1`.
2. [unit] `buildThreadPrBody` with `webPublicUrl` null returns text with no `http` URL.
3. [unit] `buildThreadPrBody` returns text containing the line "Opened as a draft by koda from a thread.".
4. [unit] `buildThreadPrBody` with title "fix @team bug" returns text in which the `@` is followed by U+200B.
5. [unit] `buildThreadPrBody` with a publisher name "@alice" returns text in which the `@` is followed by U+200B.
6. [unit] `buildThreadPrBody` with title "Fixes #12" returns text in which the `#` is followed by U+200B.
7. [unit] `buildThreadPrBody` with a 5,000-character title and a `webPublicUrl` returns text of at most 4,000 characters that still contains the thread URL and the "Opened as a draft" line.
8. [integration] `POST /projects/:slug/threads/:id/publish` with `{ "openPr": true }` on a live `full` REPO thread creates a `THREAD_PUBLISH` command whose payload is `{ openPr: true, prBody }`, where `prBody` contains the thread's title.
9. [integration] `POST /projects/:slug/threads/:id/publish` with `{ "openPr": true }` on an `ask` REPO thread with no live session creates a PUBLISH job whose `FleetThreadTurn` has `openPr` = true and a `prBody` containing the thread's title.
10. [integration] The ASSIGN built for that PUBLISH job carries `thread.openPr` = true and `thread.prBody` equal to the turn's `prBody`.
11. [integration] The ASSIGN for a PUBLISH job created without `openPr` has no `openPr` and no `prBody` key on `thread`.

### US-005

1. [unit] `PrDispatchAccessService.mayDispatchOnBehalf` returns true for a principal whose access exists, is not disabled, and whose effective keys in the project include `fleet.job.dispatch`.
2. [unit] `PrDispatchAccessService.mayDispatchOnBehalf` returns false when the effective keys lack `fleet.job.dispatch`.
3. [unit] `PrDispatchAccessService.mayDispatchOnBehalf` returns false when the principal access reports `disabled: true`.
4. [unit] Decorating a class with `@SystemWriter('system.thread-pr-review.dispatch')` does not throw.
5. [unit] `ThreadPrReviewListener` passes `{ auditKey: 'system.thread-pr-review.dispatch' }` to `FleetJobsService.dispatch`.
6. [integration] Ingesting a `published` line with `pr: { url, number: 7, created: true }` for a thread whose `prNumber` was null and whose publisher may dispatch calls `FleetJobsService.dispatch` once with actor `prRequestedById` and `{ command: "REVIEW", repoId: <thread repo>, prNumber: 7, profiles: <repo autoReviewProfiles>, maxCostUsd: <repo autoReviewMaxCostUsd as a number> }`.
7. [integration] Ingesting a second `published` line with `pr.number` 7 for the same thread does not call `FleetJobsService.dispatch` again.
8. [integration] After the dispatch, the thread's `prReviewJobId` equals the dispatched job id and `prReviewError` is null.
9. [integration] Ingesting a `published` line with `pr: { error: "pr_failed" }` does not call `FleetJobsService.dispatch`.
10. [integration] Ingesting a `published` line with no `pr` does not call `FleetJobsService.dispatch`.
11. [integration] For a thread whose first `published` line carried `pr: { error: "push_rejected" }`, ingesting a later line with `pr: { url, number: 7, created: true }` calls `FleetJobsService.dispatch` once.
12. [unit] `ThreadsService.prContext` for a thread whose repo row was deleted returns `repoId` null.

### US-006

1. [unit] `ThreadPrReviewListener` for a first-PR event whose publisher `mayDispatchOnBehalf` returns false records `prReviewError` = `"not_allowed"`.
2. [unit] `ThreadPrReviewListener` for a first-PR event whose publisher `mayDispatchOnBehalf` returns false does not call `dispatch`.
3. [unit] `ThreadPrReviewListener` for a first-PR event whose `prContext.requestedBy` is null records `prReviewError` = `"not_allowed"`.
4. [unit] `ThreadPrReviewListener` for a first-PR event whose `prContext.repoId` is null records `prReviewError` = `"dispatch_refused"` and does not call `dispatch`.
5. [unit] `ThreadPrReviewListener` when `dispatch` throws `BudgetPausedException` records `prReviewError` = `"budget_paused"`.
6. [unit] `ThreadPrReviewListener` when `dispatch` throws `ConflictAppException` records `prReviewError` = `"dispatch_refused"`.
7. [unit] `ThreadPrReviewListener` when `dispatch` throws `ValidationAppException` records `prReviewError` = `"dispatch_refused"`.
8. [unit] `ThreadPrReviewListener` when `dispatch` throws `NotFoundAppException` records `prReviewError` = `"dispatch_refused"`.
9. [unit] `ThreadPrReviewListener` when `dispatch` throws `FleetDispatchException` records `prReviewError` = `"dispatch_refused"`.
10. [unit] `ThreadPrReviewListener` when `dispatch` throws a plain `Error("secret-text")` records `prReviewError` = `"dispatch_failed"`.
11. [unit] `ThreadPrReviewListener` when `dispatch` throws a plain `Error("secret-text")` logs a warning that names `Error` and does not include "secret-text".
12. [integration] Ingesting a first-PR `published` line for a thread whose publisher lacks `fleet.job.dispatch`, with the real `runAsSystemWriter` and audit coverage in `throw` mode, completes without throwing and leaves `prReviewError` = `"not_allowed"` on the thread.

### US-007

1. [unit] `openPullRequest` with `provider: "github"` and `draft: true` runs a `gh pr create` argv that includes `--draft`.
2. [unit] `openPullRequest` with `provider: "gitlab"` and `draft: true` runs a `glab mr create` argv that includes `--draft`.
3. [unit] `openPullRequest` without `draft` runs a create argv without `--draft`.
4. [unit] `openPullRequest` returns `created: true` when the create call prints a URL.
5. [unit] `openPullRequest` returns `created: false` when the create call fails and the existing-PR lookup returns a URL.
6. [unit] `pushThreadBranch` runs `git push origin refs/heads/feat/<f>:refs/heads/feat/<f>` in the worktree with the given credential helper.
7. [unit] `pushThreadBranch` never passes `--force`, `-f` or `--force-with-lease` to git.
8. [unit] `pushThreadBranch` returns `{ kind: "pushed" }` when git exits 0.
9. [unit] `pushThreadBranch` returns `{ kind: "rejected" }` after one attempt when the push stderr contains `non-fast-forward`.
10. [unit] `pushThreadBranch` returns `{ kind: "no_credentials" }` when the push stderr is an auth failure as `isAuthFailure` classifies it.
11. [unit] `pushThreadBranch` makes 3 attempts, sleeping 2000 ms then 8000 ms through the injected `sleep`, when every push fails with another error.
12. [unit] `pushThreadBranch` returns `{ kind: "failed", detail }` with a detail of at most 500 characters in which the value of a `*_TOKEN` environment variable set by the test (and restored after it) is masked.

### US-008

1. [unit] `publishThreadPullRequest` calls `credentials.acquire` with the job row and `wait: true` before any git command.
2. [unit] `publishThreadPullRequest` calls `credentials.release` with the job row after the PR step.
3. [unit] `publishThreadPullRequest` passes the acquired `helper` to `pushThreadBranch`.
4. [unit] `publishThreadPullRequest` calls `openPullRequest` with `base` = `row.assign.ref`, `head` = `feat/<feature>`, `repoSlug` = `<owner>/<name>`, the given `title` and `prBody`, and `draft: true`.
5. [unit] When `openPullRequest` returns `{ ok: true, url: "https://github.com/o/r/pull/12", created: true }`, `publishThreadPullRequest` returns `{ url, number: 12, created: true }`.
6. [unit] When `openPullRequest` returns `{ ok: true, url: "https://gitlab.com/g/r/-/merge_requests/5", created: false }`, `publishThreadPullRequest` returns `{ url, number: 5, created: false }`.
7. [unit] When `openPullRequest` returns `{ ok: true, url: "https://github.com/o/r/compare/x" }`, `publishThreadPullRequest` returns `{ error: "pr_failed", detail: "unexpected PR URL" }`.
8. [unit] When `credentials.acquire` returns `{ ok: false }`, `publishThreadPullRequest` returns `{ error: "no_credentials" }` and runs no git or tool command.
9. [unit] When `pushThreadBranch` returns `{ kind: "rejected" }`, `publishThreadPullRequest` returns `{ error: "push_rejected" }` and does not call `openPullRequest`.
10. [unit] When `pushThreadBranch` returns `{ kind: "failed", detail }`, `publishThreadPullRequest` returns `{ error: "push_failed", detail }`.
11. [unit] When `openPullRequest` returns `{ ok: false }`, `publishThreadPullRequest` returns `{ error: "pr_failed" }` with a detail of at most 500 characters.
12. [unit] When `runTool` throws `DeadlineError`, `publishThreadPullRequest` returns `{ error: "pr_failed", detail: "timed out" }`.
13. [unit] When `runTool` throws `StoppedError`, `publishThreadPullRequest` rejects with that `StoppedError` after calling `credentials.release`.
14. [unit] When `credentials.release` throws, `publishThreadPullRequest` still returns the outcome it reached and calls the injected logger's `warn`.
15. [unit] `publishThreadPullRequest` runs `gh` / `glab` with an environment whose `PATH` starts with the acquired `binDir`.

### US-009

1. [unit] `parseAssign` keeps `thread.openPr` = true and `thread.prBody` for a PUBLISH ASSIGN that carries both.
2. [unit] `parseAssign` refuses a PUBLISH ASSIGN whose `thread.openPr` is true and has no `prBody`.
3. [unit] `parseAssign` refuses a SESSION ASSIGN that carries `thread.openPr`.
4. [unit] `parseAssign` refuses an ASSIGN whose `thread.prBody` is longer than 4,000 characters.
5. [unit] `ThreadLivePublish.command({ openPr: true })` with no `prBody` returns `{ result: "rejected", detail: "bad_payload" }`.
6. [unit] `ThreadLivePublish.command({ openPr: "yes", prBody: "b" })` returns `{ result: "rejected", detail: "bad_payload" }`.
7. [unit] `ThreadLivePublish.command({})` with no turn running returns `{ result: "ok" }`.
8. [unit] `publishedLineFits` returns false when `pr.detail` is longer than 500 characters.
9. [unit] `publishedLineFits` returns false when a `pr` with a 500-character detail of 4-byte characters makes the serialized line exceed `THREAD_STREAM_LIMITS.lineMaxBytes`.
10. [unit] `publishThreadDocs` with `reservePr: true` and a path set that fits without a `pr` but not with a worst-case `pr` returns `{ ok: false }` and creates no commit.
11. [unit] The capability report built by the runner's nax probe includes `threadPublishPr: true`.

### US-010

1. [integration] A PUBLISH THREAD job whose ASSIGN has `thread.openPr` true, run through `ThreadJobRun.start`, calls `host.publishPullRequest` once, after `publishThreadDocs` succeeds, with `prBody` from the ASSIGN.
2. [integration] A live session receiving `ThreadJobRun.command('THREAD_PUBLISH', { openPr: true, prBody: "b" })` calls `host.publishPullRequest` once with `prBody` "b".
3. [integration] A live session receiving `ThreadJobRun.command('THREAD_PUBLISH', {})` publishes without calling `host.publishPullRequest`.
4. [integration] A PUBLISH job whose ASSIGN has no `openPr` publishes without calling `host.publishPullRequest`.
5. [integration] When `publishThreadDocs` fails on a publish with `openPr` true, the stream gets `publish_failed` and `host.publishPullRequest` is not called.
6. [integration] When `host.publishPullRequest` returns `{ url, number: 12, created: true }`, the `published` line on the stream carries that `pr`.
7. [integration] When `host.publishPullRequest` returns `{ error: "push_rejected" }`, the stream gets a `published` line carrying `pr: { error: "push_rejected" }` and no `publish_failed` line.
8. [integration] When the PUBLISH job is halted while `host.publishPullRequest` is pending, no `published` line is written.
9. [integration] A PUBLISH job whose ASSIGN has `thread.openPr` true calls `host.publish` with `reservePr: true`.
10. [integration] A live session receiving `THREAD_PUBLISH` with `{ openPr: true, prBody: "b" }` calls `host.publish` with `reservePr: true`, and one receiving `{}` calls it without `reservePr`.

### US-011

1. [unit] `ThreadPublishDialog` for a REPO thread in `full` mode renders the switch `thread-publish-open-pr`, on.
2. [unit] `ThreadPublishDialog` for a REPO thread in `ask` mode renders the switch, on.
3. [unit] `ThreadPublishDialog` for a REPO thread in `read` mode renders no switch.
4. [unit] `ThreadPublishDialog` for a thread with `prUrl` set labels the switch with key `fleet.threads.handoff.publishDialog.openPrExisting`.
5. [unit] Confirming `ThreadPublishDialog` with the switch on emits `confirm` with `{ openPr: true }`.
6. [unit] Confirming `ThreadPublishDialog` with the switch off emits `confirm` with `{ openPr: false }`.
7. [unit] Confirming `ThreadPublishDialog` for a `read` thread emits `confirm` with `{ openPr: false }`.
8. [unit] `ThreadActionBar` emits `publish` with the `{ openPr }` its dialog confirmed.
9. [unit] The thread page, receiving `publish` with `{ openPr: true }` from `ThreadActionBar`, calls `controller.publish(true)`.
10. [unit] The thread controller's `publish(true)` posts `{ openPr: true }` to `<threadPath>/publish`.
11. [unit] The thread controller's `publish()` posts `{}` to `<threadPath>/publish`.

### US-012

1. [unit] `ThreadPrStatus` for `prUrl` "https://github.com/o/r/pull/7" and `prNumber` 7 renders a link to that URL whose text contains "#7".
2. [unit] `ThreadPrStatus` for `prUrl` "javascript:alert(1)" renders no link.
3. [unit] `ThreadPrStatus` for slug "web" and `prReviewJobId` "J1" renders a link to `/web/fleet/jobs/J1`.
4. [unit] `ThreadPrStatus` for `prError` "push_rejected" renders the text of key `fleet.threads.pr.errors.push_rejected`.
5. [unit] `ThreadPrStatus` for `prReviewError` "not_allowed" renders the text of key `fleet.threads.pr.reviewErrors.not_allowed`.
6. [unit] `ThreadPrStatus` for a thread with all five PR fields null renders nothing.
7. [unit] The thread page renders `ThreadPrStatus` for a viewer who is not the thread's creator.
8. [unit] Every `fleet.threads.pr.*` key `ThreadPrStatus` uses exists in both `en.json` and `zh.json`.
