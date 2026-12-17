# SPEC: Thread responsiveness and full-width layout

## Summary

Make a thread show what it is doing and use the screen. Every assistant turn records when its first text arrived and
when it ended, and the thread page shows those timings under each reply. Between a sent message and the first reply,
the transcript shows "Starting agent…" or "Working…". The thread page uses the full content width, the transcript is
the page's only scroll area, and its scrollbar follows dark mode. A new thread's default cost cap rises from $5 to $10.

This is feature 1 of the approved design `docs/superpowers/specs/2026-12-17-thread-grow-in-place-design.md`
(sections 6.6, 6.7 and the default cap in 6.2).

## Motivation

On 2026-12-16 the owner used a PROJECT thread on koda-prod (v0.5.13) and found it unresponsive and hard to read:

- Turn duration and time to first text are recorded nowhere. The assistant row is created at `turn_start`, and
  `text_delta` / `turn_end` carry no time, so "the thread is slow" cannot be answered with numbers. Measured from the
  database, a reply's session start is 2-5 s; the model time is unknown.
- Between a sent message and the first text, the transcript shows nothing, so a starting session and a working agent
  look the same as a stuck one.
- The thread page is a `max-w-5xl` column (`apps/web/pages/[project]/threads/[id].vue:200`,
  `apps/web/pages/threads/[id].vue:172`) on a wide screen, and the transcript is its own `max-h-[58dvh]` scroller
  inside a page that also scrolls (`apps/web/components/fleet/threads/ThreadTimeline.vue:100`): two scrollbars.
- `apps/web/assets/css/globals.css` sets no `color-scheme`, so the transcript's native scrollbar is white in dark mode.
- The owner asked for a $10 default thread cost cap (today `value.maxCostUsd ?? 5` in
  `apps/api/src/fleet/threads/thread-input.ts:97`, and `maxCostUsd: 5` in both web new-thread forms).

The design also called for idle sessions to free their slot. That shipped in v0.5.13 as #652 (`releaseIdleThread`,
`fillRunnerThreads` pressure, `threadCapacityPressure` in the sync response) after the measured 648 s wait; it is
not changed here (see Out of Scope).

## Design

### Approach

- **Timings are fold times.** The API stamps `firstTextAt` when it folds the first non-empty `text_delta` of a turn
  and `turnEndedAt` when it folds the turn's `turn_end`, using the API clock. No runner protocol change. The turn's
  start is the assistant row's existing `createdAt` (written when `turn_start` is folded). Precision is the runner's
  line delivery latency (about a second), which is enough to tell session start, model time and tool time apart.
- **The web derives everything from messages.** Two pure helpers in `apps/web/lib/thread-view.ts`: `turnTiming`
  (seconds from the row's `createdAt` to `firstTextAt` and to `turnEndedAt`) and `turnActivity` (`'starting'`,
  `'working'` or `null` from message statuses). Live updates already re-read a message on every `message` event, so
  the new fields arrive without an SSE change.
- **Single scroll area.** The app layout (`apps/web/layouts/default.vue`) stacks a sticky `h-14` header, an optional
  breadcrumb bar (`v-if="breadcrumbItems.length > 1"`, present on thread pages) and `<main class="px-4 py-4 sm:px-6">`
  inside a main-area column (`flex min-w-0 flex-1 flex-col`). A fixed `calc()` budget would break whenever that chrome
  changes, so the layout owns the height: a page opts in with `definePageMeta({ layout: 'default', fillHeight: true })`,
  and when `route.meta.fillHeight` is true the layout adds `h-dvh` to the main-area column and `flex flex-1 flex-col
  min-h-0` to `<main>`. Pages without the flag render exactly as today. Both thread detail pages set the flag; their
  root becomes a full-width flex item `flex flex-1 flex-col min-h-0 overflow-y-auto` (no `mx-auto`, no `max-w-5xl`).
  Inside it the header, controls and notices keep their natural height; `ThreadTimeline`'s first root element takes the
  remaining height (`flex-1` with a `min-h-64` floor) and its viewport fills it (`h-full overflow-y-auto`), so the
  existing follow/Latest logic, which reads the viewport's `scrollTop`/`scrollHeight`, is unchanged. Everything after
  the timeline (review, todo, composer, flows, start flow, costs) keeps its order and natural height below it. In the
  common case (no open review and no flows) the root does not overflow and the timeline is the only scroll area; only
  when the fixed sections exceed the viewport does the page root scroll as a whole, and the timeline never shrinks
  below its floor. The window itself never scrolls on a thread page.
- **Dark scrollbar.** The timeline viewport carries `[scrollbar-width:thin]`, `[scrollbar-color:hsl(var(--border))_transparent]`
  and `dark:[color-scheme:dark]`. `globals.css` also adds `color-scheme: light` on `:root` and `color-scheme: dark` on
  `.dark`, inside the first `@layer base` block (the one that defines `:root` and `.dark`, line 5) so every other native scroller follows the theme.

### Integration

Read-only (verified 2026-12-17 on `91e320918`, main `fa70cbb61` plus the design doc commits):

- `foldAssistantLine(batch, threadId, line)` in `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts`
  (around line 560): creates the assistant row on `turn_start`, appends text on `text_delta`, finalizes status on
  `turn_end`. Uses `new Date()` for times elsewhere in the file (no injected clock).
- `mapMessage(row)` in `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` (around line 1720) spreads every
  `ChatMessage` column into the record, so new columns pass through once the record type carries them.
- Message listing routes: `GET` `:id/messages` in `apps/api/src/fleet/threads/threads.controller.ts:399` and
  `apps/api/src/fleet/threads/workspace-threads.controller.ts:124`.
- `validateCreateThread` and `validateCreateWorkspaceThread` in `apps/api/src/fleet/threads/thread-input.ts`; the
  workspace path delegates to `validateCreateThread`, so one default covers REPO, PROJECT and WORKSPACE threads.
- Web: `ChatMessageDto` in `apps/web/lib/thread-types.ts:359`; `ThreadMessage.vue` renders the header with
  `dates.dateTime(props.message.createdAt)`; message statuses in `apps/web/lib/thread-view.ts` (`pending`,
  `streaming`, `steering`, `waiting`); a user message is `pending` until a session consumes it (`input_consumed`
  sets `complete`).

Changed symbols. The baseline only locates the code; implement the target.

- `ChatMessage` (Prisma model, `apps/api/prisma/schema.prisma`).
  Baseline: no timing columns. Target: adds `firstTextAt DateTime?` and `turnEndedAt DateTime?`, by a new migration
  named after the latest one (`20270117090000_approval_ticket_snapshot`), e.g.
  `20270118090000_chat_message_turn_timings`.
- `ChatMessageRecord` (`apps/api/src/fleet/threads/domain/chat-thread.domain.ts`) and `ChatMessageDto`
  (`apps/api/src/fleet/threads/dto/thread.dto.ts`).
  Baseline: no timing fields. Target: the record gains optional `firstTextAt?: Date | null` and
  `turnEndedAt?: Date | null` (optional so existing typed `ChatMessageRecord` fixtures stay valid; `mapMessage`
  always fills them from the row), and the DTO gains required nullable `firstTextAt` and `turnEndedAt`, documented in
  OpenAPI as nullable date-times; `openapi.json` and the CLI client regenerated with `bun run generate`.
- `validateCreateThread` default. Baseline: `value.maxCostUsd ?? 5`. Target: `value.maxCostUsd ?? 10`.
- Web `ChatMessageDto` (`apps/web/lib/thread-types.ts`). Target: adds optional `firstTextAt?: string | null` and
  `turnEndedAt?: string | null` (optional so older fixtures stay valid).
- New web helpers in `apps/web/lib/thread-view.ts`:
  `turnTiming(message: ChatMessageDto): { firstTextSeconds: number | null; totalSeconds: number | null } | null` and
  `turnActivity(messages: readonly ChatMessageDto[]): 'starting' | 'working' | null`, plus
  `formatTurnSeconds(seconds: number): string`: round to one decimal; if the rounded value is below 10 print it with
  one decimal, otherwise print the value rounded to a whole number.

### Failure Handling

| Case | Behaviour |
|---|---|
| A person stops a turn | The runner sends `turn_end` with status `cancelled`; `turnEndedAt` is stamped (US-001 AC-6) |
| A turn ends without `turn_end` (runner crash, session failed; the job ending marks the streaming row errored) | `turnEndedAt` stays null; the reply shows the first-text timing only (US-002 AC-6), or no timing line when that is null too (US-002 AC-3, AC-7) |
| A turn produces no text (tool-only or errored before text) | `firstTextAt` stays null; the reply shows the total only when `turnEndedAt` is set |
| Messages written before the migration | Both columns are null; no timing line is shown |
| A repeated `turn_end` for a turn that already has `turnEndedAt` | The first value is kept |

## Out of Scope

- Slot accounting is unchanged: idle sessions are already released on demand by #652 (`releaseIdleThread`, `fillRunnerThreads`, `threadCapacityPressure`); releasing several idle sessions in one sync is not done here.
- The runner's `threadCapacity` value: raising runner-prod from 2 to 3 is a manual admin step on the runner page, not part of this feature, and the schema default `@default(2)` is unchanged.
- No runner protocol change: `turn_start`, `text_delta` and `turn_end` lines gain no timestamp fields; timings are API fold times.
- The short gap between `input_consumed` (the user message becomes `complete`) and `turn_start` (the assistant row appears), typically well under a second, shows no activity line.
- A `pending` `user` message always yields `'starting'` in `turnActivity`, including an optimistic `local:` message and one older than the latest reply: `pending` means no session has consumed it yet.
- Stamping `turnEndedAt` when a turn's job ends without a `turn_end` line (runner crash, session failure) is not done; that row keeps `turnEndedAt` null.
- No queue-wait or session-start timing per message; the job's existing `queuedAt` / `assignedAt` / `startedAt` columns stay the only record of them.
- The `ChatThread.maxCostUsd` column default `@default(5)` is unchanged: every create path passes the validated value.
- The Plan/Run handoff default (`THREAD_HANDOFF_DEFAULT_MAX_COST_USD = 5`) and the dispatch form default (`DISPATCH_DEFAULTS.maxCostUsd = 5`) are unchanged.
- No spec panel, worktree, flow or outcome-note work: those are features 2-4 of the design.
- The order of the sections below the transcript (review, todo, composer, flows, start flow, costs) is unchanged.

## Stories

### US-001: Record turn timings and raise the default thread cap

No dependencies. Workdir: `apps/api`.

The stamp ACs fold lines through the repository's public `fold(batch)` method (`foldAssistantLine` is private).
Add `firstTextAt` and `turnEndedAt` to `ChatMessage` with a migration, stamp them in `foldAssistantLine`, expose
them on the message record and DTO (both listing routes), regenerate `openapi.json` and the CLI client, and change
the default thread cost cap to 10.

### US-002: Show turn timings and the turn activity line

Depends on US-001. Workdir: `apps/web`.

Add `firstTextAt` / `turnEndedAt` to the web `ChatMessageDto`, add `turnTiming`, `formatTurnSeconds` and
`turnActivity` to `lib/thread-view.ts`, render the timing line under each assistant reply in `ThreadMessage.vue`,
and render the activity line as the last item of the transcript in `ThreadTimeline.vue`, with en and zh strings.

### US-003: Full-width single-scroll thread page, dark scrollbar, $10 form default

No dependencies. Workdir: `apps/web`.

Add the layout's `fillHeight` page-meta flag, make both thread detail pages full-width flex columns that fill the
remaining height with the timeline as the only scroll area,
theme the timeline scrollbar and the document `color-scheme`, add a Playwright journey for the layout, and set the
new-thread forms' initial cost cap to 10.

### Context Files

**US-001**
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts` — `foldAssistantLine`, where the stamps go
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.spec.ts` — existing fold tests and their Prisma doubles
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `mapMessage`
- `apps/api/src/fleet/threads/dto/thread.dto.ts` — `ChatMessageDto`
- `apps/api/src/fleet/threads/thread-input.ts` — `validateCreateThread` default

**US-002**
- `apps/web/lib/thread-view.ts` — status constants and existing helpers
- `apps/web/lib/thread-types.ts` — `ChatMessageDto`
- `apps/web/components/fleet/threads/ThreadMessage.vue` — reply header and content
- `apps/web/components/fleet/threads/ThreadTimeline.vue` — transcript entries
- `apps/web/tests/lib/thread-timeline.spec.ts` — existing timeline test style

**US-003**
- `apps/web/pages/[project]/threads/[id].vue` — project thread page root
- `apps/web/pages/threads/[id].vue` — workspace thread page root
- `apps/web/components/fleet/threads/ThreadTimeline.vue` — viewport and follow logic
- `apps/web/tests/pages/threads-detail-page.spec.ts` — page mount harness
- `apps/web/tests/e2e/fleet-threads.e2e.spec.ts` — scripted-runner thread journeys to reuse

### Creates

**US-001**
- `apps/api/prisma/migrations/20270118090000_chat_message_turn_timings/migration.sql` — adds the two nullable columns

**US-002**
- `apps/web/tests/lib/thread-turn-timing.spec.ts` — unit tests for `turnTiming`, `formatTurnSeconds`, `turnActivity`

**US-003**
- `apps/web/tests/e2e/thread-layout.e2e.spec.ts` — Playwright: at 1440x900, for a PROJECT thread with no review or flows whose transcript is made longer than the viewport by two turns the scripted runner answers with a 150-line reply each (the `ScriptedRunner` session flow used by `fleet-threads.e2e.spec.ts`), `document.documentElement.scrollHeight <= document.documentElement.clientHeight`, the `thread-timeline` viewport has `scrollHeight > clientHeight`, the composer box is inside the viewport, and after `document.documentElement.classList.add('dark')` (the pattern in `tests/e2e/a11y.spec.ts:79`) the computed `color-scheme` of `document.documentElement` is `dark`

### Modifies

**US-001**
- `apps/api/prisma/schema.prisma` — `ChatMessage` gains `firstTextAt DateTime?` and `turnEndedAt DateTime?`.
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts` — `foldAssistantLine` stamps `firstTextAt` on the first non-empty `text_delta` and `turnEndedAt` on `turn_end`, each only while the stored value is `null` or absent (compare with `== null`).
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — `ChatMessageRecord` gains optional `firstTextAt?: Date | null` and `turnEndedAt?: Date | null`.
- `apps/api/src/fleet/threads/dto/thread.dto.ts` — `ChatMessageDto` gains the two nullable date-time properties.
- `apps/api/src/fleet/threads/thread-input.ts` — the absent-`maxCostUsd` default changes from 5 to 10.
- `apps/api/src/fleet/threads/thread-input.spec.ts` — The normalized-result expectations for inputs that omit `maxCostUsd` (lines 31, 57, 65) expect `maxCostUsd: '10'` instead of `'5'`; inputs that pass a cap keep their value.
- `apps/api/src/fleet/threads/workspace-thread-input.spec.ts` — The expectation for an input that omits `maxCostUsd` (line 23) expects `'10'` instead of `'5'`.
- `apps/api/src/fleet/threads/threads.service.spec.ts` — The PROJECT create expectation whose input omits `maxCostUsd` (around line 523) expects `maxCostUsd: '10'`; fixtures that set `'5'` explicitly stay.
- `apps/api/src/fleet/threads/workspace-threads.service.spec.ts` — Create expectations whose input omits `maxCostUsd` (around line 123) expect `maxCostUsd: '10'`; fixtures that set `'5'` explicitly stay.
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.spec.ts` — The fake `Msg` row type (lines 9-15) gains optional `firstTextAt?: Date | null` and `turnEndedAt?: Date | null`, and the in-memory `chatMessage.create` default row (around lines 108-110) may set both to `null`; the new US-001 ACs are added in this file; existing assertions are unchanged.
- `openapi.json` — regenerated by `bun run generate` for the two new `ChatMessageDto` properties.
- `apps/cli/src/generated/` — regenerated by `bun run generate`; never hand-edited.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.spec.ts` — The new US-001 `mapMessage` AC (both timings set, and both null) is added here; existing assertions are unchanged.

**US-002**
- `apps/web/lib/thread-types.ts` — `ChatMessageDto` gains optional `firstTextAt` and `turnEndedAt` (`string | null`).
- `apps/web/lib/thread-view.ts` — adds `turnTiming`, `formatTurnSeconds` and `turnActivity`.
- `apps/web/components/fleet/threads/ThreadMessage.vue` — renders `data-testid="thread-turn-timing"` under an assistant reply when `turnTiming` is not null.
- `apps/web/components/fleet/threads/ThreadTimeline.vue` — renders `data-testid="thread-activity"` (`role="status"`) as the last child of the transcript when `turnActivity` is not null.
- `apps/web/tests/components/thread-message.spec.ts` — The new US-002 timing-line ACs for `ThreadMessage` are added here; existing assertions are unchanged.
- `apps/web/tests/lib/thread-timeline.spec.ts` — The new US-002 `thread-activity` ACs for `ThreadTimeline` may be added here; existing assertions are unchanged.
- `apps/web/i18n/locales/en.json` — Add `fleet.threads.message.timing.both` ("First text {first} s · done in {total} s"), `fleet.threads.message.timing.firstOnly` ("First text {first} s"), `fleet.threads.message.timing.totalOnly` ("Done in {total} s"), `fleet.threads.activity.starting` ("Starting agent…"), `fleet.threads.activity.working` ("Working…").
- `apps/web/i18n/locales/zh.json` — Add the same keys: `fleet.threads.message.timing.both` ("首个回复 {first} 秒 · 用时 {total} 秒"), `fleet.threads.message.timing.firstOnly` ("首个回复 {first} 秒"), `fleet.threads.message.timing.totalOnly` ("用时 {total} 秒"), `fleet.threads.activity.starting` ("正在启动智能体…"), `fleet.threads.activity.working` ("处理中…").

**US-003**
- `apps/web/pages/[project]/threads/[id].vue` — `definePageMeta` gains `fillHeight: true`; the root element gets `data-testid="thread-page"`, drops `mx-auto` and `max-w-5xl`, and becomes `flex flex-1 flex-col min-h-0 overflow-y-auto`; the timeline sits in the flexible region.
- `apps/web/pages/threads/[id].vue` — Same `fillHeight: true` page meta and root change as the project thread page.
- `apps/web/layouts/default.vue` — When `route.meta.fillHeight` is true, the main-area column (`flex min-w-0 flex-1 flex-col`) adds `h-dvh` and `<main id="main">` adds `flex flex-1 flex-col min-h-0`; otherwise both render as today.
- `apps/web/tests/layouts/default.spec.ts` — The new US-003 layout ACs (fillHeight on and off) are added here; existing assertions are unchanged.
- `apps/web/tests/pages/workspace-threads-new-page.spec.ts` — The two submit expectations that type only a title (around lines 421 and 437) expect `maxCostUsd: 10` instead of `5`, because the untouched form now defaults to 10.
- `apps/web/tests/e2e/fleet-threads.e2e.spec.ts` — The PROJECT thread creation expectation that submits the untouched cap (around line 370) expects `maxCostUsd: 10` instead of `5`.
- `docs/ux/redesign/MASTER-PLAN.md` — The web app's agent guide (UX redesign section) requires layout changes to update this plan's Status table and Decisions log in the same PR: record the thread page `fillHeight` single-scroll layout and the dark scrollbar.
- `apps/web/components/fleet/threads/ThreadTimeline.vue` — The first root element gains `flex-1` and `min-h-64`; the `thread-timeline` viewport drops `max-h-[58dvh]`, gains `h-full`, `[scrollbar-width:thin]`, `[scrollbar-color:hsl(var(--border))_transparent]` and `dark:[color-scheme:dark]`, and keeps `overflow-y-auto`, `tabindex="0"`, the `aria-label` and the scroll handler.
- `apps/web/assets/css/globals.css` — Adds `color-scheme: light` on `:root` and `color-scheme: dark` on `.dark` inside the first `@layer base` block (line 5, which defines `:root` and `.dark`).
- `apps/web/components/fleet/threads/ProjectThreadForm.vue` — initial `maxCostUsd` changes from 5 to 10.
- `apps/web/components/fleet/threads/WorkspaceThreadForm.vue` — initial `maxCostUsd` changes from 5 to 10.
- `apps/web/tests/pages/threads-detail-page.spec.ts` — The new US-003 page-root ACs are added here; no existing assertion pins the root classes, so none is expected to change.
- `apps/web/tests/pages/workspace-thread-detail-page.spec.ts` — The new US-003 workspace page-root AC is added here; no existing assertion pins the root classes, so none is expected to change.

### Seams

- US-001 -> US-002 (data contract): the web consumes `firstTextAt` and `turnEndedAt` from `GET :id/messages` and from the per-message re-read on a `message` event. US-001 AC-9 pins that the listing returns both fields; US-002's component ACs consume them through `ChatMessageDto`.
- US-002 internal: `turnTiming` / `formatTurnSeconds` feed `ThreadMessage.vue`, and `turnActivity` feeds `ThreadTimeline.vue`. The component ACs mount the real components with real helpers (no helper stubs).

## Acceptance Criteria

### US-001

1. [unit] Folding a `turn_start` line through `PrismaThreadIngestRepository.fold(batch)` creates the assistant row with `firstTextAt` null and `turnEndedAt` null.
2. [unit] With the system time fixed at `2026-12-17T10:00:03.200Z`, folding the turn's first `text_delta` whose `text` is non-empty updates the assistant row with `firstTextAt` equal to that time.
3. [unit] Folding a second non-empty `text_delta` for the same turn, at a later fixed time, leaves `firstTextAt` at the first value: the `chatMessage.update` data for that fold has no `firstTextAt` key.
4. [unit] Folding a `text_delta` whose `text` is the empty string, on a row whose `firstTextAt` is null, leaves `firstTextAt` null.
5. [unit] With the system time fixed at `2026-12-17T10:00:41.000Z`, folding a `turn_end` with status `completed` updates the assistant row with `turnEndedAt` equal to that time.
6. [unit] Folding a `turn_end` with status `errored`, and one with status `cancelled` (a turn the person stopped), each sets `turnEndedAt` to the fold time.
7. [unit] Folding a `turn_end` for a row whose `turnEndedAt` is already set leaves `turnEndedAt` at the existing value.
8. [unit] `mapMessage` maps a row with `firstTextAt` and `turnEndedAt` set to a record carrying both as the same `Date` values, and a row with both null to a record carrying both as `null`.
9. [integration] After `turn_start`, a non-empty `text_delta` and `turn_end` lines are folded through `fold(batch)`, `GET /projects/:slug/threads/:id/messages` returns each assistant item with `firstTextAt` and `turnEndedAt` as ISO date-time strings when set and `null` when not, and each user item with both `null`.
10. [integration] `GET /threads/:id/messages` (the workspace thread listing in `workspace-threads.controller.ts`) returns an assistant item with `firstTextAt` and `turnEndedAt` as ISO date-time strings when set.
11. [unit] `validateCreateThread` with kind `PROJECT` and no `maxCostUsd` returns `maxCostUsd: '10'`.
12. [unit] `validateCreateThread` with kind `REPO` and no `maxCostUsd` returns `maxCostUsd: '10'`.
13. [unit] `validateCreateWorkspaceThread` with no `maxCostUsd` returns `maxCostUsd: '10'`.
14. [unit] `validateCreateThread` with `maxCostUsd: 5` returns `maxCostUsd: '5'` (an explicit cap is kept).

### US-002

1. [unit] `turnTiming` for an assistant message with `createdAt` `2026-12-17T10:00:00.000Z`, `firstTextAt` `2026-12-17T10:00:03.200Z` and `turnEndedAt` `2026-12-17T10:00:41.000Z` returns `{ firstTextSeconds: 3.2, totalSeconds: 41 }`.
2. [unit] `turnTiming` for an assistant message with `firstTextAt` null and `turnEndedAt` set returns `firstTextSeconds: null` and the total.
3. [unit] `turnTiming` returns `null` for an assistant message whose `firstTextAt` and `turnEndedAt` are both null or absent, and for any `user` or `system` message.
4. [unit] `formatTurnSeconds(3.24)` returns `'3.2'`, `formatTurnSeconds(41.4)` returns `'41'`, and `formatTurnSeconds(9.96)` returns `'10'`.
5. [unit] `ThreadMessage` mounted with an assistant message carrying both timings renders `thread-turn-timing` with the text "First text 3.2 s · done in 41 s" from `en.json` `fleet.threads.message.timing.both`.
6. [unit] `ThreadMessage` mounted with an assistant message carrying only `turnEndedAt` renders `thread-turn-timing` with "Done in 41 s" (`fleet.threads.message.timing.totalOnly`), and one carrying only `firstTextAt` renders "First text 3.2 s" (`fleet.threads.message.timing.firstOnly`).
7. [unit] `ThreadMessage` mounted with an assistant message without timings, and with a user message, renders no `thread-turn-timing` element.
8. [unit] `turnActivity` returns `'starting'` when the messages include a `user` message with status `pending`.
9. [unit] `turnActivity` returns `'working'` when no `user` message is `pending` and the highest-`seq` `assistant` message has status `streaming` and empty `content`.
10. [unit] `turnActivity` returns `null` when the highest-`seq` `assistant` message is `streaming` with non-empty `content`, when every message is `complete`, and for an empty array.
11. [unit] `turnActivity` ignores `user` messages with status `steering` or `waiting` (input already handed to, or queued behind, a running turn): with such a message and the highest-`seq` `assistant` message `streaming` with empty `content` it returns `'working'`, and with every `assistant` message `complete` it returns `null`.
12. [unit] `ThreadTimeline` mounted with messages for which `turnActivity` is `'starting'` renders `thread-activity` with `role="status"` and the text "Starting agent…" (`fleet.threads.activity.starting`) as the transcript's last child.
13. [unit] `ThreadTimeline` mounted with messages for which `turnActivity` is `'working'` renders `thread-activity` with "Working…" (`fleet.threads.activity.working`), and with all messages `complete` renders no `thread-activity` element.
14. [unit] `en.json` and `zh.json` both define `fleet.threads.message.timing.both`, `fleet.threads.message.timing.firstOnly`, `fleet.threads.message.timing.totalOnly`, `fleet.threads.activity.starting` and `fleet.threads.activity.working`, and each zh value differs from its en value.

### US-003

1. [unit] The project thread page mounted with a loaded thread renders a root element with `data-testid="thread-page"` whose classes include `flex`, `flex-1`, `flex-col`, `min-h-0` and `overflow-y-auto`, and include no class starting with `max-w-` and no `mx-auto`.
2. [unit] The workspace thread page mounted with a loaded thread renders the same `thread-page` root with `flex`, `flex-1`, `flex-col`, `min-h-0` and `overflow-y-auto`, and no class starting with `max-w-` and no `mx-auto`.
3. [unit] `ThreadTimeline` renders its first root element with classes `flex-1` and `min-h-64`, and its `thread-timeline` viewport with classes `h-full` and `overflow-y-auto` and no class starting with `max-h-`.
4. [unit] The `thread-timeline` viewport carries the classes `[scrollbar-width:thin]`, `[scrollbar-color:hsl(var(--border))_transparent]` and `dark:[color-scheme:dark]`.
5. [unit] Regression guard: the `thread-timeline` viewport keeps `tabindex="0"` and `aria-label` equal to the `en.json` value of `fleet.threads.timeline.transcriptLabel`.
6. [unit] Regression guard: with the viewport's `scrollHeight` 2000, `clientHeight` 500 and `scrollTop` 0, firing its `scroll` event shows the `thread-latest` button, and activating it sets the viewport's `scrollTop` to its `scrollHeight`.
7. [unit] On the project thread page, the `thread-composer` element follows the `thread-timeline` element in document order and both are inside `thread-page`.
8. [unit] The project new-thread form (`ProjectThreadForm`) mounted with no draft shows the cost cap input with value `10`.
9. [unit] The workspace new-thread form (`WorkspaceThreadForm`) mounted with no draft shows the cost cap input with value `10`.
10. [unit] The default layout mounted with `route.meta.fillHeight` true renders the main-area column with class `h-dvh` and the `main#main` element with classes `flex`, `flex-1`, `flex-col` and `min-h-0`.
11. [unit] Regression guard: the default layout mounted with no `fillHeight` in `route.meta` renders the main-area column without `h-dvh` and `main#main` without `flex-1` or `min-h-0`.
