# SPEC: Deferred LOW findings of the v0.5.14 review

Closes: #689

## Summary

Fix the eleven LOW findings of the v0.5.14 pre-release review that were deferred to #689, across the API, the runner
and the web app. Thread wakes are limited to people who may send on the thread (A-L1) and skipped when the job's own
requester cancelled it (A-L2, one migration). Free text in job and flow notes is quoted on one line (A-L3).
`koda_start_flow` stops calling a published spec unpublished when no draft is stored (A-L5). A runner result that
matches no worktree leaves a visible transcript note (A-L6). `koda_open_worktree` follows the turn's abort signal into
its API call, clone and fetch (R-L4), and checks the opened worktree like the ASSIGN does (R-L5). A thread holds at
most 100 live worktrees, enforced by the open route and the ASSIGN parser (R-L7). The spec panel keeps its Flow pane
when the versions fail to load (W-L1), mounts once and keeps the shown spec while it reloads (W-L2), and the approval
bar says why its button is disabled (W-L5).

## Motivation

The v0.5.14 review (issue #689) left these findings open:

- A-L1: a wake turn runs as the job's requester. A non-creator who holds only `thread.message.send.own` can make a job
  from someone else's thread wake it, so that thread's model runs turns the creator did not ask for
  (`thread-outcome.subscriber.ts:76-83`; `assertBatchAuthorMaySend` in `prisma-chat-thread.repository.ts:1630` accepts
  the `.own` key without comparing the row).
- A-L2: `FleetJobOutcomeRecorder.onTerminal` (`job-outcome.recorder.ts:43`) wakes the thread for every `CANCELLED`
  job, including one its own requester just cancelled.
- A-L3: `jobThreadNote` (`thread-outcome-events.ts:54`) and `flowStoppedNote` (`flow-thread-notes.ts:38`) put the job
  `stateReason` and the flow stop `detail` into the next turn's text as they are, newlines included: a prompt
  injection surface (writes still need approval).
- A-L5: `isUnpublished` (`start-flow-tool.ts:237`) compares `latestSpecSha256` with `publishedSpecSha256` even when no
  draft is stored (`latestSpecSha256` null), so a worktree whose spec upload was refused answers `unpublished`.
- A-L6: a write-path result line, or a rejected publish ack, that resolves to no single worktree is dropped with at most
  a warn (`prisma-thread-ingest.repository.ts` `foldWriteLine`, `thread-job-effects.ts` `onPublishAck`). Current
  runners always send a matching `repoId`, so this is defence in depth.
- R-L4: `koda_open_worktree` ignores the turn abort signal: its `run` drops the tool context, and the API call, clone
  and fetch run to the end while holding the repository mutex.
- R-L5: the opened-worktree answer (`open-worktree.ts:71`) reaches `prepareProjectWorktrees` without the field checks
  the ASSIGN parser applies to `thread.worktrees` (`assign-parser.ts` `cleanThreadWorktrees`), and nothing checks that
  it is the repository the agent asked for.
- R-L7: nothing bounds how many worktrees an ASSIGN carries, and they are prepared one after another before the
  session starts.
- W-L1: a spec-versions load failure replaces the Flow pane with the failure note (`ThreadSpecPanel.vue:128-182`), so
  a thread's flows disappear when only its spec versions failed.
- W-L2: while the sheet is open the page mounts the panel twice (the desktop column, hidden by CSS on small screens,
  and the sheet), fetching twice, and the Spec pane blanks on every new version (`useThreadSpecVersions.ts:50-51`).
- W-L5: the approval bar's disabled button gives no reason (`ThreadSpecApprovalBar.vue:275`).

## Design

### Approach

Every finding is a local change; no new route, no new tool. One migration (A-L2) and one protocol limit plus one new
refusal reason (R-L7). The rest changes behaviour inside existing functions.

**A-L2 — who cancelled.** Migration `20270125090000_job_cancel_requester` adds `FleetJob.cancelRequestedById String?`
and `FleetJob.cancelRequestedByType String?` (USER | AGENT). `FleetJobRecord` gains them as optional fields
(`cancelRequestedById?: string | null; cancelRequestedByType?: string | null`, like `requestedByType?`), and both join
the `Mutable` patch keys. The repository maps and patches every column through its spreads (`toJob` and `update` in
`prisma-fleet-job.repository.ts`), so it needs no change. They are written by every cancel that has a person or agent
behind it:

- `FleetJobsService.cancel` (`fleet-jobs.service.ts:233`): the two immediate cancels pass them in the transition's
  `extra` patch; the requested cancel writes them in the same `repo.update` as `cancelRequestedAt`. The type is
  `actorTypeFor(actorId)` (agents reach `cancel` through the job route and `koda_cancel_job`), not the hardcoded
  `'USER'` of today's `actor` constant, which also takes that type.
- `FleetJobsService.cancelBeforeRunner` (`fleet-jobs.service.ts:288`): in the transition's `extra` patch, with the
  actor's type.

Every place that clears `cancelRequestedAt` clears both: the cancel-cutoff refusal in `command-ack.processor.ts:116`
and the requeue reset in `fleet-jobs.service.ts:492`. Server cancels (budget, runner disabled, placement) write
neither. `FleetJobOutcomeRecorder.onTerminal` computes `wake` as today, except that a `CANCELLED` job whose
`cancelRequestedById` equals `requestedById` and whose `cancelRequestedByType` equals `requestedByType` (a null or
absent `requestedByType` reads as `USER`) has `wake: false`.

**A-L1 — who may wake a thread.** `ThreadWakeState` gains the thread's `kind`, `projectId`, `createdById` and
`createdByType`, read by `PrismaThreadOutcomeRepository.wakeState` from the same `ChatThread` row. A new pure function
in `thread-outcome.domain.ts`:

```ts
/** A-L1: whether the event's requester may start a turn on this thread. */
export function requesterMayWake(
  state: Pick<ThreadWakeState, 'kind' | 'createdById' | 'createdByType'>,
  requester: ThreadOutcomeRequester,
  heldKeys: ReadonlySet<string>,
): boolean;
```

It answers true when the requester is the thread's creator: the same id and the same type, where a null
`createdByType` reads as `USER`. Otherwise it answers true only when the thread is not `WORKSPACE` and `heldKeys`
contains `thread.message.send` itself (not only `thread.message.send.own`). `ThreadOutcomeSubscriber.wakeIfAllowed`
reads the requester's keys with `PermissionService.effectiveKeys(requester, { projectId: state.projectId })` (the
service is global) only when the requester is not the creator, and inserts the wake message only when both
`threadMayWake(state)` and `requesterMayWake(...)` hold. The note and the ledger row are written either way, as today.

**A-L3 — notes quote free text.** A new helper in `thread-outcome-events.ts`:

```ts
/** A-L3: free text as one JSON-quoted line: every run of control or line-separator characters becomes one space. */
export function noteData(text: string): string;
```

It replaces every run of characters in `[\u0000-\u001f\u007f-\u009f\u2028\u2029]` with one space, then returns the
JSON string literal of the result (`JSON.stringify`). `jobThreadNote` cuts the `stateReason` to
`JOB_NOTE_REASON_MAX` characters (plus `…`) as today, then writes it as `, reason ${noteData(cut)}` in place of
`: ${cut}`. Example: `Job j1 (RUN f in acme/app) ended FAILED, reason "checkout: no prd.json at ref". Cost $0.` A null
or empty reason keeps today's text: `Job j1 (RUN f in acme/app) ended FAILED. Cost $0.` `flowStoppedNote` writes a
non-empty detail as `, detail ${noteData(cut)}` in place of ` — ${cut}`:
`Flow flow-1 (f) stopped: step_failed, detail "boom"`. The feature names in both notes stay as they are: dispatch
validates them with `FEATURE_RE` (`dispatch-input.ts:12`: letters, digits, `.`, `_`, `-`).

**A-L5.** `isUnpublished` compares the two spec hashes only when `latestSpecSha256` is not null. The other three
conditions (`writtenPaths`, `publishedSha`, `specPublished`) are unchanged.

**A-L6 — a result that matches no worktree.** In `PrismaThreadIngestRepository.foldWriteLine`, when no worktree
resolves (no `repoId` on a thread with several worktrees, or a `repoId` that matches none of its rows) and the line is
a result line (`published`, `publish_failed`, `discarded` or `discard_failed`), the fold inserts one transcript message
`{ role: 'system', status: 'complete' }` with `seq` from `allocateThreadSeq` (`threads/domain/chat-thread.domain.ts:67`)
and the content `Runner reported a <type> result that matches no worktree of this thread; it was not recorded.` The
new message's id joins the batch's `messageIds` set (`prisma-thread-ingest.repository.ts:145`), so the batch emits a
`message` live event for it. A `write_doc` line keeps today's warn and writes nothing.

In `ThreadJobEffects.onPublishAck`, a rejected ack (not `publishing`) whose worktree lookup does not find exactly one
row inserts the same kind of message with the content
`Runner refused a publish (<detail>) that matches no worktree of this thread; it was not recorded.`, where `<detail>` is
the ack detail cut to 64 characters with every run of control or line-separator characters replaced by one space
`onPublishAck` answers the new message's id (or null), and `onInputAck` for `THREAD_PUBLISH` answers the
`messagesChanged` and `threadChanged` live events for it (today it answers `[]`). Both run under the thread lock the
callers already hold.

**R-L7 — at most 100 live worktrees.** `THREAD_LIMITS` in `packages/fleet-protocol/src/threads.ts:293` gains
`maxWorktrees: 100`, and its API mirror in `apps/api/src/fleet/common/thread-jobs.ts` gains the same field.
`ThreadOpenWorktreeRefusal` gains `worktree_limit`. In `RunnerThreadWorktreeService`'s private `claim` (reached through
`open`), an open that would add a live row — a repository with no row, or one whose row is removed — answers
`{ ok: false, reason: 'worktree_limit' }` when the thread already holds `THREAD_LIMITS.maxWorktrees` rows whose
`removedAt` is null. Only the idempotent re-open of a live worktree (same repository, same feature) is exempt. The check runs right after
the existing live-row branch and before the `feature_taken` check, so a refused open deletes no removed row. The
runner's `parseAssign` rejects a `thread.worktrees` list longer than `THREAD_LIMITS.maxWorktrees`, replacing the
"branch fix B5: no count ceiling" comment in `assign-parser.ts:161`: the API can no longer build a longer list.

**R-L4 — the open follows the abort signal.** The tool's `run(input, context)` passes `context?.signal` to `open`.
`open` refuses with `open cancelled` when the session signal or the turn signal is already aborted. It builds one
signal with `AbortSignal.any` from those present and passes it:

- as `signal` to `openThreadWorktree` (`OpenThreadWorktreeFn`'s args gain `signal?: AbortSignal`; the HTTP client
  already takes one, `sync/http.ts:170`);
- to `prepareProjectWorktrees` as a new optional `signal` input, which also makes its cancellation check answer true
  once it is aborted; `prepareOne` passes `acquireRepo` the composite `isCancelled` (the caller's check or the signal)
  so a credential wait stops too, and passes the signal to `prepareThreadWorktree` as a new optional `signal` input;
- from `prepareThreadWorktree` to `ensureClone` (`executor/workspace.ts`) through a new optional
  `EnsureCloneInput.signal`, which `ensureClone` passes as `options.signal` to every git call it makes, including the two
  `config` calls of `configureRepoHelper`, and to the git call of `fetchOrigin` (`thread-worktree.ts`) as `options.signal`. `Git` already kills the
  process on abort (`executor/git.ts:151-153`).

`OpenWorktreeToolContext` omits `signal` from the `PrepareProjectWorktreesInput` it extends, so the tool context
keeps only `sessionSignal`. An aborted open returns an error result (the existing `open worktree failed: <reason>`
paths); the repository mutex and the credential lease are released by the existing `finally` paths. `host-executor.ts`
calls `ensureClone` without a signal and is unchanged.

**R-L5 — one cleaner, and the right repository.** `assign-parser.ts` exports the per-entry check that
`cleanThreadWorktrees` runs today:

```ts
/** R-L5: one validated worktree, only the validated fields copied; null when any field fails. */
export function cleanThreadWorktree(entry: unknown, allowLocalCloneUrls: boolean): ThreadWorktreeAssign | null;
```

`cleanThreadWorktrees` calls it for each entry (behaviour unchanged). `open` runs the answer's `worktree` through it
with `ctx.allowLocalCloneUrls ?? false`, then requires `${owner}/${name}` of the result to equal the requested `repo`.
Either failure is the error result `open worktree refused: invalid worktree`, and nothing is prepared.

**W-L1.** In `ThreadSpecPanel.vue` the load-failure note replaces only the Spec, Source and Changes panes; the Flow pane
renders whether or not the versions load failed.

**W-L2.** The thread page renders the desktop panel only while the sheet is closed
(`v-if="specAvailable && controller.thread.value && !specSheetOpen"`), so one panel is mounted at a time.
`useThreadSpecVersions.select` clears `latest` and `baseline` only when the worktree it loads differs (by `repoId`)
from the one it loaded last; a reload of the same worktree keeps both until the new read resolves.

**W-L5.** The approval bar computes `blockedReason`. It is `null` when the button is enabled, while the bar is busy,
when it has no worktrees, and while the `bundle-started` status is shown. Otherwise it is, in this order:
`sessionOther` (publish step, a live session another principal requested — this includes an agent's own session,
whose requester the DTO answers as null), `permission` (the step's keys are
missing), `liveFlow` (start step, a live flow on a bar repository) or `capInvalid` (start step, a cap the API would
refuse). When it is not null, the bar renders `<p id="bundle-action-reason" data-testid="bundle-action-reason"
class="text-xs text-muted-foreground">` with the text of `fleet.threads.specPanel.bar.blocked.<reason>`, and the
button carries `aria-describedby="bundle-action-reason"` and the same text as `title`, as `ThreadActionBar.vue:22`
does. English texts:

| key | en |
|:---|:---|
| `sessionOther` | Another person's live session is open on this thread; only they can publish from it. |
| `permission` | You do not have the permission this step needs. |
| `liveFlow` | A flow is already running for one of these repositories. |
| `capInvalid` | Fix the cost caps above first. |

Both `en.json` and `zh.json` carry the four keys.

### Integration

Symbols this feature only reads:

- `threadMayWake(state)` — `apps/api/src/fleet/assistant/outcomes/thread-outcome.domain.ts:51`
- `PermissionService.effectiveKeys(principal, scope)` — `apps/api/src/permissions/permission.service.ts:96`
- `allocateThreadSeq(db, threadId)` — `apps/api/src/fleet/threads/domain/chat-thread.domain.ts:67`
- `ServerClient.openThreadWorktree({ ..., signal? })` — `apps/runner/src/sync/http.ts:170`
- `handoffActionState` reason rendering — `apps/web/components/fleet/threads/ThreadActionBar.vue:22`

Symbols this feature changes. The baseline only locates the code; implement the target.

- `ThreadWakeState` (`thread-outcome.domain.ts:37`). Baseline: `{ status; wakePending; queuedInput }`. Target adds
  `kind: string | null; projectId: string; createdById: string; createdByType: string | null`.
- `FleetJobRecord` (`fleet-job.domain.ts:209`). Target adds optional `cancelRequestedById` and
  `cancelRequestedByType`, both also in the `Mutable` patch keys (line 321).
- `jobThreadNote(job, repo)` and `flowStoppedNote(flowId, feature, reason, detail)`. Target: the reason and detail
  text as in A-L3; signatures unchanged.
- `THREAD_LIMITS` (`packages/fleet-protocol/src/threads.ts:293` and `apps/api/src/fleet/common/thread-jobs.ts`).
  Target adds `maxWorktrees: 100`.
- `ThreadOpenWorktreeRefusal` (`threads.ts:122`). Target adds `'worktree_limit'`.
- `OpenThreadWorktreeFn` (`open-worktree.ts:10`). Target: its args gain `signal?: AbortSignal`.
- `PrepareProjectWorktreesInput` (`project-worktrees.ts:20`), `PrepareThreadWorktreeInput` (`thread-worktree.ts:31`)
  and `EnsureCloneInput` (`executor/workspace.ts:93`). Target: each gains `readonly signal?: AbortSignal`.
- `ThreadJobEffects.onPublishAck` (`thread-job-effects.ts:235`). Baseline answers `Promise<void>`. Target answers
  `Promise<string | null>`, the id of the note it wrote.
- `useThreadSpecVersions.select(worktree)` (`useThreadSpecVersions.ts:46`). Target as in W-L2.

### Failure Handling

| Case | Behaviour |
|:---|:---|
| An open is aborted during the API call | The aborted request rejects; the existing catch answers the error result `open worktree failed: <reason>`; no worktree is prepared. |
| An open is aborted during clone or fetch | The killed git call fails the preparation; the open answers an error result; the repository mutex is released. |
| The open answer's worktree fails the cleaner, or names another repository | Error result `open worktree refused: invalid worktree`; nothing is prepared. |
| A thread at 100 live worktrees opens a new repository or reopens a removed one | `{ ok: false, reason: 'worktree_limit' }`; the agent hears `open worktree refused: worktree_limit`. |
| An ASSIGN carries more than 100 worktrees | `parseAssign` rejects the ASSIGN, as for any malformed field. |

## Out of Scope

- A-L5's second half: surfacing a refused spec upload (too large, hash mismatch) on the worktree row and in the web app. It needs a new worktree field, a runner report and UI; it is tracked in #697.
- Quoting the text of action notes (`requestOutcomeNote`): an executed action's result text comes from koda's own tools, not from a job or flow.
- Changing `DELIVERY_HEADER` or the thread instructions to describe quoted note text.
- Quoting feature names in job or flow notes: dispatch validates them with `FEATURE_RE`.
- A visible note for a dropped `write_doc` line that matches no worktree: it carries no outcome, and the warn stays.
- Making the 100-worktree limit configurable per project.
- Changing who may cancel a job, or exposing the canceller anywhere other than the two new `FleetJob` columns (no DTO field, no UI).
- Backfilling `cancelRequestedById` or `cancelRequestedByType` for jobs cancelled before the migration.
- Passing an abort signal to `ensureClone` from `host-executor.ts` (nax jobs).
- US-003 only: a creator who has lost `thread.message.send` since the job started — the wake message is inserted, and `startWaitingTurn` refuses the turn through `assertBatchAuthorMaySend`, which re-checks the author's key.
- US-003 only: a database error while reading the requester's keys — the handler runs in one transaction and the outbox relay retries the event, as for any other database error today.
- US-003 only: rate limiting or deduplicating wakes beyond today's `threadMayWake` rules.
- US-006 only: aborting the preparation that runs at session start (`prepareProjectWorktrees` called by the session job with `isCancelled`): only `koda_open_worktree` gains the signal.
- US-008 only: an e2e (Playwright) journey for the panel or the bar; unit and component tests cover them.

## Stories

Eight stories, each one workspace package. They bundle unrelated fixes on purpose: the owner asked on 2026-12-19 to
ship the #689 findings as one feature.

### US-001: Protocol limit and refusal

No dependencies. Workdir: `packages/fleet-protocol`.

**No-test:** a constant field and a union member; the package has a `type-check` script and no tests. US-005 pins the
constant's value through the API mirror spec.

`THREAD_LIMITS` gains `maxWorktrees: 100`; `ThreadOpenWorktreeRefusal` gains `worktree_limit`.

### US-002: Record who cancelled a job, and no self-cancel wake (A-L2)

No dependencies. Workdir: `apps/api`.

The migration adds `FleetJob.cancelRequestedById` and `cancelRequestedByType`; the cancel paths write them, the paths
that clear `cancelRequestedAt` clear them, and `onTerminal` skips the wake of a job its own requester cancelled.

### US-003: Only senders wake a thread (A-L1)

No dependencies. Workdir: `apps/api`.

`wakeState` reads the thread's kind, project and creator; `requesterMayWake` decides; the outcome subscriber inserts a
wake message only for the creator or a holder of the full `thread.message.send` key.

### US-004: Quoted note text and the start-flow hash check (A-L3, A-L5)

No dependencies. Workdir: `apps/api`.

`noteData` quotes the job reason and the flow stop detail on one line; `isUnpublished` skips the hash compare when no
draft is stored.

### US-005: Unmatched result notes and the worktree limit in the API (A-L6, R-L7)

Depends on US-001. Workdir: `apps/api`.

The ingest fold and the publish ack write a visible system note for a result that matches no worktree; the
open-worktree route refuses a new live worktree past 100 with `worktree_limit`; the API mirror of `THREAD_LIMITS`
gains `maxWorktrees`.

### US-006: The open-worktree abort signal (R-L4)

No dependencies. Workdir: `apps/runner`.

`koda_open_worktree` takes the turn signal and passes one combined signal to the API call, the preparation, the clone
and the fetch.

### US-007: Checked open answers and the ASSIGN limit (R-L5, R-L7)

Depends on US-001, US-006. Workdir: `apps/runner`.

`cleanThreadWorktree` is exported and checks the opened worktree, which must also be the requested repository;
`parseAssign` rejects more than `THREAD_LIMITS.maxWorktrees` worktrees.

### US-008: Spec panel and approval bar (W-L1, W-L2, W-L5)

No dependencies. Workdir: `apps/web`.

The panel keeps its Flow pane on a load failure; the page mounts one panel at a time and the composable keeps the shown
spec while it reloads the same worktree; the bar shows why its button is disabled.

### Context Files

**US-001**
- `packages/fleet-protocol/src/threads.ts` — `ThreadOpenWorktreeRefusal` (line 122), `THREAD_LIMITS` (line 293)
- `packages/fleet-protocol/src/threads.type-test.ts` — the closed-world type pins the package's `type-check` runs

**US-002**
- `apps/api/src/fleet/jobs/job-outcome.recorder.ts` — `onTerminal`
- `apps/api/src/fleet/jobs/fleet-jobs.service.ts` — `cancel` (line 233), `cancelBeforeRunner` (line 288), the requeue reset (line 492)
- `apps/api/src/fleet/sync/command-ack.processor.ts` — the cancel-cutoff refusal (line 116)
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts` — `toJob` and `update` spread every column

**US-003**
- `apps/api/src/fleet/assistant/outcomes/thread-outcome.subscriber.ts` — `handle`, `wakeIfAllowed`
- `apps/api/src/fleet/assistant/outcomes/prisma-thread-outcome.repository.ts` — `wakeState`
- `apps/api/src/permissions/permission.service.ts` — `effectiveKeys`
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `assertBatchAuthorMaySend` (line 1630), the send rule to stay consistent with

**US-004**
- `apps/api/src/fleet/common/thread-outcome-events.ts` — `jobThreadNote`, `cutJobNoteReason`
- `apps/api/src/fleet/flows/flow-thread-notes.ts` — `flowStoppedNote`, `cutFlowNoteDetail`
- `apps/api/src/fleet/assistant/tools/start-flow-tool.ts` — `isUnpublished`, `assertAllPublished`

**US-005**
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts` — `foldWriteLine`, the batch `messageIds` set (line 145)
- `apps/api/src/fleet/threads/thread-job-effects.ts` — `onInputAck`, `onPublishAck`, `messagesChanged`
- `apps/api/src/fleet/threads/runner-thread-worktree.service.ts` — `open` and the private `claim`
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — `allocateThreadSeq` (line 67)

**US-006**
- `apps/runner/src/thread/tools/open-worktree.ts` — `open`, `openWorktreeTool`, `OpenWorktreeToolContext`
- `apps/runner/src/thread/project-worktrees.ts` — `prepareProjectWorktrees`, `prepareOne`
- `apps/runner/src/thread/thread-worktree.ts` — `prepareThreadWorktree`, `ensureRepoClone`, `fetchOrigin`
- `apps/runner/src/executor/workspace.ts` — `ensureClone`, `EnsureCloneInput` (line 93)
- `apps/runner/test/unit/thread-open-worktree-tool.spec.ts` — the tool's existing tests and doubles

**US-007**
- `apps/runner/src/supervisor/assign-parser.ts` — `cleanThreadWorktrees` (line 168), the `thread.worktrees` read (line 505)

**US-008**
- `apps/web/components/fleet/threads/ThreadSpecPanel.vue` — the failure note and the pane chain (lines 128-182)
- `apps/web/pages/[project]/threads/[id].vue` — the sheet (line 390) and the desktop panel (line 404)
- `apps/web/composables/useThreadSpecVersions.ts` — `select`
- `apps/web/components/fleet/threads/ThreadSpecApprovalBar.vue` — `canAct`, `startBlocked`, the button (line 275)
- `apps/web/components/fleet/threads/ThreadActionBar.vue` — the disabled-reason pattern (line 22)

### Creates

**US-002**
- `apps/api/prisma/migrations/20270125090000_job_cancel_requester/migration.sql` — adds the two nullable `FleetJob` columns.

### Modifies

**US-001**
- `packages/fleet-protocol/src/threads.ts` — `THREAD_LIMITS` gains `maxWorktrees: 100`; `ThreadOpenWorktreeRefusal` gains `'worktree_limit'`.
- `packages/fleet-protocol/src/threads.type-test.ts` — the closed-world `Refusal` equality (line 134) gains `'worktree_limit'`, and a new pin checks `THREAD_LIMITS['maxWorktrees']` is the literal `100`.

**US-002**
- `apps/api/prisma/schema.prisma` — `FleetJob` gains `cancelRequestedById String?` and `cancelRequestedByType String?`.
- `apps/api/src/fleet/jobs/domain/fleet-job.domain.ts` — `FleetJobRecord` gains the two optional fields, and both join the `Mutable` patch keys.
- `apps/api/src/fleet/jobs/fleet-jobs.service.ts` — `cancel` and `cancelBeforeRunner` record the canceller; the requeue reset clears it.
- `apps/api/src/fleet/sync/command-ack.processor.ts` — the cancel-cutoff refusal clears the canceller with `cancelRequestedAt`.
- `apps/api/src/fleet/jobs/job-outcome.recorder.ts` — `onTerminal` answers `wake: false` for a job its own requester cancelled.

**US-003**
- `apps/api/src/fleet/assistant/outcomes/thread-outcome.domain.ts` — `ThreadWakeState` gains `kind`, `projectId`, `createdById`, `createdByType`; adds `requesterMayWake`.
- `apps/api/src/fleet/assistant/outcomes/prisma-thread-outcome.repository.ts` — `wakeState` selects and answers the four new fields.
- `apps/api/src/fleet/assistant/outcomes/thread-outcome.subscriber.ts` — injects `PermissionService`; `wakeIfAllowed` also requires `requesterMayWake`.
- `apps/api/src/fleet/assistant/outcomes/thread-outcome.subscriber.spec.ts` — the subscriber's constructor gains a `PermissionService` double, and its `wakeState` doubles gain the four fields with the event requester as creator, so every existing wake assertion keeps its value.

**US-004**
- `apps/api/src/fleet/common/thread-outcome-events.ts` — adds `noteData`; `jobThreadNote` writes the reason as `, reason "<quoted>"`.
- `apps/api/src/fleet/common/thread-outcome-events.spec.ts` — every pinned note with a reason changes from `ended FAILED: <reason>.` to `ended FAILED, reason "<reason>".`; notes without a reason keep their text.
- `apps/api/src/fleet/flows/flow-thread-notes.ts` — `flowStoppedNote` writes the detail as `, detail "<quoted>"`.
- `apps/api/src/fleet/flows/flow-thread-notes.spec.ts` — the pinned stopped notes with a detail change from ` — <detail>` to `, detail "<detail>"`; the note with an empty detail keeps its text.
- `apps/api/src/fleet/flows/fleet-flow-advance.service.spec.ts` — the expected note `Flow flow-1 (f) stopped: step_failed — PLAN failed` (line 1372) becomes `Flow flow-1 (f) stopped: step_failed, detail "PLAN failed"`.
- `apps/api/test/integration/fleet/fleet-flow-failure-stop.integration.spec.ts` — the expected note `stopped: internal_error — boom` becomes `stopped: internal_error, detail "boom"`.
- `apps/api/src/fleet/assistant/tools/start-flow-tool.ts` — `isUnpublished` skips the hash compare when `latestSpecSha256` is null.

**US-005**
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts` — `foldWriteLine` inserts a system note for an unmatched result line and adds its id to the batch `messageIds`.
- `apps/api/src/fleet/threads/thread-job-effects.ts` — `onPublishAck` inserts a system note when the rejected ack matches no single worktree and answers its id; `onInputAck` answers live events for it.
- `apps/api/src/fleet/common/thread-jobs.ts` — the `THREAD_LIMITS` mirror gains `maxWorktrees: 100`.
- `apps/api/src/fleet/common/thread-jobs.spec.ts` — the pinned `THREAD_LIMITS` value gains `maxWorktrees: 100`; the mirror still deep-equals the package.
- `apps/api/src/fleet/threads/runner-thread-worktree.service.ts` — `claim` refuses with `worktree_limit` at 100 live worktrees.

**US-006**
- `apps/runner/src/thread/tools/open-worktree.ts` — `run` passes the context signal; `open` combines the signals and passes them on; `OpenThreadWorktreeFn` args gain `signal`; `OpenWorktreeToolContext` omits `signal`.
- `apps/runner/src/thread/project-worktrees.ts` — `PrepareProjectWorktreesInput.signal`; the cancellation check honours it; `prepareOne` passes it to `prepareThreadWorktree`.
- `apps/runner/src/thread/thread-worktree.ts` — `PrepareThreadWorktreeInput.signal`, passed to `ensureClone` and to the git call of `fetchOrigin`.
- `apps/runner/src/executor/workspace.ts` — `EnsureCloneInput.signal`, passed as `options.signal` to every git call of `ensureClone`, including `configureRepoHelper`'s (which gains an optional `signal` parameter).
- `apps/runner/test/unit/thread-open-worktree-tool.spec.ts` — an assertion that pins the exact arguments of an `openThreadWorktree` double gains the new `signal` argument; every other assertion keeps its value.

**US-007**
- `apps/runner/src/supervisor/assign-parser-thread.spec.ts` — the test "B5: keeps a worktrees list past any fixed count whole" (line 497) is renamed to pin the 100 ceiling; its 65-entry list still parses whole.
- `apps/runner/src/supervisor/assign-parser.ts` — exports `cleanThreadWorktree`; `cleanThreadWorktrees` uses it and rejects more than `THREAD_LIMITS.maxWorktrees` entries; the B5 comment is replaced.
- `apps/runner/src/thread/tools/open-worktree.ts` — `open` runs the answer through `cleanThreadWorktree` and checks it names the requested repository.
- `apps/runner/test/unit/thread-open-worktree-tool.spec.ts` — a fixture answer that fails the cleaner (for example a local file clone URL while the context's `allowLocalCloneUrls` is not true) gains a valid value or `allowLocalCloneUrls: true`; the invariant is that a valid answer still opens.

**US-008**
- `apps/web/components/fleet/threads/ThreadSpecPanel.vue` — the failure note covers only the Spec, Source and Changes panes.
- `apps/web/pages/[project]/threads/[id].vue` — the desktop panel renders only while the sheet is closed.
- `apps/web/composables/useThreadSpecVersions.ts` — `select` keeps `latest` and `baseline` while it reloads the same worktree.
- `apps/web/components/fleet/threads/ThreadSpecApprovalBar.vue` — `blockedReason`, the reason paragraph, `aria-describedby` and `title`.
- `apps/web/i18n/locales/en.json` — adds `fleet.threads.specPanel.bar.blocked.{sessionOther,permission,liveFlow,capInvalid}`.
- `apps/web/i18n/locales/zh.json` — adds the same four keys in Chinese.

### Seams

- US-001 -> US-005: `THREAD_LIMITS.maxWorktrees` and `'worktree_limit'` are what the open route answers.
- US-001 -> US-007: `THREAD_LIMITS.maxWorktrees` is the ASSIGN parser's ceiling.
- US-006 -> US-007: US-007 edits `open` after US-006 changed it.
- US-003: `requesterMayWake` (new export of `thread-outcome.domain.ts`) is called by the subscriber's registered `fleet_thread_outcome` handler.
- US-007: `cleanThreadWorktree` (new export of `assign-parser.ts`) is called by `koda_open_worktree` and by `cleanThreadWorktrees`.

## Acceptance Criteria

### US-001

1. [review] `packages/fleet-protocol/src/threads.ts` `THREAD_LIMITS` holds `maxWorktrees: 100` next to its existing fields, and `threads.type-test.ts` pins it as the literal `100`.
2. [review] `packages/fleet-protocol/src/threads.ts` `ThreadOpenWorktreeRefusal` includes the member `'worktree_limit'`, and the `Refusal` equality in `threads.type-test.ts` names it.

### US-002

1. [integration] After the migration, a new `FleetJob` row has `cancelRequestedById` and `cancelRequestedByType` both null.
2. [unit] `FleetJobsService.cancel('u1', ...)` for a user id `u1` on a QUEUED job applies the `CANCELLED` transition with an `extra` patch holding `cancelRequestedById: 'u1'` and `cancelRequestedByType: 'USER'`.
3. [unit] `FleetJobsService.cancel` for an agent id (one `actorTypeFor` answers `AGENT` for) on a QUEUED job applies the transition with an `extra` patch holding `cancelRequestedByType: 'AGENT'`.
4. [unit] `FleetJobsService.cancel('u1', ...)` on an ASSIGNED job whose ASSIGN is still unacked applies the `CANCELLED` transition with an `extra` patch holding `cancelRequestedById: 'u1'`.
5. [unit] `FleetJobsService.cancel('u1', ...)` on a RUNNING job writes `cancelRequestedAt`, `cancelRequestedById: 'u1'` and `cancelRequestedByType: 'USER'` in one `repo.update` call.
6. [unit] `FleetJobsService.cancelBeforeRunner('u1', ...)` on a QUEUED job applies the `CANCELLED` transition with an `extra` patch holding `cancelRequestedById: 'u1'`.
7. [unit] The command-ack processor's cancel-cutoff refusal writes `cancelRequestedById: null` and `cancelRequestedByType: null` in the same update as `cancelRequestedAt: null`.
8. [unit] A requeue of a cancelled job resets `cancelRequestedById` and `cancelRequestedByType` to null.
9. [unit] `FleetJobOutcomeRecorder.onTerminal` for a `CANCELLED` job with an `originThreadId`, `requestedById: 'u1'`, `requestedByType: 'USER'`, `cancelRequestedById: 'u1'` and `cancelRequestedByType: 'USER'` records a `fleet_thread_outcome` payload with `wake: false`.
10. [unit] Regression guard: `onTerminal` for the same job with `cancelRequestedById: 'u2'` records `wake: true`.
11. [unit] Regression guard: `onTerminal` for the same job with `cancelRequestedById: 'u1'` and `cancelRequestedByType: 'AGENT'` records `wake: true`.
12. [unit] Regression guard: `onTerminal` for a `CANCELLED` job with both canceller fields null records `wake: true`.

### US-003

1. [unit] `requesterMayWake` answers true for a requester with the thread creator's id and type and an empty key set.
2. [unit] `requesterMayWake` answers false for a requester with the creator's id but type `AGENT` while the creator's type is `USER`, on a `PROJECT` thread, with an empty key set.
3. [unit] `requesterMayWake` answers true for a `USER` requester with the creator's id when the thread's `createdByType` is null.
4. [unit] `requesterMayWake` answers false for a non-creator on a `PROJECT` thread whose keys hold only `thread.message.send.own`.
5. [unit] `requesterMayWake` answers true for a non-creator on a `PROJECT` thread whose keys hold `thread.message.send`.
6. [unit] `requesterMayWake` answers false for a non-creator on a `WORKSPACE` thread whose keys hold `thread.message.send`.
7. [unit] The subscriber's registered `fleet_thread_outcome` handler, given a `wake: true` event whose requester is not the creator and whose `effectiveKeys` double answers a set holding `thread.message.send`, calls `insertWakeMessage` once with that requester as author.
8. [unit] The same handler, given a non-creator requester whose keys hold only `thread.message.send.own`, never calls `insertWakeMessage`.
9. [unit] The same handler, given that non-creator requester, still calls `insertSystemNote` once and `insertOutcome` once.
10. [unit] The same handler, given a requester who is the creator, inserts the wake message without calling `effectiveKeys`.
11. [unit] Given a `wake: true` event whose requester is not the creator, the handler calls `effectiveKeys` with that requester and `{ projectId }` of the thread (from `wakeState`), not of the event payload.
12. [integration] `PrismaThreadOutcomeRepository.wakeState` on a `PROJECT` thread answers its `kind`, `projectId`, `createdById` and `createdByType` next to `status`, `wakePending` and `queuedInput`.

### US-004

1. [unit] `noteData('line one\nline two')` returns `"line one line two"` with the surrounding double quotes.
2. [unit] `noteData('a\r\n\r\nb')` returns `"a b"`.
3. [unit] `noteData('a\u2028b\u000bc')` returns `"a b c"`.
4. [unit] `noteData('say "hi"')` returns `"say \"hi\""`.
5. [unit] `jobThreadNote` for a FAILED job with `stateReason` `checkout: no prd.json at ref` returns `Job j1 (RUN f in acme/app) ended FAILED, reason "checkout: no prd.json at ref". Cost $0.`.
6. [unit] `jobThreadNote` for a job whose 301-character `stateReason` has a newline at position 10 returns a note whose quoted reason is the first 300 characters with that newline replaced by a space, followed by `…`, inside the quotes.
7. [unit] Regression guard: `jobThreadNote` for a job with an empty `stateReason` returns `Job j1 (RUN f in acme/app) ended FAILED. Cost $0.`.
8. [unit] `flowStoppedNote('flow-1', 'f', 'step_failed', 'first\nsecond')` returns `Flow flow-1 (f) stopped: step_failed, detail "first second"`.
9. [unit] Regression guard: `flowStoppedNote('flow-1', 'f', 'internal_error', '')` returns `Flow flow-1 (f) stopped: internal_error`.
10. [unit] `koda_start_flow` on a thread whose covered worktree has `publishedSha` set, `specPublished` true, no `writtenPaths`, `latestSpecSha256` null and `publishedSpecSha256` set does not refuse with `unpublished`.
11. [unit] Regression guard: `koda_start_flow` on a covered worktree whose `latestSpecSha256` differs from a set `publishedSpecSha256` refuses with `unpublished` naming that repository.

### US-005

1. [integration] Ingesting a `published` line with no `repoId` for a thread with two worktrees stores one `role: 'system'` message with the content `Runner reported a published result that matches no worktree of this thread; it was not recorded.`.
2. [integration] Regression guard: Ingesting that line changes neither worktree row.
3. [integration] Ingesting a `discarded` line whose `repoId` matches no worktree of a thread with two worktrees stores one `role: 'system'` message with the content `Runner reported a discarded result that matches no worktree of this thread; it was not recorded.`.
4. [integration] The ingest batch that stored such a note answers a `message` live event naming the note's id.
5. [integration] Regression guard: Ingesting a `write_doc` line with no `repoId` for a thread with two worktrees stores no new message.
6. [integration] `ThreadJobEffects.onInputAck` for a rejected `THREAD_PUBLISH` ack with detail `git_error` and no `repoId` in the command payload, on a thread with two worktrees, stores one `role: 'system'` message with the content `Runner refused a publish (git_error) that matches no worktree of this thread; it was not recorded.`.
7. [integration] That `onInputAck` call answers a `message` live event naming the note's id and one `thread` live event.
8. [integration] `onInputAck` for a rejected `THREAD_PUBLISH` ack with detail `git\nerror` and no `repoId`, on a thread with two worktrees, stores a note whose content holds `(git error)`.
9. [integration] Regression guard: `onInputAck` for a rejected `THREAD_PUBLISH` ack with detail `publishing` stores no message and answers no live event.
10. [unit] `RunnerThreadWorktreeService.open` for a repository with no row on a thread whose `listWorktrees` answers 100 rows with `removedAt` null answers `{ ok: false, reason: 'worktree_limit' }`.
11. [unit] That refused open never calls `insertWorktree`.
12. [unit] `RunnerThreadWorktreeService.open` for a repository whose only row is removed, on a thread with 100 other live rows, answers `{ ok: false, reason: 'worktree_limit' }`.
13. [unit] Regression guard: `RunnerThreadWorktreeService.open` for the repository and feature of one of 100 live rows answers `ok: true` with `created: false`.
14. [unit] Regression guard: `RunnerThreadWorktreeService.open` for a repository with no row on a thread with 99 live rows and 5 removed rows answers `ok: true` with `created: true`.
15. [unit] The API `THREAD_LIMITS` deep-equals the package `THREAD_LIMITS`, and its `maxWorktrees` is 100.

### US-006

1. [unit] `koda_open_worktree` run with a tool context whose `signal` is already aborted returns the error result `open cancelled`.
2. [unit] That cancelled run never calls `openThreadWorktree`.
3. [unit] `koda_open_worktree` passes `openThreadWorktree` a `signal` that becomes aborted when the turn signal given to `run` is aborted.
4. [unit] `koda_open_worktree` passes `openThreadWorktree` a `signal` that becomes aborted when the context's `sessionSignal` is aborted.
5. [unit] An open whose turn signal is aborted while `openThreadWorktree` is pending returns an error result and never calls `prepareWorktree`.
6. [unit] `prepareProjectWorktrees` given an already aborted `signal` answers empty `worktrees` and never calls `prepareWorktree`.
7. [unit] `prepareThreadWorktree` for a repository without a clone passes its `signal` input as `options.signal` to the git `clone` call.
8. [unit] `prepareThreadWorktree` passes its `signal` input as `options.signal` to the git `fetch` call of `fetchOrigin`.
9. [unit] An open driven through the real `prepareThreadWorktree` with a fake `Git` whose `clone` rejects once its signal aborts, with the turn signal aborted during the clone, returns an error result.
10. [unit] After that aborted open, `mutex.isLocked` for the repository's key answers false.

### US-007

1. [unit] `cleanThreadWorktree` returns null for an entry whose `repoId` is `../x`.
2. [unit] `cleanThreadWorktree` returns null for an entry whose `owner` is `a/b`.
3. [unit] `cleanThreadWorktree` returns null for an entry whose `feature` is `..`.
4. [unit] `cleanThreadWorktree` returns null for an entry whose `provider` is `bitbucket`.
5. [unit] `cleanThreadWorktree` returns null for an entry whose `host` is 256 characters long.
6. [unit] `cleanThreadWorktree` returns null for an entry whose `cloneUrl` is `file:///tmp/r.git` when `allowLocalCloneUrls` is false.
7. [unit] `cleanThreadWorktree` for a valid entry with an extra field `evil` returns an object without `evil`.
8. [unit] `koda_open_worktree` given an answer `{ ok: true, worktree }` whose `host` is 256 characters long returns the error result `open worktree refused: invalid worktree`.
9. [unit] That refused open never calls `prepareWorktree`.
10. [unit] `koda_open_worktree` asked for `acme/app` and given a valid answer naming `acme/other` returns the error result `open worktree refused: invalid worktree`.
11. [unit] `koda_open_worktree` whose context leaves `allowLocalCloneUrls` unset, given an answer with a `file:///tmp/r.git` clone URL, returns the error result `open worktree refused: invalid worktree`.
12. [unit] `parseAssign` rejects a THREAD ASSIGN whose `thread.worktrees` holds 101 valid entries.
13. [unit] Regression guard: `parseAssign` accepts a THREAD ASSIGN whose `thread.worktrees` holds 100 valid entries and keeps all 100.

### US-008

1. [unit] `ThreadSpecPanel` whose spec-versions load fails, with the Flow tab selected, renders `spec-pane-flow`.
2. [unit] That panel renders no `spec-load-failed` note while the Flow tab is selected.
3. [unit] Regression guard: `ThreadSpecPanel` whose load fails, with the Spec tab selected, renders the `spec-load-failed` note.
4. [unit] Regression guard: the thread detail page with a spec available and the sheet closed renders exactly one `ThreadSpecPanel`.
5. [unit] The thread detail page after `thread-spec-open` is clicked renders exactly one `ThreadSpecPanel`, inside the sheet dialog.
6. [unit] `useThreadSpecVersions.select` called again for the same `repoId` with a newer `latestSpecVersion` keeps the previous `latest` text while the new read is pending.
7. [unit] `useThreadSpecVersions.select` called for a different `repoId` sets `latest` to null while its read is pending.
8. [unit] The approval bar on the publish step for a viewer without `thread.publish` renders `bundle-action-reason` with the text `You do not have the permission this step needs.`.
9. [unit] That bar's button has `aria-describedby` set to `bundle-action-reason` and the same text as its `title`.
10. [unit] The approval bar on the publish step with a RUNNING session requested by another user renders `bundle-action-reason` with `Another person's live session is open on this thread; only they can publish from it.`.
11. [unit] The approval bar on the start step with a live flow on a bar repository, before any start from this bar, renders `bundle-action-reason` with `A flow is already running for one of these repositories.`.
12. [unit] The approval bar on the start step with a cap of 0 renders `bundle-action-reason` with `Fix the cost caps above first.`.
13. [unit] The approval bar right after a start it made, while `bundle-started` is shown, renders no `bundle-action-reason`.
14. [unit] The approval bar with an enabled button renders no `bundle-action-reason` and the button has no `aria-describedby`.
