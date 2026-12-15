# SPEC: Cursor reasoning levels as per-model efforts

Closes: #648

## Summary

A Cursor ACP thread can pick a reasoning level. The runner reads Cursor's settings-carrying model ids (`gpt-5.5[context=272k,reasoning=medium]`), groups them by bare name, and offers each bare name once with the reasoning levels that resolve to exactly one id. The per-model levels travel in a new top-level capability key `threadAcpModelEfforts`. The API admits a (model, effort) pair against it, the picker lists each model's own levels and preselects `medium`, and at session open the runner maps the pair back to the exact Cursor id.

## Motivation

Cursor does not expose reasoning as a `thought_level` config option, so its offer reports `efforts: []`. It encodes per-model settings in the model id instead. `offeredModels` in `apps/runner/src/capabilities/acp-agent-probe.ts` strips the `[...]` suffix and keeps a bare name only when it occurs once. Every reasoning variant is dropped, and a model offered with two or more variants is dropped entirely. nax-agent-acp's `resolveModelValue` refuses a bare name that matches several ids, so passing the bare name is not an option.

## Design

### Owner decisions (2026-12-15)

1. **Wire shape.** The per-model levels go in a new top-level capability key `threadAcpModelEfforts`, not as a field on `ThreadAcpOffer`. `parseAcpOffer` rejects unknown offer keys, and one bad offer drops the whole `acpOffers` list. A new runner reporting to an older API would then lose every agent's offers. Unknown top-level keys are ignored, and #649's `threadNativeCatalog` set the same precedent.
2. **Ambiguous pairs are dropped.** A (bare name, reasoning) pair that matches more than one offered id (two context sizes at the same reasoning, for example) is not offered. koda never guesses a variant.
3. **No effort chosen.** When the chosen model has levels, the picker preselects `medium` if it is offered, otherwise the model's first level. The API refuses a thread on a keyed model with no effort, because that bare name is ambiguous.

### Calls made in this spec

- A bare name with exactly one offered id stays as it is today: offered as the bare name, with no `threadAcpModelEfforts` entry. nax-agent-acp's `resolveModelValue` resolves it through its unique-prefix rule.
- A bare name with two or more ids is offered only when at least one of its reasoning values resolves to exactly one id. Its entry lists those values in the order Cursor first offers them.
- A key present for a model means the model needs an effort from that list. A model with no key follows the existing rule (`offer.efforts`).
- The Cursor offer's own `efforts` stays what nax reports (`[]` for Cursor today). It is not filled with a union of levels, so an older API never admits a pair the runner cannot open.
- The runner keeps the (bare name, effort) to exact-id table in memory (`AcpModelVariantStore`). It is written by each successful Cursor probe and read at session open. It is not persisted: the first probe after a restart runs before the first report.
- The store never ages entries. The report carries an agent's entry only when that agent's offer in the same report is confirmed (launchable and `loggedIn: true`). The entry's lifetime in the report therefore follows `createAcpOfferMemory`, including its 30-minute age-out. A stale table left in the store is harmless at session open, because placement admits a keyed pair only against a confirmed offer.

### Integration

Symbols this feature only reads:

- `ACP_MODEL_ID_RE`, `ACP_EFFORT_RE`, `ACP_OFFER_LIMITS` (`maxEfforts: 8`) and `THREAD_LIMITS.maxNativeModels` (32) in `packages/fleet-protocol/src/threads.ts`, mirrored in `apps/api/src/fleet/common/thread-jobs.ts`.
- `resolveModelValue(agentName, offered, requested, secrets)` in nax-agent-acp: an exact offered id is used as is. A requested name that is a prefix of exactly one `<name>[` id resolves to that id. Several matches throw.
- `createAcpOfferMemory` (`apps/runner/src/capabilities/acp-offer-memory.ts`): it remembers the last good offer per agent.
- `NaxCapabilityProbe.acpAgents()` (`apps/runner/src/capabilities/nax-probe.ts`) and `createCapabilityProbe` (`apps/runner/src/capabilities/create-probe.ts`).

Symbols this feature changes. Each baseline only locates the code and is never the interface to implement.

- `RunnerCapabilities` (`packages/fleet-protocol/src/index.ts`).
  - Baseline: has optional `threadNativeCatalog?: string[]`.
  - Target: also has optional `threadAcpModelEfforts?: ThreadAcpModelEfforts`, where `ThreadAcpModelEfforts` (exported from `packages/fleet-protocol/src/threads.ts`) is `Partial<Record<ThreadAgent, Record<string, string[]>>>`.
- `parseCapabilitiesCore` (`apps/api/src/fleet/common/capabilities-core.ts`).
  - Baseline: keeps `threadNativeCatalog` through `parseNativeCatalog`.
  - Target: also keeps `threadAcpModelEfforts` through a new exported `parseAcpModelEfforts(value: unknown): ThreadAcpModelEfforts | null`. Null means absent or malformed, and the key is then left off the parsed capabilities.
- `servesThreadBackend(backends, backend, nativeCatalog?)` (`apps/api/src/fleet/jobs/placement-rules.ts`).
  - Target: `servesThreadBackend(backends, backend, nativeCatalog?, acpModelEfforts?)`. `threadCapabilityMisfit` passes `capabilities.threadAcpModelEfforts`.
- `threadBackends(capabilities, protocolVersion)` in `apps/api/src/fleet/runners/dto/runner-summary.dto.ts`. It returns its empty result below `THREAD_MIN_PROTOCOL_VERSION`, so fixtures use a protocol version at or above it.
  - Target: `RunnerSummaryThreadBackends` gains optional `acpModelEfforts?: ThreadAcpModelEfforts`, read through `parseAcpModelEfforts`.
- `offeredModels(agent, capabilities)` (`apps/runner/src/capabilities/acp-agent-probe.ts`, file-local).
  - Target: for `cursor`, it is built from `cursorModelVariants(ids)`. US-005 has `probeAgent` compute `cursorModelVariants(offeredIds(capabilities['offeredModels']))` once, using its `models` for the offer and passing the table to `variants.set`.
- `probeAcpAgents(deps)` / `AcpProbeDeps`.
  - Target: `AcpProbeDeps` gains optional `variants?: AcpModelVariantStore`. A Cursor probe that answers logged in calls `variants.set('cursor', table)`. A Cursor probe that answers launchable false or loggedIn false calls `variants.clear('cursor')`. A timeout or error leaves the table untouched, matching `createAcpOfferMemory`.
- `NaxProbeDeps` (`apps/runner/src/capabilities/nax-probe.ts`).
  - Target: gains optional `acpModelVariants?: AcpModelVariantStore`. The report carries `threadAcpModelEfforts`: `acpModelVariants.efforts()` restricted to agents whose offer in this report is launchable with `loggedIn: true`. The key is omitted when that leaves no agent. The store is read after `acpAgents()` resolves, because the ACP probe writes it inside the same `Promise.all`. `boundReport` does not shed it; it is bounded by the parser's limits.
- `createCapabilityProbe(config, now, nax?, acpProbe?, vault?)`.
  - Target: gains a trailing optional `acpModelVariants?: AcpModelVariantStore` passed into `NaxProbeDeps`.
- `ThreadSessionFactoryOptions` (`apps/runner/src/thread/session-factory.ts`).
  - Target: gains optional `acpModelVariants?: AcpModelVariantStore`.
- `acpBackendOptions(backend, processes)` (file-local).
  - Target: `acpBackendOptions(backend, processes, resolved: { model?: string; effort?: string })`. The `model` and `effort` set on the returned options come from `resolved`, not from `backend`.
- `DaemonOptions` (`apps/runner/src/daemon/daemon.ts`).
  - Target: gains optional `acpModelVariants?: AcpModelVariantStore`. The daemon passes it to `createCapabilityProbe`. It builds the `ThreadSessionFactory` options through a new exported `threadSessionFactoryOptions(input)`, which returns the `ThreadSessionFactoryOptions` (`homeDir`, `naxHome`, `nativeModels`, `selfCommand`, `processes`, and `acpModelVariants` when given). The daemon passes the result to `new ThreadSessionFactory(...)`.
- `run` command (`apps/runner/src/commands/run.ts`).
  - Target: `RunDeps` gains optional `probeAcpAgents?: typeof probeAcpAgents`, defaulting to the real one. `runCommand` creates one store with `createAcpModelVariantStore()`. When `deps.acpProbe` is unset, it wraps `() => (deps.probeAcpAgents ?? probeAcpAgents)({ variants })` in the offer memory. It passes the same store to `deps.start({ ..., acpModelVariants })`.
- `backendSelectionAvailable(option, model, effort)` (`apps/web/lib/thread-create.ts`).
  - Target: consults the offering runners' `acpModelEfforts`.
- `AgentChoice` gains optional `modelEfforts?: Record<string, string[]>`, the union per model across confirmed runners.

### Runner: Cursor variants (new modules `apps/runner/src/capabilities/acp-model-variants.ts` for the parser and `apps/runner/src/capabilities/acp-model-variant-store.ts` for the store)

```ts
export interface CursorVariantTable {
  /** Bare names offered as models, in Cursor's first-offered order (at most MAX_OFFERED_MODELS). */
  readonly models: readonly string[];
  /** Bare name -> effort -> exact Cursor id; only bare names with two or more ids. */
  readonly exact: ReadonlyMap<string, ReadonlyMap<string, string>>;
}
export function cursorModelVariants(ids: readonly string[]): CursorVariantTable;

export type VariantResolution =
  | { readonly kind: 'exact'; readonly id: string }   // pass id as the model, no effort
  | { readonly kind: 'unlisted' }                     // not keyed: open as today
  | { readonly kind: 'refused' };                     // keyed, effort missing or not offered
export interface AcpModelVariantStore {
  set(agent: ThreadAgent, table: CursorVariantTable): void;
  clear(agent: ThreadAgent): void;
  /** The wire map: agent -> bare name -> efforts in offer order; agents with no keyed model omitted. */
  efforts(): ThreadAcpModelEfforts;
  resolve(agent: ThreadAgent, model: string | undefined, effort: string | undefined): VariantResolution;
}
export function createAcpModelVariantStore(): AcpModelVariantStore;
```

`MAX_OFFERED_MODELS` moves into `acp-model-variants.ts`, and `acp-agent-probe.ts` imports and re-exports it, so the two modules have no import cycle.

`cursorModelVariants` parsing: the settings are the trailing `[...]` (an id with none has no settings), split on `,` into `key=value` pairs. The reasoning value is the `reasoning` key's value. Rules, applied in order:

1. Deduplicate ids, then group them by bare name (the id without its trailing `[...]`). A bare name that is empty, contains `[` or `]`, or fails `ACP_MODEL_ID_RE` is skipped.
2. A group of one id: offer the bare name, with no `exact` entry.
3. A group of two or more: collect each id's reasoning value. Ids with no `reasoning` key, or whose value fails `ACP_EFFORT_RE`, are ignored. A value shared by two or more ids is dropped. If at least one value remains, offer the bare name and record `exact[bare]`, mapping each remaining value to its id in first-offered order, with at most `ACP_OFFER_LIMITS.maxEfforts` (8) values. Otherwise drop the bare name.
4. Cap `models` at `MAX_OFFERED_MODELS` (32). An `exact` entry whose model was cut by the cap is removed too.

`resolve(agent, model, effort)`: if model is undefined, or the agent has no table, or the table has no `exact` entry for the model, answer `unlisted`. If effort is undefined or not a key of that entry, answer `refused`. Otherwise answer `exact` with the mapped id.

### Runner: session open

In `ThreadSessionFactory.open`, the `acp` branch keeps its `SESSION_ID_RE` check first, then calls `this.options.acpModelVariants?.resolve(agent, model, effort)`. On `refused` it returns `{ ok: false, reason: 'model_unknown' }` before any backend is built. On `exact` it builds the ACP backend with `acpBackendOptions(backend, processes, { model: id })`. On `unlisted`, or with no store, it passes `{ model: backend.model, effort: backend.effort }` (each only when defined), as today.

### API: placement

Every "is a key of" check on `acpModelEfforts` (API and web) uses `Object.hasOwn`, so a model id such as `constructor` never reads `Object.prototype`.

In `servesThreadBackend`, for an `acp` backend whose `model` is a key of `acpModelEfforts[agent]`, the thread is served only when `effort` is one of that key's values and a confirmed offer (launchable, loggedIn true, the agent in `acp`) lists the model. The offer's own `efforts` are not consulted for that pair. Every other `acp` selection keeps the existing rule.

### Web: the picker

`eligibleAgents` sets `modelEfforts` on an ACP choice to the per-model union of the confirmed runners' `acpModelEfforts[agent]`. Only a runner whose confirmed offer lists the model contributes to that model's entry. The union can offer a pair that no single runner serves. That is accepted, as with the existing per-agent unions: thread create refuses such a pair with 409. `backendSelectionAvailable(option, model, effort)` behaves as follows when `option.modelEfforts?.[model]` exists:
- an empty effort answers false;
- an effort in the list answers true;
- any other effort answers false.

Otherwise it behaves as today. `BackendPicker.vue`:
- `compatibleEfforts` lists `chosen.modelEfforts[selection.model]` when that entry exists. Otherwise it lists `chosen.efforts` filtered through `backendSelectionAvailable`, as today. The Cursor offer's own `efforts` is `[]`, so without this change the select would stay empty.
- When the chosen model has a `modelEfforts` entry, the effort select drops its "Default" option.
- On a model change to a keyed model, the effort is set to `medium` if listed, otherwise the list's first value.

### Failure Handling

| Case | Behaviour |
|:--|:--|
| A Cursor probe answers with no multi-variant bare name | No `threadAcpModelEfforts` key in the report. Offers are as today. |
| A Cursor probe times out or errors | The table from the last good probe is kept. The report carries the Cursor entry while the offer memory still reports a confirmed Cursor offer, and drops it once the memory ages the offer out. |
| A Cursor probe answers not launchable or not logged in | The Cursor table is cleared, and the report has no `cursor` entry. |
| A malformed `threadAcpModelEfforts` reaches the API | `parseAcpModelEfforts` answers null and the key is dropped alone. `threadBackends` and the rest of the report parse as before. |
| An older API (ignores the key) places a keyed model with no effort | The runner's `resolve` answers `refused` and `open` returns `model_unknown`. |
| A thread names a keyed model with no effort, or an unlisted effort | Thread create answers 409 `threads.backendUnavailable` (unchanged code path). |
| The runner has no table for a keyed model (restart before the first probe) | `resolve` answers `unlisted`. The backend opens with the bare name and effort as today, and nax-agent-acp refuses it as an ambiguous model, surfacing as `session_error`. |

## Out of Scope

- Per-model efforts for Codex or Claude: their efforts come from a config option; codex-acp 2.14.1 restores Codex's (#644).
- Offering Cursor's other id settings (context size, fast mode, or any setting other than `reasoning`) as picker choices; a pair ambiguous across them is dropped.
- Shedding `threadAcpModelEfforts` in `boundReport`; the runner reports Cursor only (about 13 KB at the limits of 32 models and 8 efforts), and the key counts in `reportBytes`, so `boundReport` still sheds profiles and credentials when a report is over `MAX_REPORT_BYTES`.
- Changing nax-agent-acp's `resolveModelValue` or any nax package.
- Persisting the runner's variant table across restarts.
- Bumping `FLEET_PROTOCOL_VERSION`; the change is additive.
- Choosing a Cursor reasoning level from the koda CLI.
- Changing the Cursor offer's own `efforts` list.
- Migrating existing Cursor threads; a thread created before this change keeps its stored backend.

## Stories

### US-001: Protocol field and API parsing

No dependencies. Workdir: `apps/api`.

Adds `ThreadAcpModelEfforts` and the optional `RunnerCapabilities.threadAcpModelEfforts` to `@nathapp/fleet-protocol` and the API's type mirror. `parseCapabilitiesCore` keeps the key through the new exported `parseAcpModelEfforts`, and drops a malformed map alone.

### US-002: Placement admits keyed Cursor pairs

Depends on US-001. Workdir: `apps/api`.

`servesThreadBackend` takes the map. A keyed model is admitted only with one of its listed efforts and a confirmed offer listing the model. `threadCapabilityMisfit` passes `capabilities.threadAcpModelEfforts`, so thread create refuses an unadmitted pair with 409.

### US-003: Runner summary exposes the per-model efforts

Depends on US-001. Workdir: `apps/api`.

The runner summary DTO's `threadBackends` gains `acpModelEfforts`, read from the stored capabilities through `parseAcpModelEfforts`. The swagger schema, `openapi.json` and the generated CLI types follow.

### US-004: Runner parses Cursor variants

No dependencies. Workdir: `apps/runner`.

Creates `acp-model-variants.ts` with `cursorModelVariants` and `CursorVariantTable`, and moves `MAX_OFFERED_MODELS` into it. The Cursor branch of `offeredModels` in `acp-agent-probe.ts` uses the table's `models`. `acp-agent-probe.ts` re-exports `MAX_OFFERED_MODELS`.

### US-005: Variant store and probe recording

Depends on US-001, US-004. Workdir: `apps/runner`.

Creates `acp-model-variant-store.ts` with `AcpModelVariantStore`, `VariantResolution` and `createAcpModelVariantStore`. `probeAcpAgents` takes an optional `variants` store. It writes the Cursor table on a logged-in probe, clears it on a not-launchable or logged-out probe, and keeps it on a timeout or error.

### US-006: Report, session open and wiring use the store

Depends on US-005. Workdir: `apps/runner`.

The capability report carries `threadAcpModelEfforts` from the store, for confirmed agents only. `ThreadSessionFactory.open` resolves a Cursor (model, effort) pair to the exact id, or refuses it with `model_unknown`. `runCommand` creates one store and hands it to the probe and the daemon. The daemon passes it to `createCapabilityProbe`, and to the factory through `threadSessionFactoryOptions`.

### US-007: Picker lists each Cursor model's levels

Depends on US-003. Workdir: `apps/web`.

`eligibleAgents` adds `modelEfforts` to ACP choices, and `backendSelectionAvailable` requires a listed effort for a keyed model. `BackendPicker.vue` lists the keyed model's own levels, drops "Default" for it, and preselects `medium` or the first level.

### Context Files

**US-001**
- `packages/fleet-protocol/src/threads.ts` — ThreadAcpOffer, ACP_EFFORT_RE, ACP_MODEL_ID_RE, ACP_OFFER_LIMITS, THREAD_LIMITS.
- `apps/api/src/fleet/common/capabilities-core.ts` — parseCapabilitiesCore, parseNativeCatalog (the drop-alone precedent), parseAcpOffer.
- `apps/api/src/fleet/common/capabilities-thread.spec.ts` — the existing threadNativeCatalog parse cases to mirror.

**US-002**
- `apps/api/src/fleet/jobs/placement-rules.ts` — servesThreadBackend and threadCapabilityMisfit.
- `apps/api/src/fleet/jobs/placement-rules.spec.ts` — the existing acp servesThreadBackend cases.
- `apps/api/test/integration/fleet/thread-native-catalog.integration.spec.ts` — the thread create against stored capabilities precedent.

**US-003**
- `apps/api/src/fleet/runners/dto/runner-summary.dto.ts` — threadBackends(capabilities, protocolVersion), RunnerSummaryThreadBackends and the swagger schema.
- `apps/api/src/fleet/runners/dto/runner-summary.dto.spec.ts` — the existing DTO tests and their protocol-version fixtures.
- `apps/api/test/integration/fleet/runner-views.integration.spec.ts` — the runner list route test covering threadBackends.

**US-004**
- `apps/runner/src/capabilities/acp-agent-probe.ts` — offeredModels and MAX_OFFERED_MODELS.
- `apps/runner/src/capabilities/acp-agent-probe.spec.ts` — the existing cursor offer cases.

**US-005**
- `apps/runner/src/capabilities/acp-agent-probe.ts` — probeAgent, AcpProbeDeps and its early not-launchable return.
- `apps/runner/src/capabilities/acp-agent-probe.spec.ts` — the existing probe tests and fake sessions.
- `apps/runner/src/capabilities/acp-offer-memory.ts` — the keep-on-error rule the store mirrors.
- `apps/runner/src/capabilities/acp-model-variants.ts` — created by US-004; the CursorVariantTable the store holds.

**US-006**
- `apps/runner/src/capabilities/nax-probe.ts` — the report build, NaxProbeDeps and acpAgents.
- `apps/runner/src/thread/session-factory.ts` — ThreadSessionFactory.open, acpBackendOptions, ThreadSessionFactoryOptions.
- `apps/runner/src/daemon/daemon.ts` — DaemonOptions, the createCapabilityProbe call and the ThreadSessionFactory construction.
- `apps/runner/src/commands/run.ts` — RunDeps and where probeAcpAgents and the daemon start are wired.
- `apps/runner/test/unit/daemon.spec.ts` — how a daemon is started with a scripted nax and its report read.

**US-007**
- `apps/web/lib/thread-create.ts` — eligibleAgents, AgentChoice, backendSelectionAvailable.
- `apps/web/lib/thread-types.ts` — FleetRunnerSummary threadBackends and ThreadAcpOffer.
- `apps/web/components/fleet/threads/BackendPicker.vue` — the effort select and compatibleEfforts.
- `apps/web/tests/lib/thread-create-agents.spec.ts` — the existing eligibleAgents and backendSelectionAvailable tests.
- `apps/web/tests/components/thread-backend-picker.spec.ts` — the existing picker tests.

### Creates

**US-002**
- `apps/api/test/integration/fleet/thread-acp-model-efforts.integration.spec.ts` — thread create against a runner whose stored capabilities carry threadAcpModelEfforts.

**US-004**
- `apps/runner/src/capabilities/acp-model-variants.ts` — cursorModelVariants, CursorVariantTable and MAX_OFFERED_MODELS.
- `apps/runner/src/capabilities/acp-model-variants.spec.ts` — unit tests of the parser.

**US-005**
- `apps/runner/src/capabilities/acp-model-variant-store.ts` — AcpModelVariantStore, VariantResolution and createAcpModelVariantStore.
- `apps/runner/src/capabilities/acp-model-variant-store.spec.ts` — unit tests of the store.

### Modifies

**US-001**
- `packages/fleet-protocol/src/threads.ts` — adds the exported ThreadAcpModelEfforts type.
- `packages/fleet-protocol/src/index.ts` — adds the optional RunnerCapabilities.threadAcpModelEfforts field and re-exports ThreadAcpModelEfforts.
- `apps/api/src/fleet/common/thread-jobs.ts` — adds the ThreadAcpModelEfforts mirror type.
- `apps/api/src/fleet/common/capabilities-core.ts` — adds the exported parseAcpModelEfforts and keeps threadAcpModelEfforts on the parsed capabilities.
- `apps/api/src/fleet/common/capabilities-thread.spec.ts` — adds the threadAcpModelEfforts parse cases; existing cases keep their expectations because a report without the key yields no such property.

**US-002**
- `apps/api/src/fleet/jobs/placement-rules.ts` — servesThreadBackend takes acpModelEfforts and threadCapabilityMisfit passes it.
- `apps/api/src/fleet/jobs/placement-rules.spec.ts` — adds the keyed-model cases; existing acp cases keep their expectations.

**US-003**
- `apps/api/src/fleet/runners/dto/runner-summary.dto.ts` — RunnerSummaryThreadBackends gains acpModelEfforts, threadBackends returns it, and the swagger schema lists it.
- `apps/api/src/fleet/runners/dto/runner-summary.dto.spec.ts` — adds the acpModelEfforts cases; existing cases keep their expectations because a report without the key yields no acpModelEfforts property.
- `apps/api/test/integration/fleet/runner-views.integration.spec.ts` — adds the acpModelEfforts case to the runner list route; existing threadBackends expectations keep their values.
- `openapi.json` — regenerated for the acpModelEfforts property of the runner summary threadBackends.
- `apps/cli/src/generated/types.gen.ts` — regenerated from openapi.json by bun run generate; never hand-edited.

**US-004**
- `apps/runner/src/capabilities/acp-agent-probe.ts` — the cursor branch of offeredModels uses cursorModelVariants; MAX_OFFERED_MODELS is imported from acp-model-variants.ts and re-exported.
- `apps/runner/src/capabilities/acp-agent-probe.spec.ts` — adds a multi-variant cursor case; the existing cursor cases (the composer pair with no reasoning key, the pair using reasoning_effort) keep their expectations.

**US-005**
- `apps/runner/src/capabilities/acp-agent-probe.ts` — AcpProbeDeps gains variants, and probeAgent writes, clears or keeps the Cursor table.
- `apps/runner/src/capabilities/acp-agent-probe.spec.ts` — adds the store-recording cases; existing cases keep their expectations because no store is injected.

**US-006**
- `apps/runner/src/capabilities/nax-probe.ts` — NaxProbeDeps gains acpModelVariants and the report carries threadAcpModelEfforts for confirmed agents.
- `apps/runner/src/capabilities/create-probe.ts` — createCapabilityProbe takes and passes acpModelVariants.
- `apps/runner/src/capabilities/nax-probe.spec.ts` — adds the threadAcpModelEfforts report cases; tests without a store keep their pinned reports.
- `apps/runner/src/thread/session-factory.ts` — ThreadSessionFactoryOptions gains acpModelVariants; acpBackendOptions takes the resolved model and effort; the acp branch of open resolves the pair after the SESSION_ID_RE check.
- `apps/runner/test/unit/thread-session-factory.spec.ts` — adds the cursor resolution cases; existing acp cases keep their expectations because no store is injected.
- `apps/runner/src/daemon/daemon.ts` — DaemonOptions gains acpModelVariants, passed to createCapabilityProbe; the exported threadSessionFactoryOptions builds the factory options.
- `apps/runner/test/unit/daemon.spec.ts` — adds the store-in-report case and the threadSessionFactoryOptions case; existing cases keep their expectations.
- `apps/runner/src/commands/run.ts` — RunDeps gains probeAcpAgents; runCommand creates one store and passes it to the probe and the daemon start.
- `apps/runner/src/commands/run.spec.ts` — adds the shared-store case; existing cases keep their expectations because they inject acpProbe.

**US-007**
- `apps/web/lib/thread-create.ts` — AgentChoice gains modelEfforts; eligibleAgents fills it and backendSelectionAvailable consults it.
- `apps/web/lib/thread-types.ts` — the threadBackends type gains acpModelEfforts.
- `apps/web/components/fleet/threads/BackendPicker.vue` — compatibleEfforts reads modelEfforts for a keyed model, the effort select drops Default for it, and a model change preselects an effort.
- `apps/web/tests/lib/thread-create-agents.spec.ts` — adds the modelEfforts cases; existing ACP cases keep their expectations because their runners carry no acpModelEfforts.
- `apps/web/tests/components/thread-backend-picker.spec.ts` — adds the keyed-model picker cases; existing cases keep their expectations.

### Seams

- US-004 and US-005 → US-006: `AcpModelVariantStore` is read by `ThreadSessionFactory.open` and by the capability report. US-006's seam ACs enter through `ThreadSessionFactory.open`, through `NaxCapabilityProbe.probe`, through `runCommand`, and through a daemon start, and assert on the backend options and reports built from the store.
- US-001 → US-002, US-003, US-007: `threadAcpModelEfforts` and `acpModelEfforts` carry `{ cursor: { "<bare name>": ["<effort>", ...] } }`. The object is keyed by agent, then by bare model name, with an array of effort strings as each value.

## Acceptance Criteria

### US-001

1. [unit] `parseAcpModelEfforts({ cursor: { 'gpt-5.5': ['low', 'medium', 'high'] } })` returns an equal object.
2. [unit] `parseAcpModelEfforts(undefined)` returns null.
3. [unit] `parseAcpModelEfforts({ gemini: { 'gpt-5.5': ['low'] } })` returns null, because `gemini` is not in `THREAD_AGENTS`.
4. [unit] `parseAcpModelEfforts` returns null when the `cursor` map has 33 models, one more than `THREAD_LIMITS.maxNativeModels`.
5. [unit] `parseAcpModelEfforts({ cursor: { 'gpt-5.5': [] } })` returns null.
6. [unit] `parseAcpModelEfforts` returns null when a model's list has 9 efforts, one more than `ACP_OFFER_LIMITS.maxEfforts`.
7. [unit] `parseAcpModelEfforts({ cursor: { 'gpt-5.5': ['low', 'low'] } })` returns null.
8. [unit] `parseAcpModelEfforts({ cursor: { 'gpt-5.5': ['Low!'] } })` returns null, because `Low!` fails `ACP_EFFORT_RE`.
9. [unit] `parseAcpModelEfforts({ cursor: { ' bad id': ['low'] } })` returns null, because the key fails `ACP_MODEL_ID_RE`.
10. [unit] `parseAcpModelEfforts({})` returns null, and `parseAcpModelEfforts({ cursor: {} })` returns null.
11. [unit] `parseCapabilitiesCore` on a valid report whose `threadAcpModelEfforts` is `{ cursor: { 'gpt-5.5': [] } }` returns capabilities with no `threadAcpModelEfforts` property.
12. [unit] `parseCapabilitiesCore` on that same report returns `threadBackends` equal to the input's.
13. [unit] `parseCapabilitiesCore` on a valid report with `threadAcpModelEfforts` `{ cursor: { 'gpt-5.5': ['low', 'high'] } }` returns that map on the parsed capabilities.

### US-002

1. [unit] `servesThreadBackend` returns true for backend `{ kind: 'acp', agent: 'cursor', model: 'gpt-5.5', effort: 'high' }`, given a confirmed Cursor offer listing `gpt-5.5` with `efforts: []` and `acpModelEfforts` `{ cursor: { 'gpt-5.5': ['low', 'high'] } }`.
2. [unit] `servesThreadBackend` with that offer and map returns false for the backend with `effort: 'medium'`.
3. [unit] `servesThreadBackend` with that offer and map returns false for the backend with no `effort`.
4. [unit] `servesThreadBackend` with that map returns false for effort `high` when the Cursor offer has `loggedIn: false`.
5. [unit] `servesThreadBackend` with `acpModelEfforts` `{ cursor: { 'gpt-5.5': ['low'] } }` and a confirmed offer listing `constructor` keeps the existing rule for model `constructor` with no effort, returning true.
6. [unit] `servesThreadBackend` for a Cursor model not keyed in `acpModelEfforts` keeps the existing rule. With a confirmed offer listing the model with `efforts: []`, a backend with no effort returns true.
7. [unit] `threadCapabilityMisfit` for a Cursor thread on `gpt-5.5` with no effort returns `thread_backend` when the runner's capabilities carry the keyed map.
8. [integration] Thread create for a Cursor backend `gpt-5.5` with effort `high` succeeds, given a runner whose stored capabilities carry the keyed map and a confirmed Cursor offer listing `gpt-5.5`.
9. [integration] Thread create for that backend with no effort answers 409 with `threads.backendUnavailable`.

### US-003

1. [unit] `threadBackends` returns an `acpModelEfforts` equal to `{ cursor: { 'gpt-5.5': ['low', 'high'] } }`, given stored capabilities carrying that `threadAcpModelEfforts` and a protocol version of at least `THREAD_MIN_PROTOCOL_VERSION`.
2. [unit] `threadBackends` on stored capabilities without `threadAcpModelEfforts`, at a protocol version of at least `THREAD_MIN_PROTOCOL_VERSION`, returns an object with no `acpModelEfforts` property.
3. [unit] `threadBackends` on stored capabilities whose `threadAcpModelEfforts` is `{ cursor: { 'gpt-5.5': [] } }` returns an object with no `acpModelEfforts` property, and with `acpOffers` equal to the stored offers.
4. [integration] The runner list route returns `threadBackends.acpModelEfforts` for a runner whose stored capabilities carry the map.

### US-004

1. [unit] `cursorModelVariants(['gpt-5.5[context=272k,reasoning=low]', 'gpt-5.5[context=272k,reasoning=medium]', 'gpt-5.5[context=272k,reasoning=high]'])` returns `models` equal to `['gpt-5.5']`.
2. [unit] For those three ids, `cursorModelVariants` returns an `exact` entry for `gpt-5.5` mapping `low`, `medium` and `high` to their ids, in that order.
3. [unit] `cursorModelVariants(['composer-1[]'])` returns `models` equal to `['composer-1']` and no `exact` entry.
4. [unit] `cursorModelVariants(['gpt-5.5[context=272k,reasoning=medium]', 'gpt-5.5[context=1m,reasoning=medium]', 'gpt-5.5[context=272k,reasoning=high]'])` returns an `exact` entry for `gpt-5.5` whose only key is `high`.
5. [unit] `cursorModelVariants(['gpt-5.5[context=272k,reasoning=medium]', 'gpt-5.5[context=1m,reasoning=medium]'])` returns `models` without `gpt-5.5`.
6. [unit] `cursorModelVariants(['gpt-5.5[reasoning=Bad!]', 'gpt-5.5[reasoning=high]'])` returns an `exact` entry for `gpt-5.5` whose only key is `high`.
7. [unit] `cursorModelVariants(['gpt-5.5[context=272k]', 'gpt-5.5[reasoning=high]'])` returns an `exact` entry for `gpt-5.5` whose only key is `high`.
8. [unit] `cursorModelVariants` on ten `gpt-5.5` ids with distinct valid reasoning values keeps the first 8 values, in offer order.
9. [unit] `cursorModelVariants` on 33 distinct multi-variant bare names returns 32 `models`, and the 33rd bare name has no `exact` entry.
10. [unit] `probeAcpAgents`, with a logged-in Cursor session offering the three `gpt-5.5[context=272k,reasoning=...]` ids for `low`, `medium` and `high`, returns a Cursor offer whose `models` include `gpt-5.5`.

### US-005

1. [unit] Given a store after `set('cursor', table)`, where the table comes from `cursorModelVariants` on the `gpt-5.5[context=272k,reasoning=...]` ids for `low`, `medium` and `high`, `efforts()` returns `{ cursor: { 'gpt-5.5': ['low', 'medium', 'high'] } }`.
2. [unit] With that store, `resolve('cursor', 'gpt-5.5', 'high')` returns `{ kind: 'exact', id: 'gpt-5.5[context=272k,reasoning=high]' }`.
3. [unit] With that store, `resolve('cursor', 'gpt-5.5', undefined)` returns `{ kind: 'refused' }`.
4. [unit] With that store, `resolve('cursor', 'gpt-5.5', 'xhigh')` returns `{ kind: 'refused' }`.
5. [unit] With that store, `resolve('cursor', 'composer-1', undefined)` returns `{ kind: 'unlisted' }`.
6. [unit] With that store, `resolve('codex', 'gpt-5.5', 'high')` returns `{ kind: 'unlisted' }`.
7. [unit] After `clear('cursor')`, that store's `efforts()` returns `{}`.
8. [unit] A store after `set('cursor', cursorModelVariants(['composer-1[]']))` returns `{}` from `efforts()`.
9. [unit] `probeAcpAgents` with an injected store and a logged-in Cursor session offering the three `gpt-5.5` reasoning ids leaves `efforts()` with a `cursor` entry for `gpt-5.5`.
10. [unit] `probeAcpAgents` whose Cursor open fails with auth required leaves the injected store's `efforts()` with no `cursor` entry, after an earlier logged-in probe had set one.
11. [unit] `probeAcpAgents` whose launch check reports Cursor not launchable leaves the injected store's `efforts()` with no `cursor` entry, after an earlier logged-in probe had set one.
12. [unit] `probeAcpAgents` whose Cursor probe times out keeps the store's earlier `cursor` entry.

### US-006

1. [unit] `NaxCapabilityProbe.probe`, with a store holding the Cursor table built by `cursorModelVariants` on `gpt-5.5[context=272k,reasoning=low]`, `gpt-5.5[context=272k,reasoning=medium]` and `gpt-5.5[context=272k,reasoning=high]`, and an ACP probe returning a confirmed Cursor offer, reports `threadAcpModelEfforts` equal to `{ cursor: { 'gpt-5.5': ['low', 'medium', 'high'] } }`.
2. [unit] `NaxCapabilityProbe.probe`, with a store holding the Cursor table built by `cursorModelVariants` on `gpt-5.5[context=272k,reasoning=low]`, `gpt-5.5[context=272k,reasoning=medium]` and `gpt-5.5[context=272k,reasoning=high]`, and an ACP probe returning a Cursor offer with `loggedIn: null`, reports no `threadAcpModelEfforts` key.
3. [unit] `NaxCapabilityProbe.probe` with no store reports no `threadAcpModelEfforts` key.
4. [unit] Given a store holding the Cursor table built by `cursorModelVariants` on `gpt-5.5[context=272k,reasoning=low]`, `gpt-5.5[context=272k,reasoning=medium]` and `gpt-5.5[context=272k,reasoning=high]`, `ThreadSessionFactory.open` for backend `{ kind: 'acp', agent: 'cursor', model: 'gpt-5.5', effort: 'high' }` calls the injected `acpBackend` factory with `model` `gpt-5.5[context=272k,reasoning=high]` and no `effort` property.
5. [unit] Given a store holding the Cursor table built by `cursorModelVariants` on `gpt-5.5[context=272k,reasoning=low]`, `gpt-5.5[context=272k,reasoning=medium]` and `gpt-5.5[context=272k,reasoning=high]`, `ThreadSessionFactory.open` for backend `{ kind: 'acp', agent: 'cursor', model: 'gpt-5.5' }` with no effort returns `{ ok: false, reason: 'model_unknown' }` and never calls the `acpBackend` factory.
6. [unit] Given a store holding the Cursor table built by `cursorModelVariants` on `gpt-5.5[context=272k,reasoning=low]`, `gpt-5.5[context=272k,reasoning=medium]` and `gpt-5.5[context=272k,reasoning=high]`, `ThreadSessionFactory.open` for backend `{ kind: 'acp', agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' }` calls the `acpBackend` factory with `model` `gpt-6.3-astra` and `effort` `high`.
7. [unit] `ThreadSessionFactory.open` with no store, for backend `{ kind: 'acp', agent: 'cursor', model: 'gpt-5.5', effort: 'high' }`, calls the `acpBackend` factory with `model` `gpt-5.5` and `effort` `high`.
8. [unit] `runCommand`, with no `deps.acpProbe`, a spy `deps.probeAcpAgents` and a stub `deps.start`, invokes the spy, once the test calls the `acpProbe` passed to `deps.start`, with a `variants` store that is the same object as the `acpModelVariants` passed to `deps.start`.
9. [unit] A daemon started with a scripted nax, an ACP probe returning a confirmed Cursor offer, and an `acpModelVariants` that is a store holding the Cursor table built by `cursorModelVariants` on `gpt-5.5[context=272k,reasoning=low]`, `gpt-5.5[context=272k,reasoning=medium]` and `gpt-5.5[context=272k,reasoning=high]`, reports `threadAcpModelEfforts` with a `cursor` entry for `gpt-5.5` in its first capability report.
10. [unit] `threadSessionFactoryOptions` given an `acpModelVariants` store returns options whose `acpModelVariants` is that same store object.

### US-007

1. [unit] `eligibleAgents`, for a runner whose `threadBackends.acpModelEfforts` is `{ cursor: { 'gpt-5.5': ['low', 'high'] } }` with a confirmed Cursor offer, returns a Cursor choice with `modelEfforts` equal to `{ 'gpt-5.5': ['low', 'high'] }`.
2. [unit] `eligibleAgents`, for two confirmed runners listing `gpt-5.5` with `['low']` and with `['low', 'high']`, returns `modelEfforts['gpt-5.5']` equal to `['low', 'high']`.
3. [unit] `eligibleAgents` for a runner without `acpModelEfforts` returns a Cursor choice with no `modelEfforts` property.
4. [unit] `backendSelectionAvailable(choice, 'gpt-5.5', 'high')` returns true for a Cursor choice whose `modelEfforts` is `{ 'gpt-5.5': ['low', 'high'] }` and whose offer lists `gpt-5.5`.
5. [unit] For that choice, `backendSelectionAvailable(choice, 'gpt-5.5', '')` returns false.
6. [unit] For that choice, `backendSelectionAvailable(choice, 'gpt-5.5', 'medium')` returns false.
7. [unit] `backendSelectionAvailable` for a Cursor model with no `modelEfforts` entry keeps the existing offer rule: an empty effort returns true when an offer lists the model.
8. [unit] Given a Cursor choice with `modelEfforts` `{ 'gpt-5.5': ['low', 'medium', 'high'] }` and an offer whose `efforts` is `[]`, the `BackendPicker`'s effort select, after `gpt-5.5` is chosen, offers exactly `low`, `medium` and `high`.
9. [unit] In that picker, after `gpt-5.5` is chosen, the effort select has no "Default" option and `medium` is selected.
10. [unit] Given a Cursor choice with `modelEfforts` `{ 'gpt-5.5': ['low', 'high'] }`, the `BackendPicker`, after `gpt-5.5` is chosen, has `low` selected.
11. [unit] The `BackendPicker`, for a Cursor model with no `modelEfforts` entry, still shows the "Default" effort option.
