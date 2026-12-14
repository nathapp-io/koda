# Native threads: the full model catalog, as in nax chat

Date: 2026-12-14. Status: APPROVED by user 2026-12-14.

## Problem

A native thread offers only the models configured as tiers in the runner's nax config (`models.native`, usually
`fast`, `balanced`, `powerful`), so the picker shows three models. nax chat offers three sources:

1. the tier models,
2. `agent.native.catalogOverrides` entries whose models support tools,
3. every tool-capable model in the bundled catalog whose protocol the native client registers, for each provider
   the machine can use (nax `chatModelChoices` + `listCatalogModels`).

koda reads only source 1 (`apps/runner/src/thread/native-models.ts`).

## Ruling (user, 2026-12-14)

Match nax chat, but leave OpenRouter's catalog out: OpenRouter models are offered only when they come from a tier or
from `catalogOverrides`.

Measured on wk-mac (8 signed-in providers): the catalog has 528 models, 415 of them OpenRouter. Without OpenRouter the
catalog adds about 113 models.

## Design

### Runner: build the list

`native-models.ts` builds the list in nax chat's order, de-duplicated, first occurrence wins:

1. tier models (unchanged: any key under `models.native`, the `[effort]` suffix stripped),
2. `catalogOverrides` models with `supportsTools`, for any provider (OpenRouter included),
3. catalog models from `@nathapp/nax-ai` (`defaultProviders` + `normaliseCatalog`, filtered on `supportsTools` and
   `DEFAULT_PROTOCOL_NAMES`), for each eligible provider except `openrouter`, in provider order, then catalog order.

`@nathapp/nax-ai` is already a runner dependency and these three names are on its public entry, so no nax change or
release is needed. A catalog that fails to load leaves sources 1 and 2 (as nax chat does), with one warning.

Eligible providers are the same as today: providers this machine holds a credential for or, with the provider vault
enabled, also every provider a tier or an override names. (The runner cannot list which keys the vault holds.)

`defaultModel` stays the `balanced` tier, else the first model.

### Wire: compatible with an older API

The API rejects a whole capability report when `threadBackends.native` has more than 32 entries
(`THREAD_LIMITS.maxNativeModels`), and `threadBackends` keys are strict. Unknown top-level keys, however, are ignored.
So:

- `threadBackends.native` keeps its meaning and its cap of 32: tiers and overrides first, then catalog models up to
  32. An older API sees a valid report, and threads placed by it still work.
- A new top-level key `threadNativeCatalog: { models: string[] }` carries the full list (cap 256 models, ids matching
  `THREAD_MODEL_ID_RE`). An older API ignores it. A new API validates it (a malformed value is dropped, never the
  report, as for `acpOffers`) and uses it in place of `native` when present.
- The capability report stays under `MAX_CAPABILITIES_BYTES` (64 KB): about 120 ids is roughly 4 KB.

No `FLEET_PROTOCOL_VERSION` bump: the change is additive.

### API: placement

`servesThreadBackend` accepts a model when it is in `threadNativeCatalog.models` (if present) or in `native`.
The runner summary DTO exposes the merged list to the web.

### Runner: session open

`ThreadSessionFactory.open` already refuses a model outside `nativeModels()` with `model_unknown`. `threadNativeModels`
returns the same full list the probe reported, so a catalog model opens like a tier model. Credential resolution per
provider (machine store or vault) is unchanged.

### Web: picker

The picker already has a search box and a scrolling list. Changes:

- group native models by provider (`openai-codex`, `opencode-go`, ...), tier models pinned in a first "Configured"
  group, overrides next;
- the search matches the full id;
- the default entry (`balanced`) stays first.

## Out of scope

- Per-model effort levels (nax chat's `lookupThinkingLevels`): the existing effort control stays as is.
- OpenRouter catalog browsing; a per-project allowlist of models; pricing in the picker.
- ACP agent models (unchanged; they have their own offers).

## Open questions for the spec

None blocking. Delivery: one nax spec (fleet-protocol, runner, api, web), as for the web tools, images and MCP features.

## Refinements made while writing the nax spec (2026-12-14)

- `threadBackends.native` carries only the configured list (tier models, then override models, at most 32); catalog
  models go only in `threadNativeCatalog`. The web uses `native` to mark the "Configured" group.
- `threadNativeCatalog` is a plain `string[]` on the wire (not an object).
- `boundReport` sheds `threadNativeCatalog` entries first when a report is over the 64 KB cap, before credentials
  and profiles, which decide nax job placement. (Prod's report is about 12 KB; its "first 64 of 79 profiles" warning is
  the probe's profile COUNT limit, not the byte cap.)
- The runner does not pass `catalogOverrides` to the native session today; it now does, so an override model
  (a custom provider such as `strata`) opens.
- Override models are listed whatever their provider's credential state, as in nax chat.
- The catalog comes from the runner's existing `loadBundledCatalog` (cached per process, retried after a failure).
- Spec: `.nax/features/thread-native-catalog/spec.md` (6 stories: api x2, runner x3, web).
