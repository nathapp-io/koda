# SPEC: PR comment commands, thread move, and the v0.5.6 review follow-ups

## Summary

One feature, three parts, all owner-ruled on 2026-12-10:

1. **PR comment commands (gap G6).** A person with write access types `/koda review` or `/koda fix` in a GitHub PR
   comment or a GitLab merge request note. koda dispatches a `REVIEW` or `FIX` job for that one PR, on the repo's
   comment-command switch, as the principal who turned that switch on, and replies on the PR.
2. **Thread move (decision D12, option A).** A thread whose pinned runner is offline or disabled can be moved by hand.
   A thread with no runner pinned but an earlier session (its runner was deleted, or it was moved) starts its next
   turn as a fresh agent session on any eligible runner, and koda hands that session the visible conversation as
   background, because the agent's own transcript and any unpublished code stay on the old runner.
3. **The open findings of `docs/20261206-review-unreleased-v0.5.6-main.md`:** STEER-BUG-3 (a steered message shows
   below the reply it changed), COST-BUG-1 (pinned as correct: Codex input excludes cached tokens), and the seventeen
   LOW findings (STEER-BUG-4, STEER-SEC-1, COST-BUG-5, STEER-BUG-6, STEER-ENH-1, STEER-PERF-1, PUBLISH-BUG-2,
   PUBLISH-BUG-3, PUBLISH-ENH-1, PUBLISH-ENH-2, PUBLISH-ENH-3, REVIEW-BUG-4, REVIEW-BUG-5, REVIEW-SEC-1,
   REVIEW-ENH-2, REVIEW-ENH-3, REVIEW-MEM-1).

## Motivation

- koda's bot reacts only to `pull_request`, `issues.opened` and `push`. Nobody can ask it for a review or a fix from a
  PR. Review and fix already exist as jobs (`nax bot review` / `nax bot fix` on a runner,
  `apps/runner/src/executor/nax-process.ts:37,72`); only the trigger is missing.
- A thread is pinned to its first runner for life (`ChatThread.runnerId`, every turn job carries
  `pinnedRunnerId: thread.runnerId`). When that runner dies the thread cannot be used again (gap G24, found live on
  2026-12-04). The runner keeps the agent transcript on its own disk (`ThreadSessionFactory.transcriptStore`,
  `createFileTranscriptStore(threadTranscriptDir(homeDir, threadId))`), so a move cannot resume the old session.
  `ChatThread.runnerId` is `onDelete: SetNull`, so a deleted runner already leaves a thread unpinned, and its next turn
  today asks a new runner to resume a session that runner never had.
- All nineteen review findings were re-checked against `main` at v0.5.9: every one is still present.
- COST-BUG-1 evidence: koda-test has an ACP Codex thread with `tokens.input = 52274` and `tokens.cacheRead = 168064`.
  If input included the cached share, input could never be smaller than cacheRead, so the estimate does not count
  cached tokens twice. Since #599 the estimate counts toward the spending cap, so the non-overlap is pinned by a test.

## Design

### Owner decisions (2026-12-10)

- Comment commands: `/koda review` and `/koda fix`, on PRs and merge requests only, GitHub and GitLab.
- Identity: option B. A command runs on behalf of the principal who switched comment commands on for the repo,
  re-validated like the auto-review enabler. The commenter must have write access on the forge (GitHub role admin,
  maintain or write; GitLab access level 30 or more). The commenter's login is recorded. No link between forge
  accounts and koda users is built.
- Comment commands have their own per-repo switch, off by default, separate from `autoReview`.
- Thread move: option A. A manual Move action; a fresh session plus the visible conversation; a warning that
  unpublished changes stay on the old runner.
- STEER-BUG-3: show the steered message inside the turn it changed (not "accept the order").
- PUBLISH-ENH-1: koda stores no repo visibility, so the koda link in a thread PR body gets a per-project switch.

### Calls made while writing this spec

- A comment command reviews or fixes only the PR it was typed on, never the repo's other open PRs.
- A comment `REVIEW` neither reads nor writes `FleetPrReview` claims. A person asking for a review gets one, even for a
  head auto-review already reviewed. The active-job index (409 `fleet.jobs`) still refuses a second `REVIEW` while
  one runs for the PR. A comment `FIX` that pushes gets the existing automatic follow-up `REVIEW`
  (`FixFollowUpSubscriber`), as any FIX does.
- Comment commands spend slots of the shared `ReviewDispatchLimiter` window, like auto-review, and use the repo's
  `autoReviewProfiles` and `autoReviewMaxCostUsd`.
- A command on a fork PR is refused, because auto-review skips forks and a FIX cannot push to a fork.
- Draft PRs are accepted: a person asked explicitly.
- A repo with the switch off ignores commands silently. A reply on a repo that never opted in would be noise.
- A commenter without write access gets no reply (`refused:not_allowed` is recorded only), so outsiders on a public PR
  cannot make koda post.
- Loop guard: every koda reply starts with `koda:`, so a reply can never parse as a command. GitHub comments whose
  `sender.type` is `Bot` are ignored as well.
- Redelivery guard: one `FleetPrCommand` row per `(repoId, commentId)`. A second delivery of the same comment, a
  GitHub retry or a GitLab note edit (same note id), does nothing. The insert is the dedup pre-check, so it is awaited
  inside the webhook request and a database error answers 5xx (`.nax/rules/api-webhooks.md`); only the work after it
  runs in the background.
- The work after acceptance runs as a system writer: `@SystemWriter('system.pr-command.dispatch')` on
  `PrCommandService`. The whole of `process` runs inside `runAsSystemWriter(this, fn)`, so every write it makes (the
  gate's turn-off audit, the settle bookkeeping) carries component `pr-command`. The dispatch call inside it runs in a
  nested `runAsSystemWriter(this, fn, { onBehalfOf: enabler })`, so the job's requester is the enabler with its real
  principal type.
- The writer check runs before the enabler gate, so a commenter without write access never gets any reply, whatever
  the switch's state.
- Thread move permission: the same rule as end-session (`thread.end-session`: the creator, or the any-row key) on both
  the project and the workspace route, because a move also ends the session.
- The move checks first and cancels second: the read-only eligibility checks (archived, no runner, runner still
  available) run before anything is cancelled, so a refused move never destroys a queued turn. Only then does it reuse
  Stop's cancel for an unstarted SESSION turn (QUEUED or ASSIGNED): `unstartedTurnJob` + `cancelUnstartedTurn`, whose
  messages end `errored` with `cancelled`, as a Stop leaves them. `cancelUnstartedTurn` gains an optional
  `{ action, summary }` so the move audits the cancel as `threadAuditKey('end-session', workspace)` with summary
  `move cancelled the queued turn`; Stop keeps its own. The move itself then locks job before thread (the repository's
  lock order), re-checks everything, and refuses while any turn job is still active.
- A thread whose runner died while its session job was RUNNING stays unmovable until the server ends that job: the
  sweeper crashes a held job after `FLEET_JOB_CRASH_SEC` (default 300 s), later than the 90 s offline mark. Until then
  `movable` is false and the move answers `threads.turnRunning`.
- Publish and Discard need the old worktree, so they keep refusing while `runnerId` is null (`threads.nothingToPublish`,
  `threads.nothingToDiscard`, existing behaviour).
- The fresh-session rule needs no new flag: a SESSION turn created while `runnerId` is null and an earlier SESSION
  turn exists starts with `resume: false` and the handoff. The pin is written when a runner takes the job
  (`pinThreadRunner`), so every later turn resumes on that runner as before.
- The handoff rides in the turn's `instructions` (`FleetThreadTurn.instructions` -> `ThreadAssign.instructions`). No
  protocol or runner change is needed: with `resume: false` the runner creates a fresh session with those
  instructions (`ThreadSessionFactory.start`).

### Limits and constants

| Name | Value | Where |
|:--|:--|:--|
| `PR_COMMAND_FIRST_LINE_MAX` | 200 | `apps/api/src/fleet/reviews/pr-command.ts`: longest first line still parsed |
| `GITLAB_DEVELOPER_ACCESS` | 30 | existing, `apps/api/src/fleet/git-broker/gitlab-access-checker.ts` |
| `WRITER_ROLES` | `admin`, `maintain`, `write` | existing in `review-event.minter.ts`, exported and reused |
| `THREAD_MOVE_HANDOFF_MAX_CHARS` | 24000 | `apps/api/src/fleet/threads/thread-move-handoff.ts`: total handoff text |
| `THREAD_MOVE_HANDOFF_MESSAGE_MAX_CHARS` | 4000 | same file: one message's text before it is cut |
| offline rule | `isRunnerOnline(lastSeenAt, now, runnerOfflineSec)` false | existing `fleet/common/runner-online.ts`, `FLEET_RUNNER_OFFLINE_SEC` default 90 |

### Types (each name defined once)

```ts
// apps/api/src/fleet/reviews/pr-command.ts
export type PrCommand = 'review' | 'fix';
export function parsePrCommand(body: string): PrCommand | null;

export interface PrCommandDelivery {
  repoId: string;
  prNumber: number;
  commentId: string;      // GitHub comment.id or GitLab object_attributes.id, as a decimal string
  body: string;
  authorLogin: string;    // GitHub comment.user.login or GitLab user.username
  authorIsBot: boolean;   // GitHub sender.type === 'Bot'; always false for GitLab
}

/** What `accept` hands to `process`: the delivery, its parsed command and its ledger row. */
export interface AcceptedPrCommand { delivery: PrCommandDelivery; command: PrCommand; commandId: string }

// apps/api/src/fleet/reviews/domain/fleet-pr-command.domain.ts
export const FLEET_PR_COMMAND_REPOSITORY = Symbol('FLEET_PR_COMMAND_REPOSITORY');
export type PrCommandOutcome =
  | 'dispatched'
  | 'refused:not_enabled' | 'refused:not_allowed' | 'refused:not_open' | 'refused:fork'
  | 'refused:busy' | 'refused:already_running' | 'refused:budget_paused'
  | 'failed:forge_lookup' | 'failed:dispatch';
```

### Integration

Read only (verified on `main` at v0.5.9):

- `FleetGithubReviewWebhookController.acceptDelivery` (`apps/api/src/fleet/reviews/fleet-github-review-webhook.controller.ts`)
  authenticates with `verifyHubSignature`, requires `X-GitHub-Event`, runs under `runAsSystem('pr-review', ...)`,
  returns `accepted()` for everything it does not act on, and hands work off with `void this.scheduler.request(...)`.
- `FleetGitlabReviewWebhookController.acceptDelivery` (`fleet-gitlab-review-webhook.controller.ts`) authenticates
  through `authenticatedRepo(repoId, token)` and acts only on `object_kind === 'merge_request'`.
- `EnablerGate.check(repo)` (`reviews/enabler-gate.ts`, provided by `FleetReviewsModule`) re-validates
  `autoReviewEnabledById/Type` with `mayDispatch(access, keys)` and on failure calls
  `FleetReposService.disableAutoReview(repo.id, 'enabler_lost_access', id)`.
- `runAsSystemWriter(writer, fn, { onBehalfOf })` (`action-context/action-context.ts`), used by `FleetPrReviewPass`.
- `ReviewDispatchLimiter.record(now): boolean` and `release(): void` (`reviews/review-dispatch-limiter.ts`).
- `FleetJobsService.dispatch(actorId, projectId, dto, opts)` (`jobs/fleet-jobs.service.ts`); `REVIEW` and `FIX` need
  `repoId`, `prNumber`, `maxCostUsd` (`jobs/dispatch-input.ts`).
- `GitHubAppClient.getRepoRole(token, owner, name, login)`, `listOpenPullRequests(token, owner, name)` (first 100 open
  PRs), `mintInstallationToken(installationId, repoName)`, `commentOnPullRequest(installationId, owner, name, number, body, opts?)`.
- `GitLabAccessChecker.getMemberAccessLevel(access, username)`, `listOpenMergeRequests(access, fullName)`,
  `commentOnMergeRequest(access, iid, body)`, always called through `GitLabRepoCredentials.call(repo, mode, fn)`
  (`'read'` for lookups, `'write'` for the reply, as `pr-attribution.service.ts` does).
- `OpenPullRequest` has `number`, `headSha`, `draft`, `headRepoFullName`, `updatedAt`.
- `isRunnerOnline` (`fleet/common/runner-online.ts`); `cancelUnstartedTurn` (`threads/thread-stop.ts`) and
  `PrismaChatThreadRepository.unstartedTurnJob`, as `ThreadsService.stop` uses them.
- `ThreadSessionFactory.start` (`apps/runner/src/thread/session-factory.ts`): `resume: false` creates a fresh session
  with `instructions`.

Changed. The **Baseline** only locates the code; the **Target** is the interface to implement.

- `PrismaChatThreadRepository.createThreadJob` (`apps/api/src/fleet/threads/prisma-chat-thread.repository.ts`)
  - Baseline: `resume: action === 'SESSION' && previousSession !== null`, `instructions: target.instructions`.
  - Target: with `fresh = action === 'SESSION' && previousSession !== null && thread.runnerId === null`,
    `resume: action === 'SESSION' && previousSession !== null && !fresh`. When `fresh`, `instructions` is
    `target.instructions`, a blank line, and `buildMoveHandoff(...)`.
- `foldSteerResult` (`apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts`)
  - Baseline: `foldSteerResult(threadId, line)` acts only on a `steering` message.
  - Target: `foldSteerResult(threadId, jobId, line)`. On `applied: true` it also takes a `waiting` message (late
    verdict, STEER-BUG-6). On every `applied: true` it writes the message's `turnId` (STEER-BUG-3).
- `buildThreadPrBody` (`apps/api/src/fleet/threads/thread-pr-body.ts`)
  - Baseline: `buildThreadPrBody({ title, publisherName, slug, threadId, webPublicUrl })`.
  - Target: the same input plus `linkKoda: boolean`. A URL after a closing keyword is wrapped in backticks.
- `pushThreadBranch` (`apps/runner/src/thread/thread-push.ts`)
  - Baseline: `ThreadPushInput` has no cancellation; the outcome has `pushed | rejected | no_credentials | failed`.
  - Target: `ThreadPushInput.isCancelled: () => boolean`, and a new outcome `{ kind: 'stopped' }`.
- `loadBundledCatalog` (`apps/runner/src/thread/cost-estimate.ts`): same signature; a rejected load is not cached.
- `ReviewSleep` and `reviewSleep` (`apps/api/src/fleet/reviews/review-dispatch-limiter.ts`)
  - Baseline: `type ReviewSleep = (ms: number) => Promise<void>`, `reviewSleep(ms)`.
  - Target: `type ReviewSleep = (ms: number, signal?: AbortSignal) => Promise<void>`. `reviewSleep(ms, signal?)` has
    its timer `unref`'d, and an aborted signal resolves it at once.
- `WRITER_ROLES` (`apps/api/src/fleet/reviews/review-event.minter.ts`): unchanged value, now exported.

### API behaviour: comment commands

`parsePrCommand(body)`: take the first line that is not blank. Trim it. If it is longer than
`PR_COMMAND_FIRST_LINE_MAX`, the answer is null. Compare it case-insensitively with exactly `/koda review` or
`/koda fix` (one or more spaces between the words). Anything else, including trailing text, is null.

`PrCommandService.accept(delivery): Promise<AcceptedPrCommand | null>` is awaited by the webhook:

1. `parsePrCommand(body)` is null, or `authorIsBot` -> null. Nothing is written.
2. `FleetReposService.findCommentCommandRepo(repoId)` returns null when the repo is gone, its project is soft-deleted,
   or `commentCommands` is false -> null.
3. `insertCommand(...)` inside `bookkeeping('fleet.pr-command-bookkeeping', ...)`. A unique violation on
   `(repoId, commentId)` is a redelivery -> null. Any other error propagates, and the webhook answers 5xx.
4. Otherwise it returns the `AcceptedPrCommand`.

`PrCommandService.process(accepted): Promise<void>` runs in the background inside `runAsSystemWriter(this, ...)` and
never throws. It runs these steps in order; the first step that ends the command decides the outcome:

1. The commenter is not a writer -> `refused:not_allowed`, no reply. A lookup that throws -> `failed:forge_lookup`,
   no reply. On GitHub, `isWriter` reads the role with a token from `mintInstallationToken(repo.githubInstallationId, repo.name)`.
2. `CommentCommandEnablerGate.check(repo)` is null -> `refused:not_enabled`, reply.
3. `openPr` answers `not_open` -> `refused:not_open`, reply. It answers `fork` -> `refused:fork`, reply. A listing
   that throws -> `failed:forge_lookup`, no reply.
4. `limiter.record(now)` is false -> `refused:busy`, reply.
5. Inside a nested `runAsSystemWriter(this, ..., { onBehalfOf: enabler })`:
   `jobs.dispatch(enabler.id, repo.projectId, { command: 'REVIEW' | 'FIX', repoId, prNumber, profiles: repo.autoReviewProfiles, maxCostUsd: Number(repo.autoReviewMaxCostUsd) }, { auditKey: 'system.pr-command.dispatch' })`:
   - success -> `dispatched` with `jobId`, reply;
   - `ConflictAppException` with prefix `fleet.jobs` -> `limiter.release()`, `refused:already_running`, reply;
   - `BudgetPausedException` -> `refused:budget_paused`, reply;
   - any other error -> `failed:dispatch`, log the error class name, reply.
6. The outcome is written with `settle(...)` inside `bookkeeping('fleet.pr-command-bookkeeping', ...)`.

Replies come from API i18n `fleet.prCommands.reply.<outcome-key>`; the keys exist in both `en` and `zh`, and replies
are always rendered in `en` (a webhook has no request language). Every reply begins with `koda:` and
names the command, for example `koda: review started (job <jobId>).` A reply that fails is logged, and the outcome
stands.

### API behaviour: webhook intake

- GitHub: `acceptDelivery` acts on event `issue_comment` with `action === 'created'`. The payload must have an
  `issue.pull_request` object, `issue.number`, a `comment.id`, `comment.body` and `comment.user.login`. The repo is
  found by `findGithubRepoByFullName`, and the delivery must come from the stored installation
  (`fromStoredInstallation`). Then `const accepted = await this.commands.accept(delivery)`; when it is not null,
  `void this.commands.process(accepted)`; then `accepted()`. The `pull_request` path is unchanged.
- GitLab: `acceptDelivery` acts on `object_kind === 'note'` with `object_attributes.noteable_type === 'MergeRequest'`.
  The payload must have `merge_request.iid`, `object_attributes.id`, `object_attributes.note` and `user.username`.
  Then it does the same `accept` and `process` as GitHub. The `merge_request` path is unchanged.
- Both: each field is type-checked as `reviewHintOf` does (a safe-integer number, non-empty strings); a delivery with
  any field missing or of the wrong type, or for a repo koda has not registered, answers `accepted()` without calling
  `accept`.
- Both: the kill switches (`prReviewEnabled`, `sweepEnabled`) off -> `accepted()` with nothing done. Comment
  deliveries are not gated by `autoReview` or the review trigger.

### API behaviour: thread move

`POST projects/:slug/threads/:id/move` and `POST threads/:id/move` (workspace) carry `@ApprovalGated()` and are
registered as route commands (`THREAD_ROUTE_VARIANTS.move = 'rest:threads.move'`,
`WORKSPACE_THREAD_ROUTE_VARIANTS.move = 'rest:workspace-threads.move'`). The key is `thread.end-session`, with the
same creator-or-any-row rule as end-session. `ThreadsService.move` and `WorkspaceThreadsService.move` do this:

1. `PrismaChatThreadRepository.moveEligibility(scope, threadId, userId, canOperate)`, read-only: not found -> 404,
   not the creator without `canOperate` -> 403, then the archived, no-runner and runner-still-available checks below.
   A refusal here cancels nothing.
2. `unstartedTurnJob(scope, threadId, userId, canOperate)`. When it returns a turn, `cancelUnstartedTurn(..., { action: 'end-session', summary: 'move cancelled the queued turn' })`
   cancels it.
3. `PrismaChatThreadRepository.moveThread(scope, threadId, userId, canOperate)` locks the current thread job (when
   there is one), then the thread row, then re-checks:
   1. the thread is ARCHIVED -> 409 `threads.archived`;
   2. `runnerId` is null -> 409 `threads.moveNotNeeded`;
   3. the pinned runner is online and enabled -> 409 `threads.runnerStillOnline`. The runner counts as unavailable
      when it is not `enabled` or `isRunnerOnline` is false;
   4. any turn job of the thread is still active -> 409 `threads.turnRunning`;
   5. otherwise it writes `runnerId = null`, `movedAt = now`, `movedFromRunnerId = <old id>`,
      `movedAfterSeq = <highest message seq, or 0>`, and audits `thread.end-session` with summary `moved`.

`ThreadDetailDto.movable` is true when the thread is ACTIVE, `runnerId` is set, that runner is unavailable, and no
turn job is active other than an unstarted SESSION turn. `movedAt` and `movedAfterSeq` are on the DTO too.

`buildMoveHandoff(messages)` walks the thread's messages newest first. It keeps those with role `user` or
`assistant` and status `complete` or `steered`, and cuts each text at `THREAD_MOVE_HANDOFF_MESSAGE_MAX_CHARS`. It
stops before the total passes `THREAD_MOVE_HANDOFF_MAX_CHARS`, then emits the kept messages oldest first under this
header:

```text
This thread continues in a fresh session. The earlier conversation is below; tool calls and their results were not kept.

[user] <text>
[assistant] <text>
```

When there are no messages to keep, it returns the header line alone.

### API behaviour: smaller fixes

- STEER-SEC-1: `startWaitingBatch` re-checks the lead author before dispatch. A project thread needs
  `thread.message.send` on the project; a workspace thread needs `thread.workspace.message.send` and the author must
  be the thread creator. On refusal, every message of the batch becomes `errored` with `errorReason` `permissions`.
- STEER-BUG-6: a late `steer_result` with `applied: true` on a `waiting` message sets it `steered`. If it was a batch
  lead, the joined message with the lowest `seq` becomes the lead of the rest. If it was joined, its `batchLeadId` is
  cleared.
- STEER-BUG-3: on `applied: true`, the message's `turnId` becomes the `turnId` of the assistant message of the same
  `jobId` with the highest `seq`.
- STEER-PERF-1: the ingest does not await the waiting-check emission. It fires it, and a rejection is logged.
- PUBLISH-ENH-2: when a `published` line folds for a turn whose `FleetThreadTurn.openPr` is true and the line has no
  `pr`, the thread's `prError` becomes `runner_outdated`.
- PUBLISH-ENH-3: `ThreadDetailDto.publishPrSupported` is `true` when the pinned runner's stored capabilities have
  `threadPublishPr: true`, `false` when the pinned runner lacks it, and `null` when no runner is pinned.
- PUBLISH-ENH-1: a new column `Project.threadPrKodaLink Boolean @default(true)`, on `UpdateProjectDto` and the project
  response DTO (`project-response.dto.ts` maps it). `threadPrBody` passes it as `linkKoda`.
- REVIEW-BUG-4: `FleetReposService.findAutoReviewRepo` answers null for a repo whose project is soft-deleted.
- REVIEW-BUG-5: in `ReviewRepoScheduler`, the last read of `entry.dirty` and the `active.delete` run in one
  synchronous step, on both the `tryRun` and the `drive`/`followUps` paths.
- REVIEW-SEC-1: `authenticatedRepo` compares the token with a fixed dummy secret through `safeEqualSecret` before
  throwing 401 for an unknown or non-GitLab id.
- REVIEW-ENH-2: the `fleet.repo.review.configure` audit summary for auto-review reads
  `enabled; trigger=<instant|interval|default>; intervalMinutes=<n|default>` when enabled. It reads `disabled` when not.
- REVIEW-MEM-1: `FleetPrReviewPass` owns an `AbortController`, aborted in `onModuleDestroy`, and passes its signal
  to the injected sleep.

### Runner behaviour

- COST-BUG-5: when `defaultProviders()` rejects, `loadBundledCatalog` clears its cached promise, so the next call
  retries.
- COST-BUG-1: `estimateUsageCost` prices `inputTokens` and `cacheRead` as disjoint counts. A test pins this, and the
  code does not change (that AC passes on first run by design).
- STEER-ENH-1: when `runTurn` ends (its `finally`), every steer handed to that turn whose `applied` promise has not
  settled is reported `steer_result applied: false`, once.
- PUBLISH-BUG-2: `pushThreadBranch` checks `isCancelled()` before each attempt and after each backoff sleep, and
  returns `{ kind: 'stopped' }`. `pushAndOpenPr` passes `input.isCancelled`, and on `stopped` throws the same
  `StoppedError` the credential wait throws.
- PUBLISH-BUG-3: a failed `openPullRequest` always reports `prFailure('pr_failed', pr.output)`. The output still goes
  through `prFailure`'s own sanitising. There is no URL-shaped "unexpected PR URL" branch.

### Web behaviour

- Fleet repos admin page (`pages/admin/fleet/repos.vue`): a new `RepoCommentCommands.vue` beside `RepoAutoReview.vue`.
  It has a switch labelled "Comment commands", the enabled-at text, and a note that GitHub needs the App's "Issue
  comments" event and GitLab the hook's "Comments" trigger. Saving calls
  `PATCH /api/fleet/repos/:id/comment-commands`. The switch is disabled without `fleet.repo.review.configure`.
- REVIEW-ENH-3: after `createSecret()` succeeds, the GitLab button reads as rotate (the component updates its local
  `gitlabWebhookSecretSet`). The GitHub webhook URL renders as copyable text, not an `<a>`. The timing inputs are
  `:disabled="!allowed"`.
- STEER-BUG-4: `ThreadMessage.vue` shows `errorReason` through a translation lookup. Known keys map to
  `fleet.threads.refusal.*` (and the new `permissions`); an unknown key falls back to a generic "could not be sent"
  text, never the raw key.
- STEER-BUG-3: `buildThreadTimeline` places a `steered` message whose `turnId` matches an assistant message's
  `turnId` directly before that assistant message, marked "Steered".
- Move marker: when `thread.movedAt` is set, the timeline shows "Moved to a new runner; earlier tool results were
  not kept" after the message whose `seq` equals `movedAfterSeq`.
- Move action: when `thread.movable` is true and the viewer may move it, the thread page shows "Move to another
  runner". On the project page the viewer may move it when `mayActOnThread('thread.end-session')` is true (the
  creator with the own-row key, anyone else with the any-row key); on the workspace page when the home permissions
  `hasOwn('thread.end-session')`. The route call is `move()` on the thread controller (`lib/thread-controller.ts`,
  beside `endSession`, posting to `${threadPath}/move`). It confirms through `useConfirm().confirm({ title, body })`; for a REPO thread in `ask` or `full` mode the
  body warns that changes not published stay on the old runner. It calls the move route, then reloads the thread.
- PUBLISH-ENH-3: `ThreadPublishDialog.vue` starts the PR switch on only when `publishPrSupported` is true. When it
  is false, the switch is off and disabled, with the reason shown.
- PUBLISH-ENH-1: the project settings page (`pages/[project]/settings.vue`) gets a "Link to koda in thread PRs"
  toggle bound to `threadPrKodaLink`.
- `prError` `runner_outdated` has its own text in `ThreadPrStatus.vue`. (A PR failure's `detail` is not stored on the
  thread, so the web never renders it.)
- Every new web string is added to both `apps/web/i18n/locales/en.json` and `zh.json`.

### Failure Handling

| Case | Behaviour |
|:--|:--|
| comment command on a repo with the switch off | ignored, no row, no reply |
| the same comment delivered twice | second delivery ignored (unique `(repoId, commentId)`) |
| ledger insert fails with a database error | the webhook answers 5xx, so the forge retries |
| enabler lost `fleet.job.dispatch` | switch turned off, audit `comment commands disabled: enabler_lost_access`, `refused:not_enabled` reply |
| commenter not a writer | `refused:not_allowed`, no reply |
| forge lookup throws | `failed:forge_lookup`, no reply |
| PR closed or unknown | `refused:not_open` reply |
| fork PR | `refused:fork` reply |
| dispatch window full | `refused:busy` reply |
| a REVIEW or FIX already running for the PR | slot released, `refused:already_running` reply |
| budget paused | `refused:budget_paused` reply |
| other dispatch error | `failed:dispatch` reply, error class logged |
| reply fails | logged; outcome stands |
| move on an online, enabled runner | 409 `threads.runnerStillOnline` |
| move with a turn still active after the cancel | 409 `threads.turnRunning` |
| move with an unstarted SESSION turn | turn cancelled as Stop cancels it, then moved |
| bundled catalog load fails | next call retries |
| publish cancelled during push | stops before the next attempt; reports stopped |

## Out of Scope

- Linking GitHub or GitLab accounts to koda users; comment commands always run on behalf of the repo's comment-command enabler.
- Comment commands other than `/koda review` and `/koda fix`, commands on issues, and commands in PR review (diff) comments (`pull_request_review_comment`) or review bodies.
- Subscribing the GitHub App to the `issue_comment` event and ticking "Comments" on each GitLab hook: the operator does this by hand.
- The project-level GitHub route `POST /projects/:slug/vcs-webhook` keeps ignoring `issue_comment`.
- Reviewing or fixing fork PRs from a comment.
- A per-repo allowlist of forge logins for comment commands.
- PRs beyond the first 100 open PRs (GitHub) or open merge requests without a head sha (GitLab): `openPr` reads the existing first-page listing, so such a PR answers `refused:not_open`.
- Retention or pruning of `FleetPrCommand` rows, and a per-commenter rate limit; the ledger grows by one row per accepted command comment on an opted-in repo, and only the shared review dispatch window limits dispatches.
- A command whose API process stops between `accept` and `settle`, or whose forge lookup fails: its ledger row stays (outcome null or `failed:forge_lookup`) and a redelivery of the same comment is ignored; the person comments again.
- Ending a dead runner's RUNNING session job before the sweeper's `FLEET_JOB_CRASH_SEC`; the move waits for it.
- Uploading or moving the agent's transcript between runners; a moved thread never resumes its old session.
- Moving a thread automatically; the move is always a person's action.
- A thread moved back to its original runner may find that runner's old session file; this spec does not delete stale runner-side sessions.
- Carrying unpublished worktree changes from the old runner to the new one.
- Storing or reading a repository's public/private visibility.
- Aborting an in-flight `git push` mid-transfer; cancellation is checked between attempts, and a single attempt stays bounded by `timeoutMs`.
- Changing how cached tokens are priced; COST-BUG-1 is pinned as already correct.
- New permission keys for comment commands or thread move; the existing `fleet.repo.review.configure` and `thread.end-session` govern them, and `system.pr-command.dispatch` is a system key.

## Stories

### US-001: Comment-command columns and the command ledger

No dependencies. Workdir: `apps/api`.

Adds `FleetRepo.commentCommands Boolean @default(false)`, `commentCommandsEnabledById String?`,
`commentCommandsEnabledByType String?` and `commentCommandsEnabledAt DateTime?`. Adds the model
`FleetPrCommand { id cuid, repoId (relation to FleetRepo, onDelete Cascade), prNumber Int, commentId String,
command String, authorLogin String, outcome String?, jobId String?, createdAt DateTime @default(now()),
@@unique([repoId, commentId]), @@index([repoId, createdAt]) }` with one migration. Adds `IFleetPrCommandRepository`
(`insertCommand` returning the row, or null on the `(repoId, commentId)` unique violation; `settle(id, { outcome, jobId? })`),
its token `FLEET_PR_COMMAND_REPOSITORY`, its Prisma implementation, and the bookkeeping reason
`fleet.pr-command-bookkeeping`.

### US-002: The comment-command switch

Depends on US-001. Workdir: `apps/api`.

`PATCH fleet/repos/:id/comment-commands` with body `{ enabled: boolean }`, key `fleet.repo.review.configure`,
`@ApprovalGated()`, variant `FLEET_REPO_ROUTE_VARIANTS.commentCommands = 'rest:fleet-repos.comment-commands'`, served
by `FleetReposService.configureCommentCommands`. `commentCommands` and `commentCommandsEnabledAt` on `FleetRepoDto`.
`FleetReposService.findCommentCommandRepo(repoId)`. Regenerates `openapi.json` with `bun run api:export-spec` from the
repo root.

### US-003: Parsing a command and checking the commenter and the PR

Depends on US-001. Workdir: `apps/api`.

`parsePrCommand`, and `PrCommandAuthorizer` with `isWriter(repo, login)` and `openPr(repo, prNumber)`. `openPr`
returns `{ kind: 'open', pr } | { kind: 'not_open' } | { kind: 'fork' }`, for GitHub and GitLab. Exports
`WRITER_ROLES` from `review-event.minter.ts` and reuses it.

### US-004: Accepting a command

Depends on US-002, US-003. Workdir: `apps/api`.

`PrCommandService` with `@SystemWriter('system.pr-command.dispatch')`, the catalog key
`'system.pr-command.dispatch': ['system']`, and `accept` (steps 1-4 of "API behaviour: comment commands").
`FleetReviewsModule` provides `PrCommandService`, `PrCommandAuthorizer` and the command repository.

### US-005: The comment-command enabler gate

Depends on US-004. Workdir: `apps/api`.

`CommentCommandEnablerGate.check(repo)` in `apps/api/src/fleet/reviews/`, provided by `FleetReviewsModule`, mirroring
`EnablerGate` over the `commentCommandsEnabledBy*` columns. `FleetReposService.disableCommentCommands(id, reason, expectedEnablerId)`
audits key `system.pr-command.dispatch`, resource `fleet-repo`, summary `comment commands disabled: <reason>`.

### US-006: Processing a command: order, refusals and replies

Depends on US-005. Workdir: `apps/api`.

`PrCommandService.process` steps 1-4 and 6, the replies for refusals, and the `fleet.prCommands.reply.*` i18n keys in
`apps/api/src/i18n/{en,zh}`. Step 5 is a private `dispatchCommand` that US-018 completes; here it settles
`failed:dispatch` until then.

### US-007: GitHub comment deliveries

Depends on US-006. Workdir: `apps/api`.

The GitHub `issue_comment` intake in `FleetGithubReviewWebhookController`.

### US-008: GitLab note deliveries

Depends on US-006. Workdir: `apps/api`.

The GitLab `note` intake in `FleetGitlabReviewWebhookController`.

### US-009: Review trigger fixes

No dependencies. Workdir: `apps/api`.

REVIEW-BUG-4, REVIEW-BUG-5, REVIEW-SEC-1, REVIEW-ENH-2, REVIEW-MEM-1.

### US-010: Steer fixes in the API

No dependencies. Workdir: `apps/api`.

STEER-SEC-1, STEER-BUG-6, STEER-BUG-3 (the `turnId` write), STEER-PERF-1.

### US-011: Thread publish fixes in the API

No dependencies. Workdir: `apps/api`.

PUBLISH-ENH-1 (with `Project.threadPrKodaLink` and its migration), PUBLISH-ENH-2, PUBLISH-ENH-3 (the DTO field).
Regenerates `openapi.json`.

### US-012: Moving a thread off its runner

No dependencies. Workdir: `apps/api`.

The columns `ChatThread.movedAt DateTime?`, `movedFromRunnerId String?` and `movedAfterSeq Int?` with a migration.
Both move routes, `ThreadsService.move`, `WorkspaceThreadsService.move`, `moveEligibility`, `moveThread`, the
`cancelUnstartedTurn` option, the DTO fields `movable`, `movedAt` and `movedAfterSeq`, and the API i18n keys
`threads.moveNotNeeded` and `threads.runnerStillOnline`. Regenerates `openapi.json`. US-019 adds the permission,
concurrency and audit checks' ACs.

### US-013: The conversation handoff on a fresh session

Depends on US-012. Workdir: `apps/api`.

`buildMoveHandoff` and the `createThreadJob` target.

### US-014: Runner fixes

No dependencies. Workdir: `apps/runner`.

COST-BUG-5, COST-BUG-1 (pin), STEER-ENH-1, PUBLISH-BUG-2, PUBLISH-BUG-3.

### US-015: Repo settings: comment commands and the review timing card

Depends on US-002. Workdir: `apps/web`.

`RepoCommentCommands.vue` on the fleet repos admin page, and REVIEW-ENH-3.

### US-016: Thread transcript: steered placement, refusal text, the move marker

Depends on US-010, US-011, US-012. Workdir: `apps/web`.

STEER-BUG-4, STEER-BUG-3 placement, the move marker, and the `runner_outdated` PR error text.

### US-017: Thread actions and the project PR-link setting

Depends on US-011, US-012. Workdir: `apps/web`.

`move()` on the thread controller, the move action and its confirm, the publish dialog default (PUBLISH-ENH-3), and
the project settings toggle (PUBLISH-ENH-1).

### US-018: Processing a command: the dispatch

Depends on US-006. Workdir: `apps/api`.

`dispatchCommand`: the dispatch with `auditKey: 'system.pr-command.dispatch'` (added to the `FleetJobsService.dispatch`
`auditKey` union), its outcomes, and their replies.

### US-019: Moving a thread: permissions, concurrency and audit

Depends on US-012. Workdir: `apps/api`.

ACs for the move's permission rule on both routes, two concurrent moves, the refused move that keeps the queued
turn, and the audit entries.

### Context Files

**US-001**
- `apps/api/prisma/schema.prisma`
- `apps/api/src/fleet/repos/domain/fleet-repo.domain.ts`
- `apps/api/src/action-context/audit-coverage.reasons.ts`
- `apps/api/src/fleet/reviews/prisma-fleet-pr-review.repository.ts`
- `apps/api/src/fleet/reviews/domain/fleet-pr-review.domain.ts`

**US-002**
- `apps/api/src/fleet/repos/fleet-repos.controller.ts`
- `apps/api/src/fleet/repos/fleet-repos.service.ts`
- `apps/api/src/fleet/repos/fleet-repo-route.commands.ts`
- `apps/api/src/fleet/repos/prisma-fleet-repo.repository.ts`
- `apps/api/src/fleet/repos/dto/fleet-repo.dto.ts`

**US-003**
- `apps/api/src/fleet/reviews/review-event.minter.ts`
- `apps/api/src/fleet/git-broker/github-app-client.ts`
- `apps/api/src/fleet/git-broker/gitlab-access-checker.ts`
- `apps/api/src/fleet/git-broker/gitlab-repo-credentials.ts`
- `apps/api/src/fleet/reviews/fleet-pr-review.pass.ts`

**US-004**
- `apps/api/src/permissions/catalog.ts`
- `apps/api/src/permissions/system-writer.decorator.ts`
- `apps/api/src/fleet/reviews/fleet-pr-review.pass.ts`
- `apps/api/src/fleet/reviews/fleet-reviews.module.ts`
- `apps/api/src/action-context/audit-coverage.ts`

**US-005**
- `apps/api/src/fleet/reviews/enabler-gate.ts`
- `apps/api/src/fleet/repos/fleet-repos.service.ts`
- `apps/api/src/fleet/repos/prisma-fleet-repo.repository.ts`
- `apps/api/src/fleet/schedules/schedule-access.ts`

**US-006**
- `apps/api/src/fleet/reviews/review-head-dispatcher.ts`
- `apps/api/src/fleet/reviews/review-dispatch-limiter.ts`
- `apps/api/src/fleet/jobs/fleet-jobs.service.ts`
- `apps/api/src/fleet/sync/pr-attribution.service.ts`
- `apps/api/src/action-context/action-context.ts`

**US-007**
- `apps/api/src/fleet/reviews/fleet-github-review-webhook.controller.ts`
- `apps/api/test/integration/fleet/fleet-github-review-webhook.integration.spec.ts`

**US-008**
- `apps/api/src/fleet/reviews/fleet-gitlab-review-webhook.controller.ts`
- `apps/api/test/integration/fleet/fleet-gitlab-review-webhook.integration.spec.ts`

**US-009**
- `apps/api/src/fleet/repos/fleet-repos.service.ts`
- `apps/api/src/fleet/repos/prisma-fleet-repo.repository.ts`
- `apps/api/src/fleet/repos/domain/fleet-repo.domain.ts`
- `apps/api/src/fleet/reviews/review-repo-scheduler.ts`
- `apps/api/src/fleet/reviews/fleet-pr-review.pass.ts`

**US-010**
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts`
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts`
- `apps/api/src/fleet/threads/thread-waiting-batch.ts`
- `apps/api/src/fleet/threads/thread-job-effects.ts`
- `apps/api/src/fleet/threads/thread-route.commands.ts`

**US-011**
- `apps/api/src/fleet/threads/thread-pr-body.ts`
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts`
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts`
- `apps/api/src/fleet/threads/dto/thread.dto.ts`
- `apps/api/src/projects/dto/project-response.dto.ts`

**US-012**
- `apps/api/src/fleet/threads/threads.service.ts`
- `apps/api/src/fleet/threads/workspace-threads.service.ts`
- `apps/api/src/fleet/threads/thread-route.commands.ts`
- `apps/api/src/fleet/threads/thread-stop.ts`
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts`

**US-013**
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts`
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts`
- `apps/runner/src/thread/session-factory.ts`

**US-014**
- `apps/runner/src/thread/cost-estimate.ts`
- `apps/runner/src/thread/thread-job-run.ts`
- `apps/runner/src/thread/thread-push.ts`
- `apps/runner/src/thread/thread-publish-pr.ts`
- `apps/runner/src/thread/thread-event-writer.ts`

**US-015**
- `apps/web/pages/admin/fleet/repos.vue`
- `apps/web/components/fleet/RepoAutoReview.vue`
- `apps/web/components/fleet/ReviewTimingCard.vue`
- `apps/web/components/fleet/RepoFixUnprotected.vue`
- `apps/web/i18n/locales/zh.json`

**US-016**
- `apps/web/lib/thread-timeline.ts`
- `apps/web/components/fleet/threads/ThreadTimeline.vue`
- `apps/web/components/fleet/threads/ThreadMessage.vue`
- `apps/web/components/fleet/threads/ThreadPrStatus.vue`
- `apps/web/i18n/locales/zh.json`

**US-017**
- `apps/web/lib/thread-controller.ts`
- `apps/web/pages/[project]/threads/[id].vue`
- `apps/web/pages/threads/[id].vue`
- `apps/web/components/fleet/threads/ThreadPublishDialog.vue`
- `apps/web/composables/useConfirm.ts`

**US-018**
- `apps/api/src/fleet/reviews/review-head-dispatcher.ts`
- `apps/api/src/fleet/jobs/fleet-jobs.service.ts`
- `apps/api/src/fleet/sync/pr-attribution.service.ts`

**US-019**
- `apps/api/src/fleet/threads/threads.controller.ts`
- `apps/api/src/fleet/threads/workspace-threads.service.ts`
- `apps/api/src/fleet/threads/thread-stop.ts`

### Creates

**US-001**
- `apps/api/src/fleet/reviews/domain/fleet-pr-command.domain.ts`
- `apps/api/src/fleet/reviews/prisma-fleet-pr-command.repository.ts`

**US-002**
- `apps/api/src/fleet/repos/dto/update-comment-commands.dto.ts`

**US-003**
- `apps/api/src/fleet/reviews/pr-command.ts`
- `apps/api/src/fleet/reviews/pr-command-authorizer.ts`

**US-004**
- `apps/api/src/fleet/reviews/pr-command.service.ts`

**US-005**
- `apps/api/src/fleet/reviews/comment-command-enabler-gate.ts`

**US-013**
- `apps/api/src/fleet/threads/thread-move-handoff.ts`

**US-015**
- `apps/web/components/fleet/RepoCommentCommands.vue`

### Modifies

**US-001**
- `apps/api/src/action-context/audit-coverage.bookkeeping.spec.ts` — `BOOKKEEPING_REASONS` gains `fleet.pr-command-bookkeeping`; `EXPECTED_REASON_IDS` gains that id, and the equality with `Object.keys(BOOKKEEPING_REASONS)` stays.

**US-002**
- `apps/api/src/fleet/repos/fleet-repo-route.commands.spec.ts` — `FLEET_REPO_ROUTE_VARIANTS` gains `commentCommands`; the assertion that it has 11 values becomes 12, and every existing variant assertion stays.
- `apps/api/src/approvals/approval-openapi.contract.spec.ts` — the comment-commands PATCH route is a new approval-gated operation; the expected gated-operation count 161 becomes 162 and the new path joins the expected list.
- `openapi.json` — regenerated by `bun run api:export-spec`: the comment-commands PATCH route with its 202 approval response, and `commentCommands`/`commentCommandsEnabledAt` on the fleet repo schema.

**US-004**
- `apps/api/src/permissions/catalog.spec.ts` — `NEW_KEY_SCOPES` gains `'system.pr-command.dispatch'` with the scope the catalog gives `system.pr-review.dispatch`; the exact-set checks over the catalog stay.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — the snapshot gains the `system.pr-command.dispatch` column for every role, denied to every human and agent role as `system.pr-review.dispatch` is.
- `apps/api/src/permissions/system-writer.decorator.spec.ts` — the `writers` map gains `PrCommandService` with `system.pr-command.dispatch`; its length 51 becomes 52, and AC-5 (every non-pending system key has a declarer) stays.
- `apps/api/src/fleet/reviews/fleet-reviews.module.spec.ts` — the module now provides `PrCommandService`, `PrCommandAuthorizer` and the command repository; the compile test gains them, and its existing resolution assertions stay.

**US-005**
- `apps/api/src/fleet/reviews/fleet-reviews.module.spec.ts` — the module now provides `CommentCommandEnablerGate`; the compile test gains it, and its existing resolution assertions stay.

**US-011**
- `apps/api/src/fleet/threads/thread-pr-body.spec.ts` — `buildThreadPrBody` now takes `linkKoda`; existing cases pass `linkKoda: true`, and their expected bodies stay.
- `openapi.json` — regenerated by `bun run api:export-spec`: `threadPrKodaLink` on the project schemas and `publishPrSupported` on the thread detail schema.

**US-012**
- `apps/api/src/fleet/threads/threads.controller.keys.spec.ts` — the controller gains a `move` handler; its "covers every handler of the controller" TABLE gains `{ handler: 'move', keys: ['thread.end-session'] }` with the same guard expectations as `endSession`, and every existing row stays.
- `apps/api/src/fleet/threads/workspace-threads.controller.keys.spec.ts` — the controller gains a `move` handler; its TABLE gains `{ handler: 'move', keys: ['thread.end-session'], enforcedBy: 'service' }` like `endSession`, and every existing row stays.
- `apps/api/src/approvals/approval-openapi.contract.spec.ts` — the project and workspace thread move POST routes are new approval-gated operations; the expected gated-operation count rises by 2 (to 164 after US-002) and both paths join the expected list.
- `openapi.json` — regenerated by `bun run api:export-spec`: both move routes with their 202 approval responses, and `movable`, `movedAt`, `movedAfterSeq` on the thread detail schema.

**US-007**

None. The controller is tested through the booted app, so the new constructor argument breaks no existing assertion; comment deliveries on a repo with the switch off do nothing.

**US-008**

None. The controller is tested through the booted app, so the new constructor argument breaks no existing assertion.

**US-009**
- `apps/api/src/fleet/repos/fleet-repos.service.spec.ts` — two changes: the auto-review audit summary is no longer the bare `enabled`, so an assertion on that string now expects `enabled; trigger=<...>; intervalMinutes=<...>` (`disabled` stays); and `findAutoReviewRepo` is no longer a bare `repo.findById` delegation, so the US-004 case that pins `findById` called with `'fr1'` now pins the live-project lookup the story adds, while "a known repo answers its record, an unknown one null" stays.

**US-010**
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.spec.ts` — a `steer_result applied: true` on a `waiting` message now changes it to `steered`; an assertion that such a late verdict changes nothing is replaced by that outcome, and a verdict on another thread's message still changes nothing.

**US-013**

None. Only a SESSION turn created while `runnerId` is null after an earlier SESSION turn changes; no existing assertion builds that state.

**US-014**
- `apps/runner/src/thread/thread-push.spec.ts` — `ThreadPushInput` gains the required `isCancelled`; the existing input builder passes `isCancelled: () => false`, and every existing outcome assertion stays.
- `apps/runner/test/unit/thread-push-guard.spec.ts` — `ThreadPushInput` gains the required `isCancelled`; both input builders pass `isCancelled: () => false`, and every existing guard assertion stays.

**US-015**
- `apps/web/tests/pages/admin-fleet-repos.spec.ts` — a connected row gains the comment-commands switch; the assertions of 3 switches per connected row become 4, the label list gains `Comment commands` after `Fix on unprotected branch`, and `RepoCommentCommands` joins the `fleetComponents` stub list.

**US-016**

None. The timeline gains entries; existing ordering assertions stay.

**US-017**
- `apps/web/tests/pages/project-permission-gates.spec.ts` — the thread controller gains `move`; its controller stub gains `move: jest.fn(async () => ({ ok: true }))` beside `endSession`, and every existing gate assertion stays.
- `apps/web/tests/pages/threads-detail-actions-page.spec.ts` — the thread controller gains `move`; its controller stub gains a `move` mock, and every existing action assertion stays.

**US-018**

None. It completes `dispatchCommand`, which US-006 created.

**US-019**

None. ACs only, over US-012's routes.

### Seams

- US-004 consumes US-001's `IFleetPrCommandRepository`, US-002's `findCommentCommandRepo` and US-003's
  `parsePrCommand`. US-004's ACs stub each and assert calls made through `accept`.
- US-018 completes US-006's `dispatchCommand`; its ACs drive it through `process`.
- US-006 consumes US-003's `PrCommandAuthorizer` and US-005's `CommentCommandEnablerGate`. US-006's ACs stub each and
  assert calls made through `process`.
- US-007 and US-008 consume US-004's `accept` and US-006's `process`. Their ACs post deliveries to the routes and
  assert `accept` and `process` calls.
- US-013 consumes US-012's move (the null `runnerId`). US-013's ACs create a SESSION turn through the send path.
- US-015 consumes US-002's route. US-016 consumes US-010's `turnId` and US-012's `movedAt` / `movedAfterSeq`. US-017
  consumes US-011's `publishPrSupported` and `threadPrKodaLink`, and US-012's `movable` and move routes.

## Acceptance Criteria

### US-001

1. [integration] `insertCommand({ repoId, prNumber: 7, commentId: '991', command: 'review', authorLogin: 'alice' })` returns a row whose `outcome` is null.
2. [integration] A second `insertCommand` with the same `repoId` and `commentId: '991'` returns null.
3. [integration] After that second call, the repo has one `FleetPrCommand` row for `commentId: '991'`.
4. [integration] `insertCommand` with `commentId: '991'` on a different repo returns a new row.
5. [integration] `settle(id, { outcome: 'dispatched', jobId: 'j1' })` stores `outcome` `dispatched` and `jobId` `j1` on the row.
6. [integration] Deleting the repo deletes its `FleetPrCommand` rows.
7. [integration] A new `FleetRepo` row reads `commentCommands` false.
8. [unit] `bookkeeping('fleet.pr-command-bookkeeping', fn)` runs `fn` without an `UnauditedWriteError` in test mode.

### US-002

1. [integration] `PATCH fleet/repos/:id/comment-commands` with `{ enabled: true }` by a principal holding `fleet.repo.review.configure` stores `commentCommands` true.
2. [integration] That enable stores the calling principal's id and type as `commentCommandsEnabledById` and `commentCommandsEnabledByType`.
3. [integration] The same route with `{ enabled: false }` stores `commentCommands` false and nulls `commentCommandsEnabledById`.
4. [integration] The route without `fleet.repo.review.configure` answers 403.
5. [integration] The route for an unknown repo id answers 404.
6. [integration] Enabling records an audit entry with key `fleet.repo.review.configure` and summary `comment commands enabled`.
7. [integration] The route's answer has `commentCommands` true and a `commentCommandsEnabledAt` timestamp.
8. [integration] `findCommentCommandRepo` returns the repo when `commentCommands` is true and its project is live.
9. [integration] `findCommentCommandRepo` returns null when the repo's project has `deletedAt` set.
10. [integration] `findCommentCommandRepo` returns null when `commentCommands` is false.

### US-003

1. [unit] `parsePrCommand('/koda review')` returns `'review'`.
2. [unit] `parsePrCommand('  /KODA   Fix  \nmore text')` returns `'fix'`.
3. [unit] `parsePrCommand('\n\n/koda review')` returns `'review'`.
4. [unit] `parsePrCommand('/koda review now')` returns null.
5. [unit] `parsePrCommand('please /koda review')` returns null.
6. [unit] `parsePrCommand('koda: review started (job j1).')` returns null.
7. [unit] `parsePrCommand` on a first line of 201 characters returns null.
8. [unit] `isWriter` on a GitHub repo returns true when `getRepoRole` answers `write`.
9. [unit] `isWriter` on a GitHub repo returns false when `getRepoRole` answers `triage`.
10. [unit] `isWriter` on a GitLab repo returns true when `getMemberAccessLevel`, called through `credentials.call(repo, 'read', ...)`, answers 30.
11. [unit] `isWriter` on a GitLab repo returns false when `getMemberAccessLevel` answers 20.
12. [unit] `openPr(repo, 7)` returns `{ kind: 'open', pr }` when the open PR list has number 7 whose `headRepoFullName` is `owner/name` in another letter case.
13. [unit] `openPr(repo, 7)` returns `{ kind: 'fork' }` when PR 7's `headRepoFullName` is `someone/name`.
14. [unit] `openPr(repo, 7)` returns `{ kind: 'not_open' }` when no open PR has number 7.
15. [unit] `openPr` on a GitHub repo lists with the token from `mintInstallationToken(repo.githubInstallationId, repo.name)`.

### US-004

1. [unit] `accept` with a body that `parsePrCommand` maps to null returns null and calls no `insertCommand`.
2. [unit] `accept` with `authorIsBot: true` returns null and calls no `insertCommand`.
3. [unit] `accept` when `findCommentCommandRepo` returns null returns null and calls no `insertCommand`.
4. [unit] `accept` for `/koda fix` on an enabled repo calls `insertCommand` with `{ repoId, prNumber, commentId, command: 'fix', authorLogin }`.
5. [unit] `accept` returns `{ delivery, command: 'fix', commandId }` carrying the inserted row's id.
6. [unit] `accept` when `insertCommand` returns null returns null.
7. [unit] `accept` when `insertCommand` throws a database error rejects with that error.
8. [unit] `accept` runs `insertCommand` inside `bookkeeping` with reason `fleet.pr-command-bookkeeping`.
9. [unit] `PrCommandService` carries `@SystemWriter` metadata `system.pr-command.dispatch`.
10. [unit] The permission catalog maps `system.pr-command.dispatch` to the `system` scope only.
11. [unit] Compiling `FleetReviewsModule` resolves `PrCommandService`.

### US-005

1. [unit] `CommentCommandEnablerGate.check` returns the stored enabler as a `PrincipalRef` when `mayDispatch` allows it.
2. [unit] `CommentCommandEnablerGate.check` on a repo with no stored enabler returns null.
3. [unit] `CommentCommandEnablerGate.check` on a repo with no stored enabler calls no permission read.
4. [unit] `CommentCommandEnablerGate.check` whose enabler fails `mayDispatch` returns null.
5. [unit] That failing check calls `disableCommentCommands(repo.id, 'enabler_lost_access', enablerId)`.
6. [integration] `disableCommentCommands` with a stale `expectedEnablerId` returns false and leaves `commentCommands` true.
7. [integration] `disableCommentCommands` with the current enabler sets `commentCommands` false.
8. [integration] That disable records an audit entry with key `system.pr-command.dispatch` and summary `comment commands disabled: enabler_lost_access`.
9. [unit] Compiling `FleetReviewsModule` resolves `CommentCommandEnablerGate`.

### US-006

1. [unit] `process` when `isWriter` is false settles `refused:not_allowed`.
2. [unit] `process` when `isWriter` is false posts no reply.
3. [unit] `process` when `isWriter` is false does not call the enabler gate.
4. [unit] `process` when `isWriter` throws settles `failed:forge_lookup`.
5. [unit] `process` when `isWriter` throws posts no reply.
6. [unit] `process` for a writer when the gate returns null settles `refused:not_enabled`.
7. [unit] `process` for a writer when the gate returns null posts a reply starting `koda:`.
8. [unit] `process` when `openPr` answers `fork` settles `refused:fork`.
9. [unit] `process` when `openPr` answers `not_open` settles `refused:not_open`.
10. [unit] `process` when `limiter.record` returns false settles `refused:busy`.
11. [unit] `process` when `limiter.record` returns false calls no `jobs.dispatch`.
12. [unit] `process` runs `settle` inside `bookkeeping` with reason `fleet.pr-command-bookkeeping`.
13. [unit] While `process` calls the enabler gate, the action context's component is `pr-command`.
14. [unit] `process` when the reply throws resolves without throwing.
15. [unit] `process` when `openPr` throws settles `failed:forge_lookup` and posts no reply.

### US-007

1. [integration] A signed GitHub `issue_comment` `created` delivery on a PR of a registered repo from its stored installation calls `PrCommandService.accept` with `{ repoId, prNumber: issue.number, commentId: String(comment.id), body: comment.body, authorLogin: comment.user.login, authorIsBot: false }`.
2. [integration] When `accept` returns a command, the route calls `process` with it.
3. [integration] When `accept` returns a command, the route answers 202.
4. [integration] When `accept` returns null, the route does not call `process`.
5. [integration] When `accept` rejects, the route answers a 5xx status.
6. [integration] The delivery with `sender.type: 'Bot'` calls `accept` with `authorIsBot: true`.
7. [integration] A GitHub `issue_comment` on an issue without `issue.pull_request` does not call `accept`.
8. [integration] A GitHub `issue_comment` with action `edited` does not call `accept`.
9. [integration] A GitHub `issue_comment` from another installation does not call `accept`.
10. [integration] A GitHub `issue_comment` with a bad signature answers 401.
11. [integration] A GitHub `issue_comment` while `prReviewEnabled` is false does not call `accept`.
12. [integration] A GitHub `issue_comment` whose `issue.number` is the string `'7'` answers 202 and does not call `accept`.
13. [integration] A GitHub `issue_comment` for a repo full name koda has not registered answers 202 and does not call `accept`.
14. [integration] A GitHub `pull_request` `synchronize` delivery on an instant auto-review repo still calls `ReviewRepoScheduler.request`.

### US-008

1. [integration] An authenticated GitLab `note` delivery with `noteable_type: 'MergeRequest'` calls `accept` with `{ repoId, prNumber: merge_request.iid, commentId: String(object_attributes.id), body: object_attributes.note, authorLogin: user.username, authorIsBot: false }`.
2. [integration] When `accept` returns a command, the route calls `process` with it.
3. [integration] When `accept` returns a command, the route answers 202.
4. [integration] When `accept` rejects, the route answers a 5xx status.
5. [integration] A GitLab `note` with `noteable_type: 'Issue'` does not call `accept`.
6. [integration] A GitLab `note` with a wrong `X-Gitlab-Token` answers 401.
7. [integration] A GitLab `note` while `sweepEnabled` is false does not call `accept`.
8. [integration] A GitLab `note` without `merge_request.iid` answers 202 and does not call `accept`.
9. [integration] A GitLab `merge_request` `open` delivery on an instant auto-review repo still calls `ReviewRepoScheduler.request`.

### US-009

1. [integration] `findAutoReviewRepo` for a repo whose project has `deletedAt` set returns null.
2. [integration] An authenticated GitLab `merge_request` delivery for a repo whose project is soft-deleted answers 401.
3. [unit] In `ReviewRepoScheduler`, a `request(repoId)` issued from a microtask queued when the last follow-up pass resolves (after `followUps` read `dirty` as false) starts one more pass for the repo.
4. [unit] In `ReviewRepoScheduler`, a `request(repoId)` issued from a microtask queued when the first pass of `tryRun` resolves starts one more pass for the repo.
5. [unit] In `ReviewRepoScheduler`, a `request(repoId)` made while a pass is running leads to exactly one follow-up pass.
6. [unit] `authenticatedRepo` for an unknown repo id calls `safeEqualSecret` once before answering 401.
7. [unit] `authenticatedRepo` for a GitHub repo id calls `safeEqualSecret` once before answering 401.
8. [integration] Enabling auto-review with trigger `instant` and no interval records the summary `enabled; trigger=instant; intervalMinutes=default`.
9. [integration] Enabling auto-review with no trigger and interval 30 records the summary `enabled; trigger=default; intervalMinutes=30`.
10. [unit] `reviewSleep(10_000, signal)` resolves within one tick after `signal` aborts.
11. [unit] `reviewSleep(10_000)` creates a timer whose `hasRef()` is false.
12. [unit] `FleetPrReviewPass.onModuleDestroy` aborts the signal it passes to the injected sleep.

### US-010

1. [integration] Starting a waiting batch whose lead author no longer holds `thread.message.send` on the project errors every message of the batch with `errorReason` `permissions`.
2. [integration] That refused batch creates no turn job.
3. [integration] Starting a waiting batch on a workspace thread whose lead author lacks `thread.workspace.message.send` errors the batch with `errorReason` `permissions`.
4. [integration] Starting a waiting batch on a workspace thread whose lead author is not the thread creator errors the batch with `errorReason` `permissions`.
5. [integration] Starting a waiting batch whose lead author holds the key creates the turn job.
6. [integration] A `steer_result applied: true` for a `waiting` message with no batch sets it `steered`.
7. [integration] A late `steer_result applied: true` for a `waiting` batch lead with two joined messages sets the lead `steered`.
8. [integration] After that, the joined message with the lower `seq` has `batchLeadId` null and the other joined message's `batchLeadId` is its id.
9. [integration] A late `steer_result applied: true` for a joined `waiting` message sets it `steered` with `batchLeadId` null.
10. [integration] A `steer_result applied: true` for a `steering` message sets its `turnId` to the `turnId` of the highest-`seq` assistant message of the same job.
11. [integration] A `steer_result applied: false` leaves `turnId` unchanged.
12. [unit] The ingest call that folds a line triggering the waiting check returns before the waiting-check handler settles.
13. [unit] A waiting-check handler that rejects is logged and does not reject the ingest call.

### US-011

1. [unit] `buildThreadPrBody` with title `Fixes https://github.com/o/r/issues/12` renders that URL wrapped in backticks.
2. [unit] `buildThreadPrBody` with title `resolves: https://gitlab.example/g/p/-/issues/3` renders that URL wrapped in backticks.
3. [unit] `buildThreadPrBody` with title `see https://example.com/doc` renders that URL without backticks.
4. [unit] `buildThreadPrBody` with `linkKoda: false` and a `webPublicUrl` renders no link to the koda thread.
5. [unit] `buildThreadPrBody` with `linkKoda: true` and a `webPublicUrl` renders the koda thread link.
6. [integration] A thread publish with a PR in a project with `threadPrKodaLink` false stores a `prBody` without the koda thread link.
7. [integration] `PATCH` on the project with `{ threadPrKodaLink: false }` stores false, and the project read returns `threadPrKodaLink` false.
8. [integration] A new project reads `threadPrKodaLink` true.
9. [integration] Folding a `published` line without `pr` for a turn whose `FleetThreadTurn.openPr` is true sets the thread's `prError` to `runner_outdated`.
10. [integration] Folding a `published` line without `pr` for a turn without `openPr` leaves `prError` unchanged.
11. [integration] The thread detail of a thread pinned to a runner whose capabilities have `threadPublishPr: true` has `publishPrSupported` true.
12. [integration] The thread detail of a thread pinned to a runner without `threadPublishPr` has `publishPrSupported` false.
13. [integration] The thread detail of a thread with no runner has `publishPrSupported` null.

### US-012

1. [integration] `POST projects/:slug/threads/:id/move` by the creator on a thread whose runner's `lastSeenAt` is older than `FLEET_RUNNER_OFFLINE_SEC` answers 200.
2. [integration] That move stores `runnerId` null.
3. [integration] That move stores `movedFromRunnerId` as the old runner id.
4. [integration] That move stores `movedAfterSeq` as the thread's highest message `seq`.
5. [integration] The move on a thread whose runner is online and enabled answers 409 `threads.runnerStillOnline`.
6. [integration] The move on a thread whose runner is online but not enabled answers 200.
7. [integration] The move on a thread with no runner answers 409 `threads.moveNotNeeded`.
8. [integration] The move on an ARCHIVED thread answers 409 `threads.archived`.
9. [integration] The move on a thread whose offline runner still holds its RUNNING session job answers 409 `threads.turnRunning`.
10. [integration] The move on an offline-runner thread with a QUEUED SESSION turn job answers 200.
11. [integration] After that move, the QUEUED job's state is CANCELLED.
12. [integration] The thread detail has `movable` true for an ACTIVE thread whose runner is offline and which has no active turn job.
13. [integration] The thread detail has `movable` false for a thread whose runner is online and enabled.
14. [integration] The thread detail has `movable` false for a thread whose offline runner still holds a RUNNING turn job.

### US-013

1. [unit] `buildMoveHandoff` on messages `[user 'a', assistant 'b']` returns the header, a blank line, then `[user] a` and `[assistant] b` in that order.
2. [unit] `buildMoveHandoff` skips messages whose status is `errored`, `waiting` or `discarded`.
3. [unit] `buildMoveHandoff` keeps a `steered` user message.
4. [unit] `buildMoveHandoff` cuts a 5000-character message to `THREAD_MOVE_HANDOFF_MESSAGE_MAX_CHARS` characters.
5. [unit] `buildMoveHandoff` on 10 messages of 4000 characters keeps only the newest messages that fit in `THREAD_MOVE_HANDOFF_MAX_CHARS`.
6. [unit] `buildMoveHandoff` emits the kept messages oldest first.
7. [unit] `buildMoveHandoff` on no messages returns the header line alone.
8. [integration] A send to a moved thread (`runnerId` null, an earlier SESSION turn) creates a SESSION turn whose `FleetThreadTurn.resume` is false.
9. [integration] That turn's `instructions` equal the base instructions, a blank line, and the handoff text.
10. [integration] That turn's job has `pinnedRunnerId` null.
11. [integration] A send to a thread whose runner row was deleted (`runnerId` null by `SetNull`, an earlier SESSION turn) creates a SESSION turn with `resume` false and the handoff.
12. [integration] A send to a thread with `runnerId` set and an earlier SESSION turn creates a turn with `resume` true and the base instructions only.
13. [integration] The first send to a new thread creates a turn with `resume` false and the base instructions only.

### US-014

1. [unit] When `defaultProviders` rejects once and then resolves, a second `loadBundledCatalog()` call resolves to the catalog.
2. [unit] Two `loadBundledCatalog()` calls after a successful load call `defaultProviders` once.
3. [unit] `estimateUsageCost` with `inputTokens: 1000`, `outputTokens: 0`, `cacheRead: 9000` and rates of 2 (input), 8 (output) and 0.5 (cache read) USD per million tokens returns a value close to 0.0065.
4. [unit] When a turn ends with one steer whose `applied` promise never settles, the event writer records exactly one `steer_result` line with that message id and `applied: false`.
5. [unit] When a turn ends after a steer's `applied` resolved true, no second `steer_result` line is written for that message.
6. [unit] `pushThreadBranch` with `isCancelled` returning true before the first attempt returns `{ kind: 'stopped' }` and runs no git push.
7. [unit] `pushThreadBranch` whose first attempt fails transiently and whose `isCancelled` turns true during the backoff returns `{ kind: 'stopped' }` after one push.
8. [unit] `pushAndOpenPr` on a `stopped` push throws the same `StoppedError` type the credential wait throws.
9. [unit] `pushAndOpenPr` on a `stopped` push calls no PR tool.
10. [unit] A failed PR step whose output is `glab: 403 Forbidden for https://gitlab.example/api/v4/projects/1/merge_requests` reports `pr_failed` with a detail containing `403 Forbidden`.
11. [unit] A failed PR step whose output holds no URL reports `pr_failed` with that output as detail.

### US-015

1. [unit] `RepoCommentCommands` with `repo.commentCommands` false renders the switch off.
2. [unit] Turning the switch on and saving calls `PATCH /api/fleet/repos/<id>/comment-commands` with `{ enabled: true }`.
3. [unit] `RepoCommentCommands` with `commentCommands` true renders the enabled-at date.
4. [unit] `RepoCommentCommands` renders the setup note naming the GitHub "Issue comments" event and the GitLab "Comments" trigger.
5. [unit] `RepoCommentCommands` without `fleet.repo.review.configure` renders the switch disabled.
6. [unit] The fleet repos admin page renders `RepoCommentCommands` in each connected repo row.
7. [unit] `RepoAutoReview` after a successful `createSecret()` renders the rotate label without a reload.
8. [unit] `ReviewTimingCard` renders the GitHub webhook URL as text with a copy control and no `href`.
9. [unit] `ReviewTimingCard` with `allowed` false renders the trigger and interval inputs disabled.

### US-016

1. [unit] `ThreadMessage` with `errorReason` `threads.costCap` renders the `fleet.threads.refusal.costCap` text.
2. [unit] `ThreadMessage` with `errorReason` `permissions` renders the `fleet.threads.refusal.permissions` text.
3. [unit] `ThreadMessage` with an unknown `errorReason` `foo.bar` renders the generic could-not-send text and not `foo.bar`.
4. [unit] `buildThreadTimeline` places a `steered` message whose `turnId` is `t1` directly before the assistant message with `turnId` `t1`, although its `seq` is higher.
5. [unit] `buildThreadTimeline` leaves a `steered` message without `turnId` in `seq` order.
6. [unit] `ThreadTimeline` renders a "Steered" mark on a steered message placed in its turn.
7. [unit] `buildThreadTimeline` with `movedAt` set and `movedAfterSeq` 4 places a move marker directly after the message with `seq` 4.
8. [unit] `buildThreadTimeline` without `movedAt` produces no move marker.
9. [unit] `ThreadPrStatus` with `prError` `runner_outdated` renders the runner-outdated text.

### US-017

1. [unit] The thread controller's `move()` posts to `<threadPath>/move`.
2. [unit] The project thread page with `thread.movable` true, viewed by the creator holding the own-row `thread.end-session` key, renders the "Move to another runner" action.
3. [unit] The project thread page with `thread.movable` true, viewed by a non-creator holding the any-row `thread.end-session` key, renders the move action.
4. [unit] The project thread page with `thread.movable` true, viewed by a non-creator without the any-row key, renders no move action.
5. [unit] The project thread page with `thread.movable` false renders no move action.
6. [unit] Clicking the move action on a REPO thread in `full` mode calls `useConfirm().confirm` with a body warning that unpublished changes stay on the old runner.
7. [unit] Clicking the move action on a PROJECT thread calls `useConfirm().confirm` with a body without that warning.
8. [unit] When the confirm resolves true, the page calls the controller's `move()`.
9. [unit] When the confirm resolves false, the page does not call `move()`.
10. [unit] The workspace thread page with `thread.movable` true and the own-row `thread.end-session` key renders the move action.
11. [unit] `ThreadPublishDialog` with `publishPrSupported` true starts with the PR switch on.
12. [unit] `ThreadPublishDialog` with `publishPrSupported` false renders the PR switch off and disabled, with the outdated-runner reason.
13. [unit] The project settings page renders the "Link to koda in thread PRs" toggle from `threadPrKodaLink`.
14. [unit] Changing that toggle saves `{ threadPrKodaLink: false }` through the project update call.

### US-018

1. [unit] `process` for `/koda fix` by a writer calls `jobs.dispatch(enablerId, projectId, { command: 'FIX', repoId, prNumber, profiles: repo.autoReviewProfiles, maxCostUsd: Number(repo.autoReviewMaxCostUsd) }, { auditKey: 'system.pr-command.dispatch' })`.
2. [unit] `process` for `/koda review` by a writer calls `jobs.dispatch` with `command: 'REVIEW'`.
3. [unit] During the `jobs.dispatch` call, the action context's `onBehalfOf` is the enabler `PrincipalRef`.
4. [unit] During the `jobs.dispatch` call, the action context's component is `pr-command`.
5. [unit] `process` after a successful dispatch settles `dispatched` with the returned job id.
6. [unit] `process` on a GitHub repo replies through `commentOnPullRequest(repo.githubInstallationId, owner, name, prNumber, body)`.
7. [unit] `process` on a GitLab repo replies through `credentials.call(repo, 'write', ...)` with `commentOnMergeRequest(access, prNumber, body)`.
8. [unit] `process` when `jobs.dispatch` throws `ConflictAppException` with prefix `fleet.jobs` calls `limiter.release()` once.
9. [unit] That conflict settles `refused:already_running`.
10. [unit] `process` when `jobs.dispatch` throws `BudgetPausedException` settles `refused:budget_paused`.
11. [unit] That budget pause does not call `limiter.release()`.
12. [unit] `process` when `jobs.dispatch` throws an unknown error settles `failed:dispatch`.
13. [unit] `process` when the reply after a dispatch throws leaves the settled outcome `dispatched`.

### US-019

1. [integration] The project move by a member who is not the creator and lacks the any-row `thread.end-session` key answers 403.
2. [integration] The project move by a member who is not the creator but holds the any-row `thread.end-session` key answers 200.
3. [integration] `POST threads/:id/move` by the creator of a workspace thread on an offline runner answers 200.
4. [integration] `POST threads/:id/move` by a principal who is not the workspace thread's creator answers 403.
5. [integration] Of two moves of the same thread started together, exactly one answers 200.
6. [integration] The other of those two moves answers 409 `threads.moveNotNeeded`.
7. [integration] A move refused with `threads.runnerStillOnline` on a thread with a QUEUED SESSION turn job leaves that job QUEUED.
8. [integration] A move refused with `threads.moveNotNeeded` on a thread with a QUEUED SESSION turn job leaves that job QUEUED.
9. [integration] A successful move records an audit entry with key `thread.end-session` and summary `moved`.
10. [integration] A move that cancels a QUEUED turn records the cancel with key `thread.end-session` and summary `move cancelled the queued turn`.
11. [integration] A Stop that cancels a QUEUED turn still records key `thread.stop` and summary `stop cancelled the queued turn`.
