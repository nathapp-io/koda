# Flow Retry Step Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A flow that stopped on a failed step can run that step again and carry on, from the thread's flow strip and the flow page.

**Architecture:** One transaction moves the flow from `STOPPED` to `RUNNING` and requeues its failed job, which keeps its link to the flow. The existing flow tick then goes on as if the step had not ended yet. A new `FlowRetryService` owns the rules; the job requeue is split so its locked part can join that transaction.

**Tech Stack:** NestJS / Vitest / Prisma on PostgreSQL (api), Nuxt / Vue 3 / Jest (web). Runner, protocol package and database schema are not changed.

**Spec:** `docs/superpowers/specs/2026-12-25-flow-retry-step-design.md`

**Branch:** `feat/flow-retry-step`, cut from `docs/flow-retry-step`.

## Global Constraints

- Only a flow `STOPPED` with reason `step_failed`, whose newest job is `FAILED`, `CRASHED` or `CANCELLED`, with exactly one feature.
- A retry never spends past the flow's cap, and never builds on a spec other than the approved one.
- No migration, no new permission key (`fleet.job.requeue`), no new approval beyond what a policy on that key asks.
- The flow's state change and the requeue commit together. Lock order: parent (thread or repository), flow, job. No forge call inside a transaction.
- A requeue from the job page still detaches the job from its stopped flow.
- API strings in `apps/api/src/i18n/{en,zh}/fleet.json`, web strings in `apps/web/i18n/locales/{en,zh}.json`. No emojis, no `console.log`.
- This repository is public: no local paths, hostnames, private project names or real people's names.
- API: `cd apps/api && bun run test:scoped <file>`; web: `cd apps/web && npx jest <file>`. Never bare `bun test`.

## Review Focus

1. The step fails again after a retry: the thread note, the in-app notification and the ticket comment all arrive a second time (Task 1).
2. The flow tick runs at the same moment as the retry: the job is neither cancelled nor the flow stopped again (Tasks 1 and 3).
3. Two people press Retry at once, or one presses twice: one attempt, one clear refusal (Task 3).
4. Someone pressed "Start again" first, so a new flow is live: the old one is refused, naming the live flow (Task 3).
5. The page shows an old failure while the job was already requeued from the job page: refused, and the button goes away after the reload (Tasks 3 and 5).

---

### Task 1: Every stop is reported, and an orphan is cancelled only while its flow is stopped

**Files:**
- Modify: `apps/api/src/fleet/flows/fleet-flow-advance.service.ts` (`writeDecision`, `cancelOrphanedJob`)
- Modify: `apps/api/src/notifications/fleet/fleet-notification-events.ts`, `fleet-notification-drafts.ts`
- Modify: `apps/api/src/fleet/flows/fleet-flow-stop-ticket.subscriber.ts`
- Test: `fleet-flow-advance.service.spec.ts`, `fleet-flow-stop-ticket.subscriber.spec.ts`, and the notification specs beside their sources

**Interfaces:**
- Produces: `FleetFlowStoppedPayload` gains `stopId?: string` and `stoppedAt?: string` (ISO). Both are optional, because events stored before this have neither.
- Produces: `flowStopId(flowId: string, job: { id: string; leaseEpoch: number } | null): string` in `flow-thread-notes.ts`: `<flowId>:stopped:<jobId>:<leaseEpoch>`, or `<flowId>:stopped` without a job.

- [ ] **Step 1: Write the failing tests**

```ts
it('names the failed attempt in the stop event, so a second stop is delivered', ...)
// job { id: 'job-1', leaseEpoch: 3 } fails
expect(outboxEventIds()).toEqual(['flow-1:stopped:job-1:3', 'flow-1:stopped:job-1:3']) // stop event, thread outcome
it('keeps the plain id for a stop with no job', ...)       // 'flow-1:stopped'
it('stores one notification per stop', ...)                // draft.sourceId === payload.stopId; the flowId when absent
it('comments on the ticket once per stop', ...)
// body: 'Flow stopped (step_failed) at 2026-12-25T05:24:01.000Z: <detail>'; same payload twice gives one comment,
// another stoppedAt gives a second; without stoppedAt the text is the one used today
it('leaves the job alone when its flow runs again', ...)
// cancelOrphanedJob: lockById answers RUNNING -> cancelDispatchedForFlowStop not called, no audit entry
```

- [ ] **Step 2: Run them.** Expected: FAIL on ids, text and the missing lock.
- [ ] **Step 3: Implement.** `writeDecision` uses `flowStopId` for both `eventId`s and fills `stopId` and `stoppedAt`. The payload parser drops a value of the wrong type instead of rejecting the event. `cancelOrphanedJob` locks the flow first and returns unless it is `STOPPED`; correct its comment, which says a stop is final.
- [ ] **Step 4: Run them, then all specs of `src/fleet/flows` and `src/notifications/fleet`.** Expected: PASS.
- [ ] **Step 5: Commit** `fix(api): report every stop of a flow, not only the first`

---

### Task 2: A requeue that can join another transaction

**Files:**
- Modify: `apps/api/src/fleet/jobs/fleet-jobs.service.ts` (`requeue`)
- Test: `apps/api/test/integration/fleet/fleet-job-requeue-stopped-flow.integration.spec.ts`, existing requeue unit specs

**Interfaces:**
- Produces, on `FleetJobsService`:
  - `requeueLocked(actorId: string, projectId: string, jobId: string, opts: { originThreadId?: string; maxCostUsd?: string }, now: Date): Promise<RequeuedJob>`, for a caller that holds a transaction
  - `finishRequeue(requeued: RequeuedJob): Promise<DispatchResultDto>`, after the commit: publishes and places
  - `interface RequeuedJob { job: FleetJobRecord; live: LiveFleetJobEvent }`

- [ ] **Step 1: Write the failing test**

```ts
it('requeues with a new cap and keeps the earlier cost', ...)
// job maxCostUsd 5, costSpentUsd 0.5; requeueLocked(..., { maxCostUsd: '4.5000' }) inside txManager.run
expect(row).toMatchObject({ state: 'QUEUED', maxCostUsd: D('4.5'), costCarriedUsd: D('0.5'), costSpentUsd: D('0') })
```

- [ ] **Step 2: Run it.** Expected: FAIL, `requeueLocked` is not a function.
- [ ] **Step 3: Implement.** Move the body of today's transaction into `requeueLocked`; `requeue` becomes `txManager.run(requeueLocked)` then `finishRequeue`, with its `DuplicateActiveJobError` handling unchanged. `detachFromStoppedFlow` stays: it does nothing once the flow is `RUNNING`, which is why Task 3 changes the flow first.
- [ ] **Step 4: Run it and every existing requeue spec, unchanged.** Expected: PASS.
- [ ] **Step 5: Commit** `refactor(api): let a job requeue join a caller's transaction`

---

### Task 3: FlowRetryService

**Files:**
- Create: `apps/api/src/fleet/flows/flow-retry-rules.ts` (pure), `flow-retry-facts.service.ts` (forge reads), `flow-retry.service.ts` (the transaction)
- Modify: `flow-states.ts`, `domain/fleet-flow.domain.ts`, `prisma-fleet-flow.repository.ts`, `flow-thread-notes.ts`, `flows.module.ts`
- Test: `flow-retry-rules.spec.ts`, `flow-retry-facts.service.spec.ts`, `flow-retry.service.spec.ts`, `apps/api/test/integration/fleet/fleet-flow-retry.integration.spec.ts`

**Interfaces:**
- Consumes: Task 2; `remainingCapUsd` (`flow-step-dispatch.ts`), `mayDispatch` (`schedule-access.ts`), `IFleetPrReviewRepository.findHead`.
- Produces:

```ts
// flow-retry-rules.ts
export type FlowRetryBlock = 'several_features' | 'job_gone';
export type FlowRetryOffer = { jobId: string } | { blocked: FlowRetryBlock } | null; // null: not a failed step
export function flowRetryOffer(flow: Pick<FleetFlowRecord, 'state' | 'stopReason' | 'features'>,
  newest: { id: string; state: string } | null): FlowRetryOffer;

// flow-retry-facts.service.ts: throws ConflictAppException for a changed spec, a closed PR or an unreviewed head
assertUnchanged(flow: FleetFlowRecord, step: FlowStep): Promise<void>;

// flow-retry.service.ts
retry(projectId: string, flowId: string, jobId: string, actor: FlowCreator, now?: Date): Promise<FleetFlowRecord>;

// IFleetFlowRepository
restart(id: string): Promise<FleetFlowRecord>; // STOPPED -> RUNNING
// flow-thread-notes.ts: `Flow <id> (<feature>): step <STEP> is being tried again, job <jobId>.`
flowRetriedNote(flowId: string, feature: string, step: FlowStep, jobId: string): string;
```

Refusals, all `409` unless said otherwise:

| Code | When | English text |
|---|---|---|
| `fleet.flows.notRetryable` | no offer, or `several_features` | This flow cannot be retried. Start it again instead. |
| `fleet.flows.retryStale` | `jobId` is not the offered job, or `job_gone` | This step has changed. Reload the page. |
| `fleet.flows.threadBusy`, `branchBusy` | another live flow (existing codes, with its `flowId`) | existing |
| `fleet.flows.retryCapSpent` | `remainingCapUsd` is null | The flow's spending cap is used up. |
| `fleet.flows.retryCreator` | `mayDispatch` is false | The person who started this flow may no longer start jobs. |
| `fleet.flows.retrySpecChanged` | spec file differs | The spec changed after it was approved. Start the flow again. |
| `fleet.flows.retryPrClosed` | PR closed, merged or gone | The pull request is no longer open. |
| `fleet.flows.retryHeadUnreviewed` | FIX, no review of the PR's head | The pull request has commits that were not reviewed. |
| `fleet.flows.retryForgeUnavailable` (`503`) | forge error | The forge is unavailable right now; nothing was retried. |

- [ ] **Step 1: Write the failing unit tests**

`flow-retry-rules.spec.ts`: one feature and `FAILED`, `CRASHED`, `CANCELLED` offer the job; `ESCALATED`, `COMPLETED`, `QUEUED` and no job give `job_gone`; two features give `several_features`; each other `stopReason` and each other state give `null`.

`flow-retry-facts.service.spec.ts`, on GitHub and GitLab:

```ts
it.each(['SPEC_REVIEW', 'PLAN', 'RUN'])('%s: allows a moved branch with the same spec file', ...)
it.each(['SPEC_REVIEW', 'PLAN', 'RUN'])('%s: refuses a changed or deleted spec file', ...)   // retrySpecChanged
it('SPEC_REVIEW of a thread flow compares publishedSha and reads no forge', ...)             // the publish is not pushed
it.each(['REVIEW', 'RULE', 'FIX'])('%s: refuses a closed or missing pull request', ...)      // retryPrClosed
it('FIX: refuses a head with no dispatched review', ...)                                     // retryHeadUnreviewed
it('PRD_REVIEW: reads nothing', ...)
it('answers 503 when the forge cannot be read', ...)
```

- [ ] **Step 2: Run them.** Expected: FAIL, modules missing.
- [ ] **Step 3: Implement the rules and the facts.** For SPEC_REVIEW and PLAN of a thread flow, compare the thread's `publishedSha` with `flow.specSha`. Otherwise read the feature's `specPath` at `flow.specSha` and at the head of `feature.branch ?? flow.branch`, and compare content; absent at both is equal. "Reviewed" means `findHead(repoId, prNumber, headSha)` has outcome `dispatched`.
- [ ] **Step 4: Write the failing integration tests** (PostgreSQL, forge faked)

```ts
it.each(FLOW_STEPS)('retries a failed %s and the next tick waits for it', ...)
// flow RUNNING; stopReason, stopDetail, endedAt null; feature RUNNING, currentStep kept
// job QUEUED or ASSIGNED, same id, flowId kept, maxCostUsd = cap - all the flow's job costs; tick() changes nothing
it('completes the flow when the retried FIX ends ready', ...)
it('lowers the cap at each try and refuses when it is used up', ...)
it('two retries at once: one 200, one 409, one attempt', ...)                  // Promise.all
it('a tick at the same moment neither cancels the job nor stops the flow', ...) // Promise.all, 20 rounds
it('refuses while another flow of the thread is live, with its flowId', ...)
it('refuses after the job was requeued from the job page', ...)                // retryStale
it('a refused retry changes no row', ...)
it('a second failure stops the flow again with its own note, notification and comment', ...)
```

- [ ] **Step 5: Run them.** Expected: FAIL.
- [ ] **Step 6: Implement `retry`.** Order: read the flow (404 outside the project), `assertUnchanged` outside any transaction, then in one transaction lock parent, flow and newest job; check the offer and `jobId`, the live flows, cap and creator; `restart`; `requeueLocked` with the remaining cap and no `originThreadId`; audit (`fleet.job.requeue`, resource `flow`), activity `flow.retried` with `{ flowId, step, jobId }`, thread note without a wake, event id `<flowId>:retried:<jobId>:<leaseEpoch>`. After the commit: `finishRequeue`. If `flow.specSha` changed between the two reads, answer `retryStale`. Add `STOPPED: ['RUNNING']` to the transitions; `isLiveFlowState` does not change.
- [ ] **Step 7: Run unit and integration tests, and every flow spec.** Expected: PASS. A spec that asserts `STOPPED` has no way out is updated to the one way it has now.
- [ ] **Step 8: Commit** `feat(api): retry the failed step of a stopped flow`

---

### Task 4: The route and what the page reads

**Files:**
- Modify: `project-flows.controller.ts`, `flow-route.commands.ts`, `fleet-flow-overview.service.ts`, the overview DTO, `apps/api/src/i18n/{en,zh}/fleet.json`
- Modify: the generated API client (`bun run generate`, as after any DTO change)
- Test: `fleet-flow-overview.spec.ts`, `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts`

**Interfaces:**
- Consumes: `FlowRetryService.retry`, `flowRetryOffer`.
- Produces: `POST /projects/:slug/flows/:flowId/retry`, body `{ jobId: string }`, answers `200 FleetFlowDto` or `202` with the approval request; `FLOW_RETRY_VARIANT = 'rest:fleet-flow.retry'`.
- Produces: the overview gains `retryJobId: string | null` and `retryBlocked: 'several_features' | 'job_gone' | null`.

- [ ] **Step 1: Write the failing tests:** `200` and `RUNNING`; `202` under a policy that asks for `fleet.job.requeue`, and approving it retries; `400` without `jobId`; `403` without the key; `404` for another project's flow; `409` with each new code; overview fields for an offered, a blocked and a running flow.
- [ ] **Step 2: Run them.** Expected: FAIL, 404 on the route.
- [ ] **Step 3: Implement,** following `stop` in the same controller, with `@Requires('fleet.job.requeue')`. The overview takes the newest job from the list it already reads; that list is oldest first.
- [ ] **Step 4: Run them, plus the permission catalog and route coverage specs.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(api): add the flow retry route`

---

### Task 5: The button

**Files:**
- Create: `apps/web/composables/useFlowRetry.ts`
- Modify: `useFleetFlows.ts`, `lib/fleet-flows.ts`, `lib/thread-flow-status.ts`, `useThreadFlowStatus.ts`, `ThreadFlowStrip.vue`, `pages/[project]/threads/[id].vue`, `pages/[project]/flows/[id].vue`, `i18n/locales/{en,zh}.json`
- Test: `useFlowRetry.spec.ts`, `thread-flow-strip.spec.ts`, `use-thread-flow-status.spec.ts`, the flow page spec

**Interfaces:**
- Consumes: Task 4's route and fields. An older API has neither field: treat both as null.
- Produces: `useFleetFlows().retry(flowId: string, jobId: string): Promise<FlowWrite>`
- Produces: `useFlowRetry(slug: string, flowId: () => string | null, reload: () => Promise<unknown>)` returning `{ allowed, busy, held, requestId, retry(jobId: string): Promise<void> }`; it holds a pending approval under `fleet.flow.retry:<flowId>` as the page's stop does.
- `ThreadFlowStatus` gains `retryJobId` and `retryBlocked`; the strip emits `retry-step` with `{ flowId, jobId }`.

Copy (Chinese in brackets):

| Key | Text |
|---|---|
| `fleet.flows.retry.button` | Retry step (重试此步骤) |
| `fleet.flows.retry.started` | The step is running again (步骤已重新运行) |
| `fleet.flows.retry.pending` | Waiting for approval to retry (重试正在等待批准) |
| `fleet.flows.retry.blocked.several_features` | A flow with several features cannot retry a step. Start it again. (包含多个功能的流程无法重试单个步骤，请重新开始。) |
| `fleet.flows.retry.blocked.job_gone` | The failed job was run again on its own, so this flow cannot retry it. (失败的任务已被单独重新运行，此流程无法再重试。) |

- [ ] **Step 1: Write the failing tests:** button before "Start again" when `retryJobId` is set and the key is held; absent without the key; absent with the reason line when blocked; absent and no line for every other stop reason; disabled while busy, so a double press sends one request; a held approval replaces the button with its link and survives a remount; a `409` shows the API's text and reloads; the flow page starts polling again after a retry (it stops polling at `STOPPED`).
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** No confirmation dialog: the cap bounds the cost and the label says what happens. Correct the thread page's comment that says no API resumes a stopped flow.
- [ ] **Step 4: Run the web suite, lint, type check and the locale parity spec.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): add Retry step to a stopped flow`

---

### Task 6: Release note, full checks and a live check

**Files:**
- Create: `.changeset/flow-retry-step.md` (`@nathapp/koda-api` and `@nathapp/koda-web`: minor)
- Modify: the design's status line; `docs/` pages that say a stopped flow must be started again

- [ ] **Step 1:** Write the changeset: what the button does, when it is not offered, that it uses `fleet.job.requeue`.
- [ ] **Step 2:** Run in parallel where they do not share a database: api unit, api integration, web, runner, lint, `type-check`, `type-check:spec`. Expected: all pass.
- [ ] **Step 3: Live, on a test installation. Asks the owner first: it runs paid agent turns.** On a sandbox repository without branch protection, run a small flow until FIX fails with `default_branch_unprotected`. Retry before protecting: a second stop, with a second note, notification and ticket comment. Protect the branch and retry: the flow goes on, in the same flow and pull request, and the cost stays under the cap.
- [ ] **Step 4: Commit** `docs: record the flow retry` and open the pull request. Merging is the owner's.
