# SPEC: Thread page shows flow progress, compact chrome and a working right panel

Closes: #708, #709, #710

## Summary

The project thread page (`apps/web/pages/[project]/threads/[id].vue`) tells the person what a flow is doing and
what, if anything, they must do. A flow status strip above the composer shows the flow's stages, the current step,
its elapsed time and cost, and one plain status: running with nothing needed, needs you, waiting for merge, stopped
with its reason and a way to start again, or done with the pull request. Flow system notes render as short
sentences with links instead of raw ids. The header shrinks to two rows: a three-dot menu holds Raise spending cap,
Move and Archive, the cost becomes a menu button with a thread/flow breakdown, and End session sits on the session
status line. The mode control moves into the composer's bottom row, the bottom Costs panel goes away (its
auto-approve control moves to the Flow tab when the thread has a spec panel), and the transcript follows the
person's own actions. On wide screens the right panel can collapse, keeps its tabs and action bar pinned, and holds a
"Needs you" section (open question, actions, approvals, flow questions) and the Todo list. Web only: no API,
protocol or database change.

The agreed look is the mock `projects/koda/thread-ux-708-710-mock.html` in the owner's workspace (approved by the
owner on 2026-12-20, including one Needs you item at a time on narrow screens). This spec is the contract; the mock is
illustration only. One deliberate difference: the mode control keeps its existing segmented Read / Ask / Full buttons
(moved into the composer row) instead of the mock's dropdown.

## Motivation

A live jobflow on prod (2026-12-20, thread "please bundle ticket with nax jobflow") showed the page cannot be followed:

- After `Flow <id> (<feature>): step SPEC_REVIEW started, job <id>.` nothing else appears. There is no current step,
  elapsed time, next step or "nothing needed from you", so the person cannot tell whether to wait or act (#708).
- When the flow stopped, the failure arrived as an ordinary assistant message; nothing on the page showed a stopped
  flow or offered to start it again (#708).
- The worktree action bar shows Plan / Run disabled with "A thread job is active" / "Plan the spec first" while a flow
  owns the feature, and Publish stays a primary button with nothing to publish (#708).
- On a 1446 px tall viewport the scrollable transcript is about 460 px. The rest is a row of End session / Raise
  spending cap / Archive buttons with the mode control, the worktree bar, the todo card, the composer and a bottom
  Costs panel that repeats the header cap and hides the auto-approve control (#709).
- `ThreadTimeline` follows new content only while the reader is within 48 px of the bottom (`trackPosition`), and
  nothing outside it can move it there, so a person who scrolled up to read a failure and then sends a message or
  approves an action sees nothing of what follows (#709).
- The right spec panel cannot collapse, its tabs scroll away, "Approve & start flow" sits under the whole spec and
  stays greyed after the start, and open questions or approvals render in the transcript, often outside the small
  viewport (#710).

## Design

### Approach

All work is in `apps/web`. Nothing reads or writes a new API field: the strip derives its state from the flow list
the page already loads (`useThreadFlows` -> `useFleetFlows(slug).list(1, threadId)`, `FleetFlowDto`) and the flow
overview route the flow page already uses (`useFleetFlows(slug).overview(flowId)` -> `FleetFlowOverviewDto.jobs`).

**Flow status (US-001, US-002).** A pure module `apps/web/lib/thread-flow-status.ts` exports:

```ts
export type FlowStatusKind = 'running' | 'needs' | 'waiting_merge' | 'stopped' | 'done'
export type FlowStage = 'SPEC_REVIEW' | 'PLAN' | 'RUN' | 'REVIEW'
export const FLOW_STAGES: readonly FlowStage[] = ['SPEC_REVIEW', 'PLAN', 'RUN', 'REVIEW']
export interface FlowStageView { stage: FlowStage; state: 'done' | 'current' | 'pending' | 'failed' | 'waiting' }
export interface ThreadFlowStatus {
  flowId: string
  repoId: string
  feature: string | null          // the active feature's name
  kind: FlowStatusKind
  stages: FlowStageView[]
  nextStage: FlowStage | null     // the first stage after the current one; null at REVIEW, when done, or with no current stage
  currentStep: string | null      // the active feature's raw step, e.g. 'PRD_REVIEW', 'FIX'
  currentJobId: string | null
  stepStartedAt: string | null
  spentUsd: string
  costCapUsd: string
  stopReason: string | null
  stopDetail: string | null
  prNumber: number | null
  questionCount: number
  liveCount: number               // live flows of the thread, this one included
}
export function threadFlowStatus(flows: readonly FleetFlowDto[], jobs: readonly FleetFlowJobDto[]): ThreadFlowStatus | null
export function flowStageOf(step: string | null): FlowStage | null
export function elapsedSeconds(startedAt: string | null, now: number): number | null
export function flowStatusShortKey(kind: FlowStatusKind): string   // US-005
```

The new composables (`useThreadFlowStatus`, `useThreadFlowStatusDriver`, `useThreadPanelState`) live under
`apps/web/composables/` and are used through Nuxt auto-import (no explicit import), like `useThreadHandoffJobs` on
the page, so page-test harnesses stub them as globals. Only the project page calls `useThreadFlowStatus`; it passes
the status down as a prop (`flowStatus`) to `ThreadWorktreeStrip` -> `ThreadWorktreeRow`, to `ThreadSpecApprovalBar`
and to the header's `actions`, so no child component calls the composable.

Selection: the newest flow by `createdAt` among those `isLiveFlow` reports live; when none is live, the newest flow;
`null` for an empty list. `liveCount` counts the flows `isLiveFlow` reports live.

Kind from `FleetFlowDto.state`: `WAITING_ANSWER` -> `needs`; `WAITING_MERGE` -> `waiting_merge`; `STOPPED` ->
`stopped`; `COMPLETED` -> `done`; every other value (`PENDING`, `APPROVED`, `RUNNING`, or a state string this module
does not know) -> `running`.

Active feature: feature states are `PENDING`, `RUNNING`, `WAITING_ANSWER`, `READY`, `MERGED`, `COMPLETED`,
`STOPPED` (the values listed in the non-exported `FEATURE_STATE_KEYS`, `lib/fleet-flows.ts`; write them as literals, do not import that constant). The finished set is `READY`, `MERGED`, `COMPLETED`. The
active feature is the first feature in list order whose state is not finished (a stopped flow's features are all
`STOPPED`, so this is its first feature); when every feature is finished, it is the last feature.

Stages: `flowStageOf` maps `SPEC_REVIEW` -> `SPEC_REVIEW`; `PLAN` and `PRD_REVIEW` -> `PLAN`; `RUN` -> `RUN`;
`REVIEW`, `RULE` and `FIX` -> `REVIEW`; anything else (including `null`) -> `null`. The current stage is
`flowStageOf(activeFeature.currentStep)`. For kind `done` every stage is `done`. For kind `waiting_merge` every stage
is `done` except `REVIEW`, which is `waiting` (the pull request is open). Otherwise, with a non-null current stage:
stages before it are `done`; it is `current` for `running`, `waiting` for `needs`, `failed` for `stopped`; later
stages are `pending`. With a null current stage and a kind other than `done` / `waiting_merge`, every stage is
`pending`.

Current job: among `jobs`, those whose `feature` equals the active feature's name and whose `step` equals
`currentStep`; the newest by `queuedAt` with `finishedAt === null` when one exists, else the newest of them. Its
`id` is `currentJobId` and its `queuedAt` is `stepStartedAt`; both are `null` when no job matches.
`questionCount` is `openQuestions(activeFeature).length`; `prNumber` is the active feature's `prNumber`.

**Shared status and refresh driver (US-003).** `apps/web/composables/useThreadFlowStatus.ts` exports:

- `useThreadFlowStatus(slug, threadId)` -> `{ status: Ref<ThreadFlowStatus | null>, refresh(): Promise<void> }`. State
  lives in `useState` keyed `thread-flow-status:<slug>:<threadId>`; concurrent `refresh` calls for one key join one
  in-flight promise (the `useThreadFlows` pattern), so every consumer shares one status and one read. `refresh`
  reloads the flow list through `useThreadFlows(slug, threadId).load()`, then calls `useFleetFlows(slug).overview` for
  the selected flow, then sets `status`. A viewer without `fleet.flow.read` (`useProjectPermissions(slug)`) gets
  `status` `null` and no read. A rejected overview read yields the status from the flow list with `currentJobId` and
  `stepStartedAt` `null`; a rejected list read yields `null`.
- `useThreadFlowStatusDriver(slug, threadId, messages: Ref<ChatMessageDto[]>)` -> `{ notifyFleetJob(): void, notifyResync(): void }`.
  It calls `refresh` on mount, whenever the count of messages with role `system` grows, and when `fleet.flow.read`
  becomes granted after mount (permissions hydrate late); when that permission is revoked it sets `status` to `null`. `notifyFleetJob` and
  `notifyResync` call `refresh` while the status kind is not `done` or `stopped` (`notifyResync` always). Refreshes
  are coalesced: at most one starts per 2 seconds, and a request arriving inside the window runs once when it ends
  (leading and trailing). While the status kind is `running`, `needs` or `waiting_merge` it calls
  `refresh` every 20 seconds. It clears its timers on unmount. It does not call `useProjectEvents` itself: the page's
  existing single `useProjectEvents(slug, { onFleetJob, onResync })` call forwards to them. In `onFleetJob`,
  `notifyFleetJob()` runs first for every event, before the existing `isHandoffJob` early return; `onResync` calls
  `notifyResync()` in addition to its reload.

**Strip (US-004, US-005).** `apps/web/components/fleet/threads/ThreadFlowStrip.vue` takes `{ slug: string; status:
ThreadFlowStatus | null }`, renders nothing for `null`, and otherwise renders `data-testid="thread-flow-strip"`. The
project page calls `useThreadFlowStatusDriver` and renders the strip after `ThreadTodoPanel` and before
`ThreadComposer`, passing `useThreadFlowStatus(...).status`. The strip re-renders elapsed time every 10 seconds
(format `<m>m <s>s`, or `<s>s` under a minute). Above the status line it renders the four stages from
`status.stages` in order, the current or failed or waiting one with `aria-current="step"`, and the flow cost
"Flow $<spentUsd> / $<costCapUsd>". Lines per kind, keys under `fleet.threads.flowStrip` (en + zh):

| kind | line | actions |
|:---|:---|:---|
| running | "<Step> running — nothing needed from you", elapsed when `stepStartedAt` is set, "next: <Stage>" when `nextStage` is set | "View job" link to `/<slug>/fleet/jobs/<currentJobId>` when `currentJobId` is set |
| needs | "Needs you: answer <n> question(s)" | "Go to it" button (emits `needs-you`) |
| waiting_merge | "Waiting for the pull request to be merged" | "Open flow" link to `/<slug>/flows/<flowId>` |
| stopped | "Stopped at <Stage>", the translated `fleet.flows.stopReason.<reason>`, `stopDetail` cut to 160 characters plus `…` when longer | "Details" link to `/<slug>/flows/<flowId>`, "Start again" button (emits `start-again` with `{ flowId, repoId }`) |
| done | "Done — PR #<n> ready", or "Done" when `prNumber` is `null` | "Open flow" link to `/<slug>/flows/<flowId>` |

`<Step>` is the translation of `flowStepKey(currentStep)`; `<Stage>` uses `fleet.flows.step.<STAGE>`. When
`flowStepKey(currentStep)` is `null` (no step yet, or an unknown one), the running line is "Starting — nothing needed
from you" with no next-stage text; when the stopped status has no current stage, the stopped line is "Stopped". `liveCount > 1`
adds a "+<liveCount - 1> more" button that emits `open-flow-tab`. `lib/thread-flow-status.ts` also exports
`flowStatusShortKey(kind): string` (US-005) returning `fleet.threads.flowStrip.short.<kind>` ("Flow running", "Flow needs
you", "Flow waiting for merge", "Flow stopped", "Flow done"), used by the panel bar (US-013) and the rail (US-012).

**Start again.** No API resumes a stopped flow (`apps/api/src/fleet/flows/flow-states.ts`: `STOPPED` has no
transition), so "Start again" calls no route. The page answers `start-again` per Design § Flow tab: it reveals the
approval bar's "Approve & start flow", which sends the same one-approval bundle request
(`rest:fleet-thread-flow.bundle`) as the first start.

**Action bar (US-006).** `ThreadActionBar` gains an optional prop `flowStep: string | null`. `ThreadWorktreeStrip`
and `ThreadWorktreeRow` gain an optional `flowStatus: ThreadFlowStatus | null` prop (the page passes its status to the
strip, the strip to each row). The row passes `flowStep` = `flowStatus.currentStep` when `flowStatus` has kind
`running`, `needs` or `waiting_merge` and `flowStatus.repoId === worktree.repoId`, else `null`.
With a non-null `flowStep` the bar renders no Plan and no Run button and no Plan / Run reason, and renders one line
`data-testid="thread-action-flow"` reading "Flow running: <Step>" (`fleet.threads.handoff.flowRunning`). The Publish
button uses the default (primary) variant when `worktree.unpublished === true` and the outline variant otherwise;
its enabled rule (`handoffActionState`) is unchanged.

**Readable system notes (US-007, US-008).** The flow notes stay English and agent-facing on the API (the agent reads
them). A pure parser `apps/web/lib/thread-system-note.ts` exports `parseSystemNote(content: string): SystemNoteView | null`
for the templates in `apps/api/src/fleet/flows/flow-thread-notes.ts` and the `executed` outcome of
`apps/api/src/fleet/assistant/requests/request-outcome-note.ts` (`Action <id> (<tool>) was approved and done: <text>`,
`<text>` may be empty and may end with `…`). The stopped note's detail is the JSON string `noteData` writes
(`, detail "<...>"`), decoded with `JSON.parse`; a detail that does not decode makes the whole note unparsed.

```ts
export type SystemNoteView =
  | { kind: 'flow_started'; flowId: string; feature: string }
  | { kind: 'flow_step'; flowId: string; feature: string; step: string; jobId: string }
  | { kind: 'flow_stopped'; flowId: string; feature: string; reason: string; detail: string | null }
  | { kind: 'flow_completed'; flowId: string; feature: string; prNumber: number | null }
  | { kind: 'flow_feature_ready'; flowId: string; feature: string; prNumber: number | null }
  | { kind: 'flow_waiting_merge'; flowId: string }
  | { kind: 'flow_questions'; flowId: string; feature: string; step: string; count: number }
  | { kind: 'request_done'; requestId: string; tool: string; result: string }
```

`ThreadMessage` renders a parsed note as one translated sentence (keys under `fleet.threads.systemNote`) with links
(flow -> `/<slug>/flows/<flowId>`, job -> `/<slug>/fleet/jobs/<jobId>`) whose visible text is a word ("flow", "job"),
not the id, and sets the raw content as the `thread-system-note` element's `title`. Unparsed notes, including the
request outcomes `failed`, `rejected`, `expired` and `cancelled`, render exactly as today. Parsed fields render through
text interpolation, never as HTML.

**Header menu (US-009).** `ThreadControls` gains `variant?: 'row' | 'menu'` (default `row`: today's render, unchanged),
`canMove?: boolean` (default false), emit `move`, and `defineExpose({ openCap })`. With `variant="menu"` it renders a
trigger button `data-testid="thread-more"` (aria-label from `fleet.threads.header.more`) opening a `DropdownMenu`
(`components/ui/dropdown-menu`) whose items are Raise spending cap (`thread-raise-cap`), Move to another runner
(`thread-move`, only when `canMove`) and Archive (`thread-archive`), each under today's visibility rule; it renders no
End session item; it renders no trigger when no item is visible. Choosing Raise spending cap or Archive opens the same
dialogs as today; choosing Move emits `move`. The cap and archive dialogs, their props (`maxCostUsd`, `worktrees`,
`archiveReopen`) and emits are unchanged.

**Header (US-010).** `ThreadHeader` gains an optional prop `actions: ThreadHeaderActions` (`isCreator`, `canManage`,
`canMove`, `archived`, `maxCostUsd`, `worktrees`, `archiveReopen`, `flowStatus: ThreadFlowStatus | null`) and emits
`endSession`, `raiseCap(value)`, `archive({ force })`, `move`. Without `actions` (the WORKSPACE thread page) it renders
exactly as today. With `actions`:

- Row 1 adds `ThreadControls` with `variant="menu"` after the existing chips and buttons, forwarding its props and emits.
- Row 2 renders, after the session label, an End session text button `thread-end-session` when `actions.isCreator` and
  the session label is `live`.
- The cost text in row 2 becomes a `DropdownMenu` trigger `data-testid="thread-cost"`. Its text is today's cost text
  (metered `costText`, or the estimated or unmetered variant exactly as today) followed, when `actions.flowStatus` is
  set, by " · Flow $<spentUsd> / $<costCapUsd>". Its menu lists the thread cost, the flow spent (when set) and the
  thread spending cap as text rows, and a Raise spending cap item (only when `actions.isCreator` and not archived) that
  calls the menu `ThreadControls`' exposed `openCap()`.

The project page passes `actions` and removes its controls row: the page-level `ThreadControls`, the move button and
the mode control. The existing `thread-review-jump` button stays (US-015 retargets it). Header keys go under
`fleet.threads.header`.

**Composer row (US-011).** `ThreadComposer` gains a `#leading` slot. Its bottom row becomes
`flex items-center gap-2`, renders the slot content first, then a flexible spacer, then Stop and Send as today, and
renders whenever the slot has content or `showStop || showInput`. The project page passes the existing
`ThreadModeControl` (unchanged component) into `#leading` under the existing `showModeControl` rule. `ThreadTimeline`
exposes `follow()` via `defineExpose`: it sets `following` to true and scrolls to the bottom (the existing `latest()`),
without moving focus. The page holds a ref to the timeline and calls `follow()` after `onSend`, `onDecideApproval` and
`onAnswer` resolve, whatever the result, and after the approval bar's `started` event (US-013).

**Panel state and shell (US-012).** `apps/web/composables/useThreadPanelState.ts` exports
`useThreadPanelState(threadId)` -> `{ collapsed: Ref<boolean> }`, initialised from `localStorage` key
`koda.thread.panel.<threadId>` (`collapsed` -> true, anything else or a throwing storage -> false) and written back on
change (a throwing write is ignored). The page owns it. `ThreadSpecPanel` gains props `collapsible?: boolean` (default
false), `collapsed?: boolean` with `update:collapsed`, and `rail?: { needsYou: number; todo: { done: number; total: number } | null; flowKind: FlowStatusKind | null }`,
and a `#pinned` slot. The page passes `collapsible` and `v-model:collapsed` only to the wide side panel; the narrow
sheet's panel is not collapsible. Layout: a header row with the toggle `thread-panel-toggle` (only when collapsible,
`aria-expanded` = not collapsed); the `#pinned` slot; a scroll area whose tab list has the `sticky top-0` classes; and
the `bar` slot after the scroll area. The heading above the tabs is removed. The panel watches its `tab` prop and follows later changes (today `tab` is
only the initial value), so the page can switch a mounted panel to the Flow tab. Collapsed, the panel shows only a
44 px rail; the header row, pinned area, scroll area and bar stay mounted and are hidden with `v-show`, so a publish
or start in progress in the bar is not cancelled. The rail is (`data-testid="thread-panel-rail"`) showing badges: needs-you count when > 0, todo `<done>/<total>` when set,
and `flowStatusShortKey(flowKind)` when set; activating a badge emits `update:collapsed` with false. Panel keys go
under `fleet.threads.panel`. The page wiring (US-012): it calls `useThreadPanelState(threadId)` and binds
`v-model:collapsed` and `collapsible` on the wide side panel only.

**Flow tab and start (US-013).** `ThreadPreApprovalCard` loses its "Costs" `<details>` wrapper and its spending-cap rows
(`thread-costs-spending-cap` and its hint); its auto-approve section renders under `data-testid="thread-preapproval"`
with unchanged behaviour and permission rule. Placement: when `specAvailable` it renders inside the spec panel's Flow
pane above `ThreadFlowsPanel` (passed by the page through a new `#flow` slot of `ThreadSpecPanel`, on both the wide panel and the narrow sheet's
panel, with `@changed` forwarded to `controller.reloadThread()`; hidden while the wide panel is collapsed); otherwise the page
keeps rendering it in the page column where it is today. `ThreadSpecApprovalBar` emits `started(flowIds: string[])`
after a successful start, takes an optional `flowStatus` prop (passed by the page), renders the line
`flowStatusShortKey(flowStatus.kind)` instead of the disabled start button while its started flow is live, and exposes `focusStart()`, which focuses the start control when
it is rendered and enabled and returns whether it did. The page answers `started` by setting `specTab` to `flow`, calling
`useThreadFlowStatus(...).refresh()` and calling the timeline's `follow()`. The page answers the strip's `start-again`: on a wide screen it sets the panel's
`collapsed` to false and `specTab` to `flow`, waits `nextTick()`, then calls `focusStart()` on its approval bar ref; on
a narrow screen it sets `specTab` to `flow` and opens the spec sheet. The page answers the strip's `open-flow-tab` the
same way, without calling `focusStart()`.

**Needs you (US-014, US-015).** `apps/web/lib/thread-needs-you.ts` exports
`needsYouItems(thread: ThreadDetailDto, flowStatus: ThreadFlowStatus | null): NeedsYouItem[]`, in order: the thread's
`pendingQuestion` (kind `question`), one `review` item when `pendingActions` or `pendingApprovals` is non-empty (count =
their combined length), and one `flow_questions` item (count, flow id) when `flowStatus.kind === 'needs'`.
`ThreadNeedsYou.vue` renders the items: `question` with the existing `ThreadQuestionCard`, `review` with the existing
`ThreadReview` (it stays one batch panel with its own Approve all), `flow_questions` as a row linking to
`/<slug>/flows/<flowId>`. The first rendered item's wrapper has `id="needs-you-first"` and `tabindex="-1"`. Props: `slug`, `thread`,
`items: NeedsYouItem[]`, `mode`, `canAnswer`, `isCreator`, `decide` (the function `ThreadReview` takes today); emits
`answer(requestId, text)`. Prop `mode: 'section' | 'one'`: `section` renders all items under a "Needs you" title and nothing when empty; `one` renders
one item with "<i> of <n>" and previous/next buttons. `ThreadTimeline` gains `questionElsewhere?: boolean`; when true it
renders neither of its two pending question card sites. Placement (US-015): on a wide screen with the panel open and
`specAvailable`, `ThreadNeedsYou mode="section"` renders in the panel's `#pinned` slot and the page renders no
`ThreadReview` of its own; otherwise `mode="one"` renders just above the composer in place of the page's current
`ThreadReview`. The page passes `questionElsewhere` true. With `actions`, the header's `thread-review-jump` count is
`needsYouItems(...).length` and it scrolls to and focuses `#needs-you-first`; without `actions` it keeps today's count
and `#thread-review` target. The strip's `needs-you` event does the same focus. The rail's needs-you badge uses the
same count. Keys go under `fleet.threads.needsYou`.

**Todo placement (US-015).** On a wide screen with the panel open and `specAvailable`, `ThreadTodoPanel` renders in
the panel's `#pinned` slot below Needs you and the page renders none above the composer; otherwise the page renders it
above the composer as today. The rail's todo badge uses `todoProgress(thread.todos.items)` when the thread has todos.

### Integration

Read-only symbols (verified 2026-12-20, koda `17fcbdf86`):

- `useThreadFlows(slug, threadId)` -> `{ records, load, recordCreated, clear }` (`composables/useThreadFlows.ts`).
- `useFleetFlows(slug)` -> `{ list, get, overview, stop, answer, createFromThread }` (`composables/useFleetFlows.ts`).
- `FleetFlowDto`, `FleetFlowFeatureDto`, `FleetFlowJobDto` (`id`, `feature`, `step`, `state`, `queuedAt`, `finishedAt`), `isLiveFlow`, `flowStepKey`, `openQuestions`, `FEATURE_STATE_KEYS` (`lib/fleet-flows.ts`).
- `ThreadDetailDto` `pendingQuestion`, `pendingActions?`, `pendingApprovals?`, `todos`, `worktrees` with `ThreadWorktreeDto.unpublished?` (`lib/thread-types.ts`); `todoProgress` (`lib/thread-todo.ts`).
- `handoffActionState` (`lib/thread-handoff.ts`), unchanged.
- `components/ui/dropdown-menu` (`DropdownMenu`, `DropdownMenuTrigger`, `DropdownMenuContent`, `DropdownMenuItem`, `DropdownMenuLabel`, `DropdownMenuSeparator`).
- i18n `fleet.flows.stopReason.*`, `fleet.flows.step.*` (existing).
- Note builders in `apps/api/src/fleet/flows/flow-thread-notes.ts`, `noteData` in `apps/api/src/fleet/common/thread-outcome-events.ts`, `requestOutcomeNote` in `apps/api/src/fleet/assistant/requests/request-outcome-note.ts`: read only, to match text.

Mutated symbols. The baseline exists only to locate the code; implement the target.

- `ThreadTimeline.vue` — Baseline: `latest()` and `following` internal; question card at two sites. Target: `defineExpose({ follow })`, `questionElsewhere` prop.
- `ThreadComposer.vue` — Baseline: bottom row `flex justify-end` with Stop and Send, rendered when `showStop || showInput`. Target: `#leading` slot first, spacer, renders when the slot has content too.
- `ThreadControls.vue` — Baseline: row of End / Raise / Archive with dialogs. Target: also `variant`, `canMove`, `move` emit, exposed `openCap`.
- `ThreadHeader.vue` — Baseline: props `thread, runners, projectSlug?, specAvailable?`, emits `open-spec`. Target: also optional `actions` and the emits in Design § Header.
- `ThreadActionBar.vue` — Baseline: Publish / Plan / Run all default variant with reasons. Target: `flowStep` prop and conditional Publish variant.
- `ThreadWorktreeRow.vue` — Baseline: mounts `ThreadActionBar` without flow data. Target: passes `flowStep`.
- `ThreadPreApprovalCard.vue` — Baseline: `<details data-testid="thread-costs">` with spending cap and auto-approve. Target: auto-approve section only.
- `ThreadSpecPanel.vue` — Baseline: heading, tabs and panes in one scrolling `aside`, `bar` slot after the panes. Target: `collapsible`, `collapsed`, `rail`, `#pinned`, `#flow`, sticky tabs, bar after the scroll area.
- `ThreadSpecApprovalBar.vue` — Baseline: greyed start after `started`. Target: `started` emit, short status line, `focusStart()`.
- `ThreadMessage.vue` — Baseline: system note shows raw `content`. Target: parsed sentence with links, raw fallback.
- `pages/[project]/threads/[id].vue` — Baseline: controls row, page-column `ThreadReview` and `ThreadPreApprovalCard`, `ThreadTodoPanel` before composer. Target: per Design.

### Failure Handling

| Case | Behaviour |
|:---|:---|
| flow list read fails | `status` is `null`; strip renders nothing; no toast |
| overview read fails | status from the flow list; `currentJobId` and `stepStartedAt` `null`, so elapsed time and the job link are omitted |
| viewer lacks `fleet.flow.read` | `status` `null`, no read; Needs you has no `flow_questions` item |
| unknown flow state | kind `running` |
| unknown step | current stage `null`; stages `pending` unless kind is `done` / `waiting_merge` |
| system note matches no template, or its detail does not decode | rendered raw, exactly as today |
| `localStorage` read or write throws | panel open; nothing surfaced |
| `focusStart()` finds no enabled start control | returns false; the panel stays expanded on the Flow tab |
| send, approve or answer fails | existing toast path unchanged; the transcript still follows |

## Out of Scope

- No API, protocol, Prisma or runner change. The flow note text written by `flow-thread-notes.ts` stays as it is.
- Resuming or retrying a stopped flow step in place. "Start again" re-uses the existing bundle start and its approval; a step-retry route is a separate feature.
- Answering flow review questions inside the thread page. The `flow_questions` item links to the flow page, where answers are given today.
- The WORKSPACE thread page `apps/web/pages/threads/[id].vue` keeps its current layout; `ThreadHeader` without `actions` and `ThreadControls` with the default `row` variant render as today there.
- No change to approval policy, permission keys, cost caps or auto-approve behaviour; only placement and labels move.
- No new per-step approvals: flow steps keep the bundle's approval.
- The strip shows one flow; other live flows are counted ("+N more") and listed in the Flow tab.
- Readable rendering of request outcomes other than `executed` (`failed`, `rejected`, `expired`, `cancelled`): they render raw.
- The mode control keeps its segmented buttons; a dropdown mode selector is not part of this feature.
- `ThreadReview` keeps its batch layout; Needs you does not split it into one card per action.
- The todo card's existing collapse-when-done behaviour is unchanged.
- Moving the image attach control into the composer's bottom row.

## Stories

All stories are web-only, Workdir `apps/web`.

### US-001: Flow status selection and kind
No dependencies. Workdir: `apps/web`. Adds `lib/thread-flow-status.ts` with the types, `threadFlowStatus` selection, kind and `liveCount`, and `elapsedSeconds`.

### US-002: Flow stages, active feature and current job
Depends on US-001. Workdir: `apps/web`. Adds `flowStageOf`, stage views, `nextStage`, the active-feature rule, `currentJobId` / `stepStartedAt`, `questionCount`, `prNumber`.

### US-003: Shared flow status and refresh driver
Depends on US-002. Workdir: `apps/web`. Adds `composables/useThreadFlowStatus.ts` (`useThreadFlowStatus`, `useThreadFlowStatusDriver`).

### US-004: Flow strip for live flows, mounted on the page
Depends on US-003. Workdir: `apps/web`. Adds `ThreadFlowStrip.vue` with the running, needs and waiting_merge lines; the page calls the driver, forwards its project events and renders the strip.

### US-005: Flow strip for ended flows
Depends on US-004. Workdir: `apps/web`. Stopped and done lines, the null-step fallback lines, "+N more", and `flowStatusShortKey` in `lib/thread-flow-status.ts`.

### US-006: Action bar follows the flow
Depends on US-004. Workdir: `apps/web`. `ThreadActionBar` `flowStep` and the Publish variant; `ThreadWorktreeStrip` and `ThreadWorktreeRow` take `flowStatus` and pass `flowStep`; the page passes its status.

### US-007: System note parser
No dependencies. Workdir: `apps/web`. Adds `lib/thread-system-note.ts`.

### US-008: Readable system notes in the transcript
Depends on US-007. Workdir: `apps/web`. `ThreadMessage` renders parsed notes with links.

### US-009: Header menu variant of the controls
No dependencies. Workdir: `apps/web`. `ThreadControls` `variant="menu"`, `canMove`, `move`, exposed `openCap`.

### US-010: Two-row header with cost menu and End session
Depends on US-004, US-009. Workdir: `apps/web`. `ThreadHeader` `actions`; the project page passes them and removes its controls row.

### US-011: Mode control in the composer row; transcript follows own actions
Depends on US-010. Workdir: `apps/web`. Composer `#leading` slot with the mode control; `ThreadTimeline.follow()` and the page's calls.

### US-012: Right panel state and shell
Depends on US-005. Workdir: `apps/web`. `useThreadPanelState`; `ThreadSpecPanel` `collapsible`, `collapsed`, `rail`, `#pinned`, sticky tabs, bar after the scroll area, `v-show` collapse; the page wires `useThreadPanelState` to the wide panel.

### US-013: Flow tab, start and start again
Depends on US-005, US-011, US-012. Workdir: `apps/web`. Auto-approve placement, Costs wrapper removed, `started`, `focusStart()`, `start-again` handling.

### US-014: Needs you items and component
Depends on US-003, US-011. Workdir: `apps/web`. Adds `lib/thread-needs-you.ts` and `ThreadNeedsYou.vue`; `ThreadTimeline` `questionElsewhere`.

### US-015: Needs you and Todo placement
Depends on US-010, US-012, US-014. Workdir: `apps/web`. Placement by screen, panel state and `specAvailable`; jump targets; rail counts.

### Context Files

**US-001**
- `apps/web/lib/fleet-flows.ts` — `FleetFlowDto`, `isLiveFlow`.

**US-002**
- `apps/web/lib/fleet-flows.ts` — `FleetFlowFeatureDto`, `FleetFlowJobDto`, `openQuestions`, `FEATURE_STATE_KEYS`.
- `apps/web/lib/thread-flow-status.ts` — created by US-001, extended here.

**US-003**
- `apps/web/composables/useThreadFlows.ts` — shared-state and join pattern to mirror.
- `apps/web/composables/useFleetFlows.ts` — `overview(flowId)`.
- `apps/web/lib/thread-flow-status.ts` — created by US-001.

**US-004**
- `apps/web/pages/[project]/threads/[id].vue` — `useProjectEvents` call and the slot above the composer.
- `apps/web/lib/fleet-flows.ts` — `flowStepKey`.
- `apps/web/composables/useThreadFlowStatus.ts` — created by US-003.

**US-005**
- `apps/web/components/fleet/threads/ThreadFlowStrip.vue` — created by US-004, extended here.
- `apps/web/lib/thread-flow-status.ts` — created by US-001; `flowStatusShortKey` is added here.

**US-006**
- `apps/web/components/fleet/threads/ThreadActionBar.vue` — buttons and reasons.
- `apps/web/components/fleet/threads/ThreadWorktreeRow.vue` — mounts the bar.
- `apps/web/components/fleet/threads/ThreadWorktreeStrip.vue` — mounts the rows.
- `apps/web/lib/thread-handoff.ts` — `handoffActionState`.

**US-007**
- `apps/api/src/fleet/flows/flow-thread-notes.ts` — note templates.
- `apps/api/src/fleet/common/thread-outcome-events.ts` — `noteData`.
- `apps/api/src/fleet/assistant/requests/request-outcome-note.ts` — request outcome text.

**US-008**
- `apps/web/components/fleet/threads/ThreadMessage.vue` — system note rendering.
- `apps/web/lib/thread-system-note.ts` — created by US-007.

**US-009**
- `apps/web/components/fleet/threads/ThreadControls.vue` — controls and dialogs.
- `apps/web/components/ui/dropdown-menu/index.ts` — menu primitives.

**US-010**
- `apps/web/components/fleet/threads/ThreadHeader.vue` — current header.
- `apps/web/pages/[project]/threads/[id].vue` — controls row, `onMove`, `canMove`, `archiveReopen`.
- `apps/web/lib/thread-view.ts` — `costText`, `estimatedCostText`, `isUnmeteredThread`, `sessionLabel`.

**US-011**
- `apps/web/components/fleet/threads/ThreadComposer.vue` — bottom row.
- `apps/web/components/fleet/threads/ThreadTimeline.vue` — `latest()`, `following`.
- `apps/web/pages/[project]/threads/[id].vue` — `onSend`, `onDecideApproval`, `onAnswer`, `showModeControl`.

**US-012**
- `apps/web/components/fleet/threads/ThreadSpecPanel.vue` — panel structure and tabs.
- `apps/web/pages/[project]/threads/[id].vue` — wide panel and sheet mounts.

**US-013**
- `apps/web/components/fleet/threads/ThreadPreApprovalCard.vue` — Costs wrapper and auto-approve.
- `apps/web/components/fleet/threads/ThreadSpecApprovalBar.vue` — `started` state and start control.
- `apps/web/components/fleet/threads/ThreadSpecPanel.vue` — Flow pane.
- `apps/web/components/fleet/threads/ThreadFlowStrip.vue` — created by US-004, its `start-again` handled here.

**US-014**
- `apps/web/components/fleet/threads/ThreadReview.vue` — batch review panel.
- `apps/web/components/fleet/threads/ThreadQuestionCard.vue` — pending question.
- `apps/web/components/fleet/threads/ThreadTimeline.vue` — the two question card sites.
- `apps/web/lib/thread-types.ts` — pending fields.

**US-015**
- `apps/web/components/fleet/threads/ThreadHeader.vue` — `thread-review-jump`.
- `apps/web/components/fleet/threads/ThreadTodoPanel.vue` — todo card.
- `apps/web/lib/thread-todo.ts` — `todoProgress`.
- `apps/web/pages/[project]/threads/[id].vue` — `ThreadReview` and todo placement.
- `apps/web/components/fleet/threads/ThreadNeedsYou.vue` — created by US-014.

### Creates

**US-001**
- `apps/web/lib/thread-flow-status.ts`
- `apps/web/tests/lib/thread-flow-status.spec.ts`

**US-003**
- `apps/web/composables/useThreadFlowStatus.ts`
- `apps/web/tests/composables/use-thread-flow-status.spec.ts`

**US-004**
- `apps/web/components/fleet/threads/ThreadFlowStrip.vue`
- `apps/web/tests/components/thread-flow-strip.spec.ts`

**US-007**
- `apps/web/lib/thread-system-note.ts`
- `apps/web/tests/lib/thread-system-note.spec.ts`

**US-012**
- `apps/web/composables/useThreadPanelState.ts`
- `apps/web/tests/composables/use-thread-panel-state.spec.ts`

**US-014**
- `apps/web/lib/thread-needs-you.ts`
- `apps/web/components/fleet/threads/ThreadNeedsYou.vue`
- `apps/web/tests/lib/thread-needs-you.spec.ts`
- `apps/web/tests/components/thread-needs-you.spec.ts`

### Modifies

**US-004**
- `apps/web/tests/pages/threads-detail-page.spec.ts` — the page now calls `useThreadFlowStatus` and `useThreadFlowStatusDriver` and renders `ThreadFlowStrip`; the harness's globals gain stubs for both composables (status `null`, driver no-op) and a strip stub; the `useProjectEvents` handler tests (`onFleetJob`, `onResync`) keep their assertions on the handoff-job reloads.
- `apps/web/tests/pages/thread-todo-pages.spec.ts` — the page harness's globals gain the same two composable stubs; its todo-before-composer assertion is unchanged by this story.
- `apps/web/tests/pages/threads-detail-actions-page.spec.ts` — the page harness's globals gain the same two composable stubs.
- `apps/web/tests/pages/thread-move-actions.spec.ts` — the page harness's globals gain the same two composable stubs.
- `apps/web/tests/pages/project-permission-gates.spec.ts` — the thread page harness's globals gain the same two composable stubs.

**US-006**
- `apps/web/tests/components/thread-action-bar.spec.ts` — Publish no longer always uses the default variant: it is default when `worktree.unpublished === true` and outline otherwise; fixtures that assert the default variant set `unpublished: true`. Plan / Run assertions are unchanged when `flowStep` is absent.
- `apps/web/tests/components/thread-worktree-strip.spec.ts` — the strip and row take an optional `flowStatus` prop; existing fixtures pass none and their assertions are unchanged.
- `apps/web/tests/pages/threads-detail-page.spec.ts` — the page passes `flow-status` to `ThreadWorktreeStrip`; the real strip and row loaded through `stripGlobals` receive it as a prop and need no new global; existing worktree assertions are unchanged.

**US-008**
- `apps/web/tests/components/thread-system-note.spec.ts` — None of its assertions change (its fixture content matches no template); listed because the system-note branch of `ThreadMessage` it mounts gains the parsed path, and the harness may need the `NuxtLink` stub the parsed path uses.

**US-010**
- `apps/web/tests/pages/threads-detail-page.spec.ts` — the page no longer renders `ThreadControls` or the move button itself; the header renders `ThreadControls` with `variant="menu"`. AC-6 ("controls precede the timeline") and AC-7 (`data-max-cost` on `page-controls`) keep their outcomes through the header-rendered controls stub, which now also receives `variant`. The archive tests using `realControls` (around lines 1585-1662) open `thread-more` before choosing `thread-archive`; their dialog and force assertions are unchanged.
- `apps/web/tests/pages/threads-detail-actions-page.spec.ts` — the stubbed `thread-controls` element is now rendered by the header with `variant="menu"`; the emitted `endSession`, `raiseCap` and `archive` reach the same controller calls. End session is reached through the header's `thread-end-session`.
- `apps/web/tests/pages/thread-move-actions.spec.ts` — `thread-move` is a menu item of the header's `ThreadControls` (opened through `thread-more`) instead of a page button; the confirm, held-move and refusal assertions are unchanged.
- `apps/web/tests/pages/project-permission-gates.spec.ts` — the `thread-controls` stub assertions on `data-can-manage` (around lines 579-681) find the stub inside the header; the gating outcomes are unchanged.

**US-011**
- `apps/web/tests/pages/threads-detail-page.spec.ts` — the mode control tests (around lines 965-1073 and 1238: `thread-mode-read`, `thread-mode-ask`, `thread-mode-full`, their disabled states and clicks) find the unchanged control inside the composer's `#leading` slot; the harness's composer stub renders its `leading` slot. Visibility outcomes for REPO / PROJECT / WORKSPACE are unchanged.
- `apps/web/tests/components/thread-composer.spec.ts` — the bottom row's class changes from `justify-end` to a row with a spacer; Stop and Send assertions keep their outcomes.

**US-013**
- `apps/web/tests/components/thread-preapproval-card.spec.ts` — R3-26 ("one Costs panel names both caps"), AC-3, AC-4 and AC-5 assert `thread-costs`, `thread-costs-spending-cap` or `thread-costs-auto-approve`; they become: no `thread-costs` and no spending-cap row render, and the auto-approve assertions locate `thread-preapproval`. AC-1, AC-2, AC-8 and AC-9 keep their outcomes.
- `apps/web/tests/pages/threads-detail-page.spec.ts` — the preapproval card assertions around lines 773 and 826 hold for a thread without worktrees (`specAvailable` false, card in the page column); a thread with a spec panel renders the card in the panel's `#flow` slot, and the harness's `ThreadSpecPanel` stub renders its `flow` slot for that case.
- `apps/web/tests/components/thread-spec-panel.spec.ts` — the heading above the tabs is gone and the `bar` slot renders after the scroll area; tab, Ask and pane assertions keep their outcomes.
- `apps/web/tests/components/thread-spec-approval-bar.spec.ts` — after a successful start the bar emits `started` and renders the short status line (from its new `flowStatus` prop) instead of a disabled start button.

**US-012**
- `apps/web/tests/pages/threads-detail-page.spec.ts` — the page calls `useThreadPanelState`; the harness's globals gain a stub returning `{ collapsed: ref(false) }`.
- `apps/web/tests/pages/thread-todo-pages.spec.ts` — the page harness's globals gain the `useThreadPanelState` stub.
- `apps/web/tests/pages/threads-detail-actions-page.spec.ts` — the page harness's globals gain the `useThreadPanelState` stub.
- `apps/web/tests/pages/thread-move-actions.spec.ts` — the page harness's globals gain the `useThreadPanelState` stub.
- `apps/web/tests/pages/project-permission-gates.spec.ts` — the page harness's globals gain the `useThreadPanelState` stub.

**US-015**
- `apps/web/tests/pages/threads-detail-page.spec.ts` — the page-level `ThreadReview` and `ThreadQuestionCard` assertions (around lines 331-385, 647 and 1196) find the cards inside `ThreadNeedsYou`; the decide and answer outcomes are unchanged. The `ThreadSpecPanel` stub renders its `pinned` slot for wide-screen cases.
- `apps/web/tests/pages/thread-todo-pages.spec.ts` — "todo panel renders before the composer" holds when the panel is not open on a wide screen; with it open the todo panel renders in the panel's `#pinned` slot.
- `apps/web/tests/components/thread-timeline.spec.ts` — the pending question card assertions hold with `questionElsewhere` false (the default).

### Seams

- US-002 -> US-003: `useThreadFlowStatus.refresh` passes the loaded flows and overview jobs to `threadFlowStatus`.
- US-003 -> US-004: the page calls `useThreadFlowStatusDriver` and forwards `onFleetJob` / `onResync` to it (US-004 AC-13, AC-14).
- US-003 -> US-006, US-010, US-013, US-015: consumers read `useThreadFlowStatus(slug, threadId).status`.
- US-004 -> US-013: `ThreadFlowStrip` emits `start-again`; the page reveals and focuses the approval bar's start control.
- US-009 -> US-010: `ThreadHeader` renders `ThreadControls` `variant="menu"` and calls its exposed `openCap()`.
- US-011 -> US-013, US-015: the page calls the timeline's `follow()` after `started`, `onAnswer` and `onDecideApproval`.
- US-012 -> US-013, US-015: the page owns `useThreadPanelState` and passes `v-model:collapsed`, `rail`, `#pinned` and `#flow` to the wide panel.

## Acceptance Criteria

### US-001

1. [unit] `threadFlowStatus([], [])` returns `null`.
2. [unit] Given a `COMPLETED` flow created later and a `RUNNING` flow created earlier, `threadFlowStatus(...).flowId` is the `RUNNING` flow's id.
3. [unit] Given two `RUNNING` flows, `threadFlowStatus(...).liveCount` is 2.
4. [unit] Given only a `STOPPED` flow and a newer `COMPLETED` flow, `threadFlowStatus(...).flowId` is the `COMPLETED` flow's id.
5. [unit] A flow in state `RUNNING` yields kind `running`.
6. [unit] A flow in state `APPROVED` yields kind `running`.
7. [unit] A flow in state `WAITING_ANSWER` yields kind `needs`.
8. [unit] A flow in state `WAITING_MERGE` yields kind `waiting_merge`.
9. [unit] A flow in state `STOPPED` yields kind `stopped`.
10. [unit] A flow in state `COMPLETED` yields kind `done`.
11. [unit] A flow in state `SOMETHING_NEW` yields kind `running`.
12. [unit] A `STOPPED` flow with `stopReason` `step_failed` yields `stopReason` `step_failed`.
13. [unit] A flow with `spentUsd` `0.04` yields `spentUsd` `0.04`.
14. [unit] `elapsedSeconds('2026-12-20T10:00:00Z', Date.parse('2026-12-20T10:01:12Z'))` returns 72.
15. [unit] `elapsedSeconds(null, Date.now())` returns `null`.

### US-002

1. [unit] `flowStageOf('PRD_REVIEW')` returns `PLAN`.
2. [unit] `flowStageOf('FIX')` returns `REVIEW`.
3. [unit] `flowStageOf('UNKNOWN')` returns `null`.
4. [unit] A `RUNNING` flow whose active feature has `currentStep` `PLAN` yields `stages` equal to `[SPEC_REVIEW done, PLAN current, RUN pending, REVIEW pending]`.
5. [unit] The same flow yields `nextStage` `RUN`.
6. [unit] A `STOPPED` flow whose active feature has `currentStep` `SPEC_REVIEW` yields `stages` equal to `[SPEC_REVIEW failed, PLAN pending, RUN pending, REVIEW pending]`.
7. [unit] A `COMPLETED` flow yields every stage `done`.
8. [unit] A `WAITING_MERGE` flow whose features have `currentStep` `null` yields `stages` equal to `[SPEC_REVIEW done, PLAN done, RUN done, REVIEW waiting]`.
9. [unit] Given features in states `MERGED`, `RUNNING`, `PENDING`, `feature` is the second feature's name.
10. [unit] Given features in states `READY`, `COMPLETED`, `feature` is the last feature's name.
11. [unit] Given an unfinished overview job for the active feature's `currentStep` and a newer one for another feature's same step, `currentJobId` is the active feature's job id.
12. [unit] In that fixture, `stepStartedAt` equals the active feature's job `queuedAt`.
13. [unit] Given no overview job for the current step, `currentJobId` is `null`.
14. [unit] A `WAITING_ANSWER` flow whose active feature has two open questions yields `questionCount` 2.
15. [unit] A `COMPLETED` flow whose last feature has `prNumber` 8 yields `prNumber` 8.

### US-003

1. [unit] Two consumers of `useThreadFlowStatus('acme', 't1')` calling `refresh` at the same time cause one flow list read.
2. [unit] After `refresh`, `status.value.flowId` is the id `threadFlowStatus` selects from the loaded flows.
3. [unit] `refresh` calls `overview` with the selected flow's id.
4. [unit] When `overview` rejects, `status.value.currentJobId` is `null` and `status.value.flowId` is set.
5. [unit] When the flow list read rejects, `status.value` is `null`.
6. [unit] For a viewer without `fleet.flow.read`, `refresh` issues no flow list read.
7. [integration] With fake timers, appending a message with role `system` to the driver's messages causes a refresh.
8. [integration] With fake timers and status kind `running`, three `notifyFleetJob` calls within 2 seconds cause one refresh.
9. [integration] With fake timers and status kind `stopped`, `notifyFleetJob` causes no refresh.
10. [integration] With fake timers and status kind `stopped`, `notifyResync` causes a refresh.
11. [integration] With fake timers and status kind `running`, advancing 20 seconds causes a refresh.
12. [integration] With fake timers and status kind `done`, advancing 60 seconds causes no refresh.
13. [integration] After the driver's component unmounts, advancing fake timers 60 seconds causes no refresh.
14. [integration] When `fleet.flow.read` changes from not held to held after mount, the driver causes a refresh.
15. [integration] When `fleet.flow.read` changes from held to not held, `status.value` becomes `null`.

### US-004

1. [unit] `ThreadFlowStrip` with a `null` status renders no `thread-flow-strip` element.
2. [unit] A `running` status with `currentStep` `PLAN` renders the translated `fleet.flows.step.PLAN` label.
3. [unit] The same status renders the nothing-needed text from `fleet.threads.flowStrip`.
4. [unit] A `running` status with `nextStage` `RUN` renders the translated `fleet.flows.step.RUN` in the next-stage text.
5. [unit] A `running` status with `currentJobId` `j1` and slug `acme` renders a link to `/acme/fleet/jobs/j1`.
6. [unit] A `running` status with `currentJobId` `null` renders no job link.
7. [unit] With fake timers and `stepStartedAt` 70 seconds before now, the elapsed text reads `1m 10s`.
8. [unit] Advancing fake timers 10 seconds changes that elapsed text to `1m 20s`.
9. [unit] A `needs` status with `questionCount` 2 renders the needs-you text for 2 questions.
10. [unit] Clicking "Go to it" on a `needs` status emits `needs-you`.
11. [unit] A `waiting_merge` status renders a link to `/acme/flows/<flowId>`.
12. [integration] The project thread page with a stubbed `running` status renders `thread-flow-strip` after the todo panel and before the composer.
13. [integration] On the project thread page, the `onFleetJob` handler passed to `useProjectEvents`, given a job id that is not a handoff job, calls the driver's `notifyFleetJob`.
14. [integration] On the project thread page, the `onResync` handler passed to `useProjectEvents` calls the driver's `notifyResync`.
15. [integration] On the project thread page, `useThreadFlowStatusDriver` is called with the slug, the thread id and the controller's messages.

### US-005

1. [unit] A `stopped` status with `stopReason` `step_failed` renders the translated `fleet.flows.stopReason.step_failed`.
2. [unit] A `stopped` status whose current stage is `SPEC_REVIEW` renders the stopped-at text naming the translated `fleet.flows.step.SPEC_REVIEW`.
3. [unit] A `stopped` status with a 300-character `stopDetail` renders its first 160 characters followed by `…`.
4. [unit] A `stopped` status with flow id `f1` renders a Details link to `/acme/flows/f1`.
5. [unit] Clicking "Start again" emits `start-again` with `{ flowId: 'f1', repoId: 'r1' }`.
6. [unit] A `done` status with `prNumber` 8 renders the done text naming PR #8.
7. [unit] A `done` status with `prNumber` `null` renders the done text without a PR number.
8. [unit] A status with `liveCount` 3 renders a button reading "+2 more".
9. [unit] Clicking that button emits `open-flow-tab`.
10. [unit] `flowStatusShortKey('stopped')` returns `fleet.threads.flowStrip.short.stopped`.
11. [unit] Every key under `fleet.threads.flowStrip` in `en.json` has a non-empty value in `zh.json`.
12. [unit] A `running` status with `currentStep` `null` renders the starting text from `fleet.threads.flowStrip` and no next-stage text.
13. [unit] A `stopped` status with `currentStep` `null` renders the plain stopped text from `fleet.threads.flowStrip`.
14. [unit] A `running` status whose current stage is `PLAN` renders four stage labels with `aria-current="step"` on `PLAN`.
15. [unit] A status with `spentUsd` `0.04` and `costCapUsd` `10` renders the text `Flow $0.04 / $10`.

### US-006

1. [unit] `ThreadActionBar` with `worktree.unpublished` true renders `thread-action-publish` with the default variant.
2. [unit] `ThreadActionBar` with `worktree.unpublished` false renders `thread-action-publish` with the outline variant.
3. [unit] `ThreadActionBar` with `flowStep` `SPEC_REVIEW` renders no `thread-action-plan` button.
4. [unit] `ThreadActionBar` with `flowStep` `SPEC_REVIEW` renders no `thread-action-run` button.
5. [unit] `ThreadActionBar` with `flowStep` `SPEC_REVIEW` renders `thread-action-flow` naming the translated `fleet.flows.step.SPEC_REVIEW`.
6. [unit] `ThreadWorktreeRow` whose `repoId` equals a `running` status's `repoId` passes that status's `currentStep` as the bar's `flowStep`.
7. [unit] `ThreadWorktreeRow` whose `repoId` differs from the status's `repoId` passes `flowStep` `null`.
8. [unit] `ThreadWorktreeRow` with a `stopped` status for its `repoId` passes `flowStep` `null`.
9. [integration] On the project thread page, `ThreadWorktreeStrip` receives the page's flow status as `flowStatus`.
10. [unit] `fleet.threads.handoff.flowRunning` has a non-empty value in both `en.json` and `zh.json`.

### US-007

1. [unit] `parseSystemNote('Flow f1 (feat-a) started.')` returns `{ kind: 'flow_started', flowId: 'f1', feature: 'feat-a' }`.
2. [unit] `parseSystemNote('Flow f1 (feat-a): step SPEC_REVIEW started, job j1.')` returns `{ kind: 'flow_step', flowId: 'f1', feature: 'feat-a', step: 'SPEC_REVIEW', jobId: 'j1' }`.
3. [unit] `parseSystemNote('Flow f1 (feat-a) stopped: step_failed, detail "agent \\"Explore\\" not found"')` returns kind `flow_stopped` with detail `agent "Explore" not found`.
4. [unit] `parseSystemNote('Flow f1 (feat-a) stopped: human_stop')` returns `{ kind: 'flow_stopped', flowId: 'f1', feature: 'feat-a', reason: 'human_stop', detail: null }`.
5. [unit] `parseSystemNote('Flow f1 (feat-a) stopped: step_failed, detail "unterminated')` returns `null`.
6. [unit] `parseSystemNote('Flow f1 (feat-a) completed. PR #8.')` returns `{ kind: 'flow_completed', flowId: 'f1', feature: 'feat-a', prNumber: 8 }`.
7. [unit] `parseSystemNote('Flow f1 (feat-a) completed.')` returns `prNumber` `null`.
8. [unit] `parseSystemNote('Flow f1: feature feat-a is ready (PR #8).')` returns `{ kind: 'flow_feature_ready', flowId: 'f1', feature: 'feat-a', prNumber: 8 }`.
9. [unit] `parseSystemNote('Flow f1 is waiting for its pull requests to be merged.')` returns `{ kind: 'flow_waiting_merge', flowId: 'f1' }`.
10. [unit] `parseSystemNote('Flow f1 (feat-a) is waiting for an answer at REVIEW: 2 question(s). Answer them on the flow page.')` returns `{ kind: 'flow_questions', flowId: 'f1', feature: 'feat-a', step: 'REVIEW', count: 2 }`.
11. [unit] `parseSystemNote('Action r1 (koda_start_flow) was approved and done: started 1 flows: nathapp-io/pulse')` returns `{ kind: 'request_done', requestId: 'r1', tool: 'koda_start_flow', result: 'started 1 flows: nathapp-io/pulse' }`.
12. [unit] `parseSystemNote('Action r1 (koda_start_flow) was approved and done: ')` returns `result` `''`.
13. [unit] `parseSystemNote('Action r1 (koda_start_flow) was rejected.')` returns `null`.
14. [unit] `parseSystemNote('anything else')` returns `null`.

### US-008

1. [unit] `ThreadMessage` with system content `Flow f1 (feat-a): step SPEC_REVIEW started, job j1.` and slug `acme` renders a link to `/acme/flows/f1`.
2. [unit] The same note renders a link to `/acme/fleet/jobs/j1`.
3. [unit] The same note's `thread-system-note` element has the raw content as its `title`.
4. [unit] The same note's visible text does not include `j1`.
5. [unit] A parsed started note whose feature is `<b>x</b>` renders no `b` element.
6. [unit] A system note `Flow f1 (feat-a) stopped: step_failed` renders the translated `fleet.flows.stopReason.step_failed`.
7. [unit] A system note `My system message` renders `My system message` as its text.
8. [unit] Every key under `fleet.threads.systemNote` in `en.json` has a non-empty value in `zh.json`.

### US-009

1. [unit] `ThreadControls` with `variant="menu"` for a creator of an active thread renders `thread-more`.
2. [unit] Opening `thread-more` for that creator shows `thread-raise-cap`.
3. [unit] Opening `thread-more` for that creator shows `thread-archive`.
4. [unit] With `variant="menu"` and `canMove` true, the menu shows `thread-move`.
5. [unit] Choosing `thread-move` emits `move`.
6. [unit] With `variant="menu"` for the creator of a live session, no `thread-end-session` renders.
7. [unit] With `variant="menu"` for a viewer who is not creator, not manager and `canMove` false, no `thread-more` renders.
8. [unit] Choosing `thread-raise-cap` in the menu opens the cap dialog prefilled with `maxCostUsd`.
9. [unit] Calling the exposed `openCap()` opens the cap dialog.
10. [unit] `ThreadControls` without `variant` renders `thread-end-session`, `thread-raise-cap` and `thread-archive` as row buttons for a creator of a live session.
11. [unit] `fleet.threads.header.more` has a non-empty value in both `en.json` and `zh.json`.

### US-010

1. [unit] `ThreadHeader` with `actions` renders `ThreadControls` with `variant="menu"`.
2. [unit] `ThreadHeader` with `actions` for the creator of a live session renders `thread-end-session`.
3. [unit] Clicking `thread-end-session` emits `endSession`.
4. [unit] `ThreadHeader` with `actions` for a non-creator renders no `thread-end-session`.
5. [unit] With `actions.flowStatus` spent `0.04` and cap `10`, the `thread-cost` text includes `Flow $0.04 / $10`.
6. [unit] With `actions.flowStatus` `null`, the `thread-cost` text equals `costText(thread)`.
7. [unit] For an unmetered thread with an estimate, the `thread-cost` text starts with the translated estimated text as today.
8. [unit] Opening `thread-cost` shows the thread spending cap text.
9. [unit] Choosing Raise spending cap in the `thread-cost` menu opens the cap dialog.
10. [unit] `ThreadHeader` without `actions` renders no `thread-cost` trigger and no `ThreadControls`.
11. [integration] The project thread page renders no `ThreadControls` outside the header.
12. [integration] On the project thread page, the header's `endSession` event calls `controller.endSession` once.
13. [integration] On the project thread page, the header's `move` event opens the existing move confirmation.
14. [unit] Every key under `fleet.threads.header` in `en.json` has a non-empty value in `zh.json`.

### US-011

1. [unit] `ThreadComposer` renders `#leading` slot content before `thread-send` in its bottom row.
2. [unit] `ThreadComposer` with `#leading` content and `showInput` false and `showStop` false still renders the slot content.
3. [integration] On a REPO thread page, `thread-mode` renders inside the composer.
4. [integration] On a WORKSPACE-kind thread, no `thread-mode` renders.
5. [unit] Calling `follow()` on a `ThreadTimeline` scrolled away from the bottom sets the viewport's `scrollTop` to its `scrollHeight`.
6. [unit] After `follow()`, `thread-latest` is not rendered.
7. [unit] `follow()` leaves `document.activeElement` unchanged.
8. [integration] On the project thread page, after `onSend` resolves with `{ ok: false }`, the timeline's `follow()` has been called once.
9. [integration] After `onDecideApproval` resolves, the timeline's `follow()` has been called once.
10. [integration] After `onAnswer` resolves, the timeline's `follow()` has been called once.

### US-012

1. [unit] `useThreadPanelState('t1')` with `koda.thread.panel.t1` set to `collapsed` yields `collapsed` true.
2. [integration] On the project thread page on a wide screen, the side panel receives `collapsible` and the `collapsed` value of `useThreadPanelState`.
3. [unit] When `localStorage.getItem` throws, `useThreadPanelState('t1')` yields `collapsed` false.
4. [unit] Setting `collapsed` to true writes `collapsed` to `koda.thread.panel.t1`.
5. [unit] `ThreadSpecPanel` with `collapsible` renders `thread-panel-toggle` with `aria-expanded="true"` when not collapsed.
6. [unit] Clicking `thread-panel-toggle` emits `update:collapsed` with true.
7. [unit] `ThreadSpecPanel` without `collapsible` renders no `thread-panel-toggle`.
8. [unit] With `collapsible` and `collapsed` true, the panel renders `thread-panel-rail`.
9. [unit] With `collapsible` and `collapsed` true, the `bar` slot content stays mounted.
10. [unit] With `rail.needsYou` 3, the rail renders a needs-you badge reading 3.
11. [unit] Clicking a rail badge emits `update:collapsed` with false.
12. [unit] The tab list carries the `sticky` class.
13. [unit] The `bar` slot content renders after the scroll area element.
14. [unit] The `#pinned` slot content renders before the scroll area element.
15. [unit] Every key under `fleet.threads.panel` in `en.json` has a non-empty value in `zh.json`.

### US-013

1. [unit] `ThreadPreApprovalCard` renders no `thread-costs` element.
2. [unit] `ThreadPreApprovalCard` renders no `thread-costs-spending-cap` element.
3. [unit] For an authorized viewer, `ThreadPreApprovalCard` renders `thread-preapproval`.
4. [integration] On the project thread page with a spec panel, `ThreadPreApprovalCard` renders inside the panel's `#flow` slot.
5. [integration] On the project thread page without worktrees, `ThreadPreApprovalCard` renders in the page column.
6. [unit] After a successful start, `ThreadSpecApprovalBar` emits `started` with the created flow ids.
7. [unit] After a successful start with a `running` status, the bar renders the text of `fleet.threads.flowStrip.short.running`.
8. [unit] `focusStart()` on a bar with an enabled start control makes it `document.activeElement` and returns true.
9. [unit] `focusStart()` on a bar with a disabled start control returns false.
10. [integration] When the approval bar emits `started`, the page sets the spec panel's tab to `flow`.
11. [integration] When the approval bar emits `started`, the timeline's `follow()` is called once.
12. [integration] On a wide screen with the panel collapsed, `start-again` from the strip sets the panel's `collapsed` to false.
13. [integration] On a wide screen, `start-again` calls the approval bar's `focusStart()` after the Flow tab is selected.
14. [integration] On a narrow screen, `start-again` opens the spec sheet with the tab `flow`.
15. [unit] Changing a mounted `ThreadSpecPanel`'s `tab` prop from `spec` to `flow` renders `spec-pane-flow`.

### US-014

1. [unit] `needsYouItems` for a thread with a `pendingQuestion` and one pending action returns kinds `question` then `review`.
2. [unit] `needsYouItems` for a thread with one pending action and one pending approval returns one `review` item with count 2.
3. [unit] `needsYouItems` with a `needs` flow status of 2 questions returns a last item of kind `flow_questions` with count 2.
4. [unit] `needsYouItems` with a `running` flow status and nothing pending returns an empty list.
5. [unit] `ThreadNeedsYou` with `mode="section"` and no items renders nothing.
6. [unit] `ThreadNeedsYou` with `mode="one"` and three items renders the text "1 of 3".
7. [unit] With `mode="one"` and three items, only the first item renders.
8. [unit] With `mode="one"`, clicking next renders the text "2 of 3".
9. [unit] A `flow_questions` item renders a link to `/acme/flows/<flowId>`.
10. [unit] The first rendered item's wrapper has `id="needs-you-first"` and `tabindex="-1"`.
11. [unit] `ThreadTimeline` with `questionElsewhere` true and a pending question renders no `ThreadQuestionCard`.
12. [unit] `ThreadTimeline` with `questionElsewhere` false and a pending question renders one `ThreadQuestionCard`.
13. [unit] Every key under `fleet.threads.needsYou` in `en.json` has a non-empty value in `zh.json`.

### US-015

1. [integration] On a wide screen with the panel open and a spec, `ThreadNeedsYou` with `mode="section"` renders inside the panel's `#pinned` slot.
2. [integration] In that case, no `ThreadNeedsYou` renders above the composer.
3. [integration] With the panel collapsed, `ThreadNeedsYou` with `mode="one"` renders above the composer.
4. [integration] On a thread without worktrees, `ThreadNeedsYou` with `mode="one"` renders above the composer.
5. [integration] The page passes `questionElsewhere` true to `ThreadTimeline`.
6. [integration] Answering the question card in Needs you calls `controller.answer` with the request id and the text.
7. [integration] With a pending question and one pending action, the header's `thread-review-jump` shows count 2.
8. [integration] Clicking `thread-review-jump` focuses `#needs-you-first`.
9. [integration] The strip's `needs-you` event focuses `#needs-you-first`.
10. [integration] With the panel collapsed and three Needs you items, the panel's `rail.needsYou` is 3.
11. [integration] On a wide screen with the panel open and a spec, `ThreadTodoPanel` renders inside the panel's `#pinned` slot.
12. [integration] In that case, no `ThreadTodoPanel` renders above the composer.
13. [integration] With the panel collapsed and 2 of 3 todos completed, the panel's `rail.todo` is `{ done: 2, total: 3 }`.
14. [integration] On a narrow screen, `ThreadTodoPanel` renders above the composer.
15. [integration] On a wide screen with the panel collapsed, `open-flow-tab` from the strip sets the panel's `collapsed` to false and its tab to `flow`.
