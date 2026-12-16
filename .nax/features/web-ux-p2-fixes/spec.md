# SPEC: Fix the P2 findings of the 2026-12-16 web UI/UX audit

## Summary

Fix the open P2 findings in `docs/ux/audits/MASTER-PLAN.md` in apps/web only. Most share one of six causes: a form field has no programmatic name or error link, focus falls to the document when the control that had it disappears, a failed or refused read is shown as an empty result, a control offers a write the viewer cannot perform, a draft is lost on a background refresh or a key press meant for another control, and long content widens the page on a narrow screen. The rest are local defects in the log viewer, dispatch, URL state and date-range filters, plus a review step before two broad changes and the document language.

## Motivation

The audit (initial pass on main at c774a679c) recorded 61 open P2 findings. P2 means recoverable friction or confusion: no work is blocked, but operators lose drafts, cannot find their place with a keyboard, mistake a failed read for an empty project, or are offered actions that will be refused. The finding IDs below are the stable IDs of the per-feature `docs/ux/audits/<NN-slug>/AUDIT.md` trackers.

04-03 (a refused transition discards the reason) is already fixed on main by the P1 feature: `TicketActionPanel.handleDialogSubmit` closes the dialog only after a confirmed success. It is not part of this feature.

| Story | Findings |
|---|---|
| US-001 | 14-01, 22-01, 23-01, 32-01, 40-01 (shared form follow-up under 46-01) |
| US-002 | 11-02, 16-01, 34-01, 38-01, 41-01 |
| US-003 | 02-03, 05-06, 12-02, 18-01, 27-01 |
| US-004 | 01-03, 02-05, 03-06, 06-06, 19-01 |
| US-005 | 06-05, 07-05, 13-01, 13-03, 17-01, 29-01 |
| US-006 | 04-04, 04-05, 11-01, 12-03, 28-02 |
| US-007 | 01-02, 01-04, 02-02, 04-06, 04-07, 07-04 |
| US-008 | 02-04, 03-04, 03-05, 07-06, 08-03 |
| US-009 | 08-02, 08-04, 08-05, 08-06, 08-07 |
| US-010 | 03-03, 06-04, 06-07, 25-01 |
| US-011 | 05-04, 05-05, 05-07 |
| US-012 | 31-01, 43-01, 45-01 |
| US-013 | 33-01, 42-01, 46-01 |

## Design

### Approach

**Form field wiring (US-001).** The shared form primitives in `apps/web/components/ui/form/` pair nothing today: `FormLabel` renders a bare `<label>`, `FormControl` forwards its slot, and `FormMessage` renders an unidentified `<p>`. `FormField` gains an `id` (the optional `id` prop, else `` `field-${name}-${useId()}` ``) and provides `{ id, errorMessage }` to its descendants through an injection key `FORM_FIELD_CONTEXT` exported from a new `apps/web/components/ui/form/form-field-context.ts`. `FormLabel` renders `for` set to that id. `FormControl` renders its single default-slot child with `cloneVNode`, merging `id`, `aria-invalid="true"` while an error is present, and `aria-describedby` set to `` `${id}-message` `` while an error is present. `FormMessage` renders `id="${id}-message"` and `role="alert"`. Outside a `FormField` every primitive renders as it does today.

Precedence: an attribute the consumer already sets wins. A child's own `id`, `aria-invalid` or `aria-describedby`, a `FormMessage` given its own `id`, and a `FormLabel` given its own `for` are never overwritten. There is no write-back from the control to the label: a consumer that sets its own control `id` keeps setting its own `FormLabel for`, as `login.vue` and `dispatch.vue` already do, or passes the id to `FormField`'s `id` prop instead. `FormControl` clones only when its default slot yields exactly one vnode and that vnode is a plain element or a component other than the radix-vue `Select` root; it also accepts a `wire` prop (default `true`) and `:wire="false"` renders the slot unchanged. The two `Select` sites in `SettingsProviderKeysCard.vue` (L224, L233) are rendered unchanged and name their trigger directly (see US-003). The string `'errorMessage'` provide stays because existing injectors and `tests/helpers/vee-form-harness.ts` rely on it.

**Focus helpers (US-001).** A new `apps/web/lib/focus-target.ts` exports:

```ts
export interface FocusRoot { querySelector(selector: string): { focus(): void } | null }
/** Focuses the first descendant carrying aria-invalid="true"; returns whether one was focused. */
export function focusFirstInvalid(root: FocusRoot | null | undefined): boolean
/** Focuses the element with this id in the document; returns whether one was found. */
export function focusById(id: string, doc?: { getElementById(id: string): { focus(): void } | null }): boolean
```

`doc` defaults to `globalThis.document` and the helper returns false when there is none (SSR). `focusFirstInvalid` returns false for a root without a `querySelector` function (the harness's fake nodes), and `focusById` returns false for a found element without a `focus` function. Component tests replace the module through the harness `alias` option (`'~/lib/focus-target'`) with spies. A form with an invalid submission calls `focusFirstInvalid(formRef.value)` from the second (invalid) callback of vee-validate `handleSubmit` after `nextTick()`, so the attributes are rendered first. Any `focusById` call that targets a control swapped in by `v-if` is made after `nextTick()`. Hand-wired forms (US-002, US-003) set `id`, `aria-invalid` and `aria-describedby` on each input themselves, following `apps/web/pages/forgot-password.vue` (L25, L35-36), and use the same helpers.

**Focus after a control disappears (US-004).** When the activated control is removed by the update it caused, focus moves to a named, focusable successor with `tabindex="-1"`: the results heading after paging or clearing filters, the confirmation's non-destructive option when a confirmation opens, the trigger when it closes, the transcript after Latest, and the result heading of the enrollment token dialog. Background refreshes never move focus. Focus targets, each a new or existing element with the pinned id:

| Surface | Target id | Element |
|---|---|---|
| Thread Latest | (element ref) | the existing scroll viewport `data-testid="thread-timeline"` in `ThreadTimeline.vue`, keeping `tabindex="0"`, gaining `aria-label` `fleet.threads.timeline.transcriptLabel` |
| Inbox paging | `approval-inbox-results-heading` | new `<h2 tabindex="-1">` with `approvals.inbox.resultsHeading` |
| Inbox decision | `approval-request-summary-<requestId>` if the row is still listed after the post-decision reload, else `approval-inbox-results-heading` | the row's existing toggle button (`approval-request-toggle`), given this id; the call is made after the reload settles and `nextTick()` |
| Board Clear filters | `board-search` | the existing board search input, given this id if it has none |
| Run history Clear filters and paging | `fleet-jobs-results-heading` | new `<h2 tabindex="-1">` with `fleet.jobs.resultsHeading` |
| Run inspector cancel confirmation | `fleet-run-inspector-keep-running` on open, `fleet-run-inspector-cancel` on dismiss | in `FleetRunInspector.vue`: the confirmation's existing Back button (`fleet.jobs.history.back`) and the Cancel trigger, which is re-rendered by `v-else-if` on dismiss, so that call is made after `nextTick()` |
| Enrollment token result | `enrollment-token-result-heading` | new `<h3 tabindex="-1">` with `fleet.runners.enrollment.resultHeading` |
| Labels inline rename done | `label-edit-<labelId>` | the row's Edit button, focused after `nextTick()` |

**Failed, refused and filtered emptiness (US-005).** A read that failed or was refused gets its own inline state with a `common.retry` action. The run timeline is presentational: the job page (`pages/[project]/fleet/jobs/[id]/index.vue`, `loadEventsFrom`) owns the read, records its failure, and passes a new `error` prop to `FleetJobTimeline`, which emits a new `retry` event that the page answers by calling `loadEventsFrom` again for the failed page. The existing `ErrorState` path on the model-access page stays for a failed load; the new Profiles copy is for a successful empty inventory only. "No items yet" copy is shown only after a successful unfiltered empty answer. A successful empty answer under active filters shows filtered-empty copy with a clear-filters action.

**Permission gating (US-006).** Follow `.nax/rules/web.md` Permission Gating: gate on the permission key the API route requires, from `useProjectPermissions(slug)`. Keys used here: `ticket.update` (ticket edit and the E shortcut), `comment.create` (new comment), `project.update` (General settings save), `project.delete` (Delete project), `kb.optimize` (KB Optimize).

**Date ranges (US-012).** A new `apps/web/lib/date-range.ts` exports `dateRangeError(from: string, to: string): 'reversed' | null`, comparing ISO `YYYY-MM-DD` strings; an empty bound is never an error. Timeline, Audit log and Service objectives call it before fetching. A reversed range sends no request, keeps the previously loaded rows (on Service objectives: does not clear `metrics`, which `reload` does today before fetching), sets `aria-invalid="true"` on both inputs, and shows the shared `common.dateRange.reversed` message linked to both through `aria-describedby`.

### Integration

Baselines locate existing code only. Implement the targets.

Read-only (verified):
- `apps/web/pages/forgot-password.vue` L25 and L35-36: reference pattern for `aria-invalid`, `aria-describedby`, `role="alert"` and focus on invalid submit.
- `apps/web/components/fleet/analytics/RangePicker.vue` and `apps/web/lib/fleet-analytics-range.ts` `rangeWindow`: the existing reversed-range handling the audit asks other pages to match.
- `apps/web/composables/useConfirm.ts`: `useConfirm().confirm({ title, body?, confirmLabel?, destructive? }): Promise<boolean>`.
- `apps/web/lib/fleet-repo-choices.ts`: already builds host-disambiguated repository labels for filters.
- `apps/web/lib/fleet-log-query.ts`: `MAX_Q` = 256 (L22); `cut` may drop a trailing lone surrogate.
- `apps/web/components/fleet/NativeSelect.vue`: options are `{ value, label }`; a `disabled` flag is additive.
- `apps/web/lib/approval-requests.ts` L146 and L281-283: the 2,000-character comment limit already holds.
- Existing i18n keys kept with their meaning: `common.loadFailed`, `projects.members.noAgents` (the all-assigned message), `fleet.dispatch.runnerDisabled` (the option suffix "disabled"), `approvals.policies.validation.pattern`, `fleet.logs.jumpToLatest`.
- `apps/web/tests/helpers/mount-sfc.ts`: the component test harness (node environment, fake DOM nodes).
- API permission keys: `kb.optimize` (`apps/api/src/rag/rag.controller.ts` L213), `project.delete` (`apps/api/src/projects/projects.controller.ts` L154).

Changed (baseline → target):
- `apps/web/components/ui/form/FormField.vue`. Baseline: provides `errorMessage` under the string key `'errorMessage'`. Target: also accepts an optional `id` prop and provides `{ id, errorMessage }` under `FORM_FIELD_CONTEXT`; the `'errorMessage'` provide stays for existing injectors.
- `apps/web/components/ui/form/FormLabel.vue`. Baseline: `<label>` with no `for`. Target: `for` is the field id inside a `FormField`.
- `apps/web/components/ui/form/FormControl.vue`. Baseline: `<slot />`. Target: clones its single child with `id`, `aria-invalid` and `aria-describedby` from the field context.
- `apps/web/components/ui/form/FormMessage.vue`. Baseline: `<p>` without id or role. Target: `id="<fieldId>-message"`, `role="alert"`.
- `apps/web/pages/projects/new.vue` `goToStep`. Baseline: returns silently when there is no project slug (L216-219). Target: steps after Basics render as non-interactive items with a reason until the project exists.
- `apps/web/components/fleet/threads/ThreadComposer.vue` key handler. Baseline: Shift+Enter already inserts at `selectionStart`/`selectionEnd` (L175-190) but replaces the draft without restoring the caret, so the browser puts it at the end. Target: after the draft update and `nextTick()`, call `setSelectionRange(start + 1, start + 1)` on the textarea.
- `apps/web/components/SettingsMcpCard.vue` `emptyForm`. Baseline: `allTools: true`. Target: unchanged default; an effective-tools summary is added.
- `apps/web/nuxt.config.ts`. Baseline: `htmlAttrs: { lang: 'en' }` (L73). Target: unchanged, as the SSR fallback.
- `apps/web/app.vue`. Baseline: no locale-driven head. Target: calls `useHead` with a reactive `{ htmlAttrs: { lang } }` where `lang` is the active locale code (`en` or `zh`) from `useI18n().locale`.
- `apps/web/components/approvals/ApprovalPolicyDialog.vue` `patternMissing`. Baseline: true for a pattern covering no key when `keys.length > 0` (an empty pattern included, shown while pristine), and deliberately false when the key list did not load (L229-234); `onSubmit` returns early when `!saveable` (L331). Target: a new `patternEmpty` (`patternInput.trim() === ''`) makes Save refuse in both cases. A submit attempt with an empty pattern shows `approvals.policies.validation.patternRequired` (which then replaces `validation.pattern` for the empty case) and calls `focusById('policy-pattern')` from the early-return branch; before any submit attempt an empty pattern shows no error and Save stays enabled. A non-empty, non-covering pattern keeps `validation.pattern`, and a non-empty pattern with an unloaded key list is still let through as documented.
- `apps/web/pages/[project]/tickets/[ref].vue` deleted state. Baseline: `ticketDeleted` (L114, L186-187) shows the `ticket-deleted-notice` block with `tickets.live.deleted` (L405-412) but keeps every control live. Target: the notice keeps its test id and gains the read-only copy and the board link; mutations and shortcuts are withdrawn.
- `apps/web/components/fleet/FleetJobOpenItems.vue`. Baseline: unmounts `FleetJobRulingForm` while `loading` (L122), losing its reason. Target: drafts are kept per job and item in `FleetJobOpenItems` and passed to `FleetJobRulingForm` as its initial value; a background reload does not unmount the form.

### Failure Handling

| Case | Behaviour |
|---|---|
| Invalid form submission | No request; every invalid field carries `aria-invalid="true"` and an associated message; focus moves to the first invalid field |
| Read failed or refused | Inline error with `common.retry`; no empty-state copy; previously loaded rows kept |
| Successful empty answer under active filters | Filtered-empty copy with a clear-filters action |
| Background refresh fails | Rows kept, last successful refresh time shown, persistent Retry; focus unchanged |
| Reversed date range | No request; prior rows kept; both inputs invalid with one linked message |
| Viewer lacks the permission key | The control is hidden or disabled with a reason; API refusals still surface through `extractApiError` |
| Ticket deleted while open | Read-only snapshot, mutations and shortcuts disabled, link back to the board, drafts kept for copying |

## Out of Scope

- No API, CLI, runner or `openapi.json` change is part of this feature.
- No new permission key and no change to server-side authorization.
- 04-03 is already fixed on main and is not reworked.
- 33-01: new MCP servers keep "all advertised tools" as the default (owner decision 2026-12-16); only the effective-selection summary changes.
- 08-04: a filtered log download is deferred (owner decision 2026-12-16); only the label and scope note change.
- 03-04: real name-length limits are not changed; only layout constraints.
- Verifying pronunciation, announcements and focus order with a physical screen reader, physical IME composition, physical devices and 200% zoom stays manual audit verification.
- Retesting the findings and updating the audit tracker status rows and counts is a manual step after the run.
- US-007 only: carrying unsent drafts across a full page reload or another tab is deferred; drafts are kept in memory for the browser tab only.
- US-006 only: reacting to a permission downgrade mid-session beyond the existing permission refresh is deferred; gates follow whatever `useProjectPermissions(slug)` currently reports, and API refusals keep surfacing through `extractApiError` as today.
- US-005 only: filtered-empty copy on the memory page is pinned for the text filter; the kind, status and status-mirror filters use the same copy but get no separate tests.
- US-010 only: restoring the expanded inspector row after Back is best effort; filters and page are required, the inspected row is restored only when it is still on the restored page.

## Stories

### US-001: Shared form field wiring and focus helpers

No dependencies. Workdir: `apps/web`.

Pair label, control and message in the shared form primitives, add `focusFirstInvalid` and `focusById`, and use them in the create-user, add-repository, budget, schedule and skill-source forms.

### US-002: Hand-wired account, admin and setup forms

Depends on US-001. Workdir: `apps/web`.

Reset password, role editor, approval policy, new agent first step and the project wizard expose errors on their fields, move focus to the first correction and stop showing errors on a pristine form. An empty permission pattern cannot be submitted.

### US-003: Unnamed fields in settings, labels, inbox and dispatch

Depends on US-001. Workdir: `apps/web`.

Give the dispatch profiles input, knowledge patterns textarea, provider picker trigger and inline label rename field programmatic names. Inbox comment validation clears once corrected and dispatch validation focuses the first invalid control.

### US-004: Focus after a control disappears

Depends on US-001. Workdir: `apps/web`.

Latest in a thread, inbox paging and decisions, board and run-history Clear filters, run-history paging, the run inspector cancel confirmation and the enrollment token result each move focus to a named successor.

### US-005: Failed, refused and filtered empty states

No dependencies. Workdir: `apps/web`.

The job page and its run timeline, the membership panel, the model-access Profiles tab and the memory page distinguish failure, refusal, filtered emptiness and true emptiness. A failed live refresh on run history keeps rows with a stale notice and Retry.

### US-006: Permission and deleted-record gating

No dependencies. Workdir: `apps/web`.

Ticket edit, its shortcut and new comments follow `ticket.update` and `comment.create`; a deleted ticket becomes a read-only snapshot. General settings follow `project.update` and `project.delete`, KB Optimize follows `kb.optimize`, and unavailable wizard steps explain why.

### US-007: Drafts and keyboard in editors

No dependencies. Workdir: `apps/web`.

Shift+Enter in the thread composer inserts at the caret, prompt suggestions are linked to the composer, inbox comments and inspector rulings survive collapse and refresh, Escape in a comment does not cancel the ticket edit, and Enter during IME composition does not save.

### US-008: Narrow-screen layout

No dependencies. Workdir: `apps/web`.

Long settled comments and assignee names wrap, board scroll arrows stay in the visible area, the run timeline stacks metadata above the event on narrow screens, and the log pane is sized so the newest followed row is visible.

### US-009: Log viewer controls

No dependencies. Workdir: `apps/web`.

Pause survives filter changes, Download is labelled for the full log and withdrawn for an expired stream, an over-long search explains the cap, and stream tabs support arrow keys.

### US-010: Navigation state and repository labels

No dependencies. Workdir: `apps/web`.

Run-history filters and page live in the URL, the search source lives in the URL, ticket creation keeps loaded board pages, and run rows use the disambiguated repository label.

### US-011: Dispatch submission integrity

No dependencies. Workdir: `apps/web`.

Unfinished ticket text blocks submission until added or discarded, disabled runners cannot be pinned, and a submission validates an immutable snapshot.

### US-012: Reversed date ranges

No dependencies. Workdir: `apps/web`.

Add `dateRangeError` and use it on Timeline, Audit log and Service objectives so a reversed range is refused before fetching.

### US-013: Review before broad changes, document language

No dependencies. Workdir: `apps/web`.

Confirm the instance-wide two-factor switch before sending it, summarize the effective MCP tool selection, and set the document language from the active locale.

### Context Files

**US-001**
- `apps/web/components/ui/form/FormField.vue`
- `apps/web/components/ui/form/FormMessage.vue`
- `apps/web/components/CreateUserDialog.vue`
- `apps/web/pages/forgot-password.vue`
- `apps/web/tests/helpers/mount-sfc.ts`

**US-002**
- `apps/web/pages/reset-password/[token].vue`
- `apps/web/components/RoleEditorDialog.vue`
- `apps/web/components/approvals/ApprovalPolicyDialog.vue`
- `apps/web/components/CreateAgentDialog.vue`
- `apps/web/pages/projects/new.vue`

**US-003**
- `apps/web/components/fleet/FleetTokenListInput.vue`
- `apps/web/components/SettingsKnowledgeCard.vue`
- `apps/web/components/SettingsProviderKeysCard.vue`
- `apps/web/components/approvals/ApprovalRequestPanel.vue`
- `apps/web/pages/[project]/fleet/dispatch.vue`

**US-004**
- `apps/web/components/fleet/threads/ThreadTimeline.vue`
- `apps/web/components/approvals/ApprovalRequestInbox.vue`
- `apps/web/components/fleet/FleetRunInspector.vue`
- `apps/web/pages/[project]/fleet/index.vue`
- `apps/web/components/fleet/EnrollmentTokenDialog.vue`

**US-005**
- `apps/web/pages/[project]/fleet/jobs/[id]/index.vue`
- `apps/web/components/fleet/FleetJobTimeline.vue`
- `apps/web/components/ProjectMembersPanel.vue`
- `apps/web/pages/[project]/memory.vue`
- `apps/web/pages/[project]/fleet/index.vue`

**US-006**
- `apps/web/pages/[project]/tickets/[ref].vue`
- `apps/web/components/TicketHeader.vue`
- `apps/web/pages/[project]/settings.vue`
- `apps/web/pages/[project]/kb.vue`
- `apps/web/pages/projects/new.vue`

**US-007**
- `apps/web/components/fleet/threads/ThreadComposer.vue`
- `apps/web/components/approvals/ApprovalRequestInbox.vue`
- `apps/web/components/fleet/FleetJobRulingForm.vue`
- `apps/web/pages/[project]/tickets/[ref].vue`
- `apps/web/components/TicketHeader.vue`

**US-008**
- `apps/web/components/approvals/ApprovalRequestPanel.vue`
- `apps/web/components/TicketBoard.vue`
- `apps/web/components/fleet/FleetJobTimeline.vue`
- `apps/web/pages/[project]/index.vue`
- `apps/web/pages/[project]/fleet/jobs/[id]/logs.vue`

**US-009**
- `apps/web/pages/[project]/fleet/jobs/[id]/logs.vue`
- `apps/web/components/fleet/FleetLogFilters.vue`
- `apps/web/lib/fleet-log-query.ts`
- `apps/web/lib/fleet-log-viewer.ts`
- `apps/web/lib/fleet-log-download.ts`

**US-010**
- `apps/web/pages/[project]/fleet/index.vue`
- `apps/web/pages/[project]/search.vue`
- `apps/web/composables/useTicketBoardPages.ts`
- `apps/web/composables/useFleetDispatchOptions.ts`
- `apps/web/lib/fleet-repo-choices.ts`

**US-011**
- `apps/web/pages/[project]/fleet/dispatch.vue`
- `apps/web/components/fleet/TicketPicker.vue`
- `apps/web/components/fleet/NativeSelect.vue`
- `apps/web/lib/fleet-dispatch.ts`

**US-012**
- `apps/web/pages/[project]/timeline.vue`
- `apps/web/pages/admin/audit.vue`
- `apps/web/pages/admin/slos.vue`
- `apps/web/lib/fleet-analytics-range.ts`

**US-013**
- `apps/web/pages/admin/security.vue`
- `apps/web/components/SettingsMcpCard.vue`
- `apps/web/nuxt.config.ts`
- `apps/web/app.vue`
- `apps/web/composables/useConfirm.ts`

### Creates

**US-001**
- `apps/web/components/ui/form/form-field-context.ts`
- `apps/web/lib/focus-target.ts`
- `apps/web/tests/lib/focus-target.spec.ts`
- `apps/web/tests/components/ui-form-field-wiring.spec.ts`

**US-002**
- `apps/web/tests/components/form-errors-account-admin.spec.ts`

**US-003**
- `apps/web/tests/components/field-names-settings.spec.ts`

**US-004**
- `apps/web/tests/components/focus-successor.spec.ts`

**US-005**
- `apps/web/tests/components/failed-vs-empty-states.spec.ts`

**US-006**
- `apps/web/tests/pages/permission-gating-p2.spec.ts`

**US-007**
- `apps/web/tests/components/editor-drafts-keyboard.spec.ts`

**US-008**
- `apps/web/tests/components/narrow-layout.spec.ts`

**US-009**
- `apps/web/tests/pages/log-viewer-controls.spec.ts`

**US-010**
- `apps/web/tests/pages/navigation-state.spec.ts`

**US-011**
- `apps/web/tests/pages/dispatch-submission-integrity.spec.ts`

**US-012**
- `apps/web/lib/date-range.ts`
- `apps/web/tests/lib/date-range.spec.ts`
- `apps/web/tests/pages/reversed-date-ranges.spec.ts`

**US-013**
- `apps/web/tests/components/broad-change-review.spec.ts`

### Modifies

**US-001**
- `apps/web/components/ui/form/FormField.vue` — Accept an optional `id` prop and provide `{ id, errorMessage }` under `FORM_FIELD_CONTEXT`; keep the existing `'errorMessage'` provide.
- `apps/web/components/ui/form/FormLabel.vue` — Render `for` set to the field id when inside a `FormField`.
- `apps/web/components/ui/form/FormControl.vue` — Clone the single child with `id`, `aria-invalid` and `aria-describedby` from the field context.
- `apps/web/components/ui/form/FormMessage.vue` — Render `id="<fieldId>-message"` and `role="alert"`.
- `apps/web/components/CreateUserDialog.vue` — Call `focusFirstInvalid` on the form element from the invalid-submit callback.
- `apps/web/components/fleet/AddRepoDialog.vue` — Call `focusFirstInvalid` from the invalid-submit callback.
- `apps/web/components/fleet/BudgetEditDialog.vue` — Call `focusFirstInvalid` from the invalid-submit callback.
- `apps/web/components/fleet/ScheduleEditDialog.vue` — Call `focusFirstInvalid` from the invalid-submit callback.
- `apps/web/components/AddSkillSourceDialog.vue` — Call `focusFirstInvalid` from the invalid-submit callback; keep URL, ref and path values on refusal.
- `apps/web/tests/components/ticket-form-labels.spec.ts` — Its explicit ids and label pairings keep passing unchanged, because a child's explicit `id` and a `FormLabel`'s explicit `for` win; touch it only to add a case for an implicit-id field.
- `apps/web/tests/components/add-repo-dialog-gitlab.spec.ts` — Invalid-submit cases now reach `focusFirstInvalid`; replace the focus-target helper module through the harness `alias` option with a spy so the fake form node is not queried; existing assertions keep passing.
- `apps/web/tests/components/add-repo-dialog-picker.spec.ts` — Invalid-submit cases now reach `focusFirstInvalid`; replace the focus-target helper module through the harness `alias` option with a spy so the fake form node is not queried; existing assertions keep passing.
- `apps/web/tests/components/fleet-schedule-edit-dialog.spec.ts` — Replace the focus-target helper module through the harness `alias` option with a spy for invalid-submit cases; existing assertions keep passing.
- `apps/web/tests/components/add-skill-source-dialog.spec.ts` — Replace the focus-target helper module through the harness `alias` option with a spy for invalid-submit cases; existing assertions keep passing.

**US-002**
- `apps/web/pages/reset-password/[token].vue` — Add `aria-invalid`, `aria-describedby`, error ids with `role="alert"` and focus on the first invalid field.
- `apps/web/components/RoleEditorDialog.vue` — Associate errors with Key and Name, focus Key on invalid submit, give the wildcard entry input a persistent `aria-label`.
- `apps/web/components/approvals/ApprovalPolicyDialog.vue` — Add `patternEmpty`; refuse an empty pattern whether or not the key list loaded, show `patternRequired` only after a submit attempt, call `focusById('policy-pattern')` from the `!saveable` early return, keep other choices; a non-empty pattern with an unloaded key list is still let through.
- `apps/web/tests/pages/admin-approval-policies.spec.ts` — Cases expecting `validation.pattern` or a disabled Save on an empty pristine pattern now expect no error and an enabled Save until a submit attempt; non-empty non-covering pattern cases keep passing.
- `apps/web/components/CreateAgentDialog.vue` — Give the Name `FormField` the explicit id `create-agent-name`; mark and focus the first invalid field of the first step.
- `apps/web/pages/projects/new.vue` — Hide validation messages until a field is blurred or the form is submitted; focus the first invalid field on submit.
- `apps/web/i18n/locales/en.json` — Add `approvals.policies.validation.patternRequired` ("Enter a permission pattern") and `admin.roles.entries.label` ("Permission pattern").
- `apps/web/i18n/locales/zh.json` — Add `approvals.policies.validation.patternRequired` ("请输入权限模式") and `admin.roles.entries.label` ("权限模式").
- `apps/web/tests/pages/project-wizard-basics.spec.ts` — Cases that expect Name, Slug or Key errors on first render now expect them only after blur or submit; the format rules themselves are unchanged.

**US-003**
- `apps/web/components/SettingsDispatchCard.vue` — Give the section heading the id `settings-dispatch-profiles-heading` and pass it to `FleetTokenListInput` as its labelled-by id.
- `apps/web/components/fleet/FleetTokenListInput.vue` — Accept an optional `labelledby` prop and set it as `aria-labelledby` on its text input.
- `apps/web/components/SettingsKnowledgeCard.vue` — Associate the visible label with the patterns textarea through a stable id and link the syntax guidance with `aria-describedby`.
- `apps/web/components/SettingsProviderKeysCard.vue` — Give the provider label an id and set `aria-labelledby` to it on the `SelectTrigger` directly (the `Select` root renders no element, so `FormControl` cannot pass it).
- `apps/web/pages/[project]/labels.vue` — Give the inline rename input an `aria-label` built from the label's original name; give each row's Edit button the id `label-edit-<labelId>` and return focus to it after Save or Cancel, after `nextTick()`.
- `apps/web/components/approvals/ApprovalRequestPanel.vue` — Link the comment error to the textarea, mark it invalid, clear the error once the comment is valid, focus the textarea on an invalid decision.
- `apps/web/pages/[project]/fleet/dispatch.vue` — Focus the first invalid control after invalid submission.
- `apps/web/i18n/locales/en.json` — Add `labels.form.renameLabel` ("Rename {name}").
- `apps/web/i18n/locales/zh.json` — Add `labels.form.renameLabel` ("重命名 {name}").

**US-004**
- `apps/web/components/fleet/threads/ThreadTimeline.vue` — Give the existing scroll viewport (`data-testid="thread-timeline"`, `tabindex="0"`) the `aria-label` `fleet.threads.timeline.transcriptLabel` and focus it after Latest.
- `apps/web/components/approvals/ApprovalRequestInbox.vue` — Add `<h2 id="approval-inbox-results-heading" tabindex="-1">` with `approvals.inbox.resultsHeading`; give each row's summary button the id `approval-request-summary-<requestId>`; focus the heading after intentional paging and the summary after a decision.
- `apps/web/pages/[project]/index.vue` — Give the board search input the id `board-search` if it has none and focus it after Clear filters.
- `apps/web/pages/[project]/fleet/index.vue` — Add `<h2 id="fleet-jobs-results-heading" tabindex="-1">` with `fleet.jobs.resultsHeading` and focus it after Clear filters and paging.
- `apps/web/components/fleet/FleetRunInspector.vue` — Give the confirmation's existing Back button the id `fleet-run-inspector-keep-running` and the Cancel trigger the id `fleet-run-inspector-cancel`; focus the first when the cancel confirmation opens and the second when it is dismissed.
- `apps/web/tests/components/fleet-run-inspector.spec.ts` — Replace the focus-target helper module through the harness `alias` option with a spy; existing cancel and retry assertions keep passing.
- `apps/web/components/fleet/EnrollmentTokenDialog.vue` — Add `<h3 id="enrollment-token-result-heading" tabindex="-1">` with `fleet.runners.enrollment.resultHeading` above the result and focus it when the one-time token appears.
- `apps/web/i18n/locales/en.json` — Add `fleet.threads.timeline.transcriptLabel` ("Conversation transcript"), `approvals.inbox.resultsHeading` ("Requests"), `fleet.jobs.resultsHeading` ("Runs"), `fleet.runners.enrollment.resultHeading` ("Enrollment token created").
- `apps/web/i18n/locales/zh.json` — Add `fleet.threads.timeline.transcriptLabel` ("对话记录"), `approvals.inbox.resultsHeading` ("请求"), `fleet.jobs.resultsHeading` ("运行记录"), `fleet.runners.enrollment.resultHeading` ("已创建注册令牌").

**US-005**
- `apps/web/pages/[project]/fleet/jobs/[id]/index.vue` — Record a failed `loadEventsFrom` read, pass it to `FleetJobTimeline` as `error`, keep loaded rows, and answer `retry` by calling `loadEventsFrom` once for the failed page.
- `apps/web/components/fleet/FleetJobTimeline.vue` — Accept an `error` prop and emit `retry`; with an error show an inline message and a `common.retry` button instead of the empty copy.
- `apps/web/tests/pages/fleet-job-detail.spec.ts` — A failed event read now shows the inline timeline error instead of only a toast; other assertions keep passing.
- `apps/web/components/ProjectMembersPanel.vue` — Track a local load failure from its own `load()` catch (`useProjectMembers` exposes no error state) and suppress the count and empty copy when the membership read was refused or failed; distinguish zero agents from all agents assigned.
- `apps/web/pages/admin/fleet/model-access.vue` — Render an explanation in the Profiles tab when there is no content.
- `apps/web/pages/[project]/memory.vue` — Show filtered-empty copy with a clear-filters action when filters are active.
- `apps/web/pages/[project]/fleet/index.vue` — On a failed background refresh keep rows, show the last successful refresh time and a persistent Retry.
- `apps/web/tests/pages/fleet-jobs-list.spec.ts` — The failed-refresh case now also expects the stale notice and Retry; existing assertions keep passing.
- `apps/web/i18n/locales/en.json` — Add `common.filteredEmpty` ("Nothing matches these filters"), `common.staleSince` ("Last updated {time}"), `projects.members.unavailable` ("Membership could not be loaded"), `projects.members.noAgentsExist` ("No agents exist yet"), `fleet.modelAccess.profilesEmpty` ("No profiles yet: enroll a runner or add a provider key"); reuse the existing `common.loadFailed` and `common.retry`; add `common.clearFilters` ("Clear filters").
- `apps/web/i18n/locales/zh.json` — Add `common.filteredEmpty` ("没有符合筛选条件的结果"), `common.staleSince` ("最后更新于 {time}"), `projects.members.unavailable` ("无法加载成员"), `projects.members.noAgentsExist` ("还没有智能体"), `fleet.modelAccess.profilesEmpty` ("暂无配置：请注册运行器或添加提供方密钥"), and `common.clearFilters` ("清除筛选").

**US-006**
- `apps/web/pages/[project]/tickets/[ref].vue` — Gate the E shortcut on `ticket.update` and the comment composer on `comment.create`; render the deleted ticket as a read-only snapshot.
- `apps/web/components/TicketHeader.vue` — Accept a `canEdit` prop defaulting to `true` and hide Edit when false; direct-mount specs that omit it keep passing.
- `apps/web/pages/[project]/settings.vue` — Pass `canUpdate` (the existing `canUpdateProject`, L36) and `canDelete` (`project.delete`) to the General and danger-zone cards.
- `apps/web/components/SettingsProjectCard.vue` — Accept a `canUpdate` prop defaulting to `true`; when false, disable Save and show `common.noPermission`.
- `apps/web/components/SettingsDangerZoneCard.vue` — Accept a `canDelete` prop defaulting to `true`; when false, hide Delete project.
- `apps/web/tests/components/settings-project-card.spec.ts` — Existing mounts omit `canUpdate` and keep passing through the default; add the false case.
- `apps/web/tests/components/settings-danger-zone-card.spec.ts` — Existing mounts omit `canDelete` and keep passing through the default (L38-87 still click `project-delete`); add the false case.
- `apps/web/pages/[project]/kb.vue` — Read `useProjectPermissions(slug)` and disable Optimize with a reason when `kb.optimize` is missing.
- `apps/web/tests/pages/kb-optimize-hint.spec.ts` — Add a `useProjectPermissions` global granting `kb.optimize`; the enabled-button title assertion keeps passing.
- `apps/web/tests/pages/kb-empty-states.spec.ts` — Add a `useProjectPermissions` global granting `kb.optimize`; existing assertions keep passing.
- `apps/web/tests/pages/kb-search-order.spec.ts` — Add a `useProjectPermissions` global granting `kb.optimize`; existing assertions keep passing.
- `apps/web/tests/pages/kb-document-delete-confirm.spec.ts` — Add a `useProjectPermissions` global granting `kb.optimize`; existing assertions keep passing.
- `apps/web/pages/projects/new.vue` — Render later steps as non-interactive items with a reason until the project exists.
- `apps/web/tests/pages/live-wiring.spec.ts` — The deleted-ticket notice keeps `data-testid="ticket-deleted-notice"`; its text expectation moves from `tickets.live.deleted` to `tickets.live.deletedReadOnly`.
- `apps/web/tests/pages/project-permission-gates.spec.ts` — Ticket-page fixtures that use Edit or the comment composer grant `ticket.update` and `comment.create`; the gate assertions for other keys keep passing.
- `apps/web/tests/pages/ticket-type-patch.spec.ts` — Its permission fixture grants `ticket.update` so the edit path stays reachable; the PATCH body assertions keep passing.
- `apps/web/tests/pages/ticket-detail-grid.spec.ts` — Grant `ticket.update` and `comment.create` in fixtures that render Edit or the composer; layout assertions keep passing.
- `apps/web/tests/pages/ticket-detail.spec.ts` — Grant `ticket.update` and `comment.create` in fixtures that render Edit, press E or use the composer; existing assertions keep passing.
- `apps/web/tests/pages/ticket-detail-priority.spec.ts` — Grant `ticket.update` in fixtures that edit priority; existing assertions keep passing.
- `apps/web/tests/pages/ticket-edit-markdown.spec.ts` — Grant `ticket.update` in fixtures that enter edit mode; existing assertions keep passing.
- `apps/web/tests/pages/project-wizard-frame.spec.ts` — Steps after Basics before creation are now non-interactive items with `aria-disabled="true"` instead of buttons; update the step-count and role expectations accordingly.
- `apps/web/i18n/locales/en.json` — Add `tickets.live.deletedReadOnly` ("This ticket was deleted. You are viewing a read-only copy."), `tickets.live.backToBoard` ("Back to board"), `common.noPermission` ("You do not have permission to change this"), `projects.wizard.stepLocked` ("Create the project first").
- `apps/web/i18n/locales/zh.json` — Add `tickets.live.deletedReadOnly` ("此工单已删除，当前为只读副本。"), `tickets.live.backToBoard` ("返回看板"), `common.noPermission` ("你没有修改此项的权限"), `projects.wizard.stepLocked` ("请先创建项目").

**US-007**
- `apps/web/components/fleet/threads/ThreadComposer.vue` — After a Shift+Enter insert, restore the caret with `setSelectionRange(start + 1, start + 1)` after `nextTick()`; give the suggestion listbox a stable id and accessible name and link it with `aria-controls` while open.
- `apps/web/components/approvals/ApprovalRequestInbox.vue` — Keep each request's unsent comment in memory across collapse and reopen.
- `apps/web/components/approvals/ApprovalRequestPanel.vue` — Read and write the comment draft through an inbox-provided draft store when one is injected, and fall back to local state when mounted standalone.
- `apps/web/tests/components/thread-composer.spec.ts` — Shift+Enter cases now also expect the caret restore on the textarea stub; existing draft assertions keep passing.
- `apps/web/components/fleet/FleetJobOpenItems.vue` — Keep each item's unsent ruling per job and item, and stop unmounting the ruling form during a background reload. An `applied` item still renders no form unless it holds a non-empty unsent draft, in which case the form renders with `settled` (text visible, submit disabled); failed reads and missing permission still render no form.
- `apps/web/tests/components/FleetJobOpenItems.spec.ts` — Its AC-5 case (L176-180: applied finding renders no `ruling-form-B3`) keeps passing because that item holds no draft; the failure and no-permission cases (L100, L144, L206) keep passing; add the draft cases.
- `apps/web/components/fleet/FleetJobRulingForm.vue` — Accept an initial reason and emit reason changes; with a `settled` prop, keep the text visible and disable submit.
- `apps/web/pages/[project]/tickets/[ref].vue` — Cancel editing on Escape only when the event target is inside an element marked `data-ticket-editor` (the title and description editors carry it); ignore other targets.
- `apps/web/components/TicketHeader.vue` — Ignore Enter while `event.isComposing` is true.
- `apps/web/i18n/locales/en.json` — Add `fleet.threads.composer.suggestionsLabel` ("Prompt suggestions").
- `apps/web/i18n/locales/zh.json` — Add `fleet.threads.composer.suggestionsLabel` ("提示建议").

**US-008**
- `apps/web/components/approvals/ApprovalRequestPanel.vue` — Wrap decision history comments anywhere.
- `apps/web/pages/[project]/index.vue` — Give the native `<select id="board-filter-assignee">` the classes `min-w-0 max-w-full` and a `title` equal to the selected assignee's full name.
- `apps/web/components/TicketBoard.vue` — Position scroll arrows against the visible board area instead of the full column height; the arrows stay siblings of the scroll container, as `TicketBoard.spec` requires.
- `apps/web/components/fleet/FleetJobTimeline.vue` — Stack the step and timestamp line above a full-width event below the `sm` breakpoint.
- `apps/web/pages/[project]/fleet/jobs/[id]/logs.vue` — Size the log pane to the remaining viewport height so the newest followed row is visible.

**US-009**
- `apps/web/pages/[project]/fleet/jobs/[id]/logs.vue` — Keep the paused (not following) state across level and text filter changes, resetting it only on a stream or attempt change; show `fleet.logs.completed` instead of Following when the selected attempt is not the job's latest attempt or the job is in a terminal state; show Download as "Download full log" with a scope note while filters are active; hide Download when the viewer's own entry read answered 410 (`state.expired`), not only when the list summary says expired; distinguish a completed attempt from a live stream; give the stream tablist ArrowLeft and ArrowRight navigation with a single tab stop.
- `apps/web/components/fleet/FleetLogFilters.vue` — Show the 256-character search cap when the value was shortened.
- `apps/web/lib/fleet-log-query.ts` — Add an exported `isSearchTruncated(raw: unknown): boolean` that reports whether a raw `q` value exceeds the cap; `parseLogViewQuery` and its result shape stay unchanged.
- `apps/web/i18n/locales/en.json` — Add `fleet.logs.downloadFull` ("Download full log"), `fleet.logs.downloadScope` ("Filters are not applied to the download"), `fleet.logs.searchTruncated` ("Search is limited to {max} characters"), `fleet.logs.completed` ("Completed").
- `apps/web/i18n/locales/zh.json` — Add `fleet.logs.downloadFull` ("下载完整日志"), `fleet.logs.downloadScope` ("下载内容不应用筛选条件"), `fleet.logs.searchTruncated` ("搜索最多 {max} 个字符"), `fleet.logs.completed` ("已完成").

**US-010**
- `apps/web/pages/[project]/fleet/index.vue` — Read and write state filter and page through the route query.
- `apps/web/tests/pages/fleet-jobs-list.spec.ts` — Its `useRoute` mock (L35, L110, L305) gains an empty `query` and a `useRouter` stub with a `replace` spy; existing assertions keep passing.
- `apps/web/pages/[project]/search.vue` — Read and write the selected source through the `source` query parameter.
- `apps/web/pages/[project]/index.vue` — After ticket creation refresh through the loaded page count instead of page one.
- `apps/web/composables/useFleetDispatchOptions.ts` — Use the disambiguated repository label from `fleet-repo-choices` in row text.

**US-011**
- `apps/web/pages/[project]/fleet/dispatch.vue` — Block submission while ticket text is pending; refuse a disabled pinned runner; validate a snapshot of the form.
- `apps/web/components/fleet/TicketPicker.vue` — Emit `update:pending` with the typed, uncommitted text whenever it changes, and render an Add button (`fleet.dispatch.addTicket`) that commits an exact reference.
- `apps/web/components/fleet/NativeSelect.vue` — Support a per-option `disabled` flag.
- `apps/web/i18n/locales/en.json` — Add `fleet.dispatch.pendingTicketText` ("Add or clear the ticket you typed before submitting"), `fleet.dispatch.addTicket` ("Add"), `fleet.dispatch.runnerDisabledError` ("Disabled runners cannot be pinned. Choose a ready runner or automatic placement."); keep the existing `fleet.dispatch.runnerDisabled` option suffix.
- `apps/web/i18n/locales/zh.json` — Add `fleet.dispatch.pendingTicketText` ("提交前请添加或清除你输入的工单"), `fleet.dispatch.addTicket` ("添加"), `fleet.dispatch.runnerDisabledError` ("已禁用的运行器不能固定。请选择就绪的运行器或自动分配。").

**US-012**
- `apps/web/pages/[project]/timeline.vue` — Refuse a reversed range before fetching in every path that reads the date filters: `applyAndToast`, `loadMoreAndToast` and the event-type filter change.
- `apps/web/pages/admin/audit.vue` — Refuse a reversed range before fetching, including one from the URL.
- `apps/web/pages/admin/slos.vue` — Refuse a reversed range before fetching, without clearing the shown metrics.
- `apps/web/i18n/locales/en.json` — Add `common.dateRange.reversed` ("The start date must be on or before the end date").
- `apps/web/i18n/locales/zh.json` — Add `common.dateRange.reversed` ("开始日期必须早于或等于结束日期").

**US-013**
- `apps/web/pages/admin/security.vue` — Confirm the two-factor switch through `useConfirm` before sending.
- `apps/web/components/SettingsMcpCard.vue` — Show an effective-tools summary (all, none or the named count) that updates before Save.
- `apps/web/nuxt.config.ts` — Keep `lang: 'en'` only as the SSR fallback.
- `apps/web/app.vue` — Call `useHead` with a reactive `htmlAttrs.lang` from the active locale.
- `apps/web/tests/app.spec.ts` — Its harness gains `useI18n` and `useHead` stubs; existing color-mode assertions keep passing.
- `apps/web/i18n/locales/en.json` — Add `admin.security.confirmTitle` ("Change two-factor policy for every account?"), `admin.security.confirmBody` ("This applies to all users. Your current session stays signed in."), `projects.settings.mcp.effectiveAll` ("Effective tools: all advertised tools"), `projects.settings.mcp.effectiveNone` ("Effective tools: none"), `projects.settings.mcp.effectiveNamed` ("Effective tools: {count} named").
- `apps/web/i18n/locales/zh.json` — Add `admin.security.confirmTitle` ("要为所有账户更改双因素策略吗？"), `admin.security.confirmBody` ("此更改适用于所有用户。你当前的会话将保持登录。"), `projects.settings.mcp.effectiveAll` ("生效工具：全部公开的工具"), `projects.settings.mcp.effectiveNone` ("生效工具：无"), `projects.settings.mcp.effectiveNamed` ("生效工具：{count} 个指定工具").

### Seams

- US-001 → US-002, US-003, US-004. Consumers call `focusFirstInvalid` or `focusById` from `~/lib/focus-target`. Each consumer AC enters through the component's user action (submit, click or key) with the helper replaced by a spy and asserts the spy was called with the expected argument.
- US-005 internal: `FleetJobTimeline` emits `retry`; the job page consumes it. The AC mounts the page with the real timeline, fails the first event read, clicks Retry and asserts `loadEventsFrom`'s request is repeated once.
- US-001 → every existing `FormField` consumer. The wiring AC mounts a real consumer (`CreateUserDialog`) with the real primitives and asserts the rendered `for`, `id`, `aria-invalid` and `aria-describedby`.

## Acceptance Criteria

### US-001

1. [unit] Inside a `FormField` named `email`, the rendered `FormLabel` has a `for` attribute equal to the `id` of the element rendered by `FormControl`.
2. [unit] A `FormField` given `id="user-email"` renders its control with `id="user-email"`.
3. [unit] With an error message present, the control rendered by `FormControl` has `aria-invalid="true"` and `aria-describedby` equal to the `FormMessage` element's `id`.
4. [unit] With no error message, the control has no `aria-invalid` and no `aria-describedby` attribute.
5. [unit] `FormMessage` with an error renders `role="alert"` and `id` equal to the field id followed by `-message`.
6. [unit] `FormLabel`, `FormControl` and `FormMessage` rendered outside any `FormField` render without `for`, `id` or aria attributes and without throwing.
7. [unit] Inside a `FormField` with an error, a control given its own `id="x"` and `aria-describedby="y"` keeps both values, and a `FormLabel` given `for="x"` keeps it.
8. [unit] `focusFirstInvalid` given a root whose `querySelector('[aria-invalid="true"]')` returns an element calls that element's `focus` once and returns true.
9. [unit] `focusFirstInvalid` given null, a root whose query returns null, or a root without a `querySelector` function returns false without throwing.
10. [unit] `focusById('x', doc)` calls `focus` on the element `doc.getElementById('x')` returns and returns true; it returns false when the element is missing.
11. [unit] Submitting `CreateUserDialog` with all fields blank sends no request and calls `focusFirstInvalid` with the form element.
12. [unit] Submitting `CreateUserDialog` with all fields blank renders `aria-invalid="true"` on the email, name and password inputs.
13. [unit] Submitting `ScheduleEditDialog`, `BudgetEditDialog` (empty amount) or `AddRepoDialog` blank sends no request and calls `focusFirstInvalid` with that dialog's form element.
14. [unit] `AddSkillSourceDialog` refused by the API keeps the entered URL, ref and path values in their inputs.
15. [unit] A `FormControl` whose child is the radix-vue `Select` root, or which is given `:wire="false"`, renders its child without added `id` or aria attributes and without a Vue extraneous-attrs warning.

### US-002

1. [unit] Submitting the reset password page with both fields empty sends no request and renders `aria-invalid="true"` on `newPassword` with `aria-describedby` naming an element with `role="alert"`.
2. [unit] Submitting the reset password page with both fields empty calls `focusById` with `newPassword`.
3. [unit] On the reset password page a mismatched confirmation renders `aria-invalid="true"` on `confirmNewPassword` and no error on `newPassword` once it is valid.
4. [unit] Submitting `RoleEditorDialog` with Key and Name empty sends no request, marks `role-key` and `role-name` invalid and calls `focusById` with `role-key`.
5. [unit] The `RoleEditorDialog` wildcard entry input has `aria-label` equal to `admin.roles.entries.label`.
6. [unit] A `RoleEditorDialog` submission refused by the API keeps the selected permissions.
7. [unit] Submitting a new-policy `ApprovalPolicyDialog` with an empty pattern string and `keys=[]` sends no request and shows `approvals.policies.validation.patternRequired` linked to `policy-pattern` through `aria-describedby`.
8. [unit] The same empty-pattern submission with keys loaded also sends no request, calls `focusById` with `policy-pattern`, and keeps the selected role and mode.
9. [unit] A freshly opened new-policy `ApprovalPolicyDialog` with keys loaded and an empty pattern shows neither `validation.pattern` nor `validation.patternRequired`.
10. [unit] A non-empty pattern with `keys=[]` is still sent, as the dialog documents.
11. [unit] Activating Next on the `CreateAgentDialog` first step with Name and Slug empty marks both inputs invalid and calls `focusById` with `create-agent-name`, the explicit `FormField` id of the Name field.
12. [unit] The project wizard on first render shows no `role="alert"` error for Name, Slug or Key.
13. [unit] After the wizard Name input is blurred empty, its error is shown and the input has `aria-invalid="true"`.
14. [unit] Submitting the wizard with Name empty calls `focusFirstInvalid` with the form element.

### US-003

1. [unit] The `SettingsDispatchCard` profiles text input has `aria-labelledby` equal to `settings-dispatch-profiles-heading`, the id of the card's heading.
2. [unit] The `SettingsKnowledgeCard` patterns textarea has an `id` equal to the `for` of its visible label and `aria-describedby` naming the syntax guidance element.
3. [unit] The `SettingsProviderKeysCard` provider `SelectTrigger` has `aria-labelledby` naming the element that shows the provider label text, and no key value appears in that element.
4. [unit] The labels page inline rename input for a label named `bug` has `aria-label` equal to `labels.form.renameLabel` with `name` `bug`.
5. [unit] After Save or Cancel of an inline rename of label `l1`, `focusById` is called with `label-edit-l1`.
6. [unit] In `ApprovalRequestPanel`, Reject with a 2,001-character comment sends no request, sets `aria-invalid="true"` on `approval-request-comment` and links it to the error through `aria-describedby`.
7. [unit] In `ApprovalRequestPanel`, after that error, replacing the comment with a 10-character reason removes the error element and the `aria-invalid` attribute without another submission.
8. [unit] In `ApprovalRequestPanel`, an invalid decision calls `focusById` with `approval-request-comment`.
9. [unit] Regression guard: a 2,000-character comment after trimming is accepted and 2,001 is refused.
10. [unit] Submitting dispatch with Max cost `10001` sends no request and calls `focusFirstInvalid` with the form element.

### US-004

1. [unit] Activating Latest in `ThreadTimeline` calls `focus` on the `thread-timeline` viewport element (the test assigns a `focus` spy to that fake node), which has `aria-label` equal to `fleet.threads.timeline.transcriptLabel`.
2. [unit] Regression guard: content arriving while the composer is focused does not call `focus` on the viewport.
3. [unit] Activating Next page in `ApprovalRequestInbox` calls `focusById` with `approval-inbox-results-heading`, an `h2` with `tabindex="-1"`.
4. [unit] Regression guard: a background refresh of `ApprovalRequestInbox` does not call `focusById`.
5. [unit] On the All tab, after a decision on request `r1` and the reload that follows, `focusById` is called with `approval-request-summary-r1`.
6. [unit] On the Pending tab, after a decision on `r1` and a reload that no longer lists it, `focusById` is called with `approval-inbox-results-heading`.
7. [unit] Activating Clear filters on the ticket board calls `focusById` with `board-search`.
8. [unit] Activating Clear filters on run history calls `focusById` with `fleet-jobs-results-heading`, an `h2` with `tabindex="-1"`.
9. [unit] Activating Next page on run history calls `focusById` with `fleet-jobs-results-heading`.
10. [unit] Opening the cancel confirmation in `FleetRunInspector` calls `focusById` with `fleet-run-inspector-keep-running`; dismissing it calls `focusById` with `fleet-run-inspector-cancel`.
11. [unit] When `EnrollmentTokenDialog` shows a created token, `focusById` is called with `enrollment-token-result-heading`, and the token value is not inside any element with `aria-live`.

### US-005

1. [unit] The job page whose first event read fails renders `FleetJobTimeline` with an inline error and a `common.retry` button and without the empty copy.
2. [unit] Activating that Retry repeats the event request once and, when it answers with zero rows, the timeline shows the empty copy.
3. [unit] The job page keeps already loaded timeline rows when a later page read fails, and shows the inline error with Retry below them.
4. [unit] `ProjectMembersPanel` whose member read is refused shows `projects.members.unavailable` and shows neither a member count nor "No members yet".
5. [unit] `ProjectMembersPanel` with an empty agent catalog shows `projects.members.noAgentsExist` and not `projects.members.noAgents`.
6. [unit] `ProjectMembersPanel` with agents all assigned keeps showing `projects.members.noAgents`.
7. [unit] The model-access page Profiles tab with a successful empty inventory shows `fleet.modelAccess.profilesEmpty`; a failed load keeps the existing error state.
8. [unit] The memory page with an active text filter and an empty successful answer shows `common.filteredEmpty` and a `common.clearFilters` button, not the empty-project copy.
9. [unit] Activating that clear-filters button resets the text filter and reloads.
10. [unit] The memory page with no filters and an empty successful answer shows the existing empty-project copy.
11. [unit] A failed background refresh on run history keeps the listed rows and shows `common.staleSince` with a `common.retry` button.
12. [unit] A successful retry after that failure removes the stale notice and does not call `focus` on any element.

### US-006

1. [unit] The ticket page without `ticket.update` does not render Edit, and pressing E does not enter edit mode.
2. [unit] The ticket page with `ticket.update` renders Edit and pressing E enters edit mode.
3. [unit] The ticket page without `comment.create` does not render the new comment composer.
4. [unit] After a `deleted` live event the existing `ticket-deleted-notice` block shows `tickets.live.deletedReadOnly` and a link to the board labelled `tickets.live.backToBoard`.
5. [unit] After a `deleted` live event Edit, the comment composer and the watch control are not rendered and pressing E does not enter edit mode.
6. [unit] After a `deleted` live event during an edit, the unsaved title stays visible as read-only text.
7. [unit] The settings page without `project.update` disables Save in the General card and shows `common.noPermission`.
8. [unit] The settings page without `project.delete` does not render Delete project.
9. [unit] The settings page with both grants renders an enabled Save and Delete project.
10. [unit] The KB page without `kb.optimize` disables Optimize and shows `common.noPermission`; with it, Optimize is enabled.
11. [unit] The project wizard before creation renders steps after Basics as non-interactive items with `aria-disabled="true"` and the reason `projects.wizard.stepLocked`.

### US-007

1. [unit] In `ThreadComposer` with draft `abcd` and a textarea stub at `selectionStart` = `selectionEnd` = 1, Shift+Enter sets the draft to `a\nbcd`, sends nothing, and after `nextTick` calls the stub's `setSelectionRange` with `(2, 2)`.
2. [unit] In `ThreadComposer` with a textarea stub at `selectionStart` 1 and `selectionEnd` 3 in `abcd`, Shift+Enter sets the draft to `a\nd` and calls `setSelectionRange` with `(2, 2)`.
3. [unit] In `ThreadComposer` with the suggestion list open, the textarea has `aria-controls` equal to the list's `id`, and the list has `role="listbox"` and an accessible name `fleet.threads.composer.suggestionsLabel`.
4. [unit] Escape with suggestions open closes the list and removes `aria-controls` and `aria-activedescendant` from the textarea.
5. [unit] In `ApprovalRequestInbox`, a comment typed on request A survives collapsing and reopening A.
6. [unit] A comment typed on request A is not shown on request B.
7. [unit] The kept comment for request A is cleared after A settles.
8. [unit] In `FleetJobOpenItems`, a typed ruling reason for item A survives a background reload that returns unchanged items.
9. [unit] When a reload returns item A as `applied` while A holds a typed reason, the reason stays visible as copyable text and submit is disabled; an `applied` item with no typed reason renders no form.
10. [unit] On the ticket page with the title editor open, an Escape keydown whose target is not inside a `data-ticket-editor` element (the comment composer) keeps the title editor open.
11. [unit] On the ticket page with the title editor open, an Escape keydown whose target is inside the `data-ticket-editor` title editor closes it.
12. [unit] In `TicketHeader`, Enter with `isComposing` true does not emit a save.
13. [unit] In `TicketHeader`, Enter with `isComposing` false emits save once.

### US-008

1. [unit] A decision history comment in `ApprovalRequestPanel` renders in an element whose class list includes `break-all` or `[overflow-wrap:anywhere]`, and the comment text is unchanged.
2. [unit] The board assignee `<select id="board-filter-assignee">` has the classes `min-w-0` and `max-w-full` and a `title` equal to the selected assignee's full name.
3. [unit] `TicketBoard` renders its scroll arrows inside a container positioned with `sticky` at the top of the visible board, not centred on the column height.
4. [unit] `FleetJobTimeline` rows render the step and timestamp in a line that is full width below the `sm` breakpoint (`flex-col sm:flex-row`), with the event text after it.
5. [unit] The log viewer pane has a height bound to the remaining viewport (a `calc` or `dvh` based class) instead of a fixed height.

### US-009

1. [unit] With the log viewer not following, applying a level or text filter keeps it not following and does not show `fleet.logs.following`.
2. [unit] After that filter change the existing `fleet.logs.jumpToLatest` button is still shown, and activating it resumes following.
3. [unit] With attempt 1 selected while attempt 2 is the job's latest running attempt, the viewer shows `fleet.logs.completed` instead of `fleet.logs.following`.
4. [unit] With an active filter the download control reads `fleet.logs.downloadFull` and `fleet.logs.downloadScope` is shown.
5. [unit] With no active filter the download control keeps the existing label.
6. [unit] When the selected stream answers 410, the download control is not rendered.
7. [unit] Selecting a valid stream after a 410 renders the download control again.
8. [unit] `isSearchTruncated` returns true for a 257-character search and false for a 256-character one.
9. [unit] A truncated search shows `fleet.logs.searchTruncated` with `max` 256 in the filters, and the field, URL and request carry the same 256-character value.
10. [unit] ArrowRight on the focused stream tab selects the next stream and calls `focusById` with that tab's id `fleet-log-tab-<stream>`, and only the selected tab has `tabindex="0"`.

### US-010

1. [unit] On run history, choosing state Failed and page 2 writes `state=FAILED` and `page=2` to the route query.
2. [unit] Mounting run history with `state=FAILED&page=2` requests `state=FAILED` and `current=2`.
3. [unit] Mounting run history with an unknown state value requests the unfiltered first page.
4. [unit] On the search page, choosing source Tickets writes `source=tickets` to the route query alongside `q`.
5. [unit] Mounting the search page with `q=x&source=tickets` shows only the Tickets group.
6. [unit] Mounting the search page with a source the viewer cannot read shows all available sources.
7. [unit] After creating a ticket with two board pages loaded, the board refresh requests both pages and keeps the page-two match visible.
8. [unit] Run history rows for two repositories both named `demo/web` on different hosts show distinct labels equal to the `fleet-repo-choices` labels.
9. [unit] A run history row for a uniquely named repository shows the name without a host.

### US-011

1. [unit] Dispatch with ticket `PULSE-42` selected and `TicketPicker` having emitted `update:pending` with `PULSE-43` sends no request on submit and shows `fleet.dispatch.pendingTicketText`.
2. [unit] Activating `fleet.dispatch.addTicket` with an exact reference adds it to the selection and clears the text.
3. [unit] After clearing the typed text, submission sends only `PULSE-42`.
4. [unit] `NativeSelect` renders an option with `disabled: true` as a disabled `<option>`.
5. [unit] Dispatch lists a disabled runner as a disabled option in the pin selector.
6. [unit] When a pinned runner becomes disabled after selection, dispatch shows `fleet.dispatch.runnerDisabledError` and sends no request on submit.
7. [unit] An offline but enabled runner stays selectable.
8. [unit] A submission started with an invalid Max cost that is corrected to `3.25` while validation runs sends no request.
9. [unit] A subsequent explicit submit with `3.25` sends one request carrying `3.25`.

### US-012

1. [unit] `dateRangeError('2026-12-15', '2026-12-10')` returns `'reversed'`.
2. [unit] `dateRangeError('2026-12-10', '2026-12-10')` and `dateRangeError('2026-12-10', '2026-12-15')` return null.
3. [unit] `dateRangeError` returns null when either bound is empty.
4. [unit] The Timeline page with From `2026-12-15` and To `2026-12-10` sends no events request and keeps the previously shown events.
5. [unit] The Timeline page with a reversed range marks both date inputs `aria-invalid="true"`, each with `aria-describedby` naming one element showing `common.dateRange.reversed`.
6. [unit] The Audit log page mounted with a reversed range in the URL sends no request and shows `common.dateRange.reversed`.
7. [unit] The Audit log page with a reversed range keeps the last valid table.
8. [unit] The Service objectives page with a reversed range sends no request and keeps the metric cards of the last valid window.
9. [unit] Correcting a reversed range on the Timeline page removes the error and sends one request.
10. [unit] With a reversed range on the Timeline page, activating Load more sends no request and appends no rows.

### US-013

1. [unit] Activating the two-factor switch on the security page calls `useConfirm().confirm` with `admin.security.confirmTitle` and `admin.security.confirmBody`.
2. [unit] When the confirmation resolves false, no PATCH is sent and the switch shows its previous state.
3. [unit] When the confirmation resolves true, one PATCH is sent with the new value.
4. [unit] A new MCP server form shows `projects.settings.mcp.effectiveAll`.
5. [unit] Clearing all-tools with two named tools selected shows `projects.settings.mcp.effectiveNamed` with `count` 2 before Save.
6. [unit] Clearing all-tools with no tools selected shows `projects.settings.mcp.effectiveNone`.
7. [unit] `app.vue` calls `useHead` with `htmlAttrs.lang` equal to `zh` while the `zh` locale is active, and the value becomes `en` after the locale switches to `en`.
