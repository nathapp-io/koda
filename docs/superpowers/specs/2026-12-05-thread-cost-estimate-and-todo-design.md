# Estimated cost for unpriced threads, and the agent's todo list on the thread page: design

Date: 2026-12-05. Gaps G12 / D8 (Codex reports $0) and G16 / D11 (todo tool) in the koda + nax coding-agent gap SSOT.
Status: draft, builder-checked, awaiting approval.

## 1. Intent

- **Estimate.** A Codex thread shows "Not metered" today, although Codex reports how many tokens every turn used.
  A person cannot tell whether a thread was cheap or expensive. koda should show what those tokens would cost,
  clearly marked as an estimate.
- **Todo.** nax 0.96.0 gave the native agent a `todo` tool and turned ACP agents' plans into the same todo list.
  A person watching a koda thread should see that list, the way nax chat shows its Todo panel, so they can follow
  a long turn without reading every tool call.

User decisions (2026-12-05):
- D8 and D11 accepted as recommended (SSOT section 4).
- **Amended 2026-12-10 (owner ruling, gap SSOT G12):** the estimate now **counts toward the thread's spending
  cap**: the API's send refusal and a new session's budget use cost + estimate (`cappedSpendUsd`), and the runner's
  spend meter adds a line's estimate. It still never writes a cost event and never enters analytics or budgets. The
  bullet below is the original 2026-12-05 call, kept for history.
- **The estimate is shown only, labelled "estimated". It never counts toward the spending cap**, never writes a
  cost event and never enters analytics. Reason: Codex in koda runs on a ChatGPT subscription, so the estimate is a
  notional API price, not money spent; a cap tripping on it would stop threads that cost nothing extra.
- Estimate: **approach A**, worked out on the runner.
- Todo: **approach 1**, one pinned Todo panel above the message box.

## 2. Goals, non-goals, anti-goals

Goals
- A thread whose agent reports tokens but no cost, and whose model koda can price, shows an estimated cost
  (`~$0.04 estimated`) in the thread header, with a hint saying it is an API-price estimate that the cap ignores.
- Each assistant message of such a thread carries its own estimate where per-message cost is shown today.
- An unpriced thread koda cannot price (no pinned model, or a model missing from the catalog) keeps "Not metered"
  and its token count, as today.
- Native threads get the nax `todo` tool.
- The thread page shows the thread's current todo list from native threads and from ACP agents that send plans.
  It updates live, and it is still there after a reload, a runner restart or a session resume.

Non-goals
- Any change to how priced (`computed` / `reported`) cost is recorded, capped or reported.
- Estimates in fleet analytics, cost reports, budgets or the job cost column.
- Estimating from the agent's default model when the thread did not pin one (koda cannot know it).
- Todo history (only the current list is kept), editing the list from the page, or todo items in the koda
  assistant tools, flows or `nax run` jobs (nax keeps the tool off for `nax run` by design).
- Turning the todo tool off per project or per thread.

Anti-goals
- An estimate that can stop a thread, block a send, or be mistaken for real spend.
- A todo panel that pushes the transcript out of view on a small screen.

## 3. How it works today (checked in code, main fd07df1d2)

- Runner pins `@nathapp/nax-agent` and `@nathapp/nax-agent-acp` 0.95.5 (`apps/runner/package.json`); 0.96.0 is
  on npm.
- An ACP turn emits `{type:'usage', inputTokens, outputTokens, cacheRead?, cacheWrite?, costUsd, costSource}`.
  Codex sends no `usage_update.cost`, so `costSource: 'unpriced'`, `costUsd: 0`, with real token counts (live:
  ~24k in / 10 out per turn on koda-test).
- The runner writes session events to the thread log through `thread-event-writer.ts`, passing through types it
  does not know. Its own spend meter (`thread-job-run.ts`, "Cost is the sum of `usage.costUsd`") adds only
  `costUsd`.
- API ingest (`apps/api/src/fleet/threads/ingest/thread-line.ts`) is closed-world: unknown line types are dropped.
  `foldUsage` in `prisma-thread-ingest.repository.ts` writes no cost event for `unpriced`, but still adds the
  tokens to `ChatMessage.usage` and `ChatThread.tokens`.
- Web: `isUnmeteredThread` (`apps/web/lib/thread-view.ts`) = ACP backend, cost 0, tokens > 0; the header shows
  "Not metered" with the hint "This agent does not report cost, so the cost cap does not apply."
- The thread knows its model only when pinned: `ThreadBackend` = `{kind:'acp', agent, model?, effort?}`
  (`packages/fleet-protocol/src/threads.ts`).
- Pricing: `@nathapp/nax-agent` publicly exports `priceCall(usage, rates)` / `estimateCostUsd`; `@nathapp/nax-ai`
  exports `defaultProviders` and `normaliseCatalog` (model catalog with `Pricing`).
- nax 0.96.0: native backend option `todo?: boolean`; session/turn event
  `{type:'todo_list', source:'tool'|'acp', items: {text, status:'pending'|'in_progress'|'completed'}[]}`, a whole
  list that replaces the previous one (empty = cleared); at most 30 items, 200 chars each; `session.todos()` gives
  the restored list after a resume. ACP `plan` updates arrive as `todo_list` with `source:'acp'`.

## 4. Approaches considered

Estimate
- **A. Runner prices it (picked).** The runner has the catalog and the pricing function. It adds a separate field
  to an unpriced usage line; the API stores it apart from real cost.
- B. API prices it from stored tokens. The API has no catalog; it would need nax-ai and its own copy of the
  pricing rules, kept in step with nax. Rejected.

Todo display
- **1. Pinned panel above the message box (picked).** Current state always visible, mirrors nax chat, survives
  reload from one stored value.
- 2. Inline transcript cards per update. Buries the current state under repeated cards. Rejected.

## 5. Design

### 5.1 Estimate (feature `thread-cost-estimate`)

Runner
- When a session `usage` event has `costSource: 'unpriced'`, any token count above 0, and the thread backend has a
  `model`, the runner looks up the model's rates and adds `estimatedCostUsd` (a finite number >= 0) to the line it
  writes. `costUsd` and `costSource` stay exactly as received, so the runner's spend meter and cap are unchanged.
- Model lookup: the pinned `backend.model` is already a bare id (effort travels in `backend.effort`); any trailing
  `[effort]` is stripped anyway. ACP `codex` tries catalog provider `openai-codex`, then `openai`; ACP `claude`
  tries `anthropic` (only reached if Claude Code ever stops reporting cost). Other agents: no estimate. No alias
  table: koda-test pins `gpt-6-luna` / `gpt-6.1-sol`, which the bundled catalog carries. Lookup miss, or a model
  with no pricing: no field, and the runner logs one warning per thread and model.
- Native threads are always priced (`computed`) and never get the field.
- Catalog and rates (checked 2026-12-05 against nax v0.96.0): nax-agent's public `listProviderModels` returns no
  pricing, and its price lookup lives behind `@nathapp/nax-agent/internal` (not to be used). The public route is
  `@nathapp/nax-ai`: `normaliseCatalog(defaultProviders..., overrides)` then `catalog.model(provider, id).pricing`,
  priced with nax-agent's public `priceCall(usage, rates)`. The runner adds `@nathapp/nax-ai` as a direct
  dependency at the version nax-agent 0.96.0 depends on, loads the catalog once per process (lazily, on the first
  unpriced usage line; about 50 ms), and passes the runner's nax `agent.native.catalogOverrides` when their shape
  is accepted by `normaliseCatalog`; if it is not, the bundled catalog alone is used and the override claim is
  dropped (no new config surface either way).

API
- `thread-line.ts`: `usage` lines accept an optional `estimatedCostUsd` (finite, >= 0; anything else drops the
  field, not the line). It is honoured only when `costSource` is `unpriced`. `usage` is the only source of the
  estimate; `turn_end` never carries one, so nothing is counted twice.
- New nullable columns `ChatMessage.estimatedCostUsd` and `ChatThread.estimatedCostUsd`
  (`Decimal(12,4)`, one migration). `foldUsage` adds the line's estimate to both, idempotent the same way token
  folding is today. `foldTurnEnd` never reconciles an estimate.
- No `FleetCostEvent`, no budget, analytics or job-cost change.
- DTOs: thread and message DTOs gain `estimatedCostUsd: string | null`; OpenAPI and the generated clients follow.

Web
- Header: when `isUnmeteredThread` and `estimatedCostUsd` > 0, show `~$X.XX estimated` in place of "Not metered",
  with the hint "Estimated at API prices from the tokens this agent reported. This agent does not report its own
  cost, so the cost cap does not apply." Otherwise unchanged.
- Message rows that show cost today show `~$X estimated` for an estimated message, in the muted style.
- en + zh strings.

### 5.2 Todo (feature `thread-todo`)

Runner
- Bump `@nathapp/nax-agent` and `@nathapp/nax-agent-acp` to 0.96.0 (one lockstep bump, in this feature).
- Native thread sessions open with `todo: true`. ACP threads need nothing: their plans already come as
  `todo_list`.
- `todo_list` events pass through the event writer like other session events, under the existing line size cap
  (30 x 200 chars fits). The runner adds the estimate before the line reaches the writer, so the writer stays
  type-agnostic.
- On a resumed native session, if `session.todos()` returns a list, the runner writes one `todo_list` line with
  it right after `session_started`, so the API's stored list matches what the agent will build on.

API
- `thread-line.ts` accepts `todo_list` (`source` tool|acp, `items` validated: <= 30, text <= 200 chars after
  trimming, known status; an invalid line is dropped with a warning, like other malformed lines).
- New nullable column `ChatThread.todos` (Json: `{items, source, updatedAt}`). Each line replaces it; an empty
  list stores `null`. Lines from a stale lease epoch are ignored, as other folds already do.
- The thread DTO gains `todos`; the live thread stream sends a `todo_list` update so an open page refreshes
  without a reload.
- Closing or archiving a thread leaves the last list in place (read-only record of where it stopped).

Web
- A `ThreadTodoPanel` pinned above the message box on the thread page, shown only when `todos` is non-null.
- Rows: `✓` completed (muted, struck through), `▸` in progress (emphasised), `○` pending. Header
  "Todo 2/5 done". At most 6 rows visible, the in-progress row kept in view, the rest scroll inside the panel.
- When every item is completed it collapses to one line "Todo 5/5 done", expandable. The person can collapse it by
  hand; that choice lasts for the page visit.
- en + zh strings; keyboard and screen-reader labels like the other thread panels.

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

## 6. Constraints

- No koda release until both features are merged and checked (ruling: batch releases).
- Specs are nax specs (spec-review x2, `nax plan` = ask, user launches `nax run`).
- nax is public: nothing here needs a nax change. If the catalog lookup turns out to need a non-public nax export,
  stop and raise it rather than reaching into `@nathapp/nax-agent/internal`.
- Closed-world specs (role matrix, openapi contract, event label lists, thread-line parse tests) must be updated
  where they pin the line types or DTO shape.

## 7. Left to the builder

- Story split and order inside each feature; the two features are independent and may run in either order.
- Exact catalog wiring (which nax-ai export, cached per runner process).
- Exact column placement and migration name.
- Panel component structure and how the live stream event is named, following existing thread stream events.

## 8. Calls made after the builder check

- **Catalog access** (most important question): settled by reading nax v0.96.0, see 5.1 "Catalog and rates". One
  new direct runner dependency (`@nathapp/nax-ai`), no nax change.
- **Model id mapping**: no alias table; provider order `openai-codex` then `openai` for Codex. A miss shows
  "Not metered", as today.
- **Single source of the estimate**: `usage` lines only, folded with the same per-(turn, round) idempotency as the
  tokens.
- **Partial estimates**: accepted without a "partial" mark. An ACP thread's model is pinned at creation, so a
  thread is either estimable from its first turn or never; the label "estimated" already says it is not exact.
- **Todo source**: one slot, last write wins, `source` stored for display only (the panel does not show it).
- **Resume**: the agent's restored list (`session.todos()`) is written after `session_started` and wins, because it
  is the list the agent will build on next; a resumed session with no restored list writes nothing and the stored
  list stays.
