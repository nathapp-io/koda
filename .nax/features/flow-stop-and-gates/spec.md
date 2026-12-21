# SPEC: Flow stop, explore gate and publish follow-ups

Closes: #713, #714, #715, #716

## Summary

Four fixes found in the 0.5.16 review and live check. Stopping a flow requests cancellation of its live step jobs (#715). The flow review dispatch check for nax's built-in `explore` agent judges only the runners that could take the job, and placement names a distinct `builtin_explore` misfit (#713). A thread whose flow waits for its start approval says so in the flow strip and in Needs you, with a link to the approval request (#714). The thread Publish dialog no longer opens a draft PR by default unless the worktree already has one (#716).

## Motivation

- #715: `FleetFlowsService.stop` moves the flow to `STOPPED` (`human_stop`) and closes a pending start approval, but leaves the in-flight step job running. On koda-test a RUN job kept running after the thread said "Stopped by a person" and could still have pushed and opened a PR. It stopped only after `POST /fleet/jobs/:id/cancel` by hand.
- #713: `FleetJobsService.dispatch` refuses a flow job naming `explore` only when no enabled runner at all reports `builtinExplore`. It ignores the job's selector labels, so a repo whose jobs need label `x`, served by one runner with `x` and no `builtinExplore`, passes the check when another runner without `x` has `builtinExplore`. The job then queues forever and the dashboard reports `agents_run` ("nax on this runner cannot run agent tasks"), which is wrong for a runner that can run agents.
- #714: a flow started without a pre-approval sits in `PENDING` with an `approvalRequestId`. The thread flow strip maps `PENDING` to running and reads "Starting — nothing needed from you", and Needs you lists nothing. On koda-test the flow waited over 10 minutes with no prompt on the thread.
- #716: `ThreadPublishDialog` starts the "Push and open a draft PR" switch on whenever the runner supports it. A spec-only publish therefore opens the PR before the flow has run, and every later push of the branch runs `pull_request` CI (four runs on one flow PR; sandbox PR #48 on the 0.5.16 live check). The flow's own RUN step opens the PR when the code exists.

## Design

Two packages change: `apps/api` (#713, #715) and `apps/web` (#713 label, #714, #716). No runner, protocol, schema or migration change.

### Integration

Read-only symbols (verified on main 46761db3e):

- `firstMisfit(job, runner, load, now, offlineSec)`, `PlacementJob`, `PlacementRunner`, `toPlacementJob(job, repo, thread?)` in `apps/api/src/fleet/jobs/placement-rules.ts`. `toPlacementJob` sets `needsBuiltinExplore: true` when the job has a `flowId` and `agentInput.name === 'explore'`. `PlacementJob.selectorLabels` is the job's sorted label list; `PlacementJob.pinnedRunnerId` is `string | null`.
- `judgeUnplaceable(...)` in `apps/api/src/fleet/jobs/unplaceable-verdict.ts`: a job whose every runner fails with a reason in `PERMANENT_MISFITS` is verdict `never`.
- `FleetJobsService.cancelForRunnerDisabled(runnerId, responsibleUserId, now)` and `BudgetCancelResult = { cancelled: string[]; requested: string[]; live: ...; wake: string[] }` in `apps/api/src/fleet/jobs/fleet-jobs.service.ts`: the pattern the new flow cancel follows (caller owns the transaction, rows re-read under `lockJobs`, QUEUED or unacked ASSIGNED cancelled server-side, acked ASSIGNED or RUNNING get `cancelRequestedAt` plus one `CANCEL` command, live events and runner wakes returned for the caller to publish after commit). `RunnersService.update` publishes such a result with `this.live.publish(result.live)` and one `this.notifier.notify(runnerId)` per distinct runner.
- `RUNNER_HELD_STATES` and `ACTIVE_STATES` in `apps/api/src/fleet/jobs/job-state.ts`.
- `FleetFlowDto.approval: FleetFlowApprovalDto | null` with `approvalRequestId: string | null` in `apps/web/lib/fleet-flows.ts`.
- `inboxHref(slug, id?)` in `apps/web/lib/approval-requests.ts`: `/<slug>/approvals?id=<id>`.

Mutated symbols. The baseline exists only to locate the code; it is never the interface to implement.

- `MisfitReason`, `PERMANENT_MISFITS` and the private `capabilityMisfit` in `apps/api/src/fleet/jobs/placement-rules.ts`.
  - Baseline: `capabilityMisfit` returns `agents_run` for an `AGENT` job when `caps.agentsRun !== true` or when `job.needsBuiltinExplore` and `!caps.builtinExplore`.
  - Target: `MisfitReason` gains `'builtin_explore'`. `capabilityMisfit` returns `agents_run` when `caps.agentsRun !== true`, otherwise `builtin_explore` when `job.needsBuiltinExplore` and `caps.builtinExplore !== true`. `builtin_explore` is NOT added to `PERMANENT_MISFITS`: like `agents_run` it clears when the runner is upgraded and restarted, so a queued job waits for it. (#713 suggested making it permanent; the dispatch check below already fails fast, so the job never queues unplaceable in the first place.)
  - New exported pure function in the same file: `lacksBuiltinExplore(job: PlacementJob, runners: readonly PlacementRunner[]): boolean`. Candidates are the runners with `enabled === true` that could take the job by identity: when `job.pinnedRunnerId` is not null, only the runner with that id; otherwise every runner whose `labels` include each of `job.selectorLabels`. It returns `true` when there is at least one candidate and no candidate has both `capabilities.agentsRun === true` and `capabilities.builtinExplore === true`; it returns `false` when there are no candidates (the job queues and placement reports `labels` or `disabled`, as today). Online state is ignored on purpose: an offline runner comes back with the same capabilities.
- `MISFIT_REASONS` in `apps/api/src/fleet/dashboard/dashboard.types.ts` and the `PlacementMisfitDto.reason` `@ApiProperty` enum in `apps/api/src/fleet/jobs/dto/fleet-job.dto.ts`.
  - Target: both lists gain `'builtin_explore'`; `openapi.json` is regenerated with `bun run api:export-spec` from the repo root.
- `FleetJobsService.dispatch` in `apps/api/src/fleet/jobs/fleet-jobs.service.ts`, the `opts.flowId && input.agentInput?.name === 'explore'` block.
  - Baseline: filters `findPlacementRunners(...)` to enabled runners and throws `ValidationAppException({ reason: 'runner nax too old for built-in explore. ...' }, 'fleet.dispatchInput')` when there is at least one and none has `capabilities.builtinExplore`.
  - Target: same runner read, then `lacksBuiltinExplore(toPlacementJob(input, repo), runners)`; when it returns `true`, throw the same `ValidationAppException` with the same reason text and key, before any job is created.
- New `IFleetJobRepository.findFlowLiveJobs(flowId: string): Promise<FleetJobRecord[]>` (domain interface in `apps/api/src/fleet/jobs/domain/fleet-job.domain.ts`, implemented in `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts`): the jobs with that `flowId` in state `QUEUED`, `ASSIGNED` or `RUNNING`, ordered by `id` ascending.
- New `FleetJobsService.cancelForFlowStop(flowId: string, actor: { type: 'USER' | 'AGENT'; id: string }, now: Date): Promise<BudgetCancelResult>`. Called inside the caller's `txManager.run`. It reads `findFlowLiveJobs(flowId)`, locks them with `lockJobs` (id order), and for each locked job that still has this `flowId` and no `cancelRequestedAt`:
  - `QUEUED`, or `ASSIGNED` with a pending `ASSIGN` command for its `leaseEpoch`: `transitions.apply({ to: 'CANCELLED', by: 'server', actor, reason: 'flow stopped', extra: { cancelReason: 'flow stopped', cancelRequestedById: actor.id, cancelRequestedByType: actor.type } })`; the id goes to `cancelled`.
  - `ASSIGNED` (acked) or `RUNNING` with a `runnerId`: `repo.update(id, { cancelRequestedAt: now, cancelReason: 'flow stopped', cancelRequestedById: actor.id, cancelRequestedByType: actor.type })`, one `createCommand({ runnerId, jobId, type: CANCEL, leaseEpoch, payload: {} })`, one lifecycle event (following `cancelForRunnerDisabled`, with the message `cancel requested (flow stopped)`), one activity row `job.cancel_requested` whose `actorType`/`actorId` are the actor's, with `entityType: 'job'`, `entityId` and `jobId` the job id, `projectId` the job's project, `responsibleUserId: responsibleUserOf(job)` and payload `{ state, reason: 'flow stopped' }`; the id goes to `requested` and the runner id to `wake`. No per-job `fleet.job.cancel` audit row is written: the flow's `fleet.flow.stop` audit entry records the action, as `cancelForRunnerDisabled` relies on the runner update's audit.
  - Any other state (`UPLOADING`, terminal): nothing is written. An `UPLOADING` step job finishes and its result is ignored by the stopped flow.
- New `FleetJobsService.publishCancellation(result: BudgetCancelResult): void`: when `result.live` is non-empty, `this.live.publish(result.live)` once; then `this.notifier.notify(runnerId)` once per distinct id in `result.wake`. An empty result calls neither. Both effects already defer to the outermost transaction commit (`committedEffect`).
- `FleetFlowsService` constructor and `stop` in `apps/api/src/fleet/flows/fleet-flows.service.ts`.
  - Baseline: seven constructor parameters; `stop` runs one `txManager.run` that locks the thread or repo, then the flow, checks `canTransitionFlow(flow.state, 'STOPPED')`, calls `flows.stop(flow.id, 'human_stop', now)`, closes a pending start ask, records audit and activity, and returns the stopped flow.
  - Target: an eighth constructor parameter `private readonly jobs: FleetJobsService` (provided by `FleetJobsModule`, already imported by `FleetFlowsModule`). Inside the same transaction, right after `flows.stop(...)`, `stop` calls `this.jobs.cancelForFlowStop(flow.id, actor, now)`. After `txManager.run` resolves, `stop` calls `this.jobs.publishCancellation(result)` with that result and returns the stopped flow. A refused stop (404, 409) cancels nothing. Lock order is thread or repo, then flow, then job rows in id order; no job path takes a flow lock while holding a job lock inside one transaction (flow advance runs after the job transition commits).
- `FlowStatusKind`, `ThreadFlowStatus` and `threadFlowStatus` in `apps/web/lib/thread-flow-status.ts`.
  - Baseline: `FlowStatusKind = 'running' | 'needs' | 'waiting_merge' | 'stopped' | 'done'`; `kindOf(state)` maps `PENDING` to `running`.
  - Target: `FlowStatusKind` gains `'approval'`. A selected flow in state `PENDING` whose `approval?.approvalRequestId` is a non-empty string has kind `approval`; a `PENDING` flow without one stays `running`. `ThreadFlowStatus` gains an optional `approvalRequestId?: string | null`; `threadFlowStatus` always sets it (the selected flow's `approval?.approvalRequestId ?? null`), and readers treat an absent value as `null`. It is optional so existing typed `ThreadFlowStatus` test builders stay valid without it. For kind `approval` every stage is `pending`.
- `POLLING_KINDS` in `apps/web/composables/useThreadFlowStatus.ts`: gains `'approval'`, so the strip re-reads every 20 s while the flow waits and moves on when someone decides the request.
- `ThreadFlowStrip.vue`: for kind `approval` the status line is `t('fleet.threads.flowStrip.approval')` and, when `status.approvalRequestId` is a non-empty string, it renders a `NuxtLink` with `data-testid="thread-flow-open-approval"` to `inboxHref(slug, status.approvalRequestId)` with text `t('fleet.threads.flowStrip.openApproval')`.
- `NeedsYouItem` and `needsYouItems` in `apps/web/lib/thread-needs-you.ts`.
  - Target: a new variant `{ kind: 'flow_approval'; flowId: string; approvalRequestId: string }`, appended when `flowStatus?.kind === 'approval'` and `flowStatus.approvalRequestId` is a non-empty string.
- `ThreadNeedsYou.vue`: a new `v-else-if="item.kind === 'flow_approval'"` branch, placed before the flow-questions link, renders a `NuxtLink` with `data-testid="needs-you-flow-approval"` to `inboxHref(props.slug, item.approvalRequestId)` with text `t('fleet.threads.needsYou.flowApproval')`. The existing final bare `v-else` (the `flow_questions` link, which reads `item.flowId` and `item.count`) becomes `v-else-if="item.kind === 'flow_questions'"` so it type-narrows. `itemKey` gains a line returning `flow_approval:<activeJobKey>:<flowId>` for that kind, before its final `review` return.
- `ThreadPublishDialog.vue`.
  - Baseline: `openPr` starts as `supportsPr.value`, follows `supportsPr` and is reset to `supportsPr.value` on each open.
  - Target: the default is `supportsPr.value && Boolean(props.worktree.prUrl)` (on only when the runner supports PR publishing AND this worktree already has a PR to push to). The open-reset and the `supportsPr` watcher use that same default. The switch stays visible and enabled when supported, so a person can still turn it on.

### Failure Handling

| case | behaviour |
|:--|:--|
| a flow step job is `UPLOADING` when the flow stops | no cancel is written for it; it finishes and the stopped flow ignores its result |
| a flow step job already has `cancelRequestedAt` | no second `CANCEL` command is created |
| the flow cannot be stopped (already terminal) | 409 `fleet.flows.notStoppable`; no job is cancelled |
| the flow has no live step job | the stop succeeds; `publishCancellation` gets an empty result and calls neither `live.publish` nor `notifier.notify` |
| no enabled runner can take the explore job by label or pin | dispatch creates the job (it queues; placement reports `labels` or `disabled`) |

## Out of Scope

- #714 per-viewer check: the strip and Needs you show the approval link to every viewer of the thread; whether the viewer may decide is answered by the approvals inbox, not computed on the thread page.
- Stopping a flow never cancels a job in `UPLOADING`, and no step result reaching a stopped flow is rolled back (a branch or PR already pushed by a finished step stays).
- A step job that a flow advance dispatches while a stop is committing (the stop's `findFlowLiveJobs` runs before the job insert commits, then the advance's `lockLive` finds the flow stopped and returns, `fleet-flow-advance.service.ts` "A stop/re-ask does not cancel the dispatched job") is not cancelled by this change; closing that window in the advance service is follow-up #721.
- `builtin_explore` stays out of `PERMANENT_MISFITS`, so a dashboard reports a job held by it as a warning (`no_fit`), not an error (`never`).
- A per-repo opt-in for nax `workflow.ci` final mode (#716 follow-up idea) is not built.
- No runner, protocol, Prisma schema or migration change; no `.changeset/` file is written by the run (a changeset is added by hand with the release PR).

## Stories

### US-001: Explore dispatch check judges only runners that can take the job

Workdir: apps/api. No dependencies.

Add the `builtin_explore` misfit, split it from `agents_run` in `capabilityMisfit`, add `lacksBuiltinExplore` and use it in the dispatch check, add the reason to `MISFIT_REASONS` and the `PlacementMisfitDto` enum, and regenerate `openapi.json`.

### US-002: Web names the builtin_explore misfit

Workdir: apps/web. No dependencies.

Add `'builtin_explore'` to the web `MisfitReason` union in `lib/fleet-types.ts` and the `fleet.misfit.builtin_explore` text in both locales.

### US-003: Stopping a flow cancels its live step jobs

Workdir: apps/api. No dependencies.

Add `findFlowLiveJobs`, `cancelForFlowStop` and `publishCancellation`, inject `FleetJobsService` into `FleetFlowsService`, and call them from `stop` (inside the transaction, then after it).

### US-004: Thread shows a flow waiting for its start approval

Workdir: apps/web. No dependencies.

Add the `approval` flow status kind and `approvalRequestId`, poll while waiting, the strip text and approval link, the `flow_approval` Needs-you item and its link, and the new locale keys.

### US-005: Publish opens a draft PR by default only when the worktree already has one

Workdir: apps/web. No dependencies.

Change the `ThreadPublishDialog` switch default to `supportsPr && Boolean(worktree.prUrl)`, for the first render, each re-open and capability changes.

### Context Files

**US-001**
- `apps/api/src/fleet/jobs/placement-rules.ts`
- `apps/api/src/fleet/jobs/fleet-jobs.service.ts`
- `apps/api/src/fleet/jobs/fleet-jobs.service.spec.ts`
- `apps/api/src/fleet/dashboard/dashboard.types.ts`
- `apps/api/src/fleet/jobs/dto/fleet-job.dto.ts`

**US-002**
- `apps/web/lib/fleet-types.ts`
- `apps/web/i18n/locales/en.json`
- `apps/web/i18n/locales/zh.json`
- `apps/web/tests/i18n/fleet-locale-parity.spec.ts`

**US-003**
- `apps/api/src/fleet/jobs/fleet-jobs.service.ts`
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts`
- `apps/api/src/fleet/flows/fleet-flows.service.ts`
- `apps/api/src/fleet/flows/fleet-flow-read-stop.spec.ts`
- `apps/api/test/integration/fleet-flow-read-stop.integration.spec.ts`

**US-004**
- `apps/web/lib/thread-flow-status.ts`
- `apps/web/composables/useThreadFlowStatus.ts`
- `apps/web/components/fleet/threads/ThreadFlowStrip.vue`
- `apps/web/lib/thread-needs-you.ts`
- `apps/web/components/fleet/threads/ThreadNeedsYou.vue`

**US-005**
- `apps/web/components/fleet/threads/ThreadPublishDialog.vue`
- `apps/web/tests/components/thread-publish-dialog.spec.ts`
- `apps/web/tests/components/thread-action-bar.spec.ts`
- `apps/web/tests/components/thread-worktree-strip.spec.ts`

### Modifies

**US-001**
- `openapi.json` — regenerated by `bun run api:export-spec` from the repo root: every enum built from `MisfitReason` (`PlacementMisfitDto.reason`, `AttentionReasonDto`, `ProfileCellDto` and `QueuedTurnReasonDto` reasons) gains `builtin_explore`. No route or other field changes.
- `apps/api/src/fleet/jobs/fleet-jobs.service.spec.ts` — the `setup()` used by the "refuses explore before queuing" test stubs placement as `{ placeJob }` and does not return it; give the stub an `evaluatePinned` that resolves `null` and return it from `setup()`, so a pinned explore dispatch can be tested. No existing assertion changes.

**US-002**
- `apps/web/tests/i18n/fleet-locale-parity.spec.ts` — the `'fleet.misfit'` pin list gains `'builtin_explore'` so the parity check covers the new key in both locales. The invariant kept: every listed misfit key exists in both locale files.

**US-003**
- `apps/api/src/fleet/flows/fleet-flow-read-stop.spec.ts` — `setup()` constructs `FleetFlowsService` with seven arguments; add an eighth, a `jobs` stub with `cancelForFlowStop` resolving `{ cancelled: [], requested: [], live: [], wake: [] }` and a `publishCancellation` spy, and return it from `setup()`. No existing assertion changes.
- `apps/api/src/fleet/flows/fleet-flow-answer.spec.ts` — constructs `FleetFlowsService` with seven arguments; add an eighth `{} as never` jobs argument. No assertion changes.
- `apps/api/src/fleet/flows/fleet-flow-overview.spec.ts` — constructs `FleetFlowsService` with seven arguments; add an eighth `{} as never` jobs argument. No assertion changes.
- `apps/api/src/fleet/flows/fleet-flow-publish.listener.spec.ts` — constructs `FleetFlowsService` with seven arguments; add an eighth jobs argument (`createMock<FleetJobsService>()`). No assertion changes.

**US-005**
- `apps/web/tests/components/thread-publish-dialog.spec.ts` — test "reopening the dialog resets the PR switch to its default, not the last choice" turns the switch off and expects `true` after re-open; it now turns the switch on and expects `false` after re-open (the default for a worktree with no PR). The invariant kept: re-opening restores the default, not the last choice.
- `apps/web/tests/components/thread-publish-dialog.spec.ts` — tests "AC-1 REPO full renders the enabled-by-default open PR switch", "AC-2 REPO ask renders the switch on" and "AC-11: a runner that supports PR publishing starts the switch on" expect `checked` true for a worktree with `prUrl: null`; they now expect `checked` false and `disabled` false. Rename AC-1 to "renders the open PR switch, enabled and off" and AC-2/AC-11 titles from "on" to "off". The invariant kept: a supporting runner offers an enabled switch.
- `apps/web/tests/components/thread-publish-dialog.spec.ts` — test "AC-5 confirm emits openPr true by default" now expects `[[{ openPr: false }]]`; rename it to "confirm emits openPr false by default". The invariant kept: confirm emits the switch's current value.
- `apps/web/tests/components/thread-publish-dialog.spec.ts` — test "AC-12: the switch follows the thread when the capability changes under an open dialog" expects `checked` true before the change; mount it with a worktree that has a non-null `prUrl` (a GitHub pull request link) so the default is on before the capability drops. The invariant kept: losing the capability turns the switch off and disables it.
- `apps/web/tests/components/thread-publish-dialog.spec.ts` — tests "B6: a PROJECT worktree in full mode renders the open PR switch on and confirms openPr true" and "B6: a PROJECT worktree in ask mode renders the switch and confirms openPr true" expect the switch on by default; they now turn the switch on through its `onUpdate:checked` handler before confirming, and still expect `[[{ openPr: true }]]`. The invariant kept: a PROJECT worktree in ask or full mode can publish with a PR.
- `apps/web/tests/components/thread-action-bar.spec.ts` — test "US-011 AC-8 forwards the dialog openPr choice with publish" clicks confirm without touching the switch and expects `openPr: true`; it now turns the switch on through its `onUpdate:checked` handler before confirming. The invariant kept: the bar forwards the dialog's choice.
- `apps/web/tests/components/thread-worktree-strip.spec.ts` — test "B6: publishing an acme/app row of a PROJECT thread with the PR switch posts its repoId with openPr true" confirms without touching the switch and expects `post` with `{ repoId: 'r1', openPr: true }`; it now turns that row's switch on through its `onUpdate:checked` handler before confirming. The invariant kept: the strip posts the chosen row's repository with the dialog's choice.

### Seams

- US-003: `FleetFlowsService.stop` (existing entry point behind `POST /projects/:slug/flows/:flowId/stop`) must call the new `FleetJobsService.cancelForFlowStop` and `publishCancellation`; pinned by US-003 AC-10 and AC-11 (stubbed collaborators, call order) and AC-14 (the POST stop route, real database).
- US-001: `FleetJobsService.dispatch` must call the new `lacksBuiltinExplore`; pinned by US-001 AC-8 to AC-12 through `dispatch` itself.

## Acceptance Criteria

### US-001

In these criteria a "fitting runner" is enabled, seen within the offline window, has `executors: ['host']`, capacity 1, no load and `agentsRun: true`; an "explore job" is an `AGENT` placement job with `needsBuiltinExplore: true` and no selector labels.

1. [unit] `firstMisfit` for an explore job on a fitting runner with no `builtinExplore` returns `builtin_explore`.
2. [unit] `firstMisfit` for an explore job on a fitting runner with `builtinExplore: true` returns `null`.
3. [unit] `firstMisfit` for an explore job on a runner that fits except that `agentsRun` is absent returns `agents_run`.
4. [unit] `firstMisfit` for an `AGENT` job without `needsBuiltinExplore` on a fitting runner with no `builtinExplore` returns `null`.
5. [unit] `PERMANENT_MISFITS.has('builtin_explore')` is `false`.
6. [unit] `MISFIT_REASONS` from `dashboard.types.ts` contains `builtin_explore`.
7. [unit] The `PlacementMisfitDto` `reason` property's Swagger enum metadata contains `builtin_explore`.
8. [unit] `FleetJobsService.dispatch` for an `AGENT` job with agent name `explore`, `selectorLabels: ['x']` and `opts.flowId: 'flow1'`, with `findPlacementRunners` resolving runner `a` (enabled, labels `['x']`, `agentsRun: true`, no `builtinExplore`) and runner `b` (enabled, labels `[]`, `agentsRun: true`, `builtinExplore: true`), rejects with a `ValidationAppException` whose `reason` contains `runner nax too old for built-in explore`, and `repo.createJob` is not called.
9. [unit] The same dispatch with runner `a` also reporting `builtinExplore: true` creates the job (`repo.createJob` called once).
10. [unit] The same dispatch with runner `a` (labels `['x']`, `builtinExplore: true`) disabled and runner `c` (enabled, labels `['x']`, `agentsRun: true`, no `builtinExplore`) rejects with the `runner nax too old for built-in explore` reason and creates no job.
11. [unit] The same dispatch when no enabled runner has label `x` (runner `b` only) creates the job.
12. [unit] A dispatch with `pinnedRunnerId: 'a'`, agent name `explore` and `opts.flowId: 'flow1'`, with `placement.evaluatePinned` resolving `null` and `findPlacementRunners(['a'])` resolving runner `a` (enabled, no `builtinExplore`), rejects with the `runner nax too old for built-in explore` reason and creates no job.
13. [unit] A dispatch with agent name `plugin:reviewer`, `opts.flowId: 'flow1'` and only runner `a` (no `builtinExplore`) creates the job.

### US-002

1. [unit] In `en.json`, `fleet.misfit.builtin_explore` is "nax on this runner has no built-in explore agent (upgrade nax and koda-runner)".
2. [unit] In `zh.json`, `fleet.misfit.builtin_explore` is a non-empty string that differs from the English value.

### US-003

1. [unit] `cancelForFlowStop('flow1', { type: 'USER', id: 'u1' }, now)` with `findFlowLiveJobs` returning one `QUEUED` job `j1` calls `transitions.apply` once with `to: 'CANCELLED'`, `by: 'server'` and `reason: 'flow stopped'`, and returns `cancelled: ['j1']`.
2. [unit] For an `ASSIGNED` job whose `ASSIGN` command for its `leaseEpoch` is still pending, `cancelForFlowStop` transitions it to `CANCELLED` server-side and returns its id in `cancelled`.
3. [unit] For a `RUNNING` job `j2` with `runnerId: 'rn1'` and `leaseEpoch: 3`, `cancelForFlowStop` calls `repo.update('j2', ...)` with `cancelRequestedAt: now`, `cancelReason: 'flow stopped'`, `cancelRequestedById: 'u1'` and `cancelRequestedByType: 'USER'`.
4. [unit] For that `RUNNING` job, `cancelForFlowStop` calls `repo.createCommand` once with `{ runnerId: 'rn1', jobId: 'j2', type: CANCEL, leaseEpoch: 3, payload: {} }` and returns `requested: ['j2']` and `wake: ['rn1']`.
5. [unit] `publishCancellation({ cancelled: [], requested: [], live: [], wake: [] })` calls neither `live.publish` nor `notifier.notify`.
6. [unit] For that `RUNNING` job and actor `{ type: 'AGENT', id: 'ag1' }`, `cancelForFlowStop` records one activity row with action `job.cancel_requested`, `actorType: 'AGENT'` and `actorId: 'ag1'`.
7. [unit] A `RUNNING` job that already has `cancelRequestedAt` set gets no `repo.update` and no `createCommand` call from `cancelForFlowStop`.
8. [unit] A job that is `UPLOADING` when locked gets no transition, update or command, and its id is in none of `cancelled`, `requested` or `wake`.
9. [unit] With `findFlowLiveJobs` returning jobs `j3` then `j1`, `cancelForFlowStop` locks `j1` before `j3`.
10. [unit] `FleetFlowsService.stop('project', 'flow', actor, now)` on a `RUNNING` flow calls `jobs.cancelForFlowStop('flow', actor, now)` once, after `flows.stop` and before `tx.run` resolves.
11. [unit] `FleetFlowsService.stop` calls `jobs.publishCancellation` once with the result `cancelForFlowStop` returned, after `tx.run` has resolved.
12. [unit] `FleetFlowsService.stop` on a `COMPLETED` flow rejects with `fleet.flows.notStoppable` and calls neither `cancelForFlowStop` nor `publishCancellation`.
13. [unit] `publishCancellation({ cancelled: [], requested: ['j2', 'j4'], live: [e1, e2], wake: ['rn1', 'rn1'] })` calls `live.publish([e1, e2])` once and `notifier.notify('rn1')` once.
14. [integration] With a real database, for a flow in `RUNNING` with one step job in `RUNNING` (runner assigned, `ASSIGN` acked) and one other job of the same flow already `COMPLETED`, `POST /projects/<slug>/flows/<flowId>/stop` by a member holding `fleet.flow.stop` answers 200, leaves the flow `STOPPED`, sets the running job's `cancelRequestedAt` and `cancelReason` to `flow stopped`, creates exactly one `CANCEL` `FleetCommand` for that job, and writes nothing to the completed job.
15. [integration] With a real database, `findFlowLiveJobs('flow1')` returns that flow's `QUEUED`, `ASSIGNED` and `RUNNING` jobs ordered by `id`, and excludes its `UPLOADING` and `COMPLETED` jobs and every job of another flow.

### US-004

In these criteria "the waiting flow" is a flow in state `PENDING` whose `approval` is `{ mode: 'REQUEST', approverId: null, approvedAt: null, approvalRequestId: 'ask1' }`, on project slug `web`.

1. [unit] `threadFlowStatus([the waiting flow], [])` returns `kind: 'approval'` and `approvalRequestId: 'ask1'`.
2. [unit] `threadFlowStatus` for a `PENDING` flow whose `approval` is `null` returns `kind: 'running'` and `approvalRequestId: null`.
3. [unit] `threadFlowStatus([the waiting flow], [])` returns four stages, all with state `pending`.
4. [unit] `ThreadFlowStrip` for the waiting flow's status renders the English `fleet.threads.flowStrip.approval` text, "Waiting for approval to start", and not the text "nothing needed from you".
5. [unit] `ThreadFlowStrip` for the waiting flow's status renders `[data-testid="thread-flow-open-approval"]` linking to `/web/approvals?id=ask1` with the text "Open approval".
6. [unit] `needsYouItems(thread with no pending question or approvals, the waiting flow's status)` returns `[{ kind: 'flow_approval', flowId: <the flow's id>, approvalRequestId: 'ask1' }]`.
7. [unit] `needsYouItems` for a `running` status with `approvalRequestId: null` returns no `flow_approval` item.
8. [unit] `ThreadNeedsYou` given one `flow_approval` item with `approvalRequestId: 'ask1'` and slug `web` renders `[data-testid="needs-you-flow-approval"]` linking to `/web/approvals?id=ask1` with the text "The flow is waiting for approval".
9. [unit] `useThreadFlowStatusDriver` whose initial flows read returns the waiting flow starts one more flows-list request after fake timers advance by 20 seconds.
10. [unit] In `en.json`, `fleet.threads.flowStrip.short.approval` is "Flow waiting for approval".
11. [unit] In `zh.json`, each of `fleet.threads.flowStrip.approval`, `fleet.threads.flowStrip.openApproval`, `fleet.threads.flowStrip.short.approval` and `fleet.threads.needsYou.flowApproval` is a non-empty string that differs from its English value.

### US-005

In these criteria the thread is a REPO thread in mode `full` with `publishPrSupported: true`.

1. [unit] `ThreadPublishDialog` opened for a worktree with `prUrl: null` renders `[data-testid="thread-publish-open-pr"]` with `checked` false and `disabled` false.
2. [unit] Confirming that dialog without touching the switch emits `confirm` with `{ openPr: false }`.
3. [unit] `ThreadPublishDialog` opened for a worktree with `prUrl: 'https://github.com/acme/app/pull/7'` renders the switch with `checked` true.
4. [unit] Turning the switch on for a worktree with `prUrl: null` and confirming emits `confirm` with `{ openPr: true }`.
5. [unit] For a worktree with `prUrl: null`, turning the switch on, closing the dialog (`open` false) and opening it again (`open` true) renders the switch with `checked` false.
6. [unit] For a worktree with a `prUrl`, changing the thread to `publishPrSupported: false` while the dialog is open renders the switch with `checked` false and `disabled` true.
