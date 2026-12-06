# SPEC: Pre-release fixes for v0.5.7

## Summary

Fix the P0 and P1 findings of the pre-release review of `v0.5.6..main`
(`docs/20261206-review-unreleased-v0.5.6-main.md`) before koda v0.5.7 ships: queued thread messages that can be
stranded in `waiting` for good (and the missing realistic test of the job-end path that starts them), an
auto-review dispatch budget that a running review leaks and a 5x higher default ceiling, a webhook burst that holds
up the whole auto-review poller, a due-repo query that depends on the database timezone, a cancelled PR-publish that
drops the report of a commit it made, and a PR-step push that trusts git config a `full`-mode agent can edit.

## Motivation

Six features (#583-#588) wait on `main` for the v0.5.7 batch release. A read-only review graded them B (75/100):
security is careful, but reliability has one HIGH and several MEDIUM defects, each confirmed against the code:

- STEER-BUG-1 (HIGH, #585): a `waiting` message is started only by an in-process, best-effort
  `THREAD_WAITING_CHECK` emitted after a turn or job ends. A send stored `waiting` asks for no check, nothing
  sweeps, and an `AppException` thrown inside the dispatch rolls the batch back instead of erroring it. One failed
  check leaves the thread with waiting messages and no job; every later send waits too, until the sixth is refused
  with `threads.inputQueueFull`.
- STEER-TEST-1 (#585): the job-end integration test (AC-6) ends a job whose row is still `RUNNING`, so it asserts a
  `THREAD_INPUT` into the ended job instead of the new THREAD job production creates.
- REVIEW-BUG-1 (#584): a review attempt that loses to an already-running review (409 `fleet.jobs`) keeps its slot in
  the shared dispatch budget, and the next run retries the same head, so webhook bursts spend the instance-wide
  budget for every repo.
- REVIEW-ENH-1 (#584): the budget window is a fixed 60 s, so `FLEET_PR_REVIEW_MAX_DISPATCH=10` now allows up to 600
  reviews an hour instead of about 120 before.
- REVIEW-BUG-2 (#584): `ReviewRepoScheduler.tryRun` awaits the follow-up runs that webhooks queue during the poller's
  run of a repo, so a steady stream of pushes to one repo stops the poller from reaching any other repo.
- REVIEW-BUG-3 (#584): `findDueAutoReviewPage` compares a `TIMESTAMP(3)` column with a `timestamptz` value, so on a
  database whose `TimeZone` is not UTC every repo looks hours overdue or hours early.
- PUBLISH-BUG-1 (#583): a cancel that lands while a PR-publish runs ends the job with no `published` line, so the API
  never records a commit that was made.
- PUBLISH-SEC-1 (#583): the PR-step push uses the clone's repository-local git config, which a `full`-mode agent can
  edit (for example `http.proxy` plus `http.sslVerify=false`), and would then send the repo write token through it.

## Design

### Integration

Symbols this feature reads (verified on branch `fix/pre-release-review`):

- `apps/api/src/fleet/threads/thread-waiting-check.event.ts`: `THREAD_WAITING_CHECK = 'thread.waiting.check'`,
  `ThreadWaitingCheckEvent { threadId: string }`.
- `apps/api/src/fleet/threads/thread-waiting.listener.ts`: `ThreadWaitingListener.onWaitingCheck(event)` calls
  `ThreadsService.startWaitingTurn(threadId)` as `@SystemWriter('system.thread-waiting.start')` and logs a failure
  by class name.
- `apps/api/src/fleet/threads/threads.service.ts`: `ThreadsService.startWaitingTurn(threadId: string): Promise<void>`.
- `apps/api/src/fleet/threads/thread-send-rules.ts`: `steersRunningTurn` (a send during an open turn is stored
  `steering` only when the runner advertised `threadSteer` and nothing is already waiting; otherwise `waiting`).
- `apps/api/src/fleet/threads/thread-job-effects.ts`: `ThreadJobEffects` takes `private readonly emitter?: EventEmitter2`
  as an optional trailing constructor parameter: the pattern to mirror when `PrismaChatThreadRepository` gains the
  emitter, so the ten positional constructions in existing specs stay valid.
- `apps/api/src/fleet/approvals/approval-job-end.sweeper.ts`: the sweeper pattern (`OnModuleInit` starts an
  `unref`'d `setInterval` only when `IFleetConfig.sweepEnabled`; `OnModuleDestroy` clears it; a public
  `tick(now = new Date())` runs inside `runAsSystemWriter(this, ...)`). It reuses an existing `system.*` key; the new
  sweeper does the same with `system.thread-waiting.start`.
- `apps/api/src/fleet/jobs/job-state.ts`: the runner may move a job `RUNNING -> UPLOADING` and `UPLOADING -> COMPLETED`
  (never `RUNNING -> COMPLETED`).
- `apps/api/test/integration/fleet/thread-waiting.integration.spec.ts`: `THREAD_CAPS`, the runner capabilities a
  thread-serving fixture needs (`threadBackends`), to copy where a fixture must start a new THREAD job.
- Routes: `POST /projects/:slug/threads/:id/messages` (`threads.controller.ts`) and `POST /threads/:id/messages`
  (`workspace-threads.controller.ts`).
- Runner: `runThreadAction` (`apps/runner/src/thread/thread-action-run.ts`); `publishThreadPullRequest(input:
  ThreadPullRequestInput)` (`thread-publish-pr.ts:71`), whose `input.row.assign.repo.cloneUrl` is the job's clone
  URL; `sanitizeDiagnostic` (`src/diagnostics.ts`); `THREAD_PR_LIMITS.maxDetailChars` (`@nathapp/fleet-protocol`);
  `MIN_GIT_VERSION` 2.30, so `git config --show-scope` is available.

Symbols this feature changes. The baseline only locates the code; it is never the interface to implement.

- `PrismaChatThreadRepository.sendMessage` (`prisma-chat-thread.repository.ts:743`)
  - Baseline: a send stored `waiting` returns with no further effect.
  - Target: after the transaction that stored a `waiting` message commits, `THREAD_WAITING_CHECK` is emitted for
    the thread, never inside a transaction: the way `ThreadJobEffects.requestWaitingCheck`
    (`thread-job-effects.ts:150-173`) does it, through `txManager.afterCommit` when `txManager.isInTransaction()`
    after the send's own `txManager.run` returns (an outer route transaction is still open), else directly; the
    `emitAsync` rejection is caught and logged by class name. (`committedEffect` is not enough: it runs the effect
    immediately when no `withCommittedEffects` scope is open.) The check decides whether a turn is in flight, so emitting it on every
    `waiting` send is safe. A send stored `steering` or `pending` emits no check.
- `PrismaChatThreadRepository.startWaitingTurn` (`:885`)
  - Baseline: an exception thrown by `startWaitingBatch`/`dispatchTurn` rolls back the transaction and propagates;
    the batch stays `waiting`.
  - Target: when the thrown error is an `AppException` with a non-empty prefix other than `threads.turnRunning` (a
    transient race `createThreadJob` reports for a duplicate active job; it keeps today's behaviour), the transaction still rolls back
    (nothing it wrote survives); then a second transaction takes the same locks (job, then thread) and sets every
    message of the selected batch that is still `waiting` to `errored` with `errorReason` = that prefix, through the
    existing `bookkeeping('thread.waiting-refused', ...)`; the message and thread live events are published after
    that commit, and the round loop continues to the next batch exactly as the existing refused path does. Any other
    error propagates unchanged and leaves the batch `waiting`.
- `ReviewDispatchLimiter` (`review-dispatch-limiter.ts`)
  - Baseline: `DISPATCH_WINDOW_MS = 60_000` constant; `remaining(now)`, `record(now): boolean`.
  - Target: the window comes from `IFleetConfig.prReviewDispatchWindowMs`; a new `release(): void` removes the most
    recently recorded attempt (no-op when none is held). It frees a slot, not the caller's own timestamp: with the
    poller and a webhook run interleaving, only the window's total count matters. `DISPATCH_WINDOW_MS` is removed.
- `DispatchRepoOptions` (`review-head-dispatcher.ts:20`) and `ReviewHeadDispatcher.dispatchRepo`
  - Target: options gain `releaseAttempt: () => void`. For an attempt whose `jobs.dispatch` threw
    `ConflictAppException` with prefix `fleet.jobs`, `dispatchRepo` removes the claim (as today), calls
    `releaseAttempt` exactly once and decrements its own `calls` count, so the slot is available to the next PR of
    the same repo. No other outcome calls `releaseAttempt`.
- `FleetPrReviewPass.step` (`fleet-pr-review.pass.ts:167`)
  - Target: passes `releaseAttempt` that calls `limiter.release()` and decrements the step's own `attempts` count.
- `fleetConfig` / `IFleetConfig` (`apps/api/src/config/fleet.config.ts`) and `env.validation.ts`
  - Target: `prReviewDispatchWindowMs: number` read from `FLEET_PR_REVIEW_DISPATCH_WINDOW_MS`, default `300000`
    (restores the pre-#584 ceiling of `FLEET_PR_REVIEW_MAX_DISPATCH` per 5 minutes); Joi
    `number().integer().min(60_000).max(3_600_000).optional()`.
- `ReviewRepoScheduler.tryRun` (`review-repo-scheduler.ts:66`)
  - Baseline: `finally { await this.followUps(repoId, entry); this.active.delete(repoId); settle(); }`.
  - Target: `tryRun` resolves with `fn`'s result as soon as `fn` settles. If a request arrived during `fn`, the
    follow-up runs are driven in the background (the same `drive`/`followUps` path `request` uses), the repo's
    entry stays in `active` until the last follow-up ends, and the entry's `pending` settles then; otherwise the
    entry is deleted and `pending` settles at once.
- `PrismaFleetRepoRepository.findDueAutoReviewPage` (`prisma-fleet-repo.repository.ts:308`)
  - Baseline: `r."autoReviewLastPolledAt" <= ${now}::timestamptz - (...)`.
  - Target: `r."autoReviewLastPolledAt" <= (${now}::timestamptz AT TIME ZONE 'UTC') - (...)`: the bound value is
    turned into a UTC wall-clock `timestamp` whatever the session `TimeZone` and whether the driver binds the `Date`
    as text with an offset or as `timestamptz`, and Prisma stores `TIMESTAMP(3)` columns as UTC wall-clock.
- `runThreadAction` PUBLISH branch (`thread-action-run.ts:53-87`)
  - Baseline: after a successful local publish with `openPr`, a cancel seen after the PR step (or a `stopped`
    step) ends the row CANCELLED with no `published` line.
  - Target: a publication whose local commit succeeded always writes its `published` line and ends COMPLETED with
    reason `published`. The PR step is skipped when a cancel is already set before it starts. The line carries the
    PR step's `pr` only when the step returned an answer and no cancel was set by the time it returned; otherwise
    the line has no `pr`. A halt still returns without writing (the server owns a halted row). `cancelledEnd` and
    the comments describing the old rule are removed (verified by `bun run lint` and `bun run type-check` in
    `apps/runner`).
- `pushThreadBranch` / `ThreadPushInput` (`apps/runner/src/thread/thread-push.ts`)
  - Target: `ThreadPushInput` gains `cloneUrl: string`, which `publishThreadPullRequest` passes from
    `input.row.assign.repo.cloneUrl`. Before each push attempt (the first and every retry) the guard runs two reads
    in the worktree, each with `credentialHelper: null` (neither authenticates):
    1. `git config --show-scope --includes --get-regexp '<keys>'`: an entry of scope `local` or `worktree` for any of
       `http.proxy`, `http.<url>.proxy`, `http.sslverify`, `http.<url>.sslverify`, `http.sslcainfo`,
       `http.sslcapath`, `url.<base>.insteadof`, `url.<base>.pushinsteadof`, `remote.origin.pushurl`,
       `remote.origin.proxy`, `core.sshcommand` or `core.gitproxy` refuses the push. Exit code 1 (no match) is
       clean; any other non-zero exit refuses with key `unreadable`.
    2. `git config --get-all remote.origin.url`: anything but exactly one value equal to `cloneUrl` (a different
       value, a second value, or a non-zero exit) refuses with key `remote.origin.url`, because without a `pushurl`
       git pushes to every configured URL.
    A refusal returns `{ kind: 'failed', detail }` without running `git push`, where `detail` is
    `sanitizeDiagnostic('unsafe git config: <key>').slice(0, THREAD_PR_LIMITS.maxDetailChars)` and `<key>` is the
    first offending key as `git config` prints it (section and name lowercased). The push argv becomes
    `['-c', 'http.sslVerify=true', '-c', 'push.followTags=false', 'push', 'origin', <refspec>]`.
  - Why refuse instead of overriding: a `-c http.proxy=` override would also discard a proxy the runner host's own
    global config needs, and pushing to an explicit URL instead of `origin` stops updating the remote-tracking ref;
    refusing on repository-local config closes the agent-writable path without either effect.

### Waiting sweeper (new)

`apps/api/src/fleet/threads/thread-waiting.sweeper.ts`, `ThreadWaitingSweeper`, mirroring
`ApprovalJobEndSweeper`:

```ts
export const WAITING_SWEEP_MS = 60_000;      // tick interval
export const WAITING_STALE_MS = 60_000;      // a waiting message younger than this is left to its own event
export const WAITING_SWEEP_LIMIT = 50;       // threads per tick

@Injectable()
@SystemWriter('system.thread-waiting.start')
export class ThreadWaitingSweeper implements OnModuleInit, OnModuleDestroy {
  // onModuleInit: setInterval(tick, WAITING_SWEEP_MS).unref() only when fleetConfig.sweepEnabled
  // tick(now = new Date()): Promise<{ checked: number; failed: number }>
  //   ids = threads.staleWaitingThreadIds(new Date(now.getTime() - WAITING_STALE_MS), WAITING_SWEEP_LIMIT)
  //   for each id, in order: await threads.startWaitingTurn(id); a throw is counted in `failed`,
  //   logged with the error's class name only, and the next id still runs
}
```

`ThreadsService.staleWaitingThreadIds(olderThan: Date, limit: number): Promise<string[]>` returns the ids of threads
(project and workspace) that hold at least one message with status `waiting` created at or before `olderThan`,
ordered by that oldest waiting message's `createdAt` ascending, at most `limit`; the query lives in the thread
repository. The sweeper is registered in the module that provides `ThreadWaitingListener` (`threads.module.ts`).

### Failure Handling

| Case | Behaviour |
|:--|:--|
| The batch's dispatch throws an `AppException` | Rolled back; the still-`waiting` batch messages become `errored` with the exception's prefix as `errorReason`; no job or command survives |
| The batch's dispatch throws anything else | Unchanged: the error propagates, the batch stays `waiting`, the sweeper retries it on a later tick |
| One thread's start throws inside a sweeper tick | Logged by class name; the tick goes on with the next thread |
| A review dispatch loses to a running review (409 `fleet.jobs`) | The claim is removed (as today) and the budget slot is released |
| The push guard finds unsafe local git config, unreadable config, or an `origin` URL that is not the clone URL | No push runs; the `published` line carries `pr: { error: 'push_failed', detail: 'unsafe git config: <key>' }` |
| A cancel lands during a PR-publish after the commit | `published` line without `pr`; row COMPLETED `published` |

## Out of Scope

- COST-BUG-1 (possible double pricing of cached input tokens in the Codex cost estimate) is not fixed here: the ACP `Usage` schema's own documentation is ambiguous about whether `inputTokens` includes `cachedReadTokens`, so it waits for a captured codex-acp usage payload.
- The live-session publish path (`apps/runner/src/thread/thread-live-publish.ts`) keeps its cancel behaviour: a cancel or halt that lands during a live publish still writes no publication line. The push guard does apply to it, because it pushes through the same `publishThreadPullRequest`.
- A PR the forge created just before a cancel was seen is not reported on that publication's line; the next publish finds it again with `created: false`, as today. The thread's earlier `prError`, if any, stays on a line that carries no `pr`.
- STEER-BUG-3 (steered message shown below the reply it changed) and every LOW finding of the review (STEER-BUG-4, STEER-SEC-1, COST-BUG-5, STEER-BUG-6, STEER-ENH-1, STEER-PERF-1, PUBLISH-BUG-2, PUBLISH-BUG-3, PUBLISH-ENH-1..3, REVIEW-BUG-4, REVIEW-BUG-5, REVIEW-SEC-1, REVIEW-ENH-2, REVIEW-ENH-3, REVIEW-MEM-1) are a later batch.
- A discard of a waiting message (`POST .../messages/:messageId/discard`) emits no waiting check; the sweeper covers a thread a discard leaves startable.
- US-002 only: the sweeper takes the 50 threads whose waiting message is oldest, with no rotation; if more than 50 threads are each blocked behind a long-running turn, a newer stranded thread waits until enough of them start. Each swept thread costs one `startWaitingTurn`, including its repository-context read.
- The push guard reads only repository-local and worktree git config; global and system config (the runner service user's own) are trusted as today, and keys outside the listed set (for example `http.curloptResolve`) are left to TLS verification.
- The forge step (`runForgeTool`, `thread-job-run.ts`) runs gh/glab with the worktree as its working directory, and the git those tools spawn reads the same local config; the guard covers only the runner's own `git push`.
- `ThreadsService.startWaitingTurn` resolves the repository context (a forge read) before its in-flight check, so each `waiting` send and each swept thread costs one such read; no cheaper pre-check is added.
- No thread token purpose that requires a protected default branch, and no push to an explicit URL instead of `origin`.
- No distributed dispatch budget or scheduler across several API processes (unchanged from #584).
- The release notes line for the restored review ceiling is written by the maintainer at release time; no story edits release notes.
- No web, CLI or `openapi.json` change.

## Stories

### US-001: A waiting send asks for its check, and a dispatch error errors the batch

No dependencies. Workdir: `apps/api`.

A send stored `waiting` emits `THREAD_WAITING_CHECK` after it commits; an `AppException` from the batch's dispatch
errors the batch instead of leaving it waiting; and the job-end integration test drives the real terminal
transitions. See Design "Integration" (`sendMessage`, `startWaitingTurn`).

### US-002: The waiting sweeper

No dependencies. Workdir: `apps/api`.

`ThreadWaitingSweeper` and `ThreadsService.staleWaitingThreadIds`. See Design "Waiting sweeper".

### US-003: The review budget is not spent on a running review, and keeps its old ceiling

No dependencies. Workdir: `apps/api`.

`ReviewDispatchLimiter.release`, `DispatchRepoOptions.releaseAttempt` and the configurable window
`FLEET_PR_REVIEW_DISPATCH_WINDOW_MS` (default 300000). See Design "Integration".

### US-004: Webhook follow-ups do not hold up the poller; the due rule ignores the database timezone

No dependencies. Workdir: `apps/api`.

`ReviewRepoScheduler.tryRun` returns when its own run settles, and `findDueAutoReviewPage` compares in
`timestamp(3)`. See Design "Integration".

### US-005: A cancelled PR-publish still reports its commit

No dependencies. Workdir: `apps/runner`.

The `runThreadAction` PUBLISH branch. See Design "Integration".

### US-006: The PR push refuses unsafe git config

No dependencies. Workdir: `apps/runner`.

The `pushThreadBranch` guard and the push argv. See Design "Integration".

### US-007: The PR step passes the clone URL to the guard

Depends on US-006. Workdir: `apps/runner`.

`publishThreadPullRequest` passes `input.row.assign.repo.cloneUrl` to `pushThreadBranch`, so the guard runs on every
PR-step push. See Design "Integration".

### Context Files

**US-001**

- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `sendMessage`, `startWaitingTurn`, `startWaitingBatch`, `jobTargetFor`.
- `apps/api/src/fleet/threads/thread-send-rules.ts` — when a send is stored `waiting` versus `steering`.
- `apps/api/src/fleet/threads/thread-job-effects.ts` — the optional emitter pattern.
- `apps/api/test/integration/fleet/thread-steer-effects.integration.spec.ts` — the AC-6 test to rewrite and its fixtures.
- `apps/api/test/integration/fleet/thread-waiting.integration.spec.ts` — `THREAD_CAPS` and the thread fixtures.

**US-002**

- `apps/api/src/fleet/threads/threads.service.ts` — `startWaitingTurn`.
- `apps/api/src/fleet/threads/thread-waiting.listener.ts` — the listener the sweeper mirrors.
- `apps/api/src/fleet/approvals/approval-job-end.sweeper.ts` — the sweeper pattern.
- `apps/api/src/fleet/threads/threads.module.ts` — where the listener is registered.
- `apps/api/test/integration/fleet/thread-waiting.integration.spec.ts` — `THREAD_CAPS` and the thread fixtures.

**US-003**

- `apps/api/src/fleet/reviews/review-dispatch-limiter.ts` — the limiter.
- `apps/api/src/fleet/reviews/review-head-dispatcher.ts` — `dispatchRepo` and its 409 handling.
- `apps/api/src/fleet/reviews/fleet-pr-review.pass.ts` — `step` and `reserveAttempt`.
- `apps/api/src/config/fleet.config.ts` — the review settings.
- `apps/api/src/config/env.validation.ts` — the Joi bounds.

**US-004**

- `apps/api/src/fleet/reviews/review-repo-scheduler.ts` — `tryRun`, `request`, `drive`, `followUps`.
- `apps/api/src/fleet/reviews/fleet-pr-review.pass.ts` — how `run` walks repos through `tryRun`.
- `apps/api/src/fleet/repos/prisma-fleet-repo.repository.ts` — `findDueAutoReviewPage`.
- `apps/api/test/integration/fleet/fleet-repo-auto-review.integration.spec.ts` — the due-page fixtures.

**US-005**

- `apps/runner/src/thread/thread-action-run.ts` — the PUBLISH branch and `cancelledEnd`.
- `apps/runner/test/unit/thread-job-run-publish-pr.spec.ts` — the action harness and the F1 tests.
- `apps/runner/test/unit/thread-job-run-actions.spec.ts` — the existing cancel-during-commit precedent.

**US-006**

- `apps/runner/src/thread/thread-push.ts` — `pushThreadBranch`.
- `apps/runner/src/thread/thread-publish-pr.ts` — `publishThreadPullRequest` and `ThreadPullRequestInput`.
- `apps/runner/src/executor/git.ts` — `Git.run`, `HARDENING_ARGS`.
- `apps/runner/src/diagnostics.ts` — `sanitizeDiagnostic`.

**US-007**

- `apps/runner/src/thread/thread-publish-pr.ts` — `publishThreadPullRequest`.
- `apps/runner/src/thread/thread-push.ts` — `pushThreadBranch`, created by US-006's guard, called here.

### Creates

**US-001**

- `apps/api/test/integration/fleet/thread-waiting-recovery.integration.spec.ts` — send and dispatch-error tests over Postgres.

**US-002**

- `apps/api/src/fleet/threads/thread-waiting.sweeper.ts` — `ThreadWaitingSweeper`.
- `apps/api/src/fleet/threads/thread-waiting.sweeper.spec.ts` — sweeper unit tests.
- `apps/api/test/integration/fleet/thread-waiting-sweeper.integration.spec.ts` — sweeper tests over Postgres.

**US-003**

- `apps/api/src/fleet/reviews/review-dispatch-release.spec.ts` — release, 409 and pass tests.

**US-004**

- `apps/api/src/fleet/reviews/review-repo-scheduler.follow-up.spec.ts` — scheduler and pass tests.
- `apps/api/test/integration/fleet/fleet-repo-due-timezone.integration.spec.ts` — the timezone tests.

**US-006**

- `apps/runner/test/unit/thread-push-guard.spec.ts` — guard tests with real git, isolated by `isolateGit()`.

**US-007**

- `apps/runner/test/unit/thread-publish-pr-guard.spec.ts` — `publishThreadPullRequest` over a real worktree.

### Modifies

**US-001**

- `apps/api/test/integration/fleet/thread-steer-effects.integration.spec.ts` — AC-6 calls `effects.onJobEnded` on a record overridden to `COMPLETED` while the job row is still `RUNNING`, and asserts one `THREAD_INPUT` into that ended job; it is rewritten to end the job through two `JobTransitionsService.apply` calls by the runner (RUNNING to UPLOADING, then UPLOADING to COMPLETED) and to assert the new THREAD job led by the recovered steering message, with no `THREAD_INPUT` on the ended job; the suite's runner is enrolled with thread capabilities like `THREAD_CAPS` (a `threadBackends` entry for the thread's native backend) so the new job can be placed.

**US-002**

- `apps/api/src/fleet/threads/threads.module.spec.ts` — gains the case that the compiled threads module resolves `ThreadWaitingSweeper`; no existing assertion changes.

**US-003**

- `apps/api/src/fleet/reviews/fleet-pr-review.pass.spec.ts` — AC-4 expects `dispatchRepo` to be called with the exact options object `{ now, claimStaleMs, remaining, reserveAttempt }`; the expected object gains `releaseAttempt: expect.any(Function)`.
- `apps/api/src/fleet/reviews/review-dispatch-limiter.spec.ts` — it imports the removed `DISPATCH_WINDOW_MS`; it defines a local 60000 window, builds the limiter with a config whose `prReviewDispatchWindowMs` is 60000, and keeps the same timing assertions.
- `apps/api/src/fleet/reviews/review-head-dispatcher.spec.ts` — `DispatchRepoOptions` literals gain a `releaseAttempt` stub; no assertion changes.
- `apps/api/src/fleet/reviews/review-head-dispatcher.outcomes.spec.ts` — `DispatchRepoOptions` literals gain a `releaseAttempt` stub; the 409 `fleet.jobs` case additionally expects `releaseAttempt` to be called once.
- `apps/api/src/common/test-helpers/fleet-config.ts` — the test fleet config gains `prReviewDispatchWindowMs: 60000`.
- `apps/api/src/config/fleet.config.spec.ts` — gains the window default and override cases.
- `apps/api/src/config/env.validation.spec.ts` — gains the window bound cases.

**US-004**

- `apps/api/src/fleet/reviews/review-repo-scheduler.spec.ts` — the "coalesced into one more run" test (near line 166), which asserts both follow-up hints right after `await step`, now waits for the follow-up to finish before asserting them; the follow-up test that expects `tryRun` to settle only after the follow-up run ends now expects `tryRun` to settle when its own `fn` settles and the follow-up to finish afterwards.

- `apps/api/src/fleet/reviews/fleet-pr-review.pass.ts` — the comment near line 131 saying the scheduler drains follow-ups before `tryRun` answers is updated to the new behaviour.

**US-005**

- `apps/runner/test/unit/thread-job-run-publish-pr.spec.ts` — the two F1 tests that expect a cancelled PR-publish to write no publication line and end CANCELLED now expect one `published` line with the commit's sha and no `pr` field, and the row ending COMPLETED with reason `published`; the story's new cancel and halt tests are added to this file, which holds the non-exported `actionHarness` they use.

**US-006**

- `apps/runner/src/thread/thread-push.spec.ts` — `pushThreadBranch` gains the required `cloneUrl`; the queued git results answer the guard's two config reads (exit 1 for the key read, the clone URL for `remote.origin.url`) before each push attempt; the exact push argv expectations gain the `-c http.sslVerify=true -c push.followTags=false` prefix; and the `calls` length expectations count the guard reads.
- `apps/runner/src/thread/thread-publish-pr.spec.ts` — the `pushResult` git stub answers the guard's config reads (exit 1, then the assign's clone URL) separately from the push; the expectation that the recorded calls contain the joined push argv for feat/feature-1 matches the push argv with its `-c http.sslVerify=true -c push.followTags=false` prefix; and `gitOptions[0]` assertions about the push use the push call's index instead.

**US-007**

- `apps/runner/src/thread/thread-publish-pr.spec.ts` — the existing stubs.

### Seams

- US-002: the sweeper calls the existing `ThreadsService.startWaitingTurn`; its integration ACs drive it through `ThreadWaitingSweeper.tick`, the sweeper's production entry point.
- US-003: `FleetPrReviewPass.step` hands `releaseAttempt` to `ReviewHeadDispatcher.dispatchRepo`; one AC drives it through `FleetPrReviewPass.run`.
- US-007: `publishThreadPullRequest` passes `row.assign.repo.cloneUrl` to US-006's `pushThreadBranch` guard; US-007's ACs drive it through `publishThreadPullRequest`.

## Acceptance Criteria

Fixture shared by the US-001 and US-002 integration ACs (the thread fixture): a project with one fleet repo, an
enabled online runner enrolled with thread capabilities like `THREAD_CAPS` (a native thread backend, project
threads, no `threadSteer`), and a REPO thread on the native backend pinned to that runner, whose messages are all
authored by the thread's creator.

### US-001

1. [integration] `POST /projects/:slug/threads/:id/messages` by the thread's creator, on the thread fixture whose THREAD job is `RUNNING` with a live session started by the creator, no open (`pending`/`streaming`/`steering`) message, no close queued, and one `waiting` message M1 (the idle-live-session setup), leaves M1 `pending` with `batchLeadId` null within 5 seconds after the request answers.
2. [integration] In the idle-live-session setup, within 5 seconds after the `POST /projects/:slug/threads/:id/messages` answers, the new message is `pending` with `batchLeadId` equal to M1's id.
3. [integration] In the idle-live-session setup, within 5 seconds after the `POST /projects/:slug/threads/:id/messages` answers, the job holds exactly one `THREAD_INPUT` command, whose payload names M1 and whose text is M1's text, a blank line, then the new message's text.
4. [integration] `POST /threads/:id/messages` on a workspace thread in the idle-live-session setup (a `RUNNING` THREAD job with a live session, no open message, no close queued, one `waiting` message M1) leaves the job holding exactly one `THREAD_INPUT` naming M1 within 5 seconds after the request answers.
5. [integration] `POST /projects/:slug/threads/:id/messages` on the thread fixture while it has a `streaming` message (its runner advertises no `threadSteer`) leaves the new message `waiting` 5 seconds after the request answers.
6. [integration] Emitting `THREAD_WAITING_CHECK` for a PROJECT thread with no THREAD job and two `waiting` messages, whose project has no fleet repo left while an online runner advertising project threads serves it (so the dispatch throws `ConflictAppException` with prefix `threads.noFleetRepo`; the no-anchor-repo setup), leaves both messages `errored` with `errorReason` `threads.noFleetRepo`.
7. [integration] After `THREAD_WAITING_CHECK` in the no-anchor-repo setup (a PROJECT thread with no THREAD job, two `waiting` messages and no fleet repo in its project), no `FleetJob` row exists for the thread.
8. [integration] After `THREAD_WAITING_CHECK` errored the batch of the no-anchor-repo setup, a `POST /projects/:slug/threads/:id/messages` made once a fleet repo is restored to the project is not stored `waiting`.
9. [integration] `ThreadsService.startWaitingTurn(threadId)` for a thread with no THREAD job and one `waiting` message, while the fleet job repository's `createJob` is replaced by a spy that throws a plain `Error('boom')` (restored in `afterEach`), rejects with that error.
10. [integration] After `ThreadsService.startWaitingTurn` rejected because the fleet job repository's `createJob` threw a plain `Error('boom')`, the thread's `waiting` message is still `waiting`.
11. [integration] Moving a THREAD job of the thread fixture that holds one `pending`, one `steering` and one `waiting` message through `JobTransitionsService.apply` by the runner, each call inside `txManager.run` under the runner's test actor, from `RUNNING` to `UPLOADING` and then to `COMPLETED` (the job-end setup) leaves, within 5 seconds, a new THREAD job for the thread whose turn message is the steering message.
12. [integration] Within 5 seconds after the job-end setup (a `RUNNING` THREAD job with one `pending`, one `steering`, one `waiting` message, ended UPLOADING then COMPLETED by the runner), the waiting message is `pending` with `batchLeadId` equal to the steering message's id.
13. [integration] After the job-end setup, the ended job holds no `THREAD_INPUT` command.
14. [integration] After the job-end setup, the message that was `pending` is `errored` with `errorReason` `completed`.

### US-002

1. [integration] `ThreadWaitingSweeper.tick(now)` for a thread fixture thread with no THREAD job and one `waiting` message created 2 minutes before `now` leaves that message `pending`.
2. [integration] After `ThreadWaitingSweeper.tick(now)` for a thread fixture thread with no THREAD job and one `waiting` message created 2 minutes before `now`, the thread has one THREAD job whose turn message is that message.
3. [integration] `ThreadWaitingSweeper.tick(now)` for a thread fixture thread whose only `waiting` message was created 10 seconds before `now` leaves it `waiting`.
4. [integration] With 51 thread fixture threads each holding one `waiting` message created between 2 and 3 minutes before `now` and no THREAD job, one `ThreadWaitingSweeper.tick(now)` leaves exactly 50 of those messages `pending`.
5. [integration] In that 51-thread tick, the thread whose waiting message is newest is the one left `waiting`.
6. [unit] `ThreadWaitingSweeper.tick` with a `ThreadsService` stub whose `staleWaitingThreadIds` answers `['a', 'b']` and whose `startWaitingTurn('a')` rejects with an `Error` calls `startWaitingTurn('b')`.
7. [unit] `ThreadWaitingSweeper.tick` with that stub (thread `a` rejects, thread `b` resolves) resolves `{ checked: 2, failed: 1 }`.
8. [unit] `ThreadWaitingSweeper.tick(now)` calls `staleWaitingThreadIds` with a date `WAITING_STALE_MS` before `now` and the limit `WAITING_SWEEP_LIMIT`.
9. [unit] `ThreadWaitingSweeper.onModuleInit` with `sweepEnabled: false` schedules no interval: advancing fake timers by 5 minutes calls `staleWaitingThreadIds` zero times.
10. [unit] `ThreadWaitingSweeper.onModuleInit` with `sweepEnabled: true` calls `staleWaitingThreadIds` once after fake timers advance by `WAITING_SWEEP_MS`.
11. [unit] After `ThreadWaitingSweeper.onModuleDestroy`, advancing fake timers by another `WAITING_SWEEP_MS` makes no further `staleWaitingThreadIds` call.
12. [unit] The `ThreadWaitingSweeper` class carries `@SystemWriter` metadata `system.thread-waiting.start`.
13. [unit] Compiling `ThreadsModule` with its stubbed collaborators resolves a `ThreadWaitingSweeper` instance from the module.

### US-003

1. [unit] `ReviewDispatchLimiter` with `prReviewMaxDispatch` 3: after `record(t)` then `release()`, `remaining(t)` is 3.
2. [unit] `ReviewDispatchLimiter.release()` with no recorded attempt leaves `remaining(t)` at `prReviewMaxDispatch`.
3. [unit] `ReviewDispatchLimiter` with `prReviewMaxDispatch` 2 and `prReviewDispatchWindowMs` 300000, after two `record(t0)` calls, answers false to `record(new Date(t0.getTime() + 299_999))`.
4. [unit] `ReviewDispatchLimiter` with `prReviewMaxDispatch` 2 and `prReviewDispatchWindowMs` 300000, after two `record(t0)` calls, answers true to `record(new Date(t0.getTime() + 300_000))`.
5. [unit] `ReviewHeadDispatcher.dispatchRepo` over two eligible PRs whose first `jobs.dispatch` throws `ConflictAppException` with prefix `fleet.jobs` calls `releaseAttempt` exactly once.
6. [unit] `ReviewHeadDispatcher.dispatchRepo` with `remaining` 1 over two eligible PRs, whose first `jobs.dispatch` throws `ConflictAppException` with prefix `fleet.jobs` and whose `reserveAttempt` answers true, calls `jobs.dispatch` for the second PR.
7. [unit] `ReviewHeadDispatcher.dispatchRepo` whose `jobs.dispatch` succeeds does not call `releaseAttempt`.
8. [unit] `ReviewHeadDispatcher.dispatchRepo` whose `jobs.dispatch` throws `ValidationAppException` does not call `releaseAttempt`.
9. [unit] `FleetPrReviewPass.run(now)` with a real `ReviewDispatchLimiter` of `prReviewMaxDispatch` 1, over repo A (one eligible PR whose dispatch throws 409 `fleet.jobs`) and then repo B (one eligible PR), calls `jobs.dispatch` for B's PR in the same run.
10. [unit] `fleetConfig()` with `FLEET_PR_REVIEW_DISPATCH_WINDOW_MS` unset resolves `prReviewDispatchWindowMs` to 300000.
11. [unit] `fleetConfig()` with `FLEET_PR_REVIEW_DISPATCH_WINDOW_MS=120000` resolves `prReviewDispatchWindowMs` to 120000.
12. [unit] The env validation schema rejects `FLEET_PR_REVIEW_DISPATCH_WINDOW_MS=59999`.
13. [unit] The env validation schema rejects `FLEET_PR_REVIEW_DISPATCH_WINDOW_MS=3600001`.
14. [unit] The env validation schema accepts `FLEET_PR_REVIEW_DISPATCH_WINDOW_MS=60000`.

### US-004

1. [unit] `ReviewRepoScheduler.tryRun('r1', fn)` where `request('r1', hint)` is called while `fn` runs and the bound runner's follow-up never settles (the stalled-follow-up setup): the promise `tryRun` returned resolves with `fn`'s result.
2. [unit] In the stalled-follow-up setup (`request('r1', hint)` during `tryRun('r1', fn)`, follow-up never settles) the bound runner is called once with `('r1', hint)` after `fn` settles.
3. [unit] In the stalled-follow-up setup, while the follow-up is still running, a second `tryRun('r1', fn2)` answers false without calling `fn2`.
4. [unit] In the stalled-follow-up setup the promise `request` returned is still pending while the follow-up runs, and resolves after the follow-up is allowed to settle.
5. [unit] After the follow-up of the stalled-follow-up setup is allowed to settle, `tryRun('r1', fn3)` calls `fn3`.
6. [unit] `FleetPrReviewPass.run(now)` over due repos A then B, where a webhook `request` for A arrives during A's step and A's follow-up run never settles, runs B's step before `run` resolves.
7. [integration] `findDueAutoReviewPage(now, setting, 10)` called inside a `txManager.run` transaction that first ran `SET LOCAL TIME ZONE 'Asia/Hong_Kong'`, for an auto-review repo on the `interval` trigger with 60 minutes (the timezone setup), returns the repo when `autoReviewLastPolledAt` is 61 minutes before `now`.
8. [integration] In the timezone setup (inside a transaction with `SET LOCAL TIME ZONE 'Asia/Hong_Kong'`, `interval` trigger, 60 minutes), the repo is not returned when `autoReviewLastPolledAt` is 2 minutes before `now`.
9. [integration] In the timezone setup but with `SET LOCAL TIME ZONE 'America/Los_Angeles'`, the repo is returned when `autoReviewLastPolledAt` is 61 minutes before `now`.

### US-005

1. [unit] `runThreadAction` for a PUBLISH job with `openPr` and a `prBody`, whose publish answers ok with sha `S` after a cancel was requested while it ran (the cancel-during-commit run), writes exactly one `published` line, with sha `S`.
2. [unit] The `published` line of the cancel-during-commit run has no `pr` field.
3. [unit] In the cancel-during-commit run `publishPullRequest` is never called.
4. [unit] In the cancel-during-commit run the row's last transition is `COMPLETED` with reason `published`.
5. [unit] `runThreadAction` for a PUBLISH job with `openPr` whose PR step is pending when a cancel is requested and then answers `{ error: 'no_credentials' }` writes one `published` line with the commit's sha and no `pr` field.
6. [unit] That cancel-during-PR-step run (the step answers `{ error: 'no_credentials' }` after the cancel) ends with the row's last transition `COMPLETED` with reason `published`.
7. [unit] `runThreadAction` for a PUBLISH job with `openPr` whose PR step throws `StoppedError` after a cancel writes one `published` line with no `pr` field.
8. [unit] That stopped-step run (the PR step throws `StoppedError` after a cancel) ends with the row's last transition `COMPLETED` with reason `published`.
9. [unit] `runThreadAction` for a PUBLISH job with `openPr` that is halted while its PR step is pending writes no `published` or `publish_failed` line.

### US-006

1. [unit] `pushThreadBranch` on a real worktree whose repository-local config sets `http.proxy` answers `{ kind: 'failed', detail: 'unsafe git config: http.proxy' }`.
2. [unit] `pushThreadBranch` on a real worktree whose repository-local config sets `http.proxy` leaves the remote without a `feat/<feature>` branch.
3. [unit] `pushThreadBranch` on a real worktree whose local config sets `url.https://example.invalid/.pushInsteadOf` to the clone URL answers `failed` with a detail starting `unsafe git config: url.`.
4. [unit] `pushThreadBranch` on a real worktree whose local config sets `remote.origin.pushurl` answers `failed` with detail `unsafe git config: remote.origin.pushurl`.
5. [unit] `pushThreadBranch` on a real worktree whose local config has `include.path` naming a file that sets `http.sslVerify=false` answers `failed` with detail `unsafe git config: http.sslverify`.
6. [unit] `pushThreadBranch` with `cloneUrl` different from the worktree's `remote.origin.url` answers `failed` with detail `unsafe git config: remote.origin.url`.
7. [unit] `pushThreadBranch` on a real worktree whose local config adds a second `remote.origin.url` value after the clone URL answers `failed` with detail `unsafe git config: remote.origin.url`.
8. [unit] `pushThreadBranch` with a `Git` stub whose config key read exits with code 128 answers `failed` with detail `unsafe git config: unreadable`.
9. [unit] `pushThreadBranch` with a `Git` stub whose config key read exits with code 128 records no `push` call on the stub.
10. [unit] `pushThreadBranch` on a real worktree whose local config sets a `http.<url>.proxy` key with a 5000-character URL answers a `detail` no longer than `THREAD_PR_LIMITS.maxDetailChars`.
11. [unit] `pushThreadBranch` with a `Git` stub whose first push attempt fails with a network error and whose config key read before the second attempt reports a local `http.proxy` answers `failed` with detail `unsafe git config: http.proxy`.
12. [unit] In that retry run (first push fails with a network error, the guard then reports a local `http.proxy`), the `Git` stub records exactly one `push` call.
13. [unit] `pushThreadBranch` on a real worktree with a clean local config and `cloneUrl` equal to its origin (the clean push) answers `{ kind: 'pushed' }`.
14. [unit] After the clean push (a real worktree with clean local config and `cloneUrl` equal to its origin), the origin has the `feat/<feature>` branch.
15. [unit] `pushThreadBranch` with a `Git` stub whose guard reads are clean records the push argv as `['-c', 'http.sslVerify=true', '-c', 'push.followTags=false', 'push', 'origin', 'refs/heads/feat/<feature>:refs/heads/feat/<feature>']`.

### US-007

1. [unit] `publishThreadPullRequest` on a real worktree whose local config sets `http.proxy`, with a recording `runTool`, answers `{ error: 'push_failed', detail: 'unsafe git config: http.proxy' }`.
2. [unit] In that `publishThreadPullRequest` run on a worktree with a local `http.proxy`, the recording `runTool` is never called.
