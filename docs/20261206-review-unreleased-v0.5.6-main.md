# Deep Code Review: koda unreleased changes (v0.5.6..main)

**Date:** 2026-12-06
**Reviewer:** Subrina (AI)
**Version:** 0.5.6 + #583-#589 (main `225892488`)
**Files:** 312 changed; source without tests, specs, generated files and docs: 124 files, +5,203 / -338
**Baseline:** suites not run for this review (read-only); every feature passed its nax story and branch gates

Scope:

| PR | Feature | Source |
|:--|:--|:--|
| #583 | thread-publish-pr: a coding thread pushes its branch and opens a draft PR | 51 files, +1,055 |
| #584 | auto-review-trigger: PR review from GitHub and GitLab webhooks, opt-in per repo | 47 files, +2,093 |
| #585 | thread-steer: a message sent during a turn is fed into it, later ones queue | 48 files, +1,478 |
| #586 | thread-ticket-start: start a thread from a ticket | 6 files, +119 |
| #587 | thread-todo: nax packages 0.96.0, native todo list on the thread page | 17 files, +305 |
| #588 | thread-cost-estimate: labelled estimate for ACP Codex threads | 16 files, +159 |
| #589 | README and runner context (docs only, not reviewed) | |

Method: three read-only reviewers, one per area, each reading the changed source in full, the unchanged code it
calls, and the feature spec. Every MEDIUM and HIGH finding below was re-checked against the code; PLAUSIBLE marks
one that could not be fully confirmed.

---

## Overall Grade: B (75/100)

Security work is careful throughout: webhook signatures are checked on raw bytes in constant time, the publish
push can only target the thread's own `feat/<f>` branch, forge tools run with argv and no shell, and no token
reaches a log, argv, env or payload. Protocol skew between old and new runners degrades cleanly. The weak
dimension is reliability: one HIGH defect can leave a thread's queued messages stuck for good, and the
auto-review webhook path can spend the instance's dispatch budget and stall the poller under push bursts. None
of the findings is a security hole that blocks release on its own; the HIGH and the two auto-review budget bugs
should be fixed before v0.5.7.

| Dimension | Score | Notes |
|:--|:--|:--|
| Security | 16 | Sound auth, signatures and argv; push hardening and stale permissions on queued batches are the gaps |
| Reliability | 13 | Stuck waiting queue (HIGH); budget leak and poller stall under webhook bursts; dropped publish report on cancel |
| API Design | 16 | Clean wire shapes, strict capability flags, consistent error codes |
| Code Quality | 15 | Well documented, small units; a few risky paths untested |
| Best Practices | 15 | Good transactions and lock order; DB timezone not pinned, background work not tracked at shutdown |

---

## Findings

### 🟠 HIGH

#### STEER-BUG-1: A queued message can stay `waiting` forever, and every later message joins it
**Severity:** HIGH | **Category:** Bug | **Feature:** #585

`apps/api/src/fleet/threads/prisma-chat-thread.repository.ts:806-844` (sendMessage):

```ts
const queuedStatus = refused.refusal === 'turnRunning' || queued.count > 0 ? await this.queuedInputStatus(...) : null;
...
if (queuedStatus !== null) { ... return { kind: 'done', ... } }   // a waiting send asks for no check
```

`THREAD_WAITING_CHECK` is emitted only by the ingest after a batch with `turn_end` (or an unapplied
`steer_result`) and by `thread-job-effects.ts` on a job's end. It is in-process and best effort; the listener only
logs a failure. Nothing retries it: no sweeper, no boot pass, no check from `sendMessage` or `discardMessage`.

**Risk:** if that one check fails (a lock-wait timeout, an API restart between the job-end commit and the
listener, or a throw inside `dispatchTurn` such as `threads.noFleetRepo` when the anchor repo is gone, which rolls
back instead of erroring the batch), the thread has `waiting` messages and no job. Every new send sees
`queued.count > 0`, is stored `waiting` too and asks for no check; the sixth gets `threads.inputQueueFull`. The page
polls forever. The only way out is to discard every waiting message by hand.

**Fix:**
1. In `sendMessage` (and `discardMessage`), when the message is stored `waiting` and no turn is in flight, emit
   `THREAD_WAITING_CHECK` after commit, or start the batch in the same send.
2. In `startWaitingTurn`, treat an `AppException` from `dispatchTurn` like a refusal: error the batch with its key.
3. A low-frequency sweeper or boot pass for threads with `waiting` messages, no active job and no open message.
4. Integration tests for each path (see STEER-TEST-1).

### 🟡 MEDIUM

#### REVIEW-BUG-1: A dispatch that loses to a running review still spends a shared budget slot
**Severity:** MEDIUM | **Category:** Bug | **Feature:** #584

`apps/api/src/fleet/reviews/review-head-dispatcher.ts:85` reserves the slot (`opts.reserveAttempt()`) before the
claim; on a 409 `fleet.jobs` (one active review per PR already running) `:168-170` removes the claim but never
returns the slot. With the claim gone, every later run of that repo retries the same head and spends again.

**Risk:** a repo on the instant trigger with a few PRs under review and steady pushes uses up the instance-wide
`prReviewMaxDispatch` (10 per rolling minute) within a minute; every other repo waits. The poller had this too,
but only once per repo per 5 minutes; webhooks make it unbounded.

**Fix:** skip a PR with an active review before reserving (`findActiveJobId(repo.id, reviewFeature(pr.number))`),
or add `ReviewDispatchLimiter.release` and call it on the 409. Add a spec with a jobs stub that throws the 409.

#### REVIEW-BUG-2: A busy instant repo can hold up the whole poller pass
**Severity:** MEDIUM | **Category:** Bug | **Feature:** #584

`apps/api/src/fleet/reviews/review-repo-scheduler.ts:76-82`: `tryRun` awaits `followUps` in its `finally`, and the
poller (`fleet-pr-review.pass.ts:126`, single-flight) awaits `tryRun` per repo. Webhooks that keep arriving for the
repo the poller is on keep `entry.dirty` set, so the follow-up loop, each run of which can wait 10 s for a re-list,
does not end.

**Risk:** a monorepo with CI-driven `synchronize` events every few seconds stalls the poller: no other repo,
including every interval-only repo, is polled until the burst stops.

**Fix:** let `tryRun` return after `fn`, and hand any follow-ups to `drive` in the background (the entry stays until
`drive` deletes it). Ordering holds because the poller's stamp is written inside `fn`.

#### PUBLISH-BUG-1: A cancel during the commit drops the report of a commit that was made (PR requested)
**Severity:** MEDIUM | **Category:** Bug | **Feature:** #583

`apps/runner/src/thread/thread-action-run.ts:76-82`:

```ts
const outcome = await runThreadPrStep(() => deps.publishPullRequest(prBody));
if (input.halted()) return;
if (input.cancelled() || outcome.kind === 'stopped') return cancelledEnd();
```

A cancel that lands while `publishThreadDocs` commits is already set when the PR step starts, so
`cancelledEnd()` writes no `published` line. The same happens when the forge created the PR just before the check,
and on the live path (`thread-live-publish.ts:74`).

**Risk:** the API never learns the new sha (`publishedSha`, `writtenPaths` stale); the branch may be pushed or the
PR opened with nothing recorded. The next publish finds the PR again (`created: false`), so it self-heals only if
the person publishes again.

**Fix:** check `cancelled()` before the PR step and, if set, write `published` without `pr`; after the step, end
line-less only for `outcome.kind === 'stopped'`, and write the line whenever the step returned an answer.

#### PUBLISH-SEC-1: The PR-step push trusts the clone's git config, which a `full` agent can edit (PLAUSIBLE)
**Severity:** MEDIUM | **Category:** Security | **Feature:** #583

`apps/runner/src/thread/thread-push.ts:31-34` pushes to `origin` with `HARDENING_ARGS`
(`executor/git.ts:121`: hooks, fsmonitor and submodule recursion off). Thread worktrees share the clone's config, and
`full` mode runs unsandboxed Bash. Nothing overrides `http.proxy`, `http.sslVerify`, `url.*.pushInsteadOf`,
`remote.origin.pushurl` or `push.followTags`. THREAD jobs get a default write token, without the
default-branch-protection gate FIX has.

**Risk:** an agent writes `http.proxy` + `http.sslVerify=false`; the runner's push sends the repo write token through
a proxy that can read it. Mitigated: a `full` agent already runs as the runner's user, and nax runs push the same
way, so this widens an existing trust boundary rather than opening a new one.

**Fix:** push to the explicit `assign.repo.cloneUrl`, add `-c http.sslVerify=true -c http.proxy= -c push.followTags=false`
(and empty `pushInsteadOf`), and consider a thread token purpose that requires a protected default branch.

#### STEER-TEST-1: The job-end to new-job path has no realistic test
**Severity:** MEDIUM | **Category:** Test coverage | **Feature:** #585

`apps/api/test/integration/fleet/thread-steer-effects.integration.spec.ts:215-232` (AC-6) calls `onJobEnded` with a
record overridden to `COMPLETED` while the row is still `RUNNING`, so the batch goes as a `THREAD_INPUT` into the
ended job, and the test asserts that. In production a new SESSION job is created. The real chain
(`JobTransitionsService.apply` -> commit -> listener -> `startWaitingTurn` -> placement) is not tested.

**Fix:** drive AC-6 through `transitions.apply` on a real `RUNNING` row and assert a new THREAD job led by the batch.

#### COST-BUG-1: Cached input tokens may be priced twice (PLAUSIBLE)
**Severity:** MEDIUM | **Category:** Bug | **Feature:** #588

`apps/runner/src/thread/cost-estimate.ts:34-45` prices `inputTokens x input + cacheReadTokens x cacheRead`, which
assumes the counts do not overlap. The ACP client passes `usage.inputTokens` and `usage.cachedReadTokens` through
unchanged. OpenAI usage counts cached tokens inside `input_tokens`; if codex-acp forwards it that way, a turn
that is 90% cached is estimated about 5-6x too high.

**Fix:** capture a real codex-acp `usage` payload. If `inputTokens` includes the cached share, price
`max(0, inputTokens - cacheRead)` at the input rate, and pin it with a test. The estimate is display-only (it does
not trip the spending cap, by spec), so the impact is a misleading number, not a wrong charge.

#### STEER-BUG-3: A steered message is shown below the reply it changed
**Severity:** MEDIUM | **Category:** Bug (UX) | **Feature:** #585

The assistant row takes its `seq` at `turn_start` (`ingest/prisma-thread-ingest.repository.ts:451-456`); a steer
takes its `seq` when sent (`prisma-chat-thread.repository.ts:817`). On reload the transcript reads Q1 -> A1 (which
already follows the correction) -> "use X (Steered)", as if the correction came after and went unanswered.

**Fix:** show a steered message as a marker inside its turn (store the turn's message id on the steer when the
`steer_result` folds), or accept the order and say so in the spec.

#### REVIEW-BUG-3: The due-repo rule depends on the database timezone (latent)
**Severity:** MEDIUM | **Category:** Bug | **Feature:** #584

`apps/api/src/fleet/repos/prisma-fleet-repo.repository.ts:325` compares `"autoReviewLastPolledAt"` (`TIMESTAMP(3)`,
no zone) with `${now}::timestamptz - ...`, so Postgres reads the stored UTC value in the session `TimeZone`.

**Risk:** none on the stock `postgres:16` image (UTC), which koda-test and the example compose use. On a database
set to another zone, every repo looks hours overdue (re-polled every tick, a token mint and forge list each time)
or hours early (not polled). Integration tests run on UTC and cannot catch it.

**Fix:** `${now}::timestamp(3) - (...)`, the pattern `src/projects/mcp/prisma-project-mcp.repository.ts:229,271`
already uses; or pin `TimeZone=UTC` on the pg pool.

#### REVIEW-ENH-1: The default dispatch ceiling is 5x higher for existing deployments
**Severity:** MEDIUM | **Category:** Enhancement | **Feature:** #584

`review-dispatch-limiter.ts:9` (60 s window) plus the tick going from 300 s to 60 s: `FLEET_PR_REVIEW_MAX_DISPATCH=10`
used to mean about 120 reviews per hour and now means up to 600. At the default $1 per-review cap the worst case
goes from about $120/h to $600/h. This follows the spec, but operators are not told.

**Fix:** say it in the release notes; consider `FLEET_PR_REVIEW_DISPATCH_WINDOW_MS` (default 300000 keeps the old
ceiling) or a startup warning when the cap is set. Project budgets remain the dollar backstop.

### 🟢 LOW

| ID | Feature | Finding | Fix |
|:--|:--|:--|:--|
| STEER-BUG-4 | #585 | Refused batches show a raw key: `errorReason` stores `threads.costCap`; `ThreadMessage.vue:150` prints it | Translate known refusal keys in the web |
| STEER-SEC-1 | #585 | A waiting batch starts in its author's name without re-checking `thread.message.send` or, for workspace threads, `canHost` (`prisma-chat-thread.repository.ts:971-995`) | Re-check before dispatch; error the batch with `permissions` |
| COST-BUG-5 | #588 | A failed catalog load is cached as a rejected promise (`cost-estimate.ts:49-53`): no estimates until restart | Clear the promise in `.catch` |
| STEER-BUG-6 | #585 | PLAUSIBLE: a late `steer_result applied:true` after the job ended is ignored, so the resumed session gets the correction twice | Mark it `steered` and drop it from its batch if still `waiting` |
| STEER-ENH-1 | #585 | A steer whose `applied` never settles stays `steering` and blocks waiting batches until the idle timeout (`thread-job-run.ts:1590-1604`) | In `runTurn`'s `finally`, report `applied:false` for unreported steers |
| STEER-PERF-1 | #585 | PLAUSIBLE: `emitAsync` awaits the waiting start (placement, forge read) inside the log ingest lock (`prisma-thread-ingest.repository.ts:271-276`) | Fire and forget, as the live buses do |
| PUBLISH-BUG-2 | #583 | Cancel and halt do not reach the push (`thread-push.ts:29-41`): a close can wait about 10 minutes on a slow remote | Check `isCancelled` per attempt and backoff; pass an `AbortSignal` to `git.run` |
| PUBLISH-BUG-3 | #583 | Any failure output containing a URL or `data:` becomes "unexpected PR URL" (`thread-publish-pr.ts:120-125`), hiding `glab` errors | Drop the branch; the success path is already guarded |
| PUBLISH-ENH-1 | #583 | The PR body leaves full-URL closing keywords (`Fixes https://.../issues/12`) and links the internal koda host on public repos | Neutralise issue URLs after closing keywords; per-project switch for the link |
| PUBLISH-ENH-2 | #583 | PLAUSIBLE: a runner downgraded between request and ASSIGN drops `openPr` silently | Re-check the capability when building the ASSIGN, or record `prError` when the line has no `pr` |
| PUBLISH-ENH-3 | #583 | The PR switch defaults on even when the runner lacks `threadPublishPr`, which fails with a generic `runnerOutdated` | Expose the capability, or a PR-specific message |
| REVIEW-BUG-4 | #584 | The webhook path skips the deleted-project filter: a soft-deleted project's repo spends a slot and marks the head `failed` for good | Same filters as `findDueAutoReviewPage` in `findAutoReviewRepo` |
| REVIEW-BUG-5 | #584 | PLAUSIBLE: a request in the microtask gap before `active.delete` is lost until the next backup poll | Check `dirty` and delete in one synchronous step |
| REVIEW-SEC-1 | #584 | GitLab webhook timing tells a known repo id from an unknown one (ids are cuids, bodies identical, throttled) | Compare against a dummy secret for unknown ids |
| REVIEW-ENH-2 | #584 | The repo audit entry records only enabled/disabled, not timing changes | Add trigger and minutes to the summary |
| REVIEW-ENH-3 | #584 | Web: "Create secret" stays after creating one; the GitHub webhook URL is a link (GET to a POST route); timing inputs editable without permission | Emit the saved state; render as copy text; `:disabled="!allowed"` |
| REVIEW-MEM-1 | #584 | The 10 s re-list sleep is neither `unref`'d nor abortable, so it can outlive shutdown | `.unref()`; a closed flag on module destroy |

---

## Checked and sound

- **Webhooks (#584):** GitHub HMAC-SHA256 over the raw bytes (1 MiB cap, 413 above), `timingSafeEqual` after a
  length check, 401 before any parsing; GitLab per-repo encrypted secret, every failure the same 401, one repo's
  secret refused on another's route. Repo attribution is an exact case-insensitive name plus installation id; a
  payload only triggers a re-list, so it cannot choose a PR or head. Forks, drafts and pre-enable PRs are skipped.
  Duplicate deliveries are safe (unique claim per head plus the active-job index). The settings read-merge-write
  race (F1) fix holds under READ COMMITTED.
- **Publish (#583):** the refspec is fixed to `feat/<f>`, no force; feature names are checked on both sides; `gh` and
  `glab` run with argv; credential vars stripped, shims first on `PATH`; diagnostics sanitised. Publishing needs
  `thread.publish` plus creator or operate rights; the follow-up review runs on the publisher's behalf after
  `mayDispatchOnBehalf`. Retries are idempotent.
- **Steer (#585):** one lock order (job, thread, messages) everywhere; a steer is never overtaken; stop, close and
  READOPT recover steering messages through the job end; duplicate commands are answered from the record.
- **Todo (#587) and cost (#588):** bounded payloads that match nax-agent's limits; the estimate is display-only and
  labelled, per spec; old runners degrade to "Not metered".
- **Ticket start (#586):** no findings; matches its spec.
- **Protocol skew:** capability flags are strict both ways; `FLEET_PROTOCOL_VERSION` unchanged; migrations add
  only nullable or defaulted columns.

---

## Priority Fix Order

| Priority | ID | Effort | Description |
|:--|:--|:--|:--|
| P0 | STEER-BUG-1 | M | Waiting queue can stick for good: check on waiting send, error the batch on throw, sweeper |
| P0 | STEER-TEST-1 | S | Real job-end to new-job integration test (goes with STEER-BUG-1) |
| P0 | REVIEW-BUG-1 | S | Do not spend a budget slot on a PR whose review is running |
| P0 | REVIEW-BUG-2 | S | Webhook follow-ups must not hold up the poller |
| P1 | PUBLISH-BUG-1 | S | Report the commit when a cancel lands during a PR publish |
| P1 | REVIEW-BUG-3 | S | `::timestamp(3)` in the due-repo rule |
| P1 | REVIEW-ENH-1 | S | Release note for the 5x dispatch ceiling (or a window setting) |
| P1 | COST-BUG-1 | S | Capture a codex-acp usage payload; subtract cached tokens if included |
| P1 | PUBLISH-SEC-1 | S | Push to the explicit URL with proxy/TLS overrides |
| P2 | STEER-BUG-3 | M | Steered message placement (or accept in spec) |
| P2 | LOW table | S each | Batch as one follow-up |
