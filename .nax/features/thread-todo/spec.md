# SPEC: The agent's todo list on the thread page

## Summary

The runner moves `@nathapp/nax-agent` and `@nathapp/nax-agent-acp` to 0.96.0 and opens every native thread session
with the nax `todo` tool turned on. The session's `todo_list` events (from the native tool, and from ACP agents'
plans, which nax-agent-acp 0.96.0 turns into the same event) reach the API, which keeps the thread's current list in
a new `ChatThread.todos` column and returns it on the thread detail. The thread page shows it in a Todo panel pinned
above the message box, which updates live and survives a reload, a runner restart and a session resume.

## Motivation

Gap G16 / decision D11 in the koda + nax coding-agent gap SSOT (ruled 2026-12-05: todo tool first). nax 0.96.0 gave
the native agent a `todo` tool and turned ACP plans into the same list; nax chat shows it in a Todo panel. koda
threads show nothing: the runner pins 0.95.5, the native session never asks for the tool, and the API's thread line
parser counts an unknown `todo_list` line as bad and drops it. A person following a long turn has to read every tool
call to see where the agent is. Design: `docs/superpowers/specs/2026-12-05-thread-cost-estimate-and-todo-design.md`
section 5.2 (approach 1, pinned panel).

## Design

### The event (nax-agent 0.96.0, read-only)

`SessionEvent` / `TurnEvent` gain
`{ type: 'todo_list'; source: 'tool' | 'acp'; items: readonly { text: string; status: 'pending' | 'in_progress' | 'completed' }[] }`.
Each event carries the whole list and replaces the previous one; an empty `items` clears it. nax limits a list to
30 items (`TODO_MAX_ITEMS`) of at most 200 characters (`TODO_MAX_TEXT`, newlines replaced by spaces).
`NativeBackendOptions.todo?: boolean` turns the native tool on. `AgentSession.todos?(): readonly TodoItem[] | undefined`
returns the list a resumed session restored from its transcript (`TodoItem` is exported from `@nathapp/nax-agent`).

### Runner

- `apps/runner/package.json`: `@nathapp/nax-agent` and `@nathapp/nax-agent-acp` both pinned to exactly `0.96.0`
  (they stay in lockstep); `bun.lock` follows.
- `apps/runner/src/thread/session-factory.ts`, native branch: the `backendOptions` object passed to
  `this.agent.nativeBackend(...)` gains `todo: true`. The ACP branch is unchanged (an ACP agent's plan already
  arrives as `todo_list`).
- `ThreadEventWriter.event` already writes every session event it does not special-case, so `todo_list` lines reach
  the thread log with no writer change.
- `apps/runner/src/thread/thread-job-run.ts`: on both start paths, right after `writeMcpStatus(opened)`, when
  `opened.resumed` is true and `opened.session.todos?.()` returns a non-empty array, the run writes one line
  `{ type: 'todo_list', source, items, at }` through `writer.event`, where `source` is `'acp'` when
  `thread.backend.kind === 'acp'` and `'tool'` otherwise, and `at` is `this.deps.now().toISOString()`. A resumed
  session whose `todos` is absent, throws, or returns `undefined` or `[]` writes nothing (the stored list stays).
  When `opened.resumed` is false (a new session, including one opened after a context reset), the run instead
  writes `{ type: 'todo_list', source, items: [], at }` at the same point, so the API clears a list left by an
  earlier session and the panel never shows another session's plan.
  In nax 0.96.0 only the native session implements `todos()`; an ACP session has no such method, so in practice the
  restored-list line is written for native threads only (an ACP thread's list survives a resume through the stored
  `ChatThread.todos` column).

### API

- Migration `20261230090000_thread_todos`: `ALTER TABLE "ChatThread" ADD COLUMN "todos" JSONB;` and in
  `schema.prisma` `todos Json? // thread-todo: { items, source, updatedAt } | null`.
- `apps/api/src/fleet/threads/ingest/thread-line.ts`: new line type and parser.

  ```ts
  export interface TodoListThreadLine {
    type: 'todo_list';
    source: 'tool' | 'acp';
    items: { text: string; status: 'pending' | 'in_progress' | 'completed' }[];
    at?: string;
  }
  ```

  `parseThreadLine` handles `case 'todo_list'`: `source` must be `'tool'` or `'acp'`; `items` must be an array of at
  most 30 entries, each an object whose `text` is a string that is 1 to 200 characters after trimming and whose
  `status` is one of the three values; the parsed item keeps the trimmed text. Anything else returns `{ bad: true }`
  (counted as a skipped line, like every malformed line); a non-array `items`, or an entry that is not an object or
  whose `text` is not a string, is malformed too. `at` is kept when it is an ISO date and dropped otherwise (an
  invalid `at` never makes the line bad). `ThreadLine` gains
  `TodoListThreadLine`.
- `prisma-thread-ingest.repository.ts` fold loop: a new branch for `line.type === 'todo_list'` calls
  `foldTodoList(threadId, line, stale)`. When `stale` is false it writes `ChatThread.todos` =
  `{ items, source, updatedAt }` (`updatedAt` = `line.at` or the fold time) when `items` is non-empty, and SQL
  NULL (`Prisma.DbNull`, since a literal `null` is not accepted for a `Json?` column) when it is empty; it sets `threadChanged`, so the batch's live events include the existing `type: 'thread'` event
  and an open page reloads the detail. A stale line (a terminal job, or an older lease epoch) changes nothing: it
  writes no column and does not set `threadChanged` (unlike `foldMcpStatus`, whose caller sets it unconditionally).
- `ChatThreadRecord` gains the optional `todos?: ThreadTodos | null` (optional like `homeProject?`, so existing typed
  `ChatThreadRecord` fixtures keep compiling), set by `mapThread` from the column on every read: a value that is not
  an object with an `items` array maps to `null`. `ThreadTodos` =
  `{ items: { text: string; status: 'pending' | 'in_progress' | 'completed' }[]; source: 'tool' | 'acp'; updatedAt: string }`.
- `ThreadDto` gains `todos: ThreadTodos | null`, documented with
  `@ApiProperty({ nullable: true, type: 'object', description: "The agent's current todo list (thread-todo)", properties: { items: { type: 'array', items: { type: 'object', properties: { text: { type: 'string' }, status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] } } } }, source: { type: 'string', enum: ['tool', 'acp'] }, updatedAt: { type: 'string' } } })`.
  The thread list and the thread detail both carry it (both return `mapThread` records; a list is at most 30 short
  items per thread).
- `openapi.json` is regenerated with `bun run generate` (the CLI client it feeds is gitignored).
- Archiving or closing a thread leaves `todos` as it is.

### Web

- `apps/web/lib/thread-types.ts`: `ThreadTodoItem`, `ThreadTodos` (as above) and `ThreadDto.todos?: ThreadTodos | null`
  (optional, so a payload from an older API renders no panel).
- New `apps/web/lib/thread-todo.ts`:

  ```ts
  /** Done and total counts of a todo list. */
  export function todoProgress(items: readonly ThreadTodoItem[]): { done: number; total: number }
  /** True when the list has items and every one is completed. */
  export function todoAllDone(items: readonly ThreadTodoItem[]): boolean
  ```
- New `apps/web/components/fleet/threads/ThreadTodoPanel.vue`, props `{ todos: ThreadTodos | null | undefined }`:
  - Renders nothing when `todos` is null or undefined or has no items.
  - Otherwise a `<section data-testid="thread-todo-panel">` with a header button `data-testid="thread-todo-toggle"`
    whose text is `t('fleet.threads.todo.title', { done, total })` and whose `aria-expanded` reflects the state.
  - Expanded, one `<li data-testid="thread-todo-item" :data-status="item.status">` per item in list order, with a
    marker `✓` (completed, muted and struck through), `▸` (in_progress, medium weight) or `○` (pending), the marker
    `aria-hidden`, plus a visually hidden status label (`fleet.threads.todo.status.<status>`) and the item text.
    The list scrolls inside the panel past six rows (`max-h` with `overflow-y-auto`).
  - Starts collapsed when `todoAllDone(items)` is true, otherwise expanded. Clicking the toggle flips it. The panel
    changes state by itself only on a transition: a `todos` update that turns the list from not-all-done to all-done
    collapses it, and one that turns it from all-done to not-all-done expands it. Any other update (still not all
    done, still all done, or the same list) keeps the current state, including a state the person chose. When a
    list appears after none (`todos` was null, undefined or empty), the start rule applies again.
- Both thread pages, `apps/web/pages/[project]/threads/[id].vue` and `apps/web/pages/threads/[id].vue`, render
  `<FleetThreadsThreadTodoPanel :todos="controller.thread.value.todos" />` directly above
  `FleetThreadsThreadComposer`. No new stream handling: the existing `onThread` handler already reloads the detail.
- i18n, both `apps/web/i18n/locales/en.json` and `zh.json`:

  | key | en | zh |
  |:--|:--|:--|
  | `fleet.threads.todo.title` | Todo {done}/{total} done | 待办 {done}/{total} 已完成 |
  | `fleet.threads.todo.status.completed` | Done | 已完成 |
  | `fleet.threads.todo.status.in_progress` | In progress | 进行中 |
  | `fleet.threads.todo.status.pending` | Not started | 未开始 |

```
┌ Todo 2/5 done ─────────────────────── ▾ ┐
│ ✓ Read the failing test                  │
│ ✓ Find where the date is parsed          │
│ ▸ Fix the timezone offset                │
│ ○ Run the API tests                      │
│ ○ Publish                                │
└──────────────────────────────────────────┘
[ message box                        Send ]
```

### Integration

Read-only symbols (verified 2026-12-05 on main `fd07df1d2`):

- `apps/runner/src/thread/thread-job-run.ts`: `ThreadOpenResult` =
  `{ ok: true; session: AgentSession; resumed: boolean; web?; mcp? } | { ok: false; reason: string }`;
  `writeMcpStatus(opened)` is called on both start paths (after `createStream`), `this.writer.event(...)`.
- `apps/runner/src/thread/thread-event-writer.ts`: `ThreadEventWriter.event(line)` writes any object line,
  special-casing only `tool_input_delta`, `text_delta`, `stream_reset` and `turn_end`.
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts`: `foldMcpStatus(batch, projectId, threadId, line, stale, configuredAt)`
  is the pattern for a stale-guarded thread column fold; `threadChanged` drives the `type: 'thread'` live event.
- `apps/web/lib/thread-controller.ts`: `handlers.onThread` calls `reloadThread`.

Changed symbols (the baseline only locates the code; implement the target):

- `parseThreadLine`. Baseline: `default: return { bad: true }` for `todo_list`. Target: `case 'todo_list'` as in API.
- `ThreadLine`. Baseline: union without `TodoListThreadLine`. Target: union with it.
- `ChatThreadRecord` / `ThreadDto`. Baseline: no `todos`. Target: `todos?: ThreadTodos | null` on the record, `todos: ThreadTodos | null` on the DTO.
- `session-factory.ts` native `backendOptions`. Baseline: no `todo` key. Target: `todo: true`.

Patterns to follow: `ThreadMcpStatus.vue` (a small thread panel), `mcp-status-fold.spec.ts` (fold tests),
`thread-mcp-line.spec.ts` (line parser tests), `apps/runner/test/unit/thread-job-run-mcp.spec.ts` (run tests that
read the thread log).

### Failure Handling

| case | behaviour |
|:--|:--|
| `todo_list` line with an unknown `source`, a non-array `items`, a non-object item, more than 30 items, an item with an unknown status or empty/over-long text | Line is bad: skipped and counted, `todos` unchanged. |
| `todo_list` line with `items: []` | `todos` becomes `null`; the panel disappears. |
| `todo_list` line from a stale attempt | `todos` unchanged; no `thread` live event from that line. |
| Resumed session whose `todos()` throws or is absent | No line written; run continues. |
| Stored `todos` that is not an object with an `items` array | Mapped to `null`. |
| Detail payload without `todos` (older API) | No panel. |

## Out of Scope

- No todo history: only the current list is kept, and no per-turn or per-message todo record.
- The person cannot edit, tick or reorder todo items from the page; the list is the agent's.
- No setting to turn the todo tool off per project, per thread or per runner.
- The thread list page renders no todo list (its payload carries `todos`, unused), and the koda assistant tools, flows and `nax run` jobs show no todo list (nax keeps the tool off for `nax run` by design).
- The panel does not show whether the list came from the native tool or an ACP plan.
- No new live stream event type: the existing `type: 'thread'` event triggers the reload.
- The `.nax/mono/apps/runner/context.md` note that pins the nax-agent version to 0.95.5 is updated by hand after the run (the run cannot write under `.nax/`), followed by `nax generate`.
- US-003 only: keeping the in-progress row scrolled into view inside the panel is not pinned by an acceptance criterion (layout only).

## Stories

### US-001: Runner on nax 0.96.0 with the todo tool

No dependencies. Workdir: `apps/runner`.

Bump `@nathapp/nax-agent` and `@nathapp/nax-agent-acp` to exactly `0.96.0` in `apps/runner/package.json` and the
lockfile, open native sessions with `todo: true`, and write the restored todo list after a resumed session's
`mcp_status` line, as in Design "Runner".

### US-002: API parses `todo_list` lines

No dependencies. Workdir: `apps/api`.

Add `TodoListThreadLine`, the `case 'todo_list'` parser and the `ThreadLine` union member, as in Design "API".

### US-003: API stores and returns the current todo list

Depends on US-002. Workdir: `apps/api`.

Add the `ChatThread.todos` column and migration, the stale-guarded `foldTodoList` that sets `threadChanged`,
`todos` on `ChatThreadRecord` and `ThreadDto`, and regenerate `openapi.json`, as in Design "API".

### US-004: Todo panel component

Depends on US-003. Workdir: `apps/web`.

Add the web types, `apps/web/lib/thread-todo.ts`, `ThreadTodoPanel.vue` and the four i18n keys in `en.json` and
`zh.json`, as in Design "Web".

### US-005: Todo panel on both thread pages

Depends on US-004. Workdir: `apps/web`.

Render `ThreadTodoPanel` above the composer on `pages/[project]/threads/[id].vue` and `pages/threads/[id].vue`, fed
from `controller.thread.value.todos`, as in Design "Web".

### Context Files

**US-001**

- `apps/runner/src/thread/session-factory.ts` — the native `backendOptions`.
- `apps/runner/src/thread/thread-job-run.ts` — the two start paths and `writeMcpStatus`.
- `apps/runner/test/unit/thread-job-run-mcp.spec.ts` — run test harness that reads the thread log.
- `apps/runner/package.json` — the two pins.

**US-002**

- `apps/api/src/fleet/threads/ingest/thread-line.ts` — parser and line union.
- `apps/api/src/fleet/threads/ingest/thread-mcp-line.spec.ts` — parser test pattern.

**US-003**

- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts` — fold loop and `foldMcpStatus`.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `mapThread`.
- `apps/api/src/fleet/threads/dto/thread.dto.ts` — `ThreadDto`.
- `apps/api/src/fleet/threads/ingest/mcp-status-fold.spec.ts` — fold test pattern.
- `apps/api/test/integration/fleet/fleet-project-threads.integration.spec.ts` — GET thread integration test pattern.

**US-004**

- `apps/web/components/fleet/threads/ThreadMcpStatus.vue` — small panel pattern.
- `apps/web/lib/thread-types.ts` — thread DTO types.
- `apps/web/tests/helpers/mount-sfc.ts` — component mount helper.

**US-005**

- `apps/web/pages/[project]/threads/[id].vue` — project thread page.
- `apps/web/pages/threads/[id].vue` — workspace thread page.
- `apps/web/components/fleet/threads/ThreadTodoPanel.vue` — created by US-004, used here.
- `apps/web/tests/pages/threads-detail-page.spec.ts` — page mount harness.
- `apps/web/tests/pages/workspace-thread-detail-page.spec.ts` — workspace page mount harness.

### Creates

**US-001**

- `apps/runner/test/unit/thread-todo.spec.ts` — native option and restored-list tests.

**US-002**

- `apps/api/src/fleet/threads/ingest/thread-todo-line.spec.ts` — parser tests.

**US-003**

- `apps/api/prisma/migrations/20261230090000_thread_todos/migration.sql` — the column.
- `apps/api/src/fleet/threads/ingest/thread-todo-fold.spec.ts` — fold and mapping tests.
- `apps/api/test/integration/fleet/thread-todos.integration.spec.ts` — DB-backed GET detail and list tests (AC7, AC8), on the pattern of `fleet-project-threads.integration.spec.ts`.

**US-004**

- `apps/web/lib/thread-todo.ts` — progress helpers.
- `apps/web/components/fleet/threads/ThreadTodoPanel.vue` — the panel.
- `apps/web/tests/lib/thread-todo.spec.ts` — helper tests.
- `apps/web/tests/components/thread-todo-panel.spec.ts` — panel tests.

**US-005**

- `apps/web/tests/pages/thread-todo-pages.spec.ts` — page wiring tests.

### Modifies

**US-001**

- `bun.lock` — the workspace lockfile moves the runner's two nax packages, and the nax-ai package they depend on, from 0.95.5 to 0.96.0; no other package changes version.

**US-003**

- `openapi.json` — regenerated: `ThreadDto` gains the nullable `todos` object.

### Seams

- US-002 parses the `todo_list` line US-001's runner writes (the line shape in Design "The event").
- US-003 folds the `TodoListThreadLine` US-002 parses, through the ingest of a batch (US-003 AC1).
- US-005 consumes `ThreadTodoPanel` (US-004) through both thread pages' mounts (US-005 AC1, AC3).

## Acceptance Criteria

### US-001

1. [unit] `ThreadSessionFactory.open` for a native thread passes an options object with `todo: true` to the agent factory's `nativeBackend`.
2. [unit] `ThreadSessionFactory.open` for an ACP thread passes no `todo` key to the agent factory's ACP backend.
3. [unit] A thread run whose opener answers `{ ok: true, resumed: true }` with a native session whose `todos()` returns `[{ text: 'Fix the parser', status: 'in_progress' }]` writes a thread-log line `{ type: 'todo_list', source: 'tool', items: [{ text: 'Fix the parser', status: 'in_progress' }] }` with an ISO `at`.
4. [unit] In that run the `todo_list` line comes after the `session_started` line and after the `mcp_status` line in the thread log.
5. [unit] A run whose opener answers `resumed: false` writes exactly one `todo_list` line, with `items: []`, after the `mcp_status` line, even when the session's `todos()` returns items.
6. [unit] A resumed run whose session's `todos()` returns `[]` writes no `todo_list` line.
7. [unit] A resumed run whose session has no `todos` method writes no `todo_list` line and reaches RUNNING.
8. [unit] A resumed run whose session's `todos()` throws writes no `todo_list` line and reaches RUNNING.
9. [unit] A `todo_list` session event emitted during a turn is written to the thread log unchanged.

### US-002

1. [unit] `parseThreadLine` of `{ type: 'todo_list', source: 'tool', items: [{ text: ' Fix it ', status: 'pending' }] }` returns `{ type: 'todo_list', source: 'tool', items: [{ text: 'Fix it', status: 'pending' }] }`.
2. [unit] `parseThreadLine` of a `todo_list` line with `source: 'other'` returns `{ bad: true }`.
3. [unit] `parseThreadLine` of a `todo_list` line with 31 items returns `{ bad: true }`.
4. [unit] `parseThreadLine` of a `todo_list` line with an item whose status is `'done'` returns `{ bad: true }`.
5. [unit] `parseThreadLine` of a `todo_list` line with an item whose text is 201 characters after trimming returns `{ bad: true }`.
6. [unit] `parseThreadLine` of a `todo_list` line with an item whose text is only spaces returns `{ bad: true }`.
7. [unit] `parseThreadLine` of a `todo_list` line with `items: []` returns a `todo_list` line with `items: []`.
8. [unit] `parseThreadLine` of a `todo_list` line with `items: 'x'` returns `{ bad: true }`.
9. [unit] `parseThreadLine` of a `todo_list` line with an item `{ text: 7, status: 'pending' }` returns `{ bad: true }`.
10. [unit] `parseThreadLine` of a `todo_list` line with `items: [null]` returns `{ bad: true }`, and so does one with `items: [5]`.
11. [unit] `parseThreadLine` of a valid `todo_list` line with `at: '2026-12-05T08:00:00.000Z'` keeps that `at`, and with `at: 'yesterday'` returns the line without `at`.

### US-003

1. [integration] Ingesting a batch for a RUNNING thread job at its current lease epoch with one `todo_list` line of two items and `at: '2026-12-05T08:00:00.000Z'` sets `ChatThread.todos` to `{ items, source: 'tool', updatedAt: '2026-12-05T08:00:00.000Z' }` with those two items.
2. [integration] That batch's returned live events include one event of `type: 'thread'` for the thread.
3. [integration] Ingesting a later `todo_list` line with `items: []` sets `ChatThread.todos` to `null`.
4. [integration] Ingesting a `todo_list` line for a job in a terminal state leaves `ChatThread.todos` unchanged.
5. [integration] Ingesting a batch whose only line is a `todo_list` line for a job in a terminal state returns no live event of `type: 'thread'`.
6. [integration] Ingesting a `todo_list` line whose batch lease epoch is older than the job's leaves `ChatThread.todos` unchanged.
7. [integration] `GET /projects/:slug/threads/:id` for a thread whose `todos` column holds a list returns that list as `todos`.
8. [integration] `GET /projects/:slug/threads` returns that thread's item with the same `todos` list.
9. [unit] `mapThread` maps a stored `todos` value `{ items: 'x' }` to `todos: null`.
10. [unit] `mapThread` maps a null `todos` column to `todos: null`.

### US-004

1. [unit] `todoProgress([{ text: 'a', status: 'completed' }, { text: 'b', status: 'in_progress' }, { text: 'c', status: 'pending' }])` returns `{ done: 1, total: 3 }`.
2. [unit] `todoAllDone` returns true for two completed items, false for one completed and one pending item, and false for `[]`.
3. [unit] `ThreadTodoPanel` mounted with `todos: null` renders no `thread-todo-panel`.
4. [unit] `ThreadTodoPanel` mounted with a list whose `items` is empty renders no `thread-todo-panel`.
5. [unit] `ThreadTodoPanel` mounted with the three items of AC1 renders `thread-todo-toggle` with the English text `Todo 1/3 done` and `aria-expanded` `"true"`.
6. [unit] That panel renders three `thread-todo-item` nodes in list order whose `data-status` values are `completed`, `in_progress`, `pending`.
7. [unit] That panel's `in_progress` item shows the marker `▸` and the hidden status label `In progress`.
8. [unit] Clicking `thread-todo-toggle` on that panel hides every `thread-todo-item` and sets `aria-expanded` to `"false"`.
9. [unit] `ThreadTodoPanel` mounted with two completed items renders `thread-todo-toggle` with `aria-expanded` `"false"` and no `thread-todo-item`.
10. [unit] Updating an expanded panel's `todos` prop to a list where every item is completed collapses it.
11. [unit] Updating a collapsed all-done panel's `todos` prop to a list with a pending item expands it.
12. [unit] A panel the person collapsed by clicking `thread-todo-toggle` stays collapsed when its `todos` prop updates to another list that is still not all done.
13. [unit] A panel the person collapsed, whose `todos` prop then becomes `null` and then a list with a pending item, renders that list expanded.
14. [unit] `ThreadTodoPanel` mounted with the AC1 items under the `zh` locale renders `thread-todo-toggle` with the text `待办 1/3 已完成` and the in-progress item's hidden label `进行中`.

### US-005

1. [integration] `pages/[project]/threads/[id].vue` mounted with a thread detail whose `todos` holds one pending item renders `thread-todo-panel`.
2. [integration] On that page `thread-todo-panel` comes before the thread composer in document order.
3. [integration] `pages/threads/[id].vue` mounted with a thread detail whose `todos` holds one pending item renders `thread-todo-panel`.
4. [integration] `pages/[project]/threads/[id].vue` mounted with a thread detail without a `todos` property renders no `thread-todo-panel`.
5. [integration] On `pages/[project]/threads/[id].vue`, replacing the controller's thread with a detail whose `todos` has two items makes the panel render two `thread-todo-item` nodes.
