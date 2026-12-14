# SPEC: Native thread model catalog, as in nax chat

## Summary

A native koda thread offers the same models nax chat offers on the same machine, not only the runner's configured tiers. The runner builds the list the way nax chat's `chatModelChoices` does: the `models.native` tier models, then the tool-capable `agent.native.catalogOverrides` models, then every tool-capable model of the bundled `@nathapp/nax-ai` catalog whose protocol the native client registers, for each provider the runner can serve. OpenRouter's catalog is left out; OpenRouter models appear only from a tier or an override.

The runner reports the full list in a new top-level capability `threadNativeCatalog` (an older API ignores it) and keeps `threadBackends.native` as the configured list (tiers and overrides, at most 32), so a new runner stays placeable on an older API. The API places a thread on any model in either list, and the web picker groups the models by provider with the configured ones first.

Design: `docs/superpowers/specs/2026-12-14-thread-native-model-catalog-design.md` (approved 2026-12-14).

## Motivation

The native picker shows three models on wk-mac (the `fast`, `balanced` and `powerful` tiers) while nax chat on the same machine offers well over a hundred. `apps/runner/src/thread/native-models.ts` reads only `models.native`. Measured on wk-mac with 8 signed-in providers: the catalog holds 528 tool-capable models, 415 of them OpenRouter; without OpenRouter it adds 113, every id matches `THREAD_MODEL_ID_RE`, and the id list is about 2.9 KB of JSON. The prod runner's stored capability report is about 12 KB, well under the 64 KB cap.

## Design

### Owner decisions (2026-12-14)

- Match nax chat's model list.
- Leave OpenRouter's catalog out; OpenRouter models come only from a tier or an override.

### Calls made in this spec (2026-12-14)

- `threadBackends.native` carries the configured list (tier models, then override models, de-duplicated, at most `THREAD_LIMITS.maxNativeModels` = 32). It does not take catalog models: an older API rejects the whole capability report when `native` has more than 32 entries, and its `threadBackends` keys are strict.
- The full list goes in the new top-level `threadNativeCatalog: string[]` (at most `THREAD_LIMITS.maxNativeCatalogModels` = 256). `parseCapabilitiesCore` ignores unknown top-level keys today, so an older API drops it silently. No `FLEET_PROTOCOL_VERSION` bump.
- The runner omits `threadNativeCatalog` when the full list equals the configured list, so a machine with no catalog models sends nothing new.
- The API drops a malformed `threadNativeCatalog` alone and keeps the rest of the report, as it does for `acpOffers`.
- When a report is over the 64 KB cap, the runner sheds `threadNativeCatalog` entries from the end before any credential or profile, because profiles decide nax job placement and the catalog only widens the thread picker. Real reports are far under the cap (about 12 KB in prod); the 64-profile limit that prod hits today is a count limit, not a size limit, and is unchanged.
- Catalog models are listed for the eligible providers: providers this machine holds a credential for, plus, with the provider vault enabled, every provider a tier or an override names. Override models are listed whatever their provider's credential state, as in nax chat ("Explicit local overrides remain usable even without discoverable provider auth").
- The catalog comes from `loadBundledCatalog` (`apps/runner/src/thread/cost-estimate.ts`), which caches one successful load per process and retries a failed one. A failed load leaves the configured list.
- The native session gets the config's `catalogOverrides`, so an override model (a custom provider such as `strata`) resolves. Today `ThreadSessionFactory.open` does not pass them.
- The two new `NativeModelSet` fields are optional, so the many test stubs that build `{ models, defaultModel }` stay valid; production code always sets them.

### Integration

Symbols this feature only reads:

- `loadBundledCatalog(load?: CatalogLoader): Promise<Catalog>` (`apps/runner/src/thread/cost-estimate.ts`).
- `Catalog.listModels(provider)` and `DEFAULT_PROTOCOL_NAMES` from `@nathapp/nax-ai` (0.96.5, already a runner dependency): each model has `id`, `protocol` and `supportsTools`.
- `NativeBackendOptions.catalogOverrides?: NativeCatalogOverrides` and the type `NativeCatalogOverrides` from `@nathapp/nax-agent` (0.96.5).
- `THREAD_MODEL_ID_RE` (`packages/fleet-protocol/src/threads.ts`) and `MODEL_ID_RE` (`apps/api/src/fleet/common/thread-jobs.ts`), the same pattern.
- `assertThreadServed` and `ChatThreadRepository.threadServeMisfit` (`apps/api/src/fleet/threads/`): thread create (`POST /api/projects/:slug/threads`) asks whether any enabled runner can host the thread and, when none can, throws a 409 with the i18n key `threads.backendUnavailable` ("No enabled runner offers {value} ({field}), so this thread could never run"). `threadServeMisfit` calls `threadCapabilityMisfit` with each runner's stored, already parsed capabilities.

Symbols this feature changes. The baseline only locates the code; implement the target.

- `RunnerCapabilities` (`packages/fleet-protocol/src/index.ts`).
  - Baseline: no catalog field.
  - Target: adds `threadNativeCatalog?: string[]`.
- `THREAD_LIMITS` (`packages/fleet-protocol/src/threads.ts` and its mirror in `apps/api/src/fleet/common/thread-jobs.ts`).
  - Baseline: `{ messageMaxBytes, maxNativeModels: 32, maxAcpAgents, maxArchivedThreadIds }`.
  - Target: adds `maxNativeCatalogModels: 256` in both.
- `parseCapabilitiesCore(raw)` (`apps/api/src/fleet/common/capabilities-core.ts`).
  - Baseline: no `threadNativeCatalog` handling.
  - Target: returns `threadNativeCatalog` when it is a non-empty array of at most 256 unique strings, each matching `MODEL_ID_RE`; otherwise the property is absent and the rest of the report parses as before. The rule is one exported function, `parseNativeCatalog(value: unknown): string[] | null`, which the runner summary DTO reuses.
- `servesThreadBackend(backends, backend)` (`apps/api/src/fleet/jobs/placement-rules.ts`).
  - Baseline: `servesThreadBackend(backends: RunnerCapabilities['threadBackends'], backend: ThreadBackend): boolean`, native judged on `backends.native` alone.
  - Target: `servesThreadBackend(backends, backend, nativeCatalog?: readonly string[]): boolean`. A native backend is served when the union of `backends.native` and `nativeCatalog` is non-empty and, when the backend names a model, holds that model. `threadCapabilityMisfit` passes `capabilities.threadNativeCatalog`.
- `threadBackends(capabilities, protocolVersion)` and `RunnerSummaryDto.threadBackends` (`apps/api/src/fleet/runners/dto/runner-summary.dto.ts`).
  - Baseline: returns and declares the protocol `ThreadBackends` (`{ native, acp, acpOffers? }`).
  - Target: returns and declares a DTO-local type `RunnerSummaryThreadBackends = ThreadBackends & { nativeCatalog?: string[] }`; `nativeCatalog` is `parseNativeCatalog(capabilities.threadNativeCatalog)` when non-null. The swagger schema of `threadBackends` gains the optional `nativeCatalog` array. The protocol `ThreadBackends` type is not changed.
- `readNativeModelConfig(naxHome)` (`apps/runner/src/thread/native-models.ts`).
  - Baseline: `Promise<NativeModelConfig>` with `{ tiers, providers }`.
  - Target: `NativeModelConfig` adds `overrides: readonly string[]` (the `<provider>/<id>` of every `agent.native.catalogOverrides` model whose `supportsTools` is `true` and whose `<provider>/<id>` matches `THREAD_MODEL_ID_RE`, in config order) and `catalogOverrides: readonly unknown[]` (the raw `agent.native.catalogOverrides` array, `[]` when absent or not an array). Every early return gives `overrides: []` and `catalogOverrides: []`.
- `NativeModelSet` (`apps/runner/src/thread/native-models.ts`).
  - Baseline: `{ models: string[]; defaultModel: string | null }`.
  - Target: `{ models: string[]; defaultModel: string | null; configured?: string[]; catalogOverrides?: readonly unknown[] }`.
- `nativeModelsForProviders(config, available)` (`apps/runner/src/thread/native-models.ts`).
  - Baseline: tiers only, capped at 32.
  - Target: `nativeModelsForProviders(config, eligible: ReadonlySet<string>, catalog: Catalog | null): NativeModelSet`, building the list described in "Runner: the model list" and always setting `configured` and `catalogOverrides`.
- `readNativeModels(naxHome, available)` (`apps/runner/src/thread/native-models.ts`; no production caller).
  - Target: calls `nativeModelsForProviders(config, available, null)`.
- `tierProvidersFor(config, available, providerVault)` (`apps/runner/src/thread/native-models.ts`).
  - Baseline: with the vault, every tier provider; without it, `available`.
  - Target: `available` united, when the vault is enabled, with every provider a tier or an override names.
- `threadNativeModels(naxHome, latest)` (`apps/runner/src/thread/thread-host.ts`).
  - Baseline: `(naxHome, latest) => () => Promise<NativeModelSet>`, tiers only; its report-tiers fallback builds a `NativeModelConfig` literal.
  - Target: `(naxHome, latest, loadCatalog = loadBundledCatalog) => () => Promise<NativeModelSet>`, the same list the probe reports; a rejecting `loadCatalog` gives the configured list. The fallback literal carries `overrides` and `catalogOverrides` from the read config.
- The capability probe in `apps/runner/src/capabilities/nax-probe.ts` (the method that builds the report, and `boundReport`).
  - Baseline: `threadBackends.native` is the tier list; `boundReport` (not exported) sheds credentials, then profiles, then credentials.
  - Target: `threadBackends.native` is `configured`; `threadNativeCatalog` is `models` when `models` differs from `configured`, absent otherwise. `boundReport` is exported and sheds `threadNativeCatalog` entries from the end before anything else, removing the property when none is left. The probe takes an injectable `loadCatalog` dependency, defaulting to `loadBundledCatalog`.
- `ThreadSessionFactory.open` (`apps/runner/src/thread/session-factory.ts`).
  - Baseline: `backendOptions` carries no `catalogOverrides`.
  - Target: `backendOptions.catalogOverrides` is `models.catalogOverrides` (typed as `NativeCatalogOverrides`) when that array is present and non-empty.
- `RunnerThreadBackends` (`apps/web/lib/thread-types.ts`).
  - Baseline: `{ native, acp, acpOffers? }`.
  - Target: adds `nativeCatalog?: string[]`.
- `eligibleAgents(runners, kind)` and `AgentChoice` (`apps/web/lib/thread-create.ts`).
  - Baseline: the native choice's `models` is the sorted union of `threadBackends.native`.
  - Target: the native choice's `models` is the sorted union of each eligible runner's `nativeCatalog ?? native`; `AgentChoice` adds `configured?: string[]`, set on the native choice to the sorted union of `native`.

### Runner: the model list

`nativeModelsForProviders(config, eligible, catalog)` returns:

- `configured`: the tier models whose provider is in `eligible` (config order), then every `config.overrides` id, de-duplicated, first occurrence kept, at most 32.
- `models`: `configured`, then for each provider in `eligible` except `openrouter`, sorted by provider id, the catalog's models for that provider with `supportsTools` true and a `protocol` in `DEFAULT_PROTOCOL_NAMES`, as `<provider>/<id>` matching `THREAD_MODEL_ID_RE`, in catalog order; de-duplicated, at most 256. With `catalog` null, `models` equals `configured`.
- `defaultModel`: the `balanced` tier's model when it is in `models`, else `models[0]`, else null.
- `catalogOverrides`: `config.catalogOverrides`.

The probe and `threadNativeModels` both call it, so the list the API saw and the list a session opens against are built the same way.

### Web: the picker

For the native agent, `BackendPicker.vue` renders the "Auto" entry first, then a group headed by the `fleet.threads.picker.configured` label holding the choice's `configured` models that match the search, then one group per provider (the id before the first `/`), providers sorted, each headed by the provider id and holding that provider's matching models not in `configured`. A group with no match is not rendered. When the choice has no `configured`, there is no Configured group and every model sits in its provider group. An id with no `/` sits in a provider group headed by the id itself. The search keeps matching the full id. ACP agents keep their flat list.

The existing test hooks stay as they are: every model option, the Auto entry included, is a `button` with its `data-model` inside the one `data-testid="thread-new-model"` container, in render order (Auto, then the Configured group, then the provider groups); group headings are not buttons. `apps/web/tests/helpers/thread-picker.ts` (`offeredModels`, `pickBackend`) needs no change. When every native model is configured (a runner that reports no catalog), the Configured group holds them all in the sorted order the picker shows today.

### Failure Handling

| Case | Behaviour |
|:--|:--|
| The bundled catalog fails to load in the probe | The report carries `threadBackends.native` and no `threadNativeCatalog`; the probe's warnings include `native model catalog unavailable: <message>`. |
| The bundled catalog fails to load at session open | `threadNativeModels` returns the configured list; a tier or override model still opens. |
| `agent.native.catalogOverrides` absent or not an array | No override models; `catalogOverrides` is `[]` and the session gets none. |
| A catalog or override id fails `THREAD_MODEL_ID_RE` | That id is left out of the list. |
| The report is over the 64 KB cap | `threadNativeCatalog` entries are shed from the end first, with the warning `reported <kept> of <total> native catalog models: <over>`; credentials and profiles are shed only if the report is still over. |
| An older API | Ignores `threadNativeCatalog`; threads on configured models place as before. |
| A malformed `threadNativeCatalog` reaches the API | Dropped alone; the report and `threadBackends` parse as before. |
| A thread names a model in neither list | Thread create answers 409 `threads.backendUnavailable` (unchanged); a runner asked to open it answers `model_unknown` (unchanged). |

## Out of Scope

- Per-model effort levels (nax chat's `lookupThinkingLevels`); the picker keeps its existing effort control for every native model.
- Browsing OpenRouter's catalog; OpenRouter models appear only from a tier or an override.
- A per-project or per-instance allowlist of native models.
- Showing prices or context windows in the picker.
- ACP agent model lists; they keep their own offers.
- Choosing a model from the koda CLI.
- Bumping `FLEET_PROTOCOL_VERSION`; the change is additive.
- Raising the probe's 64-profile count limit or the 64 KB report cap.
- A credential check for override models: as in nax chat, an override is listed even when its provider shows no credential, and a session on it fails at the provider if none resolves.
- Refreshing a running session's model list; a model added to the catalog appears after the next capability probe.
- A seam test for the thread send routes; they reach `servesThreadBackend` through the same `threadServeMisfit` that the thread create seam covers.
- US-003 only: a stable order between two providers' catalogs beyond sorting by provider id; models keep the bundled catalog's order within a provider.

## Stories

### US-001: Protocol catalog field, API parsing and placement

No dependencies. Workdir: `apps/api`.

Adds `RunnerCapabilities.threadNativeCatalog` and `THREAD_LIMITS.maxNativeCatalogModels` to `@nathapp/fleet-protocol` and the API mirror, parses the field in `parseCapabilitiesCore` through the exported `parseNativeCatalog` (dropping a malformed one alone), and lets `servesThreadBackend` accept a model from the catalog as well as from `threadBackends.native`, so placement and thread create both admit catalog models.

### US-002: Runner summary exposes the catalog

Depends on US-001. Workdir: `apps/api`.

The runner summary DTO's `threadBackends` becomes the DTO-local `RunnerSummaryThreadBackends`, gaining `nativeCatalog` read from the stored capabilities through `parseNativeCatalog`; the swagger schema, `openapi.json` and the generated CLI types follow.

### US-003: Runner builds the model list

Depends on US-001. Workdir: `apps/runner`.

`readNativeModelConfig` reads the overrides, `nativeModelsForProviders` builds the configured and full lists from tiers, overrides and a catalog (no OpenRouter catalog), and `tierProvidersFor` unites vault providers with available ones. Callers pass a null catalog until US-004 and US-005 supply one. Tests build catalog fixtures with `normaliseCatalog([...RawProvider])` from `@nathapp/nax-ai`, setting each model's `protocol` and `supportsTools`.

### US-004: Probe reports the catalog

Depends on US-003. Workdir: `apps/runner`.

The capability probe loads the catalog through an injectable `loadCatalog`, reports `threadBackends.native` as the configured list and `threadNativeCatalog` as the full list, and the exported `boundReport` sheds the catalog first when a report is over the cap. Tests build the stub's catalog with `normaliseCatalog` from `@nathapp/nax-ai`.

### US-005: Sessions open on catalog models

Depends on US-003. Workdir: `apps/runner`.

`threadNativeModels` returns the same full list the probe reports, and `ThreadSessionFactory.open` passes the config's `catalogOverrides` to the native backend, so a catalog or override model opens like a tier model.

### US-006: Picker shows the catalog grouped by provider

Depends on US-002. Workdir: `apps/web`.

`eligibleAgents` offers each runner's `nativeCatalog` (falling back to `native`) and marks the configured models; `BackendPicker.vue` groups the native models under a "Configured" heading and one heading per provider.

### Context Files

**US-001**
- `packages/fleet-protocol/src/index.ts` — RunnerCapabilities, where the new optional field goes.
- `packages/fleet-protocol/src/threads.ts` — THREAD_LIMITS and THREAD_MODEL_ID_RE.
- `apps/api/src/fleet/common/capabilities-core.ts` — parseCapabilitiesCore and parseAcpOffers, the drop-alone precedent.
- `apps/api/src/fleet/jobs/placement-rules.ts` — servesThreadBackend and threadCapabilityMisfit.
- `apps/api/test/integration/fleet/thread-message-backend-unavailable.integration.spec.ts` — the thread create body and the 409 refusal text precedent.

**US-002**
- `apps/api/src/fleet/runners/dto/runner-summary.dto.ts` — threadBackends and its swagger schema.
- `apps/api/src/fleet/runners/dto/runner-summary.dto.spec.ts` — the existing DTO tests to extend.
- `apps/api/test/integration/fleet/runner-views.integration.spec.ts` — the runner list route test that already covers threadBackends.

**US-003**
- `apps/runner/src/thread/native-models.ts` — readNativeModelConfig, nativeModelsForProviders, tierProvidersFor, readNativeModels.
- `apps/runner/src/thread/cost-estimate.ts` — the Catalog type and loadBundledCatalog.
- `apps/runner/test/unit/thread-foundation.spec.ts` — the existing readNativeModels tests.
- `apps/runner/test/unit/thread-provider-credentials.spec.ts` — the existing vault tests, which US-005 gives a catalog stub.

**US-004**
- `apps/runner/src/capabilities/nax-probe.ts` — the report build and boundReport.
- `apps/runner/src/capabilities/nax-probe.spec.ts` — the existing probe tests and the probeWith helper.
- `apps/runner/src/thread/cost-estimate.ts` — loadBundledCatalog, the default loader.

**US-005**
- `apps/runner/src/thread/thread-host.ts` — threadNativeModels and its report-tiers fallback.
- `apps/runner/src/thread/session-factory.ts` — ThreadSessionFactory.open and backendOptions.
- `apps/runner/test/unit/thread-session-factory.spec.ts` — the existing factory tests to extend.
- `apps/runner/test/unit/daemon-thread-wiring.spec.ts` — how the daemon wires threadNativeModels.

**US-006**
- `apps/web/lib/thread-create.ts` — eligibleAgents and AgentChoice.
- `apps/web/components/fleet/threads/BackendPicker.vue` — the model list markup.
- `apps/web/tests/lib/thread-create-agents.spec.ts` — the existing eligibleAgents tests.
- `apps/web/tests/components/thread-backend-picker.spec.ts` — the existing picker tests.

### Creates

**US-001**
- `apps/api/test/integration/fleet/thread-native-catalog.integration.spec.ts` — thread create against a runner whose stored capabilities carry threadNativeCatalog.

**US-003**
- `apps/runner/test/unit/native-models.spec.ts` — unit tests of readNativeModelConfig, nativeModelsForProviders and tierProvidersFor.

### Modifies

**US-001**
- `packages/fleet-protocol/src/index.ts` — adds the optional RunnerCapabilities.threadNativeCatalog field.
- `packages/fleet-protocol/src/threads.ts` — adds maxNativeCatalogModels: 256 to THREAD_LIMITS.
- `apps/api/src/fleet/common/thread-jobs.ts` — adds maxNativeCatalogModels: 256 to the THREAD_LIMITS mirror.
- `apps/api/src/fleet/common/thread-jobs.spec.ts` — the pinned THREAD_LIMITS toEqual gains maxNativeCatalogModels: 256; every other pinned cap keeps its value.
- `apps/api/src/fleet/common/capabilities-core.ts` — adds the exported parseNativeCatalog and keeps threadNativeCatalog on the parsed capabilities.
- `apps/api/src/fleet/jobs/placement-rules.ts` — servesThreadBackend takes the catalog and threadCapabilityMisfit passes it.
- `apps/api/src/fleet/common/capabilities-thread.spec.ts` — adds the threadNativeCatalog parse cases next to the threadBackends cases.
- `apps/api/src/fleet/jobs/placement-rules.spec.ts` — adds the catalog cases to the servesThreadBackend and threadCapabilityMisfit tests; existing native cases keep their expectations.

**US-002**
- `apps/api/src/fleet/runners/dto/runner-summary.dto.ts` — adds RunnerSummaryThreadBackends, threadBackends returns nativeCatalog, and the swagger schema lists it.
- `apps/api/src/fleet/runners/dto/runner-summary.dto.spec.ts` — adds the nativeCatalog cases; existing cases keep their expectations because a report without the field yields no nativeCatalog property.
- `apps/api/test/integration/fleet/runner-views.integration.spec.ts` — adds the nativeCatalog case to the runner list route; existing threadBackends expectations keep their values.
- `openapi.json` — regenerated for the nativeCatalog property of the runner summary threadBackends.
- `apps/cli/src/generated/types.gen.ts` — regenerated from openapi.json by bun run generate; never hand-edited.

**US-003**
- `apps/runner/src/thread/native-models.ts` — NativeModelConfig gains overrides and catalogOverrides, NativeModelSet gains the optional configured and catalogOverrides, nativeModelsForProviders takes the catalog, tierProvidersFor unites vault providers with available ones, readNativeModels passes a null catalog.
- `apps/runner/src/thread/thread-host.ts` — calls nativeModelsForProviders with a null catalog and fills overrides and catalogOverrides in its report-tiers NativeModelConfig literal; US-005 adds the catalog loader.
- `apps/runner/src/capabilities/nax-probe.ts` — calls nativeModelsForProviders with a null catalog and reports configured as threadBackends.native; US-004 adds the catalog.
- `apps/runner/test/unit/thread-foundation.spec.ts` — the readNativeModels empty-set expectations (US-001 AC-8 and AC-9 there) become { models: [], defaultModel: null, configured: [], catalogOverrides: [] }.

**US-004**
- `apps/runner/src/capabilities/nax-probe.ts` — loads the catalog through a loadCatalog dependency, reports threadNativeCatalog, and exports boundReport, which sheds the catalog first.
- `apps/runner/src/capabilities/nax-probe.spec.ts` — the probeWith helper passes a loadCatalog stub so no test reads the real bundled catalog; tests that pin the full report gain threadNativeCatalog only where the stub lists catalog models.

**US-005**
- `apps/runner/src/thread/thread-host.ts` — threadNativeModels takes a loadCatalog dependency defaulting to loadBundledCatalog and returns the full list.
- `apps/runner/src/thread/session-factory.ts` — passes models.catalogOverrides to the native backend options when present and non-empty.
- `apps/runner/test/unit/thread-session-factory.spec.ts` — adds the catalog and catalogOverrides cases; existing stubs that build { models, defaultModel } stay valid because the new fields are optional.
- `apps/runner/test/unit/daemon-thread-wiring.spec.ts` — its threadNativeModels calls receive a loadCatalog stub instead of the real bundled catalog; their models and defaultModel expectations keep their values.
- `apps/runner/test/unit/thread-provider-credentials.spec.ts` — its threadNativeModels calls (the vault F2 cases) pass a rejecting loadCatalog stub so their models lists keep their values instead of gaining real catalog models.

**US-006**
- `apps/web/lib/thread-types.ts` — RunnerThreadBackends gains the optional nativeCatalog.
- `apps/web/lib/thread-create.ts` — eligibleAgents reads nativeCatalog and sets configured on the native choice.
- `apps/web/components/fleet/threads/BackendPicker.vue` — groups native models under the Configured heading and one heading per provider.
- `apps/web/i18n/locales/en.json` — adds fleet.threads.picker.configured.
- `apps/web/i18n/locales/zh.json` — adds fleet.threads.picker.configured.
- `apps/web/tests/lib/thread-create-agents.spec.ts` — native choice expectations gain the configured field.
- `apps/web/tests/components/thread-backend-picker.spec.ts` — native model list assertions move to the grouped markup.

### Seams

- **US-001 thread create.** Its integration ACs enter at `POST /api/projects/:slug/threads` with `kind: 'PROJECT'` and a native backend, against a runner whose stored capabilities carry `threadNativeCatalog`, proving `assertThreadServed` and `threadServeMisfit` reach `servesThreadBackend` with the catalog.
- **US-004 probe.** Its ACs enter at `NaxCapabilityProbe.probe()` (through the spec helper `probeWith(...).run()` with a `loadCatalog` stub) and assert the reported `threadBackends.native` and `threadNativeCatalog`.
- **US-005 open.** Its ACs enter at `ThreadSessionFactory.open` with a spy `nativeBackend` and assert the options it receives; its first ACs enter at `threadNativeModels` with a `loadCatalog` stub.
- **US-006 picker.** Its ACs mount `BackendPicker.vue` with an `AgentChoice` produced by `eligibleAgents` and assert the rendered groups.

## Acceptance Criteria

### US-001

1. [unit] `parseCapabilitiesCore` given an otherwise valid report with `threadNativeCatalog: ['openai/gpt-5', 'zai/glm-5']` returns capabilities whose `threadNativeCatalog` is `['openai/gpt-5', 'zai/glm-5']`.
2. [unit] `parseCapabilitiesCore` given a valid report without `threadNativeCatalog` returns capabilities with no `threadNativeCatalog` property.
3. [unit] `parseCapabilitiesCore` given `threadNativeCatalog: 'openai/gpt-5'` (not an array) returns capabilities with no `threadNativeCatalog` property and does not throw.
4. [unit] `parseNativeCatalog` given 257 distinct valid ids returns `null`.
5. [unit] `parseNativeCatalog` given `['openai/gpt-5', 'bad id']` returns `null`.
6. [unit] `parseNativeCatalog` given `['openai/gpt-5', 'openai/gpt-5']` returns `null`.
7. [unit] `parseNativeCatalog` given `[]` returns `null`.
8. [unit] `parseCapabilitiesCore` given a malformed `threadNativeCatalog` alongside `threadBackends: { native: ['openai/gpt-5'], acp: [] }` returns `threadBackends.native` equal to `['openai/gpt-5']`.
9. [unit] `servesThreadBackend({ native: ['openai/gpt-5'], acp: [] }, { kind: 'native', model: 'zai/glm-5' }, ['openai/gpt-5', 'zai/glm-5'])` returns `true`.
10. [unit] `servesThreadBackend({ native: ['openai/gpt-5'], acp: [] }, { kind: 'native', model: 'zai/glm-5' }, undefined)` returns `false`.
11. [unit] `servesThreadBackend({ native: ['openai/gpt-5'], acp: [] }, { kind: 'native', model: 'openai/gpt-5' }, ['zai/glm-5'])` returns `true`.
12. [unit] `servesThreadBackend({ native: [], acp: [] }, { kind: 'native' }, ['zai/glm-5'])` returns `true`.
13. [unit] `threadCapabilityMisfit` for a native SESSION thread naming `zai/glm-5` and capabilities whose `threadBackends.native` is `['openai/gpt-5']` and whose `threadNativeCatalog` is `['zai/glm-5']` returns `null`.
14. [integration] `POST /api/projects/:slug/threads` with `{ kind: 'PROJECT', title, backend: { kind: 'native', model: 'zai/glm-5' } }`, when the only enabled runner's stored capabilities have `threadBackends.native` `['openai/gpt-5']` and `threadNativeCatalog` `['zai/glm-5']`, answers 201.
15. [integration] The same route with backend model `deepseek/deepseek-chat` against the same runner answers 409 with the message `No enabled runner offers deepseek/deepseek-chat (backend.model), so this thread could never run`.

Verification note: `bun run type-check` from the repo root compiles every `RunnerCapabilities` and `THREAD_LIMITS` consumer with the new members.

### US-002

1. [unit] Building the runner summary from stored capabilities whose `threadNativeCatalog` is `['openai/gpt-5', 'zai/glm-5']` gives `threadBackends.nativeCatalog` equal to `['openai/gpt-5', 'zai/glm-5']`.
2. [unit] Building the runner summary from stored capabilities without `threadNativeCatalog` gives a `threadBackends` with no `nativeCatalog` property.
3. [unit] Building the runner summary from stored capabilities whose `threadNativeCatalog` is `['openai/gpt-5', 7]` gives a `threadBackends` with no `nativeCatalog` property and the stored `native` list unchanged.
4. [unit] Building the runner summary for a runner below `THREAD_MIN_PROTOCOL_VERSION` whose stored capabilities carry `threadNativeCatalog` gives `threadBackends` equal to `{ native: [], acp: [] }`.
5. [unit] The swagger metadata of the runner summary's `threadBackends` property lists an optional `nativeCatalog` property of type array of string.
6. [integration] `GET /api/fleet/runners` returns, for a runner whose stored capabilities carry `threadNativeCatalog` `['openai/gpt-5', 'zai/glm-5']`, a record whose `threadBackends.nativeCatalog` is `['openai/gpt-5', 'zai/glm-5']`.

Verification note: `bun run generate` regenerates `openapi.json` and `apps/cli/src/generated/types.gen.ts` with `nativeCatalog` under the runner summary `threadBackends`.

### US-003

1. [unit] `readNativeModelConfig` on a config whose `agent.native.catalogOverrides` is `[{ provider: 'strata', models: [{ id: 'swift-1.5', supportsTools: true }, { id: 'embed-1', supportsTools: false }] }]` returns `overrides` equal to `['strata/swift-1.5']`.
2. [unit] `readNativeModelConfig` on a config whose `agent.native.catalogOverrides` is a string returns `overrides` `[]` and `catalogOverrides` `[]`.
3. [unit] `readNativeModelConfig` leaves out an override model whose `<provider>/<id>` fails `THREAD_MODEL_ID_RE` (an id containing a space).
4. [unit] `nativeModelsForProviders` with tiers `fast: openai-codex/a`, `balanced: opencode-go/b`, overrides `['strata/x']`, eligible `{openai-codex, opencode-go}` and a catalog listing tool-capable `a` and `c` under `openai-codex` returns `models` equal to `['openai-codex/a', 'opencode-go/b', 'strata/x', 'openai-codex/c']`.
5. [unit] For the same input, `nativeModelsForProviders` returns `configured` equal to `['openai-codex/a', 'opencode-go/b', 'strata/x']`.
6. [unit] `nativeModelsForProviders` omits a catalog model whose `supportsTools` is `false`.
7. [unit] `nativeModelsForProviders` omits a catalog model whose `protocol` is not in `DEFAULT_PROTOCOL_NAMES`.
8. [unit] `nativeModelsForProviders` omits a catalog model whose `<provider>/<id>` fails `THREAD_MODEL_ID_RE`.
9. [unit] `nativeModelsForProviders` with `openrouter` eligible, an override `openrouter/deepseek/v4` and a catalog listing tool-capable `openrouter` models returns `openrouter/deepseek/v4` as the only `openrouter/` entry in `models`.
10. [unit] `nativeModelsForProviders` omits the catalog models of a provider that is not in `eligible`.
11. [unit] `tierProvidersFor` with the vault enabled, available `{anthropic}`, a tier on `openai-codex` and an override on `strata` returns `{anthropic, openai-codex, strata}`.
12. [unit] `nativeModelsForProviders` with a null catalog returns `models` equal to `configured`.
13. [unit] `nativeModelsForProviders` with 300 eligible catalog models returns 256 `models`, the configured ones first.
14. [unit] `nativeModelsForProviders` returns `defaultModel` equal to the `balanced` tier's model when it is in `models`, and `models[0]` when the config has no `balanced` tier.
15. [unit] `nativeModelsForProviders` returns `catalogOverrides` equal to the config's raw `catalogOverrides` array.

Verification note: `bun run type-check` in `apps/runner` compiles every `NativeModelSet`, `NativeModelConfig` and `nativeModelsForProviders` caller with the new shape.

### US-004

1. [unit] The probe's report, built through `probeWith` with a `loadCatalog` stub whose catalog lists tool-capable `openai-codex/c` and a config tier on `openai-codex`, has `threadBackends.native` equal to the configured list.
2. [unit] The same report has `threadNativeCatalog` ending with `openai-codex/c`.
3. [unit] The probe's report, built with a `loadCatalog` stub whose catalog adds no model beyond the configured list, has no `threadNativeCatalog` property.
4. [unit] The probe's report, built with a `loadCatalog` stub that rejects with `offline`, has no `threadNativeCatalog` and keeps `threadBackends.native`.
5. [unit] The same probe run's warnings include `native model catalog unavailable: offline`.
6. [unit] `boundReport` given a report over `MAX_REPORT_BYTES` that fits once part of `threadNativeCatalog` is removed returns every profile and credential unchanged and a shorter `threadNativeCatalog`.
7. [unit] The same `boundReport` call returns a warning starting `reported ` and containing `native catalog models`.
8. [unit] `boundReport` given a report still over `MAX_REPORT_BYTES` after every `threadNativeCatalog` entry is removed returns capabilities with no `threadNativeCatalog` property and sheds profiles as before.

Verification note: `bun run type-check` in `apps/runner` compiles the daemon's probe construction with the default `loadCatalog`.

### US-005

1. [unit] `threadNativeModels(naxHome, latest, loadCatalog)` with a report whose credentials make `openai-codex` available, a config tier on `openai-codex` and a `loadCatalog` stub listing tool-capable `openai-codex/c` resolves to a set whose `models` includes `openai-codex/c`.
2. [unit] `threadNativeModels` with a `loadCatalog` stub that rejects resolves to a set whose `models` equals its `configured` list.
3. [unit] `threadNativeModels` with `latest()` returning null resolves to exactly `{ models: [], defaultModel: null }`, with no `configured` or `catalogOverrides` property.
4. [unit] `ThreadSessionFactory.open` for a native thread naming `openai-codex/c`, with `nativeModels` resolving to a set whose `models` includes `openai-codex/c` and whose `configured` does not, calls `nativeBackend` with options whose `model` is `openai-codex/c`.
5. [unit] `ThreadSessionFactory.open` for a native thread naming a model absent from `nativeModels().models` resolves to `{ ok: false, reason: 'model_unknown' }` without calling `nativeBackend`.
6. [unit] `ThreadSessionFactory.open` with `nativeModels` resolving to a set whose `catalogOverrides` is `[{ provider: 'strata', models: [] }]` calls `nativeBackend` with options whose `catalogOverrides` equals `[{ provider: 'strata', models: [] }]`.
7. [unit] `ThreadSessionFactory.open` with `nativeModels` resolving to a set whose `catalogOverrides` is `[]` calls `nativeBackend` with options that have no `catalogOverrides` property.
8. [unit] `ThreadSessionFactory.open` with `nativeModels` resolving to `{ models: ['opencode-go/b'], defaultModel: 'opencode-go/b' }` (no `configured`, no `catalogOverrides`) for a native thread with no model calls `nativeBackend` with options whose `model` is `opencode-go/b` and no `catalogOverrides` property.

Verification note: `bun run type-check` in `apps/runner` compiles the daemon's `threadNativeModels` call with the default `loadCatalog`.

### US-006

1. [unit] `eligibleAgents` for one online, enabled runner whose `threadBackends` is `{ native: ['openai/a'], nativeCatalog: ['openai/a', 'zai/b'], acp: [] }` returns a native choice whose `models` is `['openai/a', 'zai/b']`.
2. [unit] `eligibleAgents` for one runner whose `threadBackends` has `native` `['openai/a']` and no `nativeCatalog` returns a native choice whose `models` is `['openai/a']`.
3. [unit] `eligibleAgents` for two eligible runners, one with `nativeCatalog` `['zai/b']` and one with `native` `['openai/a']` and no catalog, returns a native choice whose `models` is `['openai/a', 'zai/b']`.
4. [unit] `eligibleAgents` for one runner with `native` `['openai/a']` and `nativeCatalog` `['openai/a', 'zai/b']` returns a native choice whose `configured` is `['openai/a']`.
5. [unit] `eligibleAgents` ignores the `nativeCatalog` of an offline runner.
6. [unit] `BackendPicker` for a native choice with `models` `['anthropic/c', 'openai/a', 'zai/b']` and `configured` `['openai/a']` renders the Auto entry first, then a group headed by the `fleet.threads.picker.configured` text holding `openai/a`.
7. [unit] For the same choice, `BackendPicker` renders after the Configured group one group headed `anthropic` holding `anthropic/c` and then one group headed `zai` holding `zai/b`.
8. [unit] For the same choice, `BackendPicker` renders `openai/a` once, in the Configured group, and renders no `openai` provider group.
9. [unit] `BackendPicker` with the search text `zai` renders only the `zai` group with `zai/b` and renders no Configured group.
10. [unit] `BackendPicker` for a native choice with `models` `['openai/a', 'zai/b']` and no `configured` renders no Configured group and one group each for `openai` and `zai`.
11. [unit] Clicking `zai/b` in the `zai` group and applying the picker emits `update:model` with `zai/b`.
12. [unit] `BackendPicker` for an ACP agent choice with models `['opus', 'sonnet']` renders them as one list with no group headings.
13. [unit] `offeredModels` (`apps/web/tests/helpers/thread-picker.ts`) on the picker for the US-006 AC6 choice returns `['', 'openai/a', 'anthropic/c', 'zai/b']`.
14. [unit] `BackendPicker` for a native choice with `models` `['m1', 'm2']` and no `configured` renders one group headed `m1` holding `m1` and one group headed `m2` holding `m2`, and `offeredModels` returns `['', 'm1', 'm2']`.

Verification note: `bun run type-check` and `bun run lint` in `apps/web` pass, and `fleet.threads.picker.configured` exists in both `en.json` and `zh.json`.
