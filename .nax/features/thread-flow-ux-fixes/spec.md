# SPEC: Thread flow UX fixes before 0.5.16

## Summary

Four web-only fixes to the thread page that #711 (thread-flow-ux) shipped, found in the 0.5.16 pre-release review and the koda-test live check of 2026-12-21: the flow status driver stops re-reading the flow list on every project job event when the thread has no flow; the flow strip's stage chips show each stage's state; the collapsed side panel rail fits its labels, its toggle's accessible name matches its visible text, and collapsing or expanding keeps keyboard focus on the panel control; and the page opens scrolled to the newest item so the flow strip is not hidden behind the sticky composer.

## Motivation

Live check on koda-test at 425e99fb (1440x900 and 390x844 viewports) and the pre-release review (projects/koda/koda-review-v0.5.15-unreleased-2026-12-21.md) found:

- M3: `useThreadFlowStatusDriver().notifyFleetJob()` returns early only for `done` and `stopped`. With no flow on the thread, `status.value` is `null`, so every `onFleetJob` event of the whole project schedules a full flow-list read (coalesced to one per 2 s). Before #711 the page reacted only to its own handoff jobs.
- LC-1: the page container `[data-testid="thread-page"]` is the scroller at the wide breakpoint (scrollHeight 920, clientHeight 755 in the live check) and opens at scrollTop 0. The flow strip renders after the timeline and before the sticky composer, so the newest item is hidden under the composer until the reader scrolls.
- LC-2: every stage chip renders with the same classes; only `aria-current` marks a stage. The `done` / `current` / `pending` / `failed` / `waiting` state that `threadFlowStatus` computes in `apps/web/lib/thread-flow-status.ts` is never drawn, so the strip cannot show which step failed or which are done.
- LC-3: the collapsed rail is 44 px wide (`w-11` on the rail, `lg:w-11` on the page). Its buttons carry text ("Expand", "Flow stopped"), which overflow and are cut off at the right edge of the viewport.
- LC-4: the header toggle sits inside the header that `v-show` hides when collapsed, so pressing it drops focus to `<body>`. Its `aria-label` "Toggle spec panel" does not contain its visible text "Collapse" (label-in-name).

## Design

Every change is in `apps/web`. No API, runner or protocol change.

### Integration

Read-only symbols (verified on main 425e99fb):

- `threadFlowStatus` and `FlowStageView` in `apps/web/lib/thread-flow-status.ts`: `FlowStageView = { stage: FlowStage; state: 'done' | 'current' | 'pending' | 'failed' | 'waiting' }`. `ThreadFlowStatus.stages` is the ordered list of four stages `SPEC_REVIEW`, `PLAN`, `RUN`, `REVIEW` (labels "Spec review", "Plan", "Run", "Review" via `fleet.flows.step.<stage>`).
- `useThreadFlowStatus(slug, threadId)` returns `{ status, refresh }`; `status` is `null` while no flow has been read for the thread.
- `ThreadTimeline` exposes `follow()` (scrolls its own `[data-testid="thread-timeline"]` viewport to the bottom and resumes following).

Mutated symbols. The baseline exists only to locate the code; it is never the interface to implement.

- `useThreadFlowStatusDriver(slug, threadId, messages)` in `apps/web/composables/useThreadFlowStatus.ts`, function `notifyFleetJob`.
  - Baseline: returns early when `status.value?.kind` is `done` or `stopped`, otherwise calls `schedule()`.
  - Target: also returns early when `status.value` is `null`. A `null` status also follows a failed initial read and a flow started from `ThreadStartFlow` before its first note; both now recover through the system-note watcher, `notifyResync()` or a remount rather than through job events, which is accepted (a few seconds' delay for a new flow). `notifyResync()`, the mount-time `schedule()`, the poll for running kinds and the `systemCount` watcher are unchanged; the watcher is what picks up a first flow, because the API writes a "flow started" system note to the thread when a flow starts.
- `ThreadFlowStrip.vue` (`apps/web/components/fleet/threads/ThreadFlowStrip.vue`), stage row.
  - Baseline: `<div class="mb-2 flex items-center gap-2" :aria-label="t('fleet.threads.flowStrip.stages')">` holding one `<span class="rounded-full border border-border px-2 py-0.5 text-xs">` per stage with `aria-current="step"` on `current`, `failed` and `waiting`.
  - Target: the same `div` (it keeps the `mb-2` class and the `aria-label`) gains `role="list"`. Each chip stays a `span` whose base classes are `rounded-full border px-2 py-0.5 text-xs` (no border colour in the base; `border-border` moves to the per-state classes below), and gains `role="listitem"`, `data-testid="thread-flow-stage"` and `data-state="<state>"`; `aria-current` keeps its current rule. A chip holds two children: a `span` with `data-testid="thread-flow-stage-label"` and the stage label, and a `span` with class `sr-only` and the text `t('fleet.threads.flowStrip.stageState.<state>')`. Classes per state, added to the base, from semantic tokens only, written as literal strings in the `.vue` file or `apps/web/lib/thread-flow-status.ts` so Tailwind's content scan sees them:

    | state | classes added to the chip |
    |:--|:--|
    | `done` | `border-border bg-muted text-muted-foreground` |
    | `current` | `border-primary bg-primary text-primary-foreground` |
    | `waiting` | `border-primary text-primary` |
    | `failed` | `border-destructive text-destructive` |
    | `pending` | `border-dashed border-border text-muted-foreground` |

- `ThreadSpecPanel.vue` (`apps/web/components/fleet/threads/ThreadSpecPanel.vue`).
  - Baseline: header `Button` with `data-testid="thread-panel-toggle"`, `:aria-label="t('fleet.threads.panel.toggle')"`, `:aria-expanded="!collapsed"`, text `Collapse`/`Expand`; collapsed `aside` class `w-11 items-center gap-1`; rail `[data-testid="thread-panel-rail"]` with `thread-panel-rail-expand`, `thread-panel-needs-you`, todo and flow buttons that call `expandPanel()`.
  - Target: the toggle has no `aria-label` (its accessible name is its visible text) and keeps `aria-expanded`. The collapsed `aside` uses `w-24` instead of `w-11`. Every rail button gains the classes `h-auto w-full whitespace-normal` so a label wraps inside the rail. Focus handoff: when the panel's own toggle collapses it, once the `collapsed` prop has become `true` and the DOM has updated (`nextTick`), the rail-expand control is focused; when a rail button expands it, once `collapsed` has become `false` and the DOM has updated, the header toggle is focused. A `collapsed` change that no panel control started (the page restoring a saved state, a parent setting it) moves no focus. Mechanism: the toggle and rail click handlers record which control started the change, emit `update:collapsed`, and only then schedule a `nextTick()` that clears the record if no `collapsed` change has consumed it (scheduling it after the emit keeps it behind the parent's update flush). A `watch` on the `collapsed` prop with `{ flush: 'post' }` consumes and clears the record, then defers the focus call itself with `void nextTick().then(...)`, because the header's `v-show` display change is applied in the same post-flush queue and the toggle is still hidden when the watcher runs. A refused update therefore cannot steal focus later. The focus target is the control's root element (`$el.focus()`), as `ThreadSpecApprovalBar`'s `focusStart()` already does.
- `apps/web/pages/[project]/threads/[id].vue`.
  - Baseline: the wide `FleetThreadsThreadSpecPanel` class is `specPanelCollapsed ? 'lg:w-11' : 'lg:w-[32rem]'`; the root `div[data-testid="thread-page"]` has no ref; `timelineHandle.value?.follow()` runs after `onFlowStarted`, `onSend`, `onAnswer` and `onDecideApproval`.
  - Target: the collapsed class is `lg:w-24`. The root `div` gets a template ref, and a page function `followPage()` sets that element's `scrollTop` to its `scrollHeight` after `nextTick()`. `followPage()` runs (a) once, when `controller.transcriptLoading` changes from `true` to `false` with `controller.messages` non-empty (production always starts with `transcriptLoading` true, so this is a transition, not an immediate check at mount); (b) in each of the four places that call `timelineHandle.value?.follow()`; and (c) when `flowStatus` changes from `null` to non-null and the page element was within 48 px of its bottom before the strip rendered, because the flow strip renders only once the flow status has been read and that read can finish after the transcript. For (c) a default (pre-flush) `watch` on `flowStatus` computes `scrollHeight - clientHeight - scrollTop <= 48` while the DOM is still the old one, then `await nextTick()` and sets `scrollTop` to the new `scrollHeight`. Messages that arrive later without an own action do not call it, so a reader who scrolled up stays where they are. The first-load follow uses `watch(..., { flush: 'post' })` and sets `scrollTop` synchronously in the callback; the four action follows call `followPage()` after `nextTick()`. `followPage()` reads the element through optional chaining, so a missing element is a no-op.

### Failure Handling

| case | behaviour |
|:--|:--|
| rail-expand element has no `focus` function | the focus handoff does nothing and does not throw |

## Out of Scope

- A flow waiting for approval still reads "Starting — nothing needed from you"; tracked in #714.
- Stopping a flow does not cancel its running step job; tracked in #715.
- The builtin-explore gate ignoring runner labels; tracked in #713.
- The Publish dialog's draft-PR default; tracked in #716.
- Other review LOWs stay open: Needs-you pager keyed by index, `ThreadControls` menu items using `@click`, raw step names and English fragments in `ThreadMessage` system notes, the stage-change live region, pruning the module-level maps in `useThreadFlowStatus.ts`.
- The collapsed rail's needs-you, todo and flow buttons keep `aria-label`s ("Needs you", "Todo progress", "Flow status") that do not contain their visible text; only the header toggle's accessible name changes here.
- US-001 only: job events no longer retry a failed initial flow read while the status is `null`; recovery is the system-note watcher, `notifyResync()` or a remount.
- The `fleet.threads.panel.toggle` locale key stays in both locale files although the toggle no longer reads it.
- No change to the 390 px phone layout beyond what `followPage()` does on the page container.
- No API, runner, protocol or `.changeset/` change in this run; the changesets are committed with this spec.

## Stories

### US-001: Flow status driver ignores job events while the thread has no flow

Workdir: apps/web. No dependencies.

`notifyFleetJob()` returns before scheduling a refresh when `status.value` is `null`; the existing early return for `done` and `stopped` stays.

### US-002: Flow strip stage chips show each stage's state

Workdir: apps/web. No dependencies.

Render the stage row as a list whose chips carry `data-state`, state classes, a label child and a visually hidden state text, with new `fleet.threads.flowStrip.stageState.*` keys in English and Chinese.

### US-003: Collapsed rail fits its labels and the panel control keeps focus

Workdir: apps/web. No dependencies.

Widen the collapsed rail to `w-24` (panel and page), let rail buttons wrap, drop the toggle's `aria-label`, and hand focus between the header toggle and the rail-expand control when a panel control collapses or expands the panel.

### US-004: Thread page opens at the newest item

Workdir: apps/web. Depends on US-003.

Add the `thread-page` ref and `followPage()`; call it once after the first transcript load and next to each existing `timelineHandle.value?.follow()` call.

### Context Files

**US-001**
- `apps/web/composables/useThreadFlowStatus.ts`
- `apps/web/tests/composables/use-thread-flow-status.spec.ts`

**US-002**
- `apps/web/components/fleet/threads/ThreadFlowStrip.vue`
- `apps/web/lib/thread-flow-status.ts`
- `apps/web/tests/components/thread-flow-strip.spec.ts`
- `apps/web/i18n/locales/en.json`
- `apps/web/i18n/locales/zh.json`

**US-003**
- `apps/web/components/fleet/threads/ThreadSpecPanel.vue`
- `apps/web/components/fleet/threads/ThreadSpecApprovalBar.vue`
- `apps/web/tests/components/thread-spec-panel.spec.ts`
- `apps/web/pages/[project]/threads/[id].vue`
- `apps/web/tests/pages/threads-detail-page.spec.ts`

**US-004**
- `apps/web/pages/[project]/threads/[id].vue`
- `apps/web/components/fleet/threads/ThreadTimeline.vue`
- `apps/web/tests/pages/threads-detail-page.spec.ts`
- `apps/web/tests/helpers/mount-sfc.ts`

### Modifies

**US-002**
- `apps/web/tests/components/thread-flow-strip.spec.ts` — test "AC-15: running PLAN has four stage labels and PLAN is current" reads the current chip's whole text with `app.textOf(current)` and expects `Plan`; the chip now also holds the visually hidden state text, so the assertion reads the chip's `[data-testid="thread-flow-stage-label"]` child instead. The invariant kept: four stage chips, and the current one is labelled `Plan`.

**US-003**
- `apps/web/tests/pages/threads-detail-page.spec.ts` — test "AC-8: a collapsed wide panel uses the 44px rail width at the wide breakpoint" expects the panel class to contain `lg:w-11`; the collapsed width is now `lg:w-24`. Rename the test title from "44px rail width" to "rail width". The invariant kept: a collapsed panel uses the rail width class and not `lg:w-[32rem]`.

**US-004**
- `apps/web/tests/pages/threads-detail-page.spec.ts` — the `mountPage` harness builds `transcriptLoading` as `ref(over.transcriptLoading ?? false)` and does not return it; return that ref (and the `messages` ref it already returns) so a test can finish the first load; let the test change the `useThreadFlowStatus` status ref after mount; and let a test read and set `scrollTop` / `scrollHeight` on the `[data-testid="thread-page"]` node. No existing assertion changes.

### Seams

None. Every story changes one component or composable and its own tests; no story calls a symbol another story adds.

## Acceptance Criteria

### US-001

1. [unit] With the flows list for the thread empty (so `status.value` stays `null` after the initial read), calling `notifyFleetJob()` three times and advancing fake timers by 2 seconds starts no flows-list request after the initial read.
2. [unit] With `status.value` `null`, after the 2-second window, appending a message with role `system` to the driver's `messages` ref starts exactly one flows-list request.
3. [unit] With `status.value` `null`, after the 2-second window, calling `notifyResync()` starts one flows-list request.
4. [unit] With a flow in state `RUNNING` (status kind `running`), calling `notifyFleetJob()` after the 2-second window starts one flows-list request.

### US-002

`ThreadFlowStrip` draws the `stages` it is given; it does not derive states. In these criteria "the PLAN status" is a running status whose `stages` are `SPEC_REVIEW` `done`, `PLAN` `current`, `RUN` `pending`, `REVIEW` `pending`.

1. [unit] For the PLAN status, `ThreadFlowStrip` renders four `[data-testid="thread-flow-stage"]` chips whose `data-state` values are, in order, `done`, `current`, `pending`, `pending`.
2. [unit] For the PLAN status, the chip with `data-state="current"` has a class containing `bg-primary` and `text-primary-foreground`.
3. [unit] For the PLAN status, the chip with `data-state="done"` has a class containing `bg-muted`.
4. [unit] For the PLAN status, each chip with `data-state="pending"` has a class containing `border-dashed`.
5. [unit] For a stopped status whose `stages` are `SPEC_REVIEW` `failed` and the other three `pending`, the first chip has `data-state="failed"` and a class containing `text-destructive`.
6. [unit] For a `waiting_merge` status whose `stages` are three `done` and `REVIEW` `waiting`, the `REVIEW` chip has `data-state="waiting"` and a class containing `text-primary` and not `bg-primary`.
7. [unit] For the PLAN status, the `current` chip contains a child with class `sr-only` whose text is the English value of `fleet.threads.flowStrip.stageState.current`, "current step".
8. [unit] The stage row element whose `aria-label` is "Flow stages" has `role="list"`, and every stage chip has `role="listitem"`.
9. [unit] In `en.json`, `fleet.threads.flowStrip.stageState` has the keys `done`, `current`, `pending`, `failed` and `waiting` with the values "done", "current step", "not started", "stopped here" and "waiting".
10. [unit] In `zh.json`, each of the five `fleet.threads.flowStrip.stageState` keys has a non-empty value that differs from its English value.

### US-003

1. [unit] An expanded collapsible `ThreadSpecPanel` renders `[data-testid="thread-panel-toggle"]` with no `aria-label` prop, `aria-expanded` true and the text "Collapse".
2. [unit] A collapsed collapsible `ThreadSpecPanel` renders its `aside` with a class containing `w-24` and not `w-11`.
3. [unit] A collapsed panel with `rail` `{ needsYou: 2, todo: { done: 1, total: 3 }, flowKind: 'stopped' }` renders each of the four rail controls (`[data-testid="thread-panel-rail-expand"]`, `[data-testid="thread-panel-needs-you"]`, and the controls whose `aria-label` is the English `fleet.threads.panel.todo` and `fleet.threads.panel.flow` value, all inside `[data-testid="thread-panel-rail"]`) with a class containing `whitespace-normal` and `w-full`.
4. [unit] With a `Button` stub that, in its `onMounted`, assigns a `focus` spy onto its own root element (keyed by the element's `data-testid`), clicking `[data-testid="thread-panel-toggle"]` on an expanded panel, then setting the `collapsed` prop to `true` with no await between the click and the prop change, and letting the harness `settle()`, calls `focus()` on the `[data-testid="thread-panel-rail-expand"]` element once.
5. [unit] Clicking `[data-testid="thread-panel-rail-expand"]` on a collapsed panel, then setting the `collapsed` prop to `false` with no await between the click and the prop change (using a `Button` stub that assigns a `focus` spy onto its own root element in its `onMounted`), and letting the harness `settle()`, calls `focus()` on the `[data-testid="thread-panel-toggle"]` element once.
6. [unit] Clicking `[data-testid="thread-panel-needs-you"]` on a collapsed panel, then setting `collapsed` to `false` with no await between the click and the prop change (using a `Button` stub that assigns a `focus` spy onto its own root element in its `onMounted`), and letting the harness `settle()`, calls `focus()` on the `[data-testid="thread-panel-toggle"]` element once.
7. [unit] Setting the `collapsed` prop from `false` to `true` without clicking any panel control, then letting the harness `settle()`, calls `focus()` on neither `[data-testid="thread-panel-rail-expand"]` nor `[data-testid="thread-panel-toggle"]`.
8. [unit] Clicking `[data-testid="thread-panel-toggle"]` on an expanded panel while the parent never changes `collapsed`, letting the harness `settle()`, then setting `collapsed` from `false` to `true` and letting it `settle()` again, calls `focus()` on no panel control.
9. [unit] When the `[data-testid="thread-panel-rail-expand"]` element has no `focus` function, clicking the toggle and then setting `collapsed` to `true` and letting the harness `settle()` throws no error and still renders the rail.
10. [unit] The thread page renders the wide spec panel with a class containing `lg:w-24` and not `lg:w-11` when the saved panel state is collapsed.

### US-004

1. [unit] Mounting the thread page with `transcriptLoading` true, then setting it to false with one message in the transcript and letting the harness `settle()`, sets the `[data-testid="thread-page"]` element's `scrollTop` to its `scrollHeight`.
2. [unit] After that first load, setting the page element's `scrollTop` to 0 and appending a new assistant message to the transcript leaves `scrollTop` at 0 after the harness `settle()`.
3. [unit] After the composer's send resolves through `onSend`, the page element's `scrollTop` equals its `scrollHeight` after the harness `settle()`.
4. [unit] After the panel's approval bar emits `started`, the page element's `scrollTop` equals its `scrollHeight` after the harness `settle()`.
5. [unit] After `onAnswer` resolves for an open question, the page element's `scrollTop` equals its `scrollHeight` after the harness `settle()`.
6. [unit] After `onDecideApproval` resolves for a pending approval, the page element's `scrollTop` equals its `scrollHeight` after the harness `settle()`.
7. [unit] With the transcript loaded and the page element's `scrollHeight` 900, `clientHeight` 700 and `scrollTop` 200 set before the change, changing the flow status from `null` to a running status and then raising `scrollHeight` to 1000 sets `scrollTop` to 1000 after the harness `settle()`.
8. [unit] With the transcript loaded and the page element's `scrollHeight` 900, `clientHeight` 700 and `scrollTop` 100 set before the change, changing the flow status from `null` to a running status and then raising `scrollHeight` to 1000 leaves `scrollTop` at 100 after the harness `settle()`.
