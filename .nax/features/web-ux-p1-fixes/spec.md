# SPEC: Fix the P1 findings of the 2026-12-16 web UI/UX audit

## Summary

Fix the 23 P1 findings in `docs/ux/audits/MASTER-PLAN.md` in apps/web only. Most share one of three causes. First, a gated write answered with a pending approval request is reported as done, crashes, or can be sent again with unchanged content. Second, an older or failed response replaces newer state, or a failed read is shown as an empty result. Third, a form or control hides its validation, loses work, or cannot open. One shared tab-scoped store of held requests guards repeat submission of unchanged pending content on every affected surface.

## Motivation

The audit (initial pass on main at c774a679c, partial live replay on v0.5.13) found 0 P0 and 23 P1 issues. Users are told work finished when it is waiting for approval (04-01, 06-02), see a crash instead of a pending request (07-02), are invited to confirm a pull-request conflict nobody verified (05-01), see stale controls after a newer state (07-01, 28-01), or lose a draft in one click (15-01). The finding IDs below are the stable IDs of the per-feature `docs/ux/audits/<NN-slug>/AUDIT.md` trackers.

| Story | Findings |
|---|---|
| US-001 | 06-02, 06-03 (plus the shared held-request store) |
| US-002 | 03-02, 04-01 (edit), 04-02 |
| US-003 | 01-01, 09-01, 44-01 |
| US-004 | 05-01, 05-02, 05-03 |
| US-005 | 07-01, 07-02 and 07-03 on the full job page, 28-01, 30-01 |
| US-006 | 08-01 |
| US-007 | 03-01, 06-01, 12-01, 15-01, 37-01 |
| US-008 | 04-01 (status transitions and comments) |
| US-009 | 02-01 |

## Design

### Approach

**Held requests.** `ApprovalPendingFilter` answers a gated write with HTTP 202 and an `ApprovalRequestSummary`; `pendingApproval(result, permissionKey)` in `apps/web/lib/approval-requests.ts` recognises it. Product decision for this feature: after a pending answer, keep the draft editable, show a persistent notice that names the request ID and links to `inboxHref(slug, id)`, and refuse to submit again while the submitted content is unchanged. Any edit to the content makes submission available again. Success copy (for example `tickets.toast.updated`) is shown only for a non-pending answer. The server already deduplicates identical pending requests (`ApprovalGateService` via `findPendingDuplicate`), so this is a client guard against misleading repeat actions, not the only line of defence.

A new composable `useHeldRequests()` in `apps/web/composables/useHeldRequests.ts` keeps held requests for the browser tab. Its state is a module-level `shallowRef` holding an immutable record, the same tab-scoped pattern as `composables/useConfirm.ts`, so it needs no Nuxt global. Components import it explicitly from `~/composables/useHeldRequests` (it is not in the test harness's auto-import list). `tests/helpers/mount-sfc.ts` re-instantiates modules per mount, so a test that needs state shared across two mounts passes one real instance of the module to both mounts through the harness `alias` option. It is written only from event handlers, never during setup or SSR. The state outlives component unmounts and in-app navigation and does not survive a full reload. Content identity is a fingerprint string from `requestFingerprint(value)`, a JSON serialization with object keys sorted recursively, so two structurally equal payloads produce the same fingerprint.

```ts
export interface HeldRequest { requestId: string; fingerprint: string }
export function requestFingerprint(value: unknown): string
export function useHeldRequests(): {
  held(key: string): HeldRequest | null
  hold(key: string, request: HeldRequest): void
  release(key: string): void
  isHeld(key: string, fingerprint: string): boolean
}
```

Hold keys, fingerprinted content and pending copy per surface:

| Surface | Hold key | Fingerprint of | Pending copy key |
|---|---|---|---|
| Run inspector / job page cancel | `fleet.job.cancel:<jobId>` | `{}` | existing `fleet.jobs.toast.cancelPendingApproval` |
| Run inspector / job page retry | `fleet.job.requeue:<jobId>` | `{}` | new `fleet.jobs.toast.requeuePendingApproval` |
| Create ticket dialog | `ticket.create:<slug>` | the submitted form values | existing `tickets.toast.createPendingApproval` |
| Ticket edit | `ticket.update:<slug>/<ref>` | the PATCH body sent | new `tickets.toast.updatePendingApproval` |
| Ticket transition | `<permissionKey>:<slug>/<ref>` with the key from the table below | the transition body | new `tickets.toast.transitionPendingApproval` |
| Comment | `comment.create:<slug>/<ref>` | the comment body text | new `comments.toast.addPendingApproval` |
| Thread composer | `thread.message.send:<threadId>` | `{ text, imageIds }` | existing `fleet.threads.composer.pendingApproval` |
| Flow stop | `fleet.flow.stop:<flowId>` | `{}` | existing `fleet.flows.toast.approvalRequested` |
| Outbox retry | `outbox.retry:<eventId>` | `{}` | existing `outbox.retry.pending`, row notice new `outbox.retry.heldRow` |
| Dispatch | `fleet.job.dispatch:<slug>` | the dispatch request body | existing `fleet.dispatch.pendingApproval` |

`TicketActionPanel` dialog actions map to permission keys as follows: `verify` → `ticket.transition.verify`, `start` → `ticket.transition.start`, `fix` → `ticket.transition.fix`, `reject` → `ticket.transition.reject`, `close` → `ticket.transition.close`, `verify-fix-approve` → `ticket.transition.verify-fix.approve`, `verify-fix-fail` → `ticket.transition.verify-fix.return` (the API gates in `apps/api/src/tickets/ticket-route.commands.ts`).

Every new pending copy key carries `{id}`; every new key is added to both `apps/web/i18n/locales/en.json` and `apps/web/i18n/locales/zh.json`. Every Retry button reuses the existing `common.retry` label.

**Releasing a held request.** Where the surface already re-reads the request, a settled (non-pending) answer releases the hold and restores the action. Cancel and retry are held separately, under their own keys, each with its own notice (`cancelPendingApproval` or `requeuePendingApproval`). The run inspector keeps its existing reconcile in `load()` (`FleetRunInspector.vue` L40-55: `approvals.get(requestId)` clears the request once it is no longer pending) and now also calls `release` for that key; it seeds both held requests from `held()` on mount. Release rules: a settled re-read releases either hold; a terminal job state or a non-null `cancelRequestedAt` releases only the cancel hold; the retry hold is released only by a settled re-read or by the job leaving `REQUEUEABLE_JOB_STATES` (it is requeued). A terminal state must not release the retry hold, because every requeueable state is terminal and `confirm()` reloads right after the pending answer. The full job page applies the same rules in `reloadSilently` through `useApprovalInbox().get(id)`.

**Latest response wins.** Pages that fire overlapping reads keep a request counter, capture it before the await, and ignore an answer whose counter is no longer the newest, for success, failure and loading state alike. `apps/web/pages/[project]/code-intel.vue` (`searchRequestId`, L70-106) already does this; the KB page and the job page's `reloadSilently` adopt it.

**Failure is not emptiness.** A failed read gets its own inline state with a Retry action. Only a successful empty answer may show "no results" copy.

### Integration

Baselines locate existing code only. Implement the targets.

Read-only (verified):
- `apps/web/lib/approval-requests.ts`: `pendingApproval(result: unknown, permissionKey: string): result is ApprovalRequestSummary` (L231) and `inboxHref(slug: string | null, id?: string): string` (L217). `ApprovalRequestSummary.expiresAt` is `string | null`.
- `apps/web/composables/useConfirm.ts`: `useConfirm().confirm({ title, body?, confirmLabel?, destructive? }): Promise<boolean>`.
- `apps/web/composables/useApprovalInbox.ts`: `get(id)` returns `ApprovalRequestDetail`.
- `apps/web/composables/useApprovalCountdown` supplies `now: Ref<Date>` to `ApprovalRequestPanel`.
- Gated permission keys: `fleet.job.cancel`, `fleet.job.requeue`, `fleet.job.dispatch`, `ticket.create`, `ticket.update`, `ticket.transition.<action>`, `comment.create`, `thread.message.send`, `outbox.retry`, `fleet.flow.stop`.
- Existing locale keys reused: `common.retry`, `invite.validation.nameRequired`, `invite.validation.passwordMin` (already wired into the invitation zod schema).

Changed (baseline → target):
- `apps/web/composables/useFleetJobs.ts` `requeue`. Baseline: typed `Promise<DispatchResultDto>`. Target: typed as the dispatch result or `ApprovalRequestSummary`, like `cancel`.
- `apps/web/components/fleet/FleetRunInspector.vue` `confirm()`. Baseline: the requeue branch (L83-84) toasts `fleet.jobs.toast.requeued` for any resolved answer; `approvalId` (L27) is instance state lost when `pages/[project]/fleet/index.vue` (L278) unmounts the inspector on collapse. Target: pending requeue and cancel are held under their hold keys; the inspector seeds from `held()` on mount and releases on a settled re-read.
- `apps/web/pages/[project]/fleet/jobs/[id]/index.vue`. Baseline: `requeueJob` (L269-275) passes `result.job` to `applyJobResponse`, which throws on a pending summary; `cancelJob` (L256-267) toasts pending and records nothing; `canCancel` (L99) uses `canCancelJob`; `reloadSilently` (L206-216) applies every answer. Target: a pending requeue or cancel is held and disables its action; `cancelJob` makes no request when the job is terminal or its cancel is held; `reloadSilently` applies only the newest answer and releases a hold whose request has settled.
- `apps/web/lib/fleet-jobs.ts` `canCancelJob` (L30-33). Baseline: true for a live job with `cancelRequestedAt` set. Target: false when `cancelRequestedAt` is non-null.
- `apps/web/components/CreateTicketDialog.vue` `onSubmit` (L133): the pending branch (L138-141) re-enables Create. Target: held, with an in-dialog notice. The hold guard runs inside `onSubmit` (Enter bypasses a disabled button), and the fingerprint is the submitted form values passed to `onSubmit`; the button's disabled state compares the live form values with the held fingerprint.
- `apps/web/pages/[project]/tickets/[ref].vue` `startEdit` (L215) / `saveEdit` (L228-243). Baseline: the PATCH carries all four fields and success copy follows any answer. Target: the PATCH carries only fields whose value differs from the `startEdit` snapshot; when no field changed, `saveEdit` sends no request and closes the edit; a pending answer keeps the edit open and holds the PATCH body under `ticket.update:<slug>/<ref>`.
- `apps/web/components/TicketActionPanel.vue` `performAction` (L115-128) and `apps/web/components/CommentThread.vue` `onSubmit` (L109-122). Baseline: proceed as success after any answer. Target: recognise pending.
- `apps/web/components/fleet/threads/ThreadComposer.vue` `sendDraft` (L281), `pendingApprovalId` (L223). Baseline: Send re-enabled after a pending answer; the component has no thread identity. Target: a new optional prop `holdKey?: string`. When set, a pending send is held under it and Send is disabled while the draft fingerprint is unchanged. `pendingApprovalId` keeps naming the request. Both thread pages pass `holdKey` as `thread.message.send:<threadId>`. Without `holdKey` the composer behaves as today.
- `apps/web/pages/[project]/flows/[id].vue` `stopFlow` (L69-98), Stop button (L163). Target: Stop disabled while `stopPending` is true or the stop is held.
- `apps/web/pages/admin/outbox.vue` `canRetry` (L37-39), `retryEvent` (L41-52). Target: per-event held retry.
- `apps/web/lib/approval-requests.ts` `viewerActions(request, userId)` (L206). Baseline: `request` is `Pick<ApprovalRequestSummary, 'status'|'actorType'|'actorId'|'requiredMode'>`. Target: `viewerActions(request, userId, nowMs?: number)` with `expiresAt` added to the Pick. When `nowMs` is given and `expiresAt` parses to an instant at or before `nowMs`, a pending request returns `{ decide: false, cancel: false }` for every viewer. A null or unparsable `expiresAt` counts as not expired.
- `apps/web/components/approvals/ApprovalRequestPanel.vue` (L102). Target: passes `now.value.getTime()` to `viewerActions`; for an expired pending request it renders `approvals.panel.expiryChecking` instead of the decide form and emits `expired` once.
- `apps/web/components/approvals/ApprovalRequestInbox.vue`. Target: on `expired`, makes exactly one additional `get(id)` for that request and renders the answer. A settled answer renders as settled. An answer that is still pending and still expired keeps `approvals.panel.expiryChecking` without decide controls and shows a `common.retry` button that repeats the re-read; a failed re-read shows the same Retry button. The panel emits `expired` at most once per request ID, including after the re-read replaces its `request` prop.
- `apps/web/pages/[project]/fleet/dispatch.vue` `submitDispatch` (L170-205), watcher (L216-220), `result` (L162, L512). Baseline: a failed `findActiveJob` becomes `null` (L183) and then an inferred open-PR conflict (L192-194); `result` stays on screen under a changed action. Target: a failed lookup sets an unverified-conflict state, which the form watcher clears like the other conflict states; the result is always shown in a `fleet.dispatch.lastSubmitted` block labelled with the command captured at submit time.
- `apps/web/pages/[project]/kb.vue` `handleSearch` (L37-52). Target: newest answer wins, and the result keeps the query text it answers.
- `apps/web/pages/[project]/code-intel.vue` `handleSearch` (L73-106), template L192-195. Baseline: a failed lookup leaves `hasSearched` true and `symbols` empty, so `codeIntel.empty` renders. Target: a `searchError` state rendered before the empty branch, with `common.retry`; Retry repeats the lookup for the query that failed (the submitted query, not the current input text); the existing toast stays.
- `apps/web/lib/fleet-log-viewer.ts` `jumpToLatest` (L150-154) and `onGrowth` (L139-148). Baseline: `jumpToLatest` sets `{ follow: true, view: null }` before opening; `onGrowth` returns when there is no view. Target: `jumpToLatest` keeps the current view and `follow` until the backward page at the end arrives, then replaces the view and sets `follow` true in one update; a failure keeps the previous view, leaves `follow` unchanged and sets `error`. A 410 still sets `expired` and clears the view as today. `onGrowth`, with `follow` on, no view, not loading and `error` set, calls `open()`. No new viewer method: the page's Retry button calls `jumpToLatest`.
- `apps/web/pages/[project]/fleet/jobs/[id]/logs.vue` (L241-246). Target: the error paragraph gets `role="alert"` and a `common.retry` button; the Following indicator is hidden while `error` is set.
- `apps/web/components/ui/select/Select.vue` (L4-9): `defineProps<SelectRootProps>()` casts an absent `open` to `false`, and only `update:modelValue` is emitted. Target: `open` defaults to `undefined` (for example through `withDefaults(..., { open: undefined })`), and `update:open` is re-emitted. If the test harness cannot resolve `SelectRootProps` from `radix-vue` type declarations, declare the used props inline.
- `apps/web/components/ui/dialog/DialogContent.vue` (L11). Target: the base class list adds `max-h-[calc(100dvh-2rem)]` and `overflow-y-auto`. A caller's own `max-h-*` class still wins through `cn()`.
- `apps/web/components/SettingsDangerZoneCard.vue` (L20-26). Target: the confirm uses new keys `projects.settings.deleteConfirmNamed` ("Delete project {name}?") and `projects.settings.deleteConfirmNamedBody` (naming `{slug}` and that the action cannot be undone). The old `deleteConfirm` / `deleteConfirmBody` keys and their values stay.
- `apps/web/pages/[project]/fleet/repos/[id]/config.vue` (L261). Baseline: `@discard-all="draft = discardAll(draft)"`. Target: an `onDiscardAll` handler confirms first with new keys `fleet.config.page.discardAllConfirm` and `fleet.config.page.discardAllConfirmBody` (`{count}` files), `destructive: true`.
- `apps/web/pages/invite/[token].vue` (L53-58, L110-117). Baseline: `useForm` errors are never destructured or rendered. Target: render each field's error under its input, linked by `aria-describedby`, with `aria-invalid="true"` on the invalid input.

### Failure Handling

| Case | Behaviour |
|---|---|
| Gated write answers with a pending summary | Persistent notice with request ID and inbox link, no success copy, draft kept, unchanged content not resubmittable |
| Gated write answers with an error | Existing `extractApiError` toast, nothing held |
| Re-read of a held request answers settled | Hold released, action available again (inspector and job page) |
| Expired request re-read still pending, or re-read fails | Checking copy stays, no decide controls, Retry repeats the re-read |
| Dispatch 409 and the active-job lookup fails | Inline unverified-conflict state with a `common.retry` button that repeats only the lookup; no open-PR confirmation |
| Overlapping reads | Only the newest answer updates data, loading and error state |
| Search read fails | Inline error with Retry; "no results" copy only after a successful empty answer |
| Log read fails during Jump to latest | Previous rows kept, alert with Retry, Following hidden |
| Expired pending request in the inbox | Decide controls withheld, "Checking request status", one re-read; a failed re-read offers Retry |

## Out of Scope

- Reconciling a held request after a full page reload or in another tab is deferred: the approvals API has no filter by operation target, and adding one is an API change for a later feature.
- US-002 only: releasing a ticket create or edit hold when its request is rejected or expires is deferred to the reload-reconcile feature; editing the content or reloading restores the action, and the server deduplicates identical pending requests.
- US-008 only: releasing a transition or comment hold when its request is rejected or expires is deferred to the reload-reconcile feature; editing the content or reloading restores the action, and the server deduplicates identical pending requests.
- US-003 only: releasing a thread, flow or outbox hold when its request is rejected or expires is deferred to the reload-reconcile feature; editing the content or reloading restores the action, and the server deduplicates identical pending requests.
- US-004 only: releasing a dispatch hold when its request is rejected or expires is deferred to the reload-reconcile feature; editing the form or reloading restores the action, and the server deduplicates identical pending requests.
- US-004 only: showing only the ticket refs that have an open PR is deferred; the 409 envelope carries no structured refs to the web, and the API's localized message already names them.
- US-004 only: removing the ticket-prefill guidance when switching to PR work is deferred to a P2 follow-up.
- US-008 only: the transition and comment pending states are shown as a toast naming the request ID plus the held guard; an in-place persistent notice with an inbox link is limited to the create dialog and the edit form.
- US-005 only: dating or clearing the previous code-intel repository status line is deferred to P2.
- US-007 only: moving focus to the first invalid invitation field is left to manual audit verification, because the node test harness has no DOM focus.
- Retesting the 61 P2 and 7 P3 findings and updating audit tracker status rows is a manual step after the run.
- No API, CLI, runner or `openapi.json` change is part of this feature.
- No new permission key and no change to server-side approval deduplication.
- Visual checks on physical devices, 200% zoom and screen readers stay manual audit verification.

## Stories

### US-001: Shared held-request store and fleet job retry/cancel

No dependencies. Workdir: `apps/web`.

Create `useHeldRequests` and `requestFingerprint`. Use them for pending cancel and requeue in the run inspector, including release on a settled re-read. Make `canCancelJob` refuse a job whose cancellation was already requested.

### US-002: Pending ticket create and edit, changed-field edits

Depends on US-001. Workdir: `apps/web`.

Ticket create and edit recognise a pending answer and hold it. A title-only edit sends only the title.

### US-003: Held thread sends, flow stop and outbox retry

Depends on US-001. Workdir: `apps/web`.

The thread composer, flow Stop and outbox Retry stop offering an unchanged repeat of a held request.

### US-004: Dispatch held requests, unverified conflicts and labelled results

Depends on US-001. Workdir: `apps/web`.

Unchanged held dispatches cannot be resent. A failed active-job lookup no longer becomes an open-PR claim. The last submitted result is labelled with its command instead of appearing under a new one.

### US-005: Job page holds and newest answer, KB order, code intelligence failure state

Depends on US-001. Workdir: `apps/web`.

Hold pending retry and cancel on the full job page without crashing, apply only the newest read on the job page and KB search, and show a failed code-intel lookup as a failure with Retry.

### US-006: Log viewer keeps rows and recovers after failed reads

No dependencies. Workdir: `apps/web`.

Keep the current rows until a replacement view loads, hide Following on failure, announce the failure and offer Retry.

### US-007: Forms and shared controls

No dependencies. Workdir: `apps/web`.

Fix the shared Select open state and the dialog height. Name the project in the delete confirmation, confirm Discard all, and show invitation validation errors.

### US-008: Pending ticket transitions and comments

Depends on US-001. Workdir: `apps/web`.

Status transitions and comments recognise a pending answer, report it with the request ID and hold it against an unchanged repeat.

### US-009: Expired pending requests in the inbox

No dependencies. Workdir: `apps/web`.

An expired pending request stops offering decisions, shows that its status is being checked and is re-read once.

### Context Files

**US-001**
- `apps/web/components/fleet/FleetRunInspector.vue`
- `apps/web/pages/[project]/fleet/jobs/[id]/index.vue`
- `apps/web/pages/[project]/fleet/index.vue`
- `apps/web/composables/useConfirm.ts`
- `apps/web/tests/helpers/mount-sfc.ts`

**US-002**
- `apps/web/components/CreateTicketDialog.vue`
- `apps/web/pages/[project]/tickets/[ref].vue`
- `apps/web/tests/components/CreateTicketDialog.spec.ts`
- `apps/web/composables/useHeldRequests.ts` — created by US-001, integrated here

**US-003**
- `apps/web/components/fleet/threads/ThreadComposer.vue`
- `apps/web/pages/[project]/flows/[id].vue`
- `apps/web/pages/admin/outbox.vue`
- `apps/web/tests/components/thread-composer.spec.ts`
- `apps/web/composables/useHeldRequests.ts` — created by US-001, integrated here

**US-004**
- `apps/web/pages/[project]/fleet/dispatch.vue`
- `apps/web/composables/useFleetJobs.ts`
- `apps/web/tests/pages/fleet-dispatch-page.spec.ts`
- `apps/web/tests/pages/fleet-dispatch-pr-page.spec.ts`
- `apps/web/composables/useHeldRequests.ts` — created by US-001, integrated here

**US-005**
- `apps/web/pages/[project]/fleet/jobs/[id]/index.vue`
- `apps/web/pages/[project]/kb.vue`
- `apps/web/pages/[project]/code-intel.vue`
- `apps/web/tests/pages/fleet-job-detail.spec.ts`
- `apps/web/tests/pages/code-intel-mount.spec.ts`

**US-006**
- `apps/web/lib/fleet-log-viewer.ts`
- `apps/web/pages/[project]/fleet/jobs/[id]/logs.vue`
- `apps/web/tests/lib/fleet-log-viewer.spec.ts`
- `apps/web/tests/pages/fleet-job-logs-page.spec.ts`

**US-007**
- `apps/web/components/ui/select/Select.vue`
- `apps/web/components/ui/dialog/DialogContent.vue`
- `apps/web/tests/components/ui-switch.spec.ts`
- `apps/web/pages/[project]/fleet/repos/[id]/config.vue`
- `apps/web/pages/invite/[token].vue`

**US-008**
- `apps/web/components/TicketActionPanel.vue`
- `apps/web/components/CommentThread.vue`
- `apps/web/tests/components/TicketActionPanel.spec.ts`
- `apps/web/tests/components/CommentThread.spec.ts`
- `apps/web/composables/useHeldRequests.ts` — created by US-001, integrated here

**US-009**
- `apps/web/components/approvals/ApprovalRequestPanel.vue`
- `apps/web/components/approvals/ApprovalRequestInbox.vue`
- `apps/web/tests/components/approval-request-panel.spec.ts`
- `apps/web/tests/components/approval-request-inbox.spec.ts`
- `apps/web/tests/lib/approval-requests.spec.ts`

### Creates

**US-001**
- `apps/web/composables/useHeldRequests.ts`
- `apps/web/tests/composables/useHeldRequests.spec.ts`

**US-005**
- `apps/web/tests/pages/kb-search-order.spec.ts`

**US-007**
- `apps/web/tests/components/ui-select-open.spec.ts`
- `apps/web/tests/components/ui-dialog-content.spec.ts`

### Modifies

**US-001**
- `apps/web/composables/useFleetJobs.ts` — Type `requeue` as the dispatch result or an `ApprovalRequestSummary`, matching `cancel`.
- `apps/web/lib/fleet-jobs.ts` — `canCancelJob` returns false when `cancelRequestedAt` is non-null.
- `apps/web/tests/lib/fleet-jobs.spec.ts` — Add a case that a RUNNING job with `cancelRequestedAt` set cannot be cancelled; the existing L59-67 cases keep passing.
- `apps/web/tests/components/fleet-run-inspector.spec.ts` — Keep L41-50 passing (a rejected re-read restores Cancel and removes the request ID); add the pending-requeue cases and the collapse-and-reopen case.
- `apps/web/i18n/locales/en.json` — Add `fleet.jobs.toast.requeuePendingApproval` ("Retry pending approval: {id}").
- `apps/web/i18n/locales/zh.json` — Add the matching Chinese `fleet.jobs.toast.requeuePendingApproval`.

**US-002**
- `apps/web/tests/components/CreateTicketDialog.spec.ts` — The `vee-validate` `useForm` stub (about L533-540) has no live `values`; extend it with a reactive `values` ref that field edits update so the held Create state is observable. AC-1 at L556-566 keeps asserting the pending toast with the request ID, and AC-4/5/6 at L566-590 keep holding.
- `apps/web/tests/pages/ticket-type-patch.spec.ts` — AC-3 (saving without a type change sends the current type) contradicts the no-op save; replace it with an assertion that no PATCH is sent and the edit closes. Keep AC-2 (changed type) passing.
- `apps/web/i18n/locales/en.json` — Add `tickets.toast.updatePendingApproval` with `{id}`.
- `apps/web/i18n/locales/zh.json` — Add the matching Chinese `tickets.toast.updatePendingApproval`.

**US-003**
- `apps/web/tests/components/thread-composer.spec.ts` — AC-8 at L557-570 asserts Send is enabled after a pending answer with an unchanged draft; when the composer is mounted with a `holdKey`, replace that with: the draft stays editable, Send is disabled while text and attachments are unchanged, and editing the text enables Send. Without `holdKey` the current AC-8 assertions hold.
- `apps/web/pages/[project]/threads/[id].vue` — Pass `holdKey` as `thread.message.send:<threadId>` to the composer.
- `apps/web/pages/threads/[id].vue` — Pass `holdKey` as `thread.message.send:<threadId>` to the composer.
- `apps/web/tests/pages/fleet-flow-stop.spec.ts` — The pending fixture at L126 (`{ permissionKey: 'fleet.flow.stop' }`) gains an `id` so the hold has a request ID; add the held Stop case.
- `apps/web/tests/pages/threads-detail-page.spec.ts` — Add a case that a pending send blocks an identical second send on the project thread page.
- `apps/web/tests/pages/workspace-thread-detail-page.spec.ts` — Add a case that a pending send blocks an identical second send on the workspace thread page.
- `apps/web/tests/pages/admin-outbox-retry.spec.ts` — AC-11/12 at L94-102 keep their toast assertions; add the held per-event Retry state.
- `apps/web/i18n/locales/en.json` — Add `outbox.retry.heldRow` ("Pending approval: {id}").
- `apps/web/i18n/locales/zh.json` — Add the matching Chinese `outbox.retry.heldRow`.

**US-004**
- `apps/web/tests/pages/fleet-dispatch-page.spec.ts` — L150-153 pin the 409 check, the `findActiveJob(formValues.repoId, dispatchFeatureOf(formValues))` call text, `data-testid="dispatch-conflict-link"` and `toast.error(extractApiError(err))`; keep them holding, or update the call-text assertion if the lookup moves into a helper that keeps the same arguments.
- `apps/web/i18n/locales/en.json` — Add `fleet.dispatch.conflictUnverified` ("The cause of this conflict could not be verified.") and `fleet.dispatch.lastSubmitted` ("Last submitted: {command}").
- `apps/web/i18n/locales/zh.json` — Add the matching Chinese `fleet.dispatch.conflictUnverified` and `fleet.dispatch.lastSubmitted`.

**US-005**
- `apps/web/tests/pages/fleet-job-detail.spec.ts` — The source-regex assertions at L100 and L158 pin the exact `reloadSilently` body; replace them with assertions that tolerate a request counter while keeping the invariant that `reloadSilently` reloads the job and bumps `analyticsReload`. The assertion at L182-183 pins `applyJobResponse(result.job)` in `requeueJob`; it may change to the pending-aware form. L52, L59 (`canCancelJob(job.value, viewer.value)`), L124 and L141 must keep holding.
- `apps/web/tests/pages/code-intel.spec.ts` — Keep the `toast.error(extractApiError(` assertion at L216-219; allow the added inline failure branch.
- `apps/web/i18n/locales/en.json` — Add `codeIntel.searchFailed` ("The lookup failed. No result was returned.").
- `apps/web/i18n/locales/zh.json` — Add the matching Chinese `codeIntel.searchFailed`.

**US-006**
- `apps/web/tests/lib/fleet-log-viewer.spec.ts` — Keep L100-110 (with follow off, growth does nothing), L158-161 (an initial open failure yields `{ error: 'boom', view: null }`), L165-172 (a successful jump follows) and the L189 `setFollow(false)` case; add the failed-jump cases.

**US-007**
- `apps/web/tests/components/settings-danger-zone-card.spec.ts` — L47 asserts `confirm` receives the static `projects.settings.deleteConfirm` keys; replace it with the named `deleteConfirmNamed` title and `deleteConfirmNamedBody` body carrying the project name and slug.
- `apps/web/tests/pages/fleet-repo-config-page.spec.ts` — Add the Discard all confirmation cases (cancel keeps the draft, accept empties it); existing cases keep passing.
- `apps/web/tests/pages/invite-accept.spec.ts` — Add the empty-submit and partial-submit validation cases; the existing 404, 410 and load-error cases at L181-199 keep passing.
- `apps/web/i18n/locales/en.json` — Add `projects.settings.deleteConfirmNamed`, `projects.settings.deleteConfirmNamedBody`, `fleet.config.page.discardAllConfirm` and `fleet.config.page.discardAllConfirmBody`.
- `apps/web/i18n/locales/zh.json` — Add the matching Chinese `projects.settings.deleteConfirmNamed`, `deleteConfirmNamedBody`, `fleet.config.page.discardAllConfirm` and `discardAllConfirmBody`.

**US-008**
- `apps/web/i18n/locales/en.json` — Add `tickets.toast.transitionPendingApproval` and `comments.toast.addPendingApproval`, each with `{id}`.
- `apps/web/i18n/locales/zh.json` — Add the matching Chinese `tickets.toast.transitionPendingApproval` and `comments.toast.addPendingApproval`.

**US-009**
- `apps/web/lib/approval-requests.ts` — Add `expiresAt` to the `viewerActions` Pick and an optional `nowMs` parameter that withholds decide and cancel for an expired pending request.
- `apps/web/i18n/locales/en.json` — Add `approvals.panel.expiryChecking` ("Checking request status").
- `apps/web/i18n/locales/zh.json` — Add the matching Chinese `approvals.panel.expiryChecking`.

### Seams

- US-001 → US-002, US-003, US-004, US-005, US-008. Consumers call `useHeldRequests` and `requestFingerprint`. Each consumer AC enters through the component's user action (button click or Enter) with the real composable and asserts the observable held state, which fails if the consumer does not call `hold` and `isHeld`.
- US-009 internal: `ApprovalRequestPanel` emits `expired`; `ApprovalRequestInbox` consumes it. The inbox AC mounts the inbox with the real panel and an expired pending request and asserts the `get` call.

## Acceptance Criteria

### US-001

1. [unit] After `useHeldRequests().hold('k', { requestId: 'r1', fingerprint: requestFingerprint({ a: 1, b: 2 }) })`, `isHeld('k', requestFingerprint({ b: 2, a: 1 }))` returns true.
2. [unit] After holding `'k'` with the fingerprint of `{ a: 1, b: 2 }`, `isHeld('k', requestFingerprint({ a: 1, b: 3 }))` returns false.
3. [unit] A request held through one `useHeldRequests()` call is returned by `held('k')` from a second, separate `useHeldRequests()` call.
4. [unit] After `release('k')`, `held('k')` returns null and `isHeld` returns false for every fingerprint.
5. [unit] `FleetRunInspector` confirming retry with `requeue` resolving to a pending summary for `fleet.job.requeue` toasts `fleet.jobs.toast.requeuePendingApproval` with that request ID and never toasts `fleet.jobs.toast.requeued`.
6. [unit] After that pending retry the inspector shows no retry control and shows a notice linking to `inboxHref(slug, id)`.
7. [unit] `FleetRunInspector` confirming retry with `requeue` resolving to a dispatch result still toasts `fleet.jobs.toast.requeued`.
8. [unit] After a pending retry and the inspector's follow-up `load()` returning the job still FAILED, `held('fleet.job.requeue:<jobId>')` still names the request and the retry notice is still shown.
9. [unit] With one shared `useHeldRequests` instance, mounting `FleetRunInspector` for a job whose `fleet.job.cancel:<jobId>` hold was set by an earlier, unmounted inspector shows no cancel control and a notice naming that request ID.
10. [unit] When the inspector's re-read of a held cancel request answers `rejected`, the cancel control returns and `held('fleet.job.cancel:<jobId>')` is null.
11. [unit] `canCancelJob` returns false for a RUNNING job whose `cancelRequestedAt` is non-null and true for the same job with `cancelRequestedAt` null.

### US-002

1. [unit] In `CreateTicketDialog`, after a `ticket.create` pending answer, the Create button is disabled while the form values are unchanged.
2. [unit] Pressing Enter in the title field with unchanged values after that pending answer makes no second create request.
3. [unit] Editing the title after that pending answer enables Create again.
4. [unit] After that pending answer the dialog shows a notice whose link is `inboxHref(slug, id)` for the returned request ID.
5. [unit] On the ticket page, a `saveEdit` answered with a `ticket.update` pending summary shows `tickets.toast.updatePendingApproval` with the request ID and does not toast `tickets.toast.updated`.
6. [unit] After that pending `saveEdit` the edit form stays open with the entered title.
7. [unit] Editing only the title then saving sends a PATCH body whose only key is `title`.
8. [unit] Editing the title and the priority then saving sends a PATCH body with exactly the keys `title` and `priority`.
9. [unit] Clearing a non-empty description then saving sends `description` as an empty string in the PATCH body.
10. [unit] Saving with no field changed sends no PATCH request and closes the edit form.
11. [unit] After a pending `saveEdit`, saving again with the same edited values sends no second PATCH request.

### US-003

1. [unit] `ThreadComposer` mounted with `holdKey`, after a send answered with `{ ok: false, pendingApproval: 'r1' }`, keeps the draft text editable and disables Send while text and attachment IDs are unchanged.
2. [unit] Pressing Enter with that unchanged draft makes no second send call.
3. [unit] Editing the draft text after the pending answer enables Send, and pressing Enter sends once more.
4. [unit] `ThreadComposer` mounted without `holdKey` keeps Send enabled after a pending answer.
5. [unit] On the project thread page, a send answered pending followed by Enter with the unchanged draft makes exactly one send call.
6. [unit] On the workspace thread page, a send answered pending followed by Enter with the unchanged draft makes exactly one send call.
7. [unit] On the flow page, after Stop is confirmed and answered with a pending request, the Stop button is disabled and clicking it opens no second confirmation.
8. [unit] On the outbox page, after Retry on a dead event is answered with an `outbox.retry` pending summary, that event's Retry control is disabled and its row shows `outbox.retry.heldRow` with the request ID.
9. [unit] After that pending retry, Retry on a different dead event is still enabled.

### US-004

1. [unit] After `submitDispatch` is answered with a `fleet.job.dispatch` pending summary, the submit button is disabled while the form values are unchanged.
2. [unit] Submitting the unchanged form again after that pending answer makes no second dispatch request.
3. [unit] Changing the feature field after that pending answer enables the submit button.
4. [unit] A 409 dispatch error whose `findActiveJob` lookup rejects shows `fleet.dispatch.conflictUnverified` and no open-PR confirmation.
5. [unit] Clicking `common.retry` in that unverified state calls `findActiveJob` again and makes no dispatch request.
6. [unit] When that retried lookup returns an active job, the page links to that job.
7. [unit] A 409 dispatch error whose lookup resolves with no active job, for a RUN with ticket refs, opens the open-PR confirmation.
8. [unit] After a pending Plan dispatch, switching the command to Review PR shows the pending link inside a `fleet.dispatch.lastSubmitted` block that names the Plan command.
9. [unit] After a queued dispatch result, changing the command shows that result's job link inside the `fleet.dispatch.lastSubmitted` block labelled with the command captured at submit time.
10. [unit] A dispatch answered with a 400 error holds nothing: submitting the unchanged form again sends a second dispatch request.
11. [unit] Editing a form field after a failed lookup clears the `fleet.dispatch.conflictUnverified` state.

### US-005

1. [unit] On the full job page, clicking Retry with `requeue` resolving to a pending summary toasts `fleet.jobs.toast.requeuePendingApproval`, produces no error toast and leaves the shown job state unchanged.
2. [unit] On the full job page after that pending retry, the Retry button is disabled and a notice links to `inboxHref(slug, id)`; after a `reloadSilently` whose `get(id)` answers `rejected`, Retry is enabled again.
3. [unit] On the full job page, confirming Cancel with a pending `fleet.job.cancel` answer hides or disables Cancel and shows a notice linking to the request.
4. [unit] On the job page, when an older `reloadSilently` answer with state RUNNING resolves after a newer answer with state FAILED, the page shows FAILED and no Cancel button.
5. [unit] On the job page, when the job becomes terminal while the Cancel confirmation is open, confirming makes no cancel request.
6. [unit] On the KB page, when a search for `slow` resolves after a later search for `fast`, the displayed result is the `fast` answer.
7. [unit] On the KB page, an older search that rejects after a newer search succeeded shows no error toast and keeps the newer result.
8. [unit] The KB result card shows the query text it answers.
9. [unit] On the code-intel page, a lookup that rejects shows `codeIntel.searchFailed` with a `common.retry` button and does not render `codeIntel.empty`.
10. [unit] A code-intel lookup that resolves with zero symbols renders `codeIntel.empty`.
11. [unit] Clicking that Retry button after the input text was edited repeats the lookup with the query that failed, and its result replaces the failure message.

### US-006

1. [unit] `jumpToLatest` whose backward request fails keeps the previous view and its rows and sets `error`.
2. [unit] With `follow` false after a pause, `jumpToLatest` whose backward request fails leaves `follow` false.
3. [unit] `jumpToLatest` whose backward request succeeds replaces the view with the new page and sets `follow` true.
4. [unit] `jumpToLatest` answered with 410 sets `expired` true and `view` null, as before.
5. [unit] `onGrowth` with `follow` on, no view, not loading and `error` set issues a new backward open request.
6. [unit] The logs page with a viewer `error` renders the message in an element with `role="alert"` and a `common.retry` button.
7. [unit] The logs page with a viewer `error` does not render the `fleet-log-following` indicator.
8. [unit] Clicking that Retry button calls the viewer's `jumpToLatest`.

### US-007

1. [unit] Mounting `Select` without an `open` prop passes `open` as undefined to the stubbed `SelectRoot`.
2. [unit] Mounting `Select` with `open` true passes true to the stubbed `SelectRoot`.
3. [unit] `Select` re-emits `update:open` with the value the stubbed `SelectRoot` emits.
4. [unit] Rendered `DialogContent` root class list includes `max-h-[calc(100dvh-2rem)]` and `overflow-y-auto` when the caller passes no class.
5. [unit] Clicking delete in `SettingsDangerZoneCard` calls `confirm` with `projects.settings.deleteConfirmNamed` interpolated with the project name, `projects.settings.deleteConfirmNamedBody` interpolated with the slug, and `destructive` true.
6. [unit] On the repository config page, Discard all calls `confirm` with `fleet.config.page.discardAllConfirmBody` interpolated with the number of changed files and `destructive` true.
7. [unit] Cancelling that confirmation leaves every draft change in place.
8. [unit] Accepting that confirmation empties the draft.
9. [unit] Submitting the invitation form with both fields empty sends no request and renders `invite.validation.nameRequired` and the password error.
10. [unit] After that empty submit, each input carries `aria-invalid="true"` and an `aria-describedby` that equals its error element's id.
11. [unit] Filling only the name and submitting again leaves only the password error and sends no request.
12. [unit] Submitting with a valid name and password sends the accept request.

### US-008

1. [unit] `TicketActionPanel.performAction('verify-fix-approve')` answered with a pending summary for `ticket.transition.verify-fix.approve` does not emit `transition` and shows `tickets.toast.transitionPendingApproval` with the request ID.
2. [unit] `TicketActionPanel.performAction('verify')` answered with a pending `ticket.transition.verify` summary, then performed again with the same body, makes no second request.
3. [unit] `CommentThread` submit answered with a `comment.create` pending summary keeps the comment draft, shows `comments.toast.addPendingApproval` with the request ID and does not toast `comments.toast.added`.
4. [unit] Submitting the unchanged comment draft again after that pending answer sends no second comment request.

### US-009

1. [unit] `viewerActions` for a pending request from another user, and for an own pending request in `self` mode, whose `expiresAt` is before or equal to `nowMs` returns `{ decide: false, cancel: false }`.
2. [unit] `viewerActions` for a pending request from another user whose `expiresAt` is after `nowMs`, null or unparsable returns `{ decide: true, cancel: false }`; called without `nowMs` it returns the same.
3. [unit] `ApprovalRequestPanel` for a pending request whose `expiresAt` is before the countdown `now` renders `approvals.panel.expiryChecking`, no Approve or Reject button, and emits `expired` exactly once across countdown ticks.
4. [unit] `ApprovalRequestInbox` with an expired pending request makes exactly one additional `get` for that request ID and renders the re-read request's settled status.
5. [unit] When that re-read rejects, or answers still pending and expired, the inbox shows a `common.retry` button without decide controls, and clicking it calls `get` again.
