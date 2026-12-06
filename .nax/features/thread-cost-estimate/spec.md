# SPEC: Estimated cost for unpriced threads

## Summary

When an ACP agent reports tokens but no cost (`costSource: 'unpriced'`, today: Codex), the runner prices those tokens
from the bundled `@nathapp/nax-ai` model catalog for the thread's pinned model and adds `estimatedCostUsd` to the
`usage` line it writes. `costUsd` and `costSource` stay as received, so the runner's spend meter and cost cap ignore
the estimate. The API keeps the running total in a new `ChatThread.estimatedCostUsd` column (no cost event, no
analytics, no cap) and returns it on the thread DTO. The thread header and the thread list show `~$0.04 estimated`
in place of "Not metered", with a hint that it is an API-price estimate the cap ignores.

## Motivation

Gap G12 / decision D8 in the koda + nax coding-agent gap SSOT (ruled 2026-12-05: estimate from tokens when the agent
reports usage). A Codex thread shows "Not metered" although every turn reports its tokens (live on koda-test: about
24k input and 10 output tokens per turn), so a person cannot tell a cheap thread from an expensive one. Codex in koda
runs on a ChatGPT subscription, so the estimate is a notional API price, not money spent: it is shown only and never
counts toward the spending cap. Design: `docs/superpowers/specs/2026-12-05-thread-cost-estimate-and-todo-design.md`
section 5.1 (approach A, priced on the runner), with two rulings made 2026-12-06 while drafting this spec: the
estimate is a thread total only (no per-message column; no message row shows a cost today), and the runner uses the
bundled catalog only (it reads no nax `catalogOverrides`).

## Design

### Runner: the estimate module (new)

New file `apps/runner/src/thread/cost-estimate.ts`. `@nathapp/nax-ai` becomes a direct runner dependency pinned to
exactly `0.96.0` (the version `@nathapp/nax-agent` 0.96.0 depends on, so the lockfile adds no second copy).

```ts
import { defaultProviders, normaliseCatalog, type Catalog, type Pricing } from '@nathapp/nax-ai';
import { priceCall } from '@nathapp/nax-agent';
import type { ThreadAgent, ThreadBackend } from '@nathapp/fleet-protocol';

/** Catalog providers tried, in order, for an ACP agent's pinned model. An agent with none gets no estimate. */
export const ESTIMATE_PROVIDERS: Readonly<Record<ThreadAgent, readonly string[]>> = {
  codex: ['openai-codex', 'openai'],
  claude: [], // Claude Code reports its own cost, so its usage is never unpriced
  cursor: [],
};

/** The token counts of one `usage` session event. */
export interface UsageTokens {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
}

/**
 * The rates for the thread's pinned model, or undefined when the backend is native, has no model, is an agent with
 * no providers, or no listed provider carries the model. A trailing `[...]` option
 * suffix on the model id (for example `gpt-6-luna[context=272k,reasoning=medium]`, see `ACP_MODEL_ID_RE`) is
 * stripped first.
 */
export function resolveEstimateRates(catalog: Catalog, backend: ThreadBackend): Pricing | undefined;

/**
 * `priceCall(usage, rates).costUsd`, with `cacheRead`/`cacheWrite` passed as `cacheReadTokens`/`cacheWriteTokens`.
 * Undefined when every token count is 0, or when the result is not a finite number >= 0.
 */
export function estimateUsageCost(rates: Pricing, usage: UsageTokens): number | undefined;

/** `normaliseCatalog(await defaultProviders())`, loaded once per process; later calls return the same promise. */
export function loadBundledCatalog(): Promise<Catalog>;
```

No nax `internal` export is used. If the build finds that any of these needs a non-public nax export, the story
stops and reports it instead of reaching into `@nathapp/nax-agent/internal`.

### Runner: the run

- `ThreadHostDeps` gains `readonly costCatalog?: () => Promise<Catalog>`. Absent, the run uses
  `loadBundledCatalog`; a spec supplies its own.
- On both start paths of `ThreadJobRun` (`thread-job-run.ts`, the REPO and the PROJECT path), right after
  `this.session = opened.session` and BEFORE `this.events.transition('RUNNING', ...)`, the run awaits a new private
  `prepareEstimate(thread)`. It must finish before RUNNING because `command()` accepts a `THREAD_INPUT` as soon as the
  row is RUNNING and the stream exists, so a turn started during a later await would be written with no estimate:
  - When `thread.backend.kind === 'acp'` and `thread.backend.model` is a non-empty string and
    `ESTIMATE_PROVIDERS[thread.backend.agent]` is non-empty, it calls the catalog loader and keeps
    `resolveEstimateRates(catalog, thread.backend)` in a private `estimateRates: Pricing | null` field.
  - Any other backend: the loader is not called and `estimateRates` stays `null`.
  - The loader rejects: `this.deps.log.warn('thread cost estimate catalog unavailable', { jobId, error })`,
    `estimateRates` stays `null`, the run continues to RUNNING as before.
  - The lookup misses: `this.deps.log.warn('thread cost estimate: model not in catalog', { jobId, threadId, agent, model })`
    once (preparation runs once per run, so once per thread run and model), `estimateRates` stays `null`.
- `consume(event, writer)`: when `event.type === 'usage'`, `event.costSource === 'unpriced'` and `estimateRates` is
  not null, it computes `estimateUsageCost(estimateRates, event)`; when that is a number, it writes
  `{ ...event, estimatedCostUsd }` instead of `event`. Every other event is written unchanged. The spend meter below
  still reads `event.costUsd` only, so the estimate never moves `this.spent` and never trips `cost_cap`.

### API: the line

- `UsageThreadLine` (`apps/api/src/fleet/threads/ingest/thread-line.ts`) gains `estimatedCostUsd?: number`.
- New constant `MAX_ESTIMATE_USD = 10_000` in `thread-line.ts`. `parseUsage` keeps `estimatedCostUsd` only when
  `costSource` is `'unpriced'` and the value is a finite number, `>= 0` and `<= MAX_ESTIMATE_USD` (not `MAX_COST_USD`,
  which is above what the `DECIMAL(12,6)` column holds). Anything else drops the field, never the line: the line stays good and its tokens
  still fold.

### API: the column and the DTO

- Migration `20261231090000_thread_cost_estimate`:
  `ALTER TABLE "ChatThread" ADD COLUMN "estimatedCostUsd" DECIMAL(12,6);` and in `schema.prisma`
  `estimatedCostUsd Decimal? @db.Decimal(12, 6) // thread-cost-estimate: API-price estimate of unpriced usage; never a cost`.
  Six decimals, not four: a single small turn (1,000 input tokens at $0.10 per million = $0.0001) would round to
  nothing at four places on every line.
- `PrismaThreadIngestRepository.foldUsage`: when `source === 'unpriced'`, the assistant message for the turn exists
  (the existing `skipped` path is unchanged) and `line.estimatedCostUsd` is greater than 0, it reads
  `ChatThread.estimatedCostUsd`, adds the line's estimate as a `Prisma.Decimal`, and writes the sum (a null column
  counts as 0; SQL `NULL + x` would stay `NULL`, so a Prisma `increment` is not used), clamped to `999999.999999`,
  the column's maximum, so a long thread can never overflow it and stall its ingest. The read may share the existing
  `tokens` read and the write may share the existing `tokens` update (one select, one update). The thread row is already
  locked `FOR UPDATE` by the batch, and the ingest cursor commits in the same transaction, so each line is folded
  exactly once. No `FleetCostEvent` row, no change to `ChatThread.costUsd`, `ChatMessage.costUsd` or `costSource`.
  `foldTurnEnd` is unchanged and never touches the estimate.
- `ChatThreadRecord` (`domain/chat-thread.domain.ts`) gains the optional `estimatedCostUsd?: string | null` (optional
  so existing typed fixtures compile), set by `mapThread` as `row.estimatedCostUsd?.toString() ?? null`.
- `ThreadDto` gains
  `@ApiProperty({ nullable: true, description: 'API-price estimate of usage the agent did not price (thread-cost-estimate); never counted as cost' }) estimatedCostUsd: string | null;`.
  The thread list and the thread detail both carry it (both return `mapThread` records).
- `openapi.json` is regenerated with `bun run api:export-spec`.

### Web

- `apps/web/lib/thread-types.ts`: `ThreadDto.estimatedCostUsd?: string | null` (optional, so a payload from an older
  API keeps "Not metered").
- `apps/web/lib/thread-view.ts` gains

  ```ts
  /**
   * The estimate shown for an unmetered thread: `'~$0.04'` (two decimals, half-up) for an estimate of at least
   * $0.005, `'<$0.01'` for a smaller one above 0, and null when the thread is not unmetered, has no estimate above
   * 0, or its `estimatedCostUsd` is not a plain decimal string. Rounding works on the decimal string in integer cents
   * (never `Number(x).toFixed(2)`, which rounds `'0.005'` down); no thousands grouping (`'~$1234.57'`).
   */
  export function estimatedCostText(thread: Pick<ThreadDto, 'backend' | 'costUsd' | 'tokens' | 'estimatedCostUsd'>): string | null
  ```

  `isUnmeteredThread` is unchanged.
- `ThreadHeader.vue` and `ThreadListTable.vue`: where each renders "Not metered" for `isUnmeteredThread`, a non-null
  `estimatedCostText(thread)` renders instead as `t('fleet.threads.detail.estimated', { amount })` in a span with
  `data-testid="thread-cost-estimate"` and `:title="t('fleet.threads.detail.estimatedHint')"`. A null result keeps
  today's "Not metered" span and hint. A thread that is not unmetered keeps `costText`.
- i18n, both `apps/web/i18n/locales/en.json` and `zh.json`, under `fleet.threads.detail`:

  | key | en | zh |
  |:--|:--|:--|
  | `estimated` | {amount} estimated | {amount}（估算） |
  | `estimatedHint` | Estimated at API prices from the tokens this agent reported. This agent does not report its own cost, so the cost cap does not apply. | 按此智能体报告的令牌数以 API 价格估算。此智能体不报告自身成本，因此成本上限不适用。 |

```
Header, Codex thread on gpt-6-luna:   ~$0.04 estimated     (title: Estimated at API prices ...)
Header, Codex thread, model unknown:  Not metered          (as today)
Header, native thread:                $0.12 / $5           (as today)
```

### Integration

Read-only symbols (verified 2026-12-06 on main `26ce64487`):

- `@nathapp/nax-ai` 0.96.0 (public `.` entry): `normaliseCatalog(raw, overrides?): Catalog`,
  `defaultProviders(ids?): Promise<RawProvider[]>`, `Catalog.model(provider, model): ResolvedModel | undefined`,
  `ResolvedModel.pricing: Pricing`. Checked live: the bundled catalog prices `openai-codex/gpt-6-luna`,
  `openai-codex/gpt-6.1-sol` and `openai/gpt-6-luna`, and loads in about 4 ms.
- `@nathapp/nax-agent` 0.96.0 (public `.` entry): `priceCall(usage: TokenUsage, rates: Pricing): { costUsd; resolvedRates }`,
  `TokenUsage = { inputTokens; outputTokens; cacheReadTokens?; cacheWriteTokens? }`.
- The session `usage` event: `{ type: 'usage'; round; inputTokens; outputTokens; cacheRead?; cacheWrite?; costUsd; costSource?: 'computed' | 'reported' | 'unpriced' }`.
- `packages/fleet-protocol/src/threads.ts`: `ThreadBackend = { kind: 'native'; model?; effort? } | { kind: 'acp'; agent: ThreadAgent; model?; effort? }`,
  `ThreadAgent = 'claude' | 'codex' | 'cursor'`.
- `apps/runner/src/thread/thread-job-run.ts`: both start paths call `writeMcpStatus(opened)` then
  `writeTodoList(thread, opened)`; turn events reach `consume(event, writer)`.
- `apps/api/src/fleet/threads/ingest/thread-ingestor.ts` / `prisma-thread-ingest.repository.ts`: the batch locks the
  job and the thread `FOR UPDATE` and upserts `ThreadIngestCursor` in the same transaction as the folds.
- `apps/web/lib/thread-view.ts`: `isUnmeteredThread(thread)` = ACP backend, `Number(costUsd) === 0`, tokens > 0.

Changed symbols (the baseline only locates the code and is never the interface to implement; implement the target):

- `ThreadJobRun.consume`. Baseline: `writer.event(event)` for every event. Target: an unpriced `usage` event with
  rates gets `estimatedCostUsd` added before the write; the spend meter is unchanged.
- `ThreadHostDeps`. Baseline: no `costCatalog`. Target: `costCatalog?: () => Promise<Catalog>`.
- `UsageThreadLine` / `parseUsage`. Baseline: no `estimatedCostUsd`. Target: optional `estimatedCostUsd`, kept only
  under the rule in "API: the line".
- `foldUsage`. Baseline: an unpriced line folds tokens only. Target: it also adds the estimate to
  `ChatThread.estimatedCostUsd`.
- `ChatThreadRecord` / `ThreadDto`. Baseline: no `estimatedCostUsd`. Target: `estimatedCostUsd?: string | null` on
  the record, `estimatedCostUsd: string | null` on the DTO.
- `ThreadHeader.vue` / `ThreadListTable.vue`. Baseline: `isUnmeteredThread` renders "Not metered". Target: the
  estimate when `estimatedCostText` is non-null, "Not metered" otherwise.

Patterns to follow: `thread-todo` (`apps/runner/test/unit/thread-todo.spec.ts` for run tests that read the thread
log, `thread-todo-line.spec.ts` for parser tests, `thread-todo-fold.spec.ts` and
`test/integration/fleet/thread-todos.integration.spec.ts` for fold and GET tests).

### Failure Handling

| case | behaviour |
|:--|:--|
| Catalog loader rejects | One warning; no estimates for that run; the run reaches RUNNING and turns run as before. |
| Pinned model not in the catalog under any listed provider | One warning per run; no `estimatedCostUsd` on its lines; the page shows "Not metered". |
| ACP thread with no pinned model, a `cursor` or `claude` thread, a native thread | No catalog load, no estimate, no warning. |
| `usage` event with every token count 0 | No `estimatedCostUsd`. |
| `usage` line with `estimatedCostUsd` that is negative, not a number, over `MAX_ESTIMATE_USD`, or on a non-`unpriced` line | Field dropped; line stays good; tokens fold. |
| Running estimate would pass `999999.999999` | The column is set to `999999.999999`; the batch commits. |
| Unpriced `usage` line whose turn has no assistant message | Skipped as today; the estimate is unchanged. |
| Thread payload without `estimatedCostUsd` (older API) | "Not metered", as today. |

## Out of Scope

- The estimate is never a cost: no `FleetCostEvent` row, no change to `ChatThread.costUsd` or `ChatMessage.costUsd`, no spending-cap, budget, analytics, cost-report or job-cost change.
- No per-message estimate: no `ChatMessage` column, no message DTO field and no estimate on message rows (ruled 2026-12-06; no message row shows a cost today).
- The runner reads no nax `agent.native.catalogOverrides` and no other nax config for pricing; only the bundled `@nathapp/nax-ai` catalog is used (ruled 2026-12-06).
- No estimate from an agent's default model when the thread pinned none, and no model alias table.
- No estimate for native threads (always priced), `claude` threads (Claude Code reports its own cost) or `cursor` threads.
- `turn_end` lines never carry or reconcile an estimate; `usage` lines are its only source.
- No backfill of estimates for usage folded before this feature.
- The thread pre-approval card (`ThreadPreApprovalCard.vue`) keeps showing `costUsd` only.
- The `.nax/mono/apps/runner/context.md` dependency notes are updated by hand after the run if they list the runner's direct nax packages (the run cannot write under `.nax/`), followed by `nax generate`.

## Stories

### US-001: The estimate module

No dependencies. Workdir: `apps/runner`.

Add `@nathapp/nax-ai` `0.96.0` as a direct runner dependency (edit `apps/runner/package.json`, then run
`bun install` so the package is linked under `apps/runner/node_modules` and `bun.lock` records it) and the new `apps/runner/src/thread/cost-estimate.ts`
with `ESTIMATE_PROVIDERS`, `UsageTokens`, `resolveEstimateRates`, `estimateUsageCost` and `loadBundledCatalog`, as
in Design "Runner: the estimate module".

### US-002: The run adds the estimate to unpriced usage lines

Depends on US-001. Workdir: `apps/runner`.

Add `ThreadHostDeps.costCatalog`, the `prepareEstimate` step on both start paths and the estimate in `consume`, as in
Design "Runner: the run".

### US-003: API parses the estimate on usage lines

No dependencies. Workdir: `apps/api`.

Add `estimatedCostUsd` to `UsageThreadLine` and the keep-or-drop rule to `parseUsage`, as in Design "API: the line".

### US-004: API stores and returns the thread's estimate

Depends on US-003. Workdir: `apps/api`.

Add the `ChatThread.estimatedCostUsd` column and migration, the estimate fold in `foldUsage`, `estimatedCostUsd` on
`ChatThreadRecord`, `mapThread` and `ThreadDto`, and regenerate `openapi.json`, as in Design "API: the column and the
DTO".

### US-005: The estimate in the thread header and the thread list

Depends on US-004. Workdir: `apps/web`.

Add `ThreadDto.estimatedCostUsd`, `estimatedCostText`, the estimate span in `ThreadHeader.vue` and
`ThreadListTable.vue`, and the two i18n keys in `en.json` and `zh.json`, as in Design "Web".

### Context Files

**US-001**

- `apps/runner/src/thread/session-factory.ts` — how the ACP backend model and agent reach a session.
- `apps/runner/src/thread/native-models.ts` — an existing runner module over nax-agent exports.

**US-002**

- `apps/runner/src/thread/thread-job-run.ts` — `ThreadHostDeps`, the start paths, `consume`.
- `apps/runner/src/thread/cost-estimate.ts` — created by US-001, used here.
- `apps/runner/test/unit/thread-todo.spec.ts` — run test harness that reads the thread log.
- `apps/runner/src/daemon/daemon.ts` — production `ThreadHostDeps` wiring; read only, no change needed (`costCatalog` defaults to the bundled catalog).

**US-003**

- `apps/api/src/fleet/threads/ingest/thread-line.ts` — `UsageThreadLine`, `parseUsage`.
- `apps/api/src/fleet/threads/ingest/thread-todo-line.spec.ts` — parser test pattern.

**US-004**

- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts` — `foldUsage`.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `mapThread`.
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — `ChatThreadRecord`.
- `apps/api/src/fleet/threads/dto/thread.dto.ts` — `ThreadDto`.
- `apps/api/test/integration/fleet/thread-todos.integration.spec.ts` — ingest and GET integration test pattern.

**US-005**

- `apps/web/lib/thread-view.ts` — `isUnmeteredThread`, `costText`.
- `apps/web/lib/thread-types.ts` — thread DTO types.
- `apps/web/components/fleet/threads/ThreadHeader.vue` — header cost span.
- `apps/web/components/fleet/threads/ThreadListTable.vue` — list cost cell.
- `apps/web/tests/components/thread-approval-card.spec.ts` — mount pattern with a real-locale i18n stub (`localeI18n`) over `tests/helpers/mount-sfc.ts`.

### Creates

**US-001**

- `apps/runner/src/thread/cost-estimate.ts` — the estimate module.
- `apps/runner/test/unit/cost-estimate.spec.ts` — module tests.

**US-002**

- `apps/runner/test/unit/thread-cost-estimate.spec.ts` — run tests over the thread log.

**US-003**

- `apps/api/src/fleet/threads/ingest/thread-estimate-line.spec.ts` — parser tests.

**US-004**

- `apps/api/prisma/migrations/20261231090000_thread_cost_estimate/migration.sql` — the column.
- `apps/api/test/integration/fleet/thread-cost-estimate.integration.spec.ts` — DB-backed fold and GET tests.
- `apps/api/src/fleet/threads/thread-estimate-map.spec.ts` — `mapThread` unit tests.

**US-005**

- `apps/web/tests/lib/thread-cost-estimate.spec.ts` — `estimatedCostText` tests.
- `apps/web/tests/components/thread-cost-estimate.spec.ts` — header and list rendering tests.

### Modifies

**US-001**

- `apps/runner/package.json` — `dependencies` gains the nax-ai package pinned to exactly 0.96.0, next to the two nax-agent pins.

- `bun.lock` — the workspace lockfile records the nax-ai package at version 0.96.0 as a direct dependency of the runner app; it resolves to the copy already installed for the runner's nax-agent 0.96.0, and no other package changes version.

**US-004**

- `openapi.json` — regenerated: `ThreadDto` gains the nullable string `estimatedCostUsd`.

### Seams

- US-002 calls US-001's `resolveEstimateRates` and `estimateUsageCost` from `ThreadJobRun` (US-002 AC1 checks the written value against `estimateUsageCost`).
- US-003 parses the `estimatedCostUsd` that US-002's runner writes on a `usage` line.
- US-004 folds the `estimatedCostUsd` US-003 parses, through the ingest of a batch (US-004 AC1).
- US-005 renders the `estimatedCostUsd` US-004 returns on `ThreadDto`.

## Acceptance Criteria

### US-001

1. [unit] `resolveEstimateRates` with a catalog whose `model('openai-codex', 'gpt-6-luna')` returns a model with pricing `P`, for backend `{ kind: 'acp', agent: 'codex', model: 'gpt-6-luna' }`, returns `P`.
2. [unit] `resolveEstimateRates` with a catalog that has `gpt-6-luna` under `openai` only, with pricing `Q`, for that codex backend returns `Q`.
3. [unit] `resolveEstimateRates` for backend `{ kind: 'acp', agent: 'codex', model: 'gpt-6-luna[context=272k,reasoning=medium]' }` asks the catalog for model `gpt-6-luna` and returns its pricing.
4. [unit] `resolveEstimateRates` for backend `{ kind: 'acp', agent: 'claude', model: 'claude-sonnet-5-5' }` returns undefined without calling the catalog's `model`.
5. [unit] `resolveEstimateRates` for backend `{ kind: 'native', model: 'gpt-6-luna' }` returns undefined.
6. [unit] `resolveEstimateRates` for backend `{ kind: 'acp', agent: 'codex' }` (no model) returns undefined.
7. [unit] `resolveEstimateRates` for backend `{ kind: 'acp', agent: 'cursor', model: 'gpt-6-luna' }` returns undefined without calling the catalog's `model`.
8. [unit] `resolveEstimateRates` returns undefined when neither `openai-codex` nor `openai` carries the codex backend's model.
9. [unit] `estimateUsageCost({ input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }, { inputTokens: 1_000_000, outputTokens: 1_000_000 })` returns the same number as `priceCall({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }).costUsd` (about `0.6`).
10. [unit] `estimateUsageCost(rates, { inputTokens: 1000, outputTokens: 10, cacheRead: 2000, cacheWrite: 300 })` returns the same number as `priceCall({ inputTokens: 1000, outputTokens: 10, cacheReadTokens: 2000, cacheWriteTokens: 300 }, rates).costUsd`, for rates `{ input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1.5 }`.
11. [unit] `estimateUsageCost` of a usage whose `inputTokens`, `outputTokens`, `cacheRead` and `cacheWrite` are all 0 returns undefined.
12. [unit] `loadBundledCatalog` called twice returns the same `Catalog` instance both times.
13. [unit] The catalog `loadBundledCatalog` returns has a model `gpt-6-luna` under provider `openai-codex` whose pricing has a numeric `input` rate.

### US-002

1. [unit] A run of an ACP `codex` thread pinned to `gpt-6-luna`, whose `costCatalog` returns a catalog pricing that model, and whose session emits `{ type: 'usage', round: 1, inputTokens: 24000, outputTokens: 10, costUsd: 0, costSource: 'unpriced' }`, writes that usage line to the thread log with `estimatedCostUsd` equal to `estimateUsageCost` of those rates and tokens.
2. [unit] In that run the written usage line keeps `costUsd: 0` and `costSource: 'unpriced'`.
3. [unit] In that run a usage event with `costSource: 'reported'` and `costUsd: 0.02` is written without an `estimatedCostUsd` field.
4. [unit] A run of that thread with `maxCostUsd` `0.01`, whose usage event's estimate is above `0.01`, is not closed with reason `cost_cap` after the turn ends.
5. [unit] A run of a native thread never calls its `costCatalog`.
6. [unit] A run of an ACP `codex` thread with no pinned model never calls its `costCatalog` and writes its unpriced usage lines without `estimatedCostUsd`.
7. [unit] A run of an ACP `codex` thread whose `costCatalog` rejects reaches RUNNING, logs the warning `thread cost estimate catalog unavailable` once, and writes its unpriced usage lines without `estimatedCostUsd`.
8. [unit] A run of an ACP `codex` thread pinned to a model the catalog does not carry writes two unpriced usage lines without `estimatedCostUsd` and logs the warning `thread cost estimate: model not in catalog` exactly once.
9. [unit] A run whose host supplies no `costCatalog`, for an ACP `codex` thread pinned to `gpt-6-luna`, writes its unpriced usage line with an `estimatedCostUsd` above 0 (the bundled catalog is used).
10. [unit] A run of an ACP `codex` thread pinned to `gpt-6-luna` whose `costCatalog` resolves only after a delay emits its RUNNING transition only after the `costCatalog` promise has settled.

### US-003

1. [unit] `parseThreadLine` of a usage line with `costSource: 'unpriced'` and `estimatedCostUsd: 0.0024` returns a usage line carrying `estimatedCostUsd: 0.0024`.
2. [unit] `parseThreadLine` of a usage line with `costSource: 'reported'` and `estimatedCostUsd: 0.0024` returns a good usage line without `estimatedCostUsd`.
3. [unit] `parseThreadLine` of a usage line with no `costSource` and `estimatedCostUsd: 0.0024` returns a good usage line without `estimatedCostUsd`.
4. [unit] `parseThreadLine` of an unpriced usage line with `estimatedCostUsd: -1` returns a good usage line without `estimatedCostUsd` and with its token counts.
5. [unit] `parseThreadLine` of an unpriced usage line with `estimatedCostUsd: '0.5'` returns a good usage line without `estimatedCostUsd`.
6. [unit] `parseThreadLine` of an unpriced usage line with `estimatedCostUsd: 10_000.01` returns a good usage line without `estimatedCostUsd`.
7. [unit] `parseThreadLine` of an unpriced usage line with `estimatedCostUsd: 10_000` returns a usage line carrying `estimatedCostUsd: 10_000`.

### US-004

1. [integration] Ingesting a batch for a RUNNING thread job whose assistant message for turn `t1` exists, with an unpriced usage line for `t1` carrying `estimatedCostUsd: 0.0024`, sets `ChatThread.estimatedCostUsd` to `0.0024`.
2. [integration] Ingesting a later unpriced usage line for `t1` (round 2) with `estimatedCostUsd: 0.0001` sets `ChatThread.estimatedCostUsd` to `0.0025`.
3. [integration] Ingesting the batch of AC1 creates no `FleetCostEvent` row for the job and leaves `ChatThread.costUsd` at `0`.
4. [integration] Ingesting the batch of AC1 still adds the line's token counts to `ChatThread.tokens`.
5. [integration] Ingesting an unpriced usage line without `estimatedCostUsd` for a thread whose column is null leaves `ChatThread.estimatedCostUsd` null.
6. [integration] Ingesting an unpriced usage line with `estimatedCostUsd: 0.0024` for a turn that has no assistant message leaves `ChatThread.estimatedCostUsd` unchanged.
7. [integration] `GET /projects/:slug/threads/:id` for a thread whose `estimatedCostUsd` column holds `0.0424` returns `estimatedCostUsd: '0.0424'`.
8. [integration] `GET /projects/:slug/threads` returns that thread's item with `estimatedCostUsd: '0.0424'`.
9. [unit] The chat thread repository's thread read (the pattern of `prisma-chat-thread.repository.spec.ts`) returns `estimatedCostUsd: null` for a row whose `estimatedCostUsd` column is null.
10. [integration] Ingesting an unpriced usage line with `estimatedCostUsd: 10_000` for a thread whose `estimatedCostUsd` column holds `999000` sets the column to `999999.999999` and the batch's ingest cursor advances past the line.

### US-005

1. [unit] `estimatedCostText` of an ACP thread with `costUsd: '0'`, tokens `{ input: 24000, output: 10, cacheRead: 0, cacheWrite: 0 }` and `estimatedCostUsd: '0.0424'` returns `'~$0.04'`.
2. [unit] `estimatedCostText` of that thread with `estimatedCostUsd: '0.0024'` returns `'<$0.01'`.
3. [unit] `estimatedCostText` of that thread with `estimatedCostUsd: '0.005'` returns `'~$0.01'`.
4. [unit] `estimatedCostText` of that thread with `estimatedCostUsd: null` returns null, with `estimatedCostUsd: '0'` returns null, and with `estimatedCostUsd: 'abc'` returns null.
5. [unit] `estimatedCostText` of a native thread with `costUsd: '0.12'` and `estimatedCostUsd: '0.04'` returns null.
6. [unit] `ThreadHeader` mounted with the thread of AC1 and an i18n stub resolving the real `en.json` (the `localeI18n` pattern of `thread-approval-card.spec.ts`) renders `thread-cost-estimate` with the English text `~$0.04 estimated` and the `title` `Estimated at API prices from the tokens this agent reported. This agent does not report its own cost, so the cost cap does not apply.`
7. [unit] `ThreadHeader` mounted with the thread of AC1 but no `estimatedCostUsd` property renders `Not metered` and no `thread-cost-estimate`.
8. [unit] `ThreadListTable` mounted with the thread of AC1 and an i18n stub resolving the real `en.json` renders `thread-cost-estimate` with the text `~$0.04 estimated` in that thread's row.
9. [unit] `ThreadHeader` mounted with the thread of AC1 and an i18n stub resolving the real `zh.json` renders `thread-cost-estimate` with the text `~$0.04（估算）`.
