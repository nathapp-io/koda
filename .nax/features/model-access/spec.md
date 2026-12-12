# SPEC: Model access (one admin page for runner logins and stored keys, project Keys & tokens, wizard model check)

Closes: #608

## Summary

The admin Credential board and Admin → Provider keys merge into one **Model access** page at
`/admin/fleet/model-access` with three tabs: **Access** (the providers × runners grid, each cell naming its source —
runner login, koda key or none — and its state, expired in red), **Stored keys** (the GLOBAL keys koda holds, with a
vault-off warning when no enabled, online runner has the vault on) and **Profiles** (unchanged). The two old paths redirect
there and the sidebar has one entry.

The project settings tab "Provider keys" becomes **Keys & tokens** with two sections: **Model keys** (provider picked
from a list of known providers, or "Other", with real labels and a vault-off warning) and **Tool tokens** (MCP server
and web-search tokens). The MCP card's missing-token note links to it.

A new project route `GET /projects/:slug/fleet/model-providers` answers the known model providers, whether a runner
login or a koda key covers each, how many usable runners have the vault on, and whether a model is available at all.
The project setup wizard's Ready check and the board's setup checklist gain a **Model access** item from it.

## Motivation

Round 4 UI/UX audit, R4-6 and the rest of R4-19 (#608). A job's model login comes from one of two sources and the UI
explains neither:

- **Runner logins** (the default): nax auth and keys on the runner machine. Subscription OAuth logins can only live
  there.
- **Keys stored in koda** (`ProviderCredential`, resolved REPO > PROJECT > GLOBAL). A runner uses one only when it has
  the vault on (`koda-runner vault enable`, reported as the `providerVault` capability), and only for a provider it has
  no working login for (`JobCheck.credentials` in `apps/runner/src/capabilities/job-check.ts` asks the vault only for
  unmet providers).

Today keys live in three places with no shared explanation: Admin → Provider keys says "No provider keys stored"
while every runner reports working runner-local keys; when every runner has the vault off a stored key is never used
and nothing says so; the project tab asks for a free-text "Provider ID", uses placeholders as labels and mixes model
keys with MCP and search tokens; the board shows an expired login in the same amber as an expiring one. The project
setup wizard (#617) left its model check waiting on this feature.

## Design

### Owner decisions (2026-12-11, 2026-12-12)

1. One **Model access** page replaces Credential board and Admin → Provider keys: a providers × runners grid with
   source and state per cell (expired in red), a **Stored keys** tab for GLOBAL keys, and the existing Profiles tab.
2. A vault-off warning beside stored keys: "No runner uses koda keys yet. Run `koda-runner vault enable` on a runner."
   It shows on the admin Stored keys tab **and** on the project Model keys section.
3. The project tab is renamed **Keys & tokens**: Model keys (optional; provider chosen from a list of known
   providers) and Tool tokens (MCP and web-search tokens, linked from the MCP card).
4. The known-provider list comes from a **new project-readable API route**: the providers runners report (credentials
   and profile needs) plus the providers with an active stored key for the project, with an **Other** choice that
   keeps free text.
5. The wizard Ready check and the checklist card gain "a model is available": an online, enabled runner with a working
   login for a provider, or a koda key for a provider and at least one online, enabled runner with the vault on.
6. The old paths `/admin/fleet/credentials` and `/admin/fleet/provider-keys` redirect to the new page
   (provider-keys opens the Stored keys tab); the sidebar and the command palette have one entry.
7. Runner logins stay the default source; stored keys are for teams or several runners.

The project tab's vault count comes from the new route (`vaultRunners`), so `RunnerSummaryDto` (whose doc comment
excludes credential detail) gains no field. The route answers provider ids and booleans only (no credential kind,
expiry or runner names); a provider id is the same kind of fleet-wide fact the runner list's profile names already
give a project member.

### Terms

- **Usable runner**: a runner that is `enabled`, online (`isRunnerOnline(lastSeenAt, now, runnerOfflineSec)`) and whose
  stored capabilities parse (`readCapabilities(raw) !== null`).
- **Tool provider**: a provider id that starts with `mcp-`, or is one of `THREAD_WEB_SEARCH_BACKENDS`
  (`'tavily' | 'brave' | 'exa' | 'searxng'`, `apps/api/src/fleet/common/thread-jobs.ts`). Every other provider id is a
  **model provider**.
- **Vault on**: the runner's capabilities carry `providerVault: true`.

### API: model providers (`apps/api/src/fleet/dashboard/model-providers.ts`)

```typescript
import type { BoardRunner } from './credential-board';

export interface ModelProviderRow { providerId: string; runnerLogin: boolean; kodaKey: boolean }
export interface ModelProviders { providers: ModelProviderRow[]; vaultRunners: number; modelAvailable: boolean }

export function isToolProvider(providerId: string): boolean;
export function buildModelProviders(runners: readonly BoardRunner[], kodaProviders: ReadonlySet<string>): ModelProviders;
```

`BoardRunner` is the existing input type of `buildCredentialBoard` (`{ id, name, enabled, online, lastSeenAt,
capabilities: RunnerCapabilities | null }`). `buildModelProviders` computes, in this order:

1. **Known providers**: the union of (a) every `credentials[].providerId` and every `profiles[*].providers` entry of
   every runner whose `capabilities` is not null, whatever its `enabled` or `online`, and (b) every id in
   `kodaProviders`; tool providers are dropped; the rest are sorted by code unit (the board's `byCodeUnit`) with no
   duplicates.
2. **Usable runners**: runners with `enabled === true`, `online === true` and `capabilities !== null`.
3. Per known provider: `runnerLogin` is true when some usable runner has a credential with that `providerId` and
   `available === true`, whatever `stored.expired` says (placement does the same: nax refreshes an expired access
   token itself, `placement-rules.ts` "available deliberately ignores access-token expiry"); `kodaKey` is `kodaProviders.has(providerId)`.
4. `vaultRunners`: the number of usable runners whose `capabilities.providerVault === true`.
5. `modelAvailable`: true when some provider has `runnerLogin`, or has `kodaKey` while `vaultRunners > 0`.

`ModelProvidersService.forProject(projectId: string, now: Date): Promise<ModelProviders>`
(`apps/api/src/fleet/dashboard/model-providers.service.ts`) reads `IDashboardRepository.findRunners()` and
`ProviderCredentialsService.availableProviders([{ projectId, repoId: null }])` concurrently, takes the set at
`providerScopeLookupKey({ projectId, repoId: null })` as `kodaProviders` (the active GLOBAL and PROJECT keys of the
project; empty when the vault is off), maps each runner row as `CredentialBoardService.board` does (online is
`lastSeenAt !== null && isRunnerOnline(lastSeenAt, now, FLEET_CFG.runnerOfflineSec)`, capabilities from
`readCapabilities`) and answers
`buildModelProviders(runners, kodaProviders)`.

`ProjectModelProvidersController` (`apps/api/src/fleet/dashboard/project-model-providers.controller.ts`):

- Class decorators as `ProjectFleetDashboardController`: `@ApiTags('fleet')`, `@ApiBearerAuth()`,
  `@ApiParam({ name: 'slug', required: true, schema: { type: 'string' } })`, `@ApiExtraModels(ModelProviderRowDto)`.
- `GET /projects/:slug/fleet/model-providers`, `@UseGuards(ProjectMembershipGuard, RequiresGuard)`,
  `@Requires('project.credential.read')`.
- `@ApiOperation({ summary: 'Known model providers, how each is covered, and whether a model is available (project.credential.read)' })`,
  `@ApiResponse({ status: 200, type: ModelProvidersDto })`, `@ApiResponse({ status: 403, description: 'project.credential.read is missing in this project' })`.
- Answers `JsonResponse.Ok(await service.forProject(ctx.project.id, new Date()))` with `@CurrentProject() ctx`.
- `ModelProvidersDto` and `ModelProviderRowDto` (`apps/api/src/fleet/dashboard/dto/model-providers.dto.ts`) carry
  `@ApiProperty` on every field.

Both are registered in `DashboardModule` (which already imports `ProviderCredentialsModule` and
`ProjectAccessModule`). `openapi.json` and the CLI client are regenerated with `bun run generate` from the repo root.

### Web: grid source and state (`lib/fleet-credential-board.ts`, `CredentialGrid.vue`)

```typescript
export type CellSource = 'runner' | 'koda' | 'none'
export function cellSource(cell: BoardCell | undefined, runner: Pick<BoardRunner, 'providerVault' | 'online' | 'enabled'>, kodaKey: KodaKey | undefined): CellSource
export function vaultInUse(board: Pick<CredentialBoard, 'runners'>): boolean
```

- `cellSource`: `'runner'` when `cell` exists and its state is `ok`, `expiring` or `expired` (the runner keeps using
  an available login; an expired one stays red with its renew hint); otherwise `'koda'` when the runner
  is `online`, `enabled` and `providerVault`, and `kodaKey` is defined; otherwise `'none'`.
- `vaultInUse`: true when some board runner has `enabled`, `online`, `readable` and `providerVault` all true (the same
  "usable runner with the vault on" the API counts in `vaultRunners`).
- `cellTone('expired')` becomes `'bad'` (destructive badge, red). `expiring` stays `'warn'`.
- `CredentialGrid.vue` renders, under each readable runner cell's badge, a `<p data-testid="fleet-credentials-source">`
  with `fleet.credentials.source.runner` ("Runner login") for `'runner'` and `fleet.credentials.source.koda` ("koda
  key") for `'koda'`; nothing for `'none'`. A `'koda'` cell's badge reads `fleet.credentials.state.ok` ("OK") with the
  `secondary` variant instead of its runner state, and shows no renew hint (koda serves the key, nothing on the runner
  needs renewing). The stale (offline) prefix and every existing `data-*` attribute are unchanged; `data-source`
  carries the `CellSource` on every readable runner cell. A runner with no entry in `row.cells` (no cell) whose source is
  `'koda'` renders the koda badge and source line too; with source `'none'` it keeps today's dash.

### Web: Model access page (`pages/admin/fleet/model-access.vue`)

- `PageHeader` title `fleet.modelAccess.title`, subtitle `fleet.modelAccess.subtitle`, a Refresh button
  (`data-testid="fleet-credentials-refresh"`, reloads the board).
- Loads the board with `useFleetCredentialBoard()` on mount. A 403 shows `fleet.common.adminOnly`
  (`data-testid="fleet-credentials-forbidden"`) and no tabs.
- Tabs, in order, values `access`, `keys`, `profiles`; triggers `data-testid` `fleet-credentials-tab-grid`,
  `model-access-tab-keys`, `fleet-credentials-tab-profiles`; labels `fleet.modelAccess.tabs.access` ("Access"),
  `fleet.modelAccess.tabs.keys` ("Stored keys"), `fleet.credentials.tabs.profiles`.
- `Tabs` is bound with `:model-value` and `@update:model-value` (the page spec drives the `Tabs` stub's
  `onUpdate:modelValue`, as `settings-tabs-url.spec.ts` does). The open tab is the `?tab=` query value through `modelAccessTab(query)` (`lib/model-access-tabs.ts`, mirroring
  `settingsTab`): `'access' | 'keys' | 'profiles'`, a missing or unknown value opens `access`. Changing tab
  `router.replace`s the query (`tab` omitted for `access`).
- Access: `ErrorState` (retry reloads) when the first load failed, `LoadingState` until data, `EmptyState`
  `fleet.credentials.empty` when `hasBoardContent` is false, else `FleetCredentialsCredentialGrid`.
- Stored keys: when the board has loaded and `vaultInUse(board)` is false, a warning
  (`role="status"`, `data-testid="model-access-vault-off"`) with `fleet.modelAccess.vaultOff`; then
  `FleetCredentialsStoredKeys`.
- Profiles: `FleetCredentialsProfileInventory` when the board has content.

`components/fleet/credentials/StoredKeys.vue` is the body of today's `pages/admin/fleet/provider-keys.vue` copied
(permission gates, add form, table, rotate / enable / disable / delete, approval-pending notice, pager, 403 note),
without its `PageHeader` and the link to the board. Its Refresh button (`provider-keys-refresh`) moves into a
`flex justify-end` row above the form; every `data-testid` stays. The provider-keys page keeps its own copy until it
becomes a redirect.

### Web: redirects and navigation

- `lib/model-access-tabs.ts` exports `MODEL_ACCESS_PATH = '/admin/fleet/model-access'`.
- `pages/admin/fleet/credentials.vue` becomes a redirect: top-level `<script setup>` runs
  `await navigateTo({ path: MODEL_ACCESS_PATH }, { replace: true })` (awaited, so the server answers the redirect), and
  the template is an empty `<div />`.
- `pages/admin/fleet/provider-keys.vue` becomes a redirect the same way:
  `await navigateTo({ path: MODEL_ACCESS_PATH, query: { tab: 'keys' } }, { replace: true })`.
- The links to `/admin/fleet/credentials` in `components/fleet/dashboard/Overview.vue`
  (`fleet-dashboard-credentials-link`) and `pages/admin/fleet/runners.vue` (`fleet-runners-credentials-link`) point to
  `/admin/fleet/model-access`; their labels `fleet.dashboard.runners.board` and `fleet.runners.actions.credentials`
  read "Model access" / "模型访问".
- `layouts/default.vue`: the two admin links (`nav.fleetCredentials`, `nav.fleetProviderKeys`) become one
  `NuxtLink` to `/admin/fleet/model-access` labelled `nav.fleetModelAccess`, still gated on `canReadFleetCredentials`;
  the breadcrumb title map gains `'fleet/model-access': 'nav.fleetModelAccess'` and drops the two old entries.
- `components/CommandPalette.vue`: the `fleet-credentials` and `fleet-provider-keys` entries become one entry
  `{ id: 'fleet-model-access', label: t('nav.fleetModelAccess'), icon: KeyRound, run: go('/admin/fleet/model-access') }`.

### Web: project Keys & tokens (`components/SettingsProviderKeysCard.vue`)

- The tab value stays `provider-keys` (links and `SETTINGS_TABS` unchanged); `projects.settings.tabs.providerKeys`
  reads "Keys & tokens" / "密钥与令牌".
- `lib/provider-credentials.ts` gains `TOOL_SEARCH_PROVIDERS = ['tavily', 'brave', 'exa', 'searxng'] as const` and
  `isToolProvider(providerId: string): boolean` (`mcp-` prefix or one of `TOOL_SEARCH_PROVIDERS`), mirroring the API.
- `lib/model-providers.ts` declares `ModelProviderRow`, `ModelProviders` (the API answer) and
  `modelProvidersPath(slug)` = `/projects/${slug}/fleet/model-providers` (through `apiPath`).
- `composables/useModelProviders.ts`: `useModelProviders(slug: () => string): { data: Ref<ModelProviders | null>;
  failed: Ref<boolean>; load(): Promise<void> }`; `load` reads the route; a rejection sets `failed` and leaves `data`
  null (not toasted: the list is a convenience and Other still works). The card imports it explicitly from
  `~/composables/useModelProviders` (as it imports `useProviderCredentials`; the test harness injects only listed
  auto-imports) and calls it inside its own `load`, which
  runs only once `project.credential.read` is held (the existing `watch(canRead, ...)`), so a member without the key
  never reads the route.
- The card renders two sections, each with its own heading and description:
  - **Model keys** (`data-testid="model-keys-section"`, `fleet.providerKeys.modelKeys.title` /
    `.description`): the PROJECT and REPO rows whose provider is not a tool provider, grouped as today; above them,
    when `data.vaultRunners === 0`, the warning `fleet.providerKeys.modelKeys.vaultOff` (`data-testid="model-keys-vault-off"`,
    same text as `fleet.modelAccess.vaultOff`).
    The add form (`project.credential.create`) is a vee-validate + zod form (`useForm`, `FormField` / `FormLabel` /
    `FormControl` / `FormMessage`) with a visible label on every field: scope (Project / Repository, as today), repository
    (`Select`, REPO only), provider (`Select` `data-testid="model-key-provider"` listing each `data.providers[].providerId`
    plus an **Other** item with value `__other__`), provider id (`Input` `data-testid="model-key-provider-other"`, shown
    only for Other, validated by `PROVIDER_ID_PATTERN`), name and key. A submit posts `{ providerId, name, key }` (plus
    `repoId` for REPO), where `providerId` is the selected provider, or the typed id for Other. A typed id that
    `isToolProvider` accepts is refused with `fleet.providerKeys.validation.toolProvider` and sends nothing.
  - **Tool tokens** (`data-testid="tool-tokens-section"`, `fleet.providerKeys.toolTokens.title` /
    `.description`): the rows whose provider is a tool provider, grouped like model keys. Its add form
    (`project.credential.create`, vee-validate + zod, labelled fields) picks the provider from a `Select`
    (`data-testid="tool-token-provider"`) listing `mcp-${serverId}` for each MCP server of the project whose
    `tokenHeader` is set and then `tavily`, `brave`, `exa`, from `useToolTokenProviders(slug: () => string): {
    providers: Ref<string[]>; load(): Promise<void> }` (`composables/useToolTokenProviders.ts`, reads
    `GET /projects/:slug/mcp-servers`; a rejected read leaves the three search providers; imported explicitly from
    `~/composables/useToolTokenProviders`); scope, repository,
    name and key as for model keys.
- Rotate, enable / disable and delete keep their behaviour, their native controls and their `data-testid`s in both
  sections (the existing `CredentialRows` render function is reused for each section).
- `components/SettingsMcpCard.vue`: the `tokenMissing` note gains a `NuxtLink`
  (`data-testid="mcp-token-link"`) to `/${slug}/settings?tab=provider-keys` with `projects.settings.mcp.addToken`
  ("Add the token in Keys & tokens").

### Web: setup model item (`composables/useProjectSetupStatus.ts`)

- `SetupItemKey` gains `'model'`. Item order: `repos`, `agents`, `runner`, `model`, `knowledge`.
- When `can('project.credential.read')`, `load` reads `GET /projects/:slug/fleet/model-providers`; the item is
  `{ key: 'model', done: response.modelAvailable === true }`; a rejected read leaves the item out (as for the other reads).
- `ProjectSetupChecklist.vue`: `itemHref('model')` is `/${slug}/settings?tab=provider-keys`; an undone model item
  shows `projects.setup.modelHint` ("A runner needs a working model login, or a koda key and the vault enabled.").
- `projects.setup.items.model`: "Model access" / "模型访问". The wizard's Ready step renders it like the other items.

### Web i18n (en / zh)

| Key | en | zh |
|:--|:--|:--|
| `nav.fleetModelAccess` | Model access | 模型访问 |
| `fleet.modelAccess.title` | Model access | 模型访问 |
| `fleet.modelAccess.subtitle` | Jobs use a runner's own logins first. Keys stored in koda fill in on runners with the vault enabled. | 任务优先使用运行器自身的登录。存储在 koda 中的密钥会在已启用密钥库的运行器上补充使用。 |
| `fleet.modelAccess.tabs.access` | Access | 访问 |
| `fleet.modelAccess.tabs.keys` | Stored keys | 已存储密钥 |
| `fleet.modelAccess.vaultOff` | No runner uses koda keys yet. Run `koda-runner vault enable` on a runner. | 目前没有运行器使用 koda 密钥。请在运行器上执行 `koda-runner vault enable`。 |
| `fleet.credentials.source.runner` | Runner login | 运行器登录 |
| `fleet.credentials.source.koda` | koda key | koda 密钥 |
| `projects.settings.tabs.providerKeys` | Keys & tokens | 密钥与令牌 |
| `fleet.providerKeys.modelKeys.title` | Model keys | 模型密钥 |
| `fleet.providerKeys.modelKeys.description` | Optional. A key here is used only on runners with the vault enabled, and only for a provider the runner has no working login for. | 可选。此处的密钥仅在已启用密钥库的运行器上、且仅在运行器没有该提供商可用登录时使用。 |
| `fleet.providerKeys.modelKeys.vaultOff` | No runner uses koda keys yet. Run `koda-runner vault enable` on a runner. | 目前没有运行器使用 koda 密钥。请在运行器上执行 `koda-runner vault enable`。 |
| `fleet.providerKeys.modelKeys.provider` | Provider | 提供商 |
| `fleet.providerKeys.modelKeys.other` | Other | 其他 |
| `fleet.providerKeys.modelKeys.otherId` | Provider ID | 提供商 ID |
| `fleet.providerKeys.toolTokens.title` | Tool tokens | 工具令牌 |
| `fleet.providerKeys.toolTokens.description` | Tokens for MCP servers and web search. koda hands them to threads itself; the runner vault is not needed. | MCP 服务器和网页搜索的令牌。由 koda 直接提供给线程，无需运行器密钥库。 |
| `fleet.providerKeys.toolTokens.provider` | Tool | 工具 |
| `fleet.providerKeys.validation.toolProvider` | This is a tool token; add it under Tool tokens | 这是工具令牌，请在“工具令牌”中添加 |
| `projects.settings.mcp.addToken` | Add the token in Keys & tokens | 在“密钥与令牌”中添加令牌 |
| `projects.setup.items.model` | Model access | 模型访问 |
| `projects.setup.modelHint` | A runner needs a working model login, or a koda key and the vault enabled. | 运行器需要可用的模型登录，或 koda 密钥并启用密钥库。 |

### Integration

Read-only (verified 2026-12-12):

- `apps/api/src/fleet/dashboard/credential-board.ts` — `BoardRunner`, `buildCredentialBoard`, `byCodeUnit` (file-local;
  the new file declares its own).
- `apps/api/src/fleet/dashboard/credential-board.service.ts` — `CredentialBoardService.board(now)`: the runner mapping
  `ModelProvidersService` mirrors.
- `apps/api/src/fleet/dashboard/dashboard-view.ts` — `readCapabilities(raw: unknown): RunnerCapabilities | null`.
- `apps/api/src/fleet/dashboard/domain/dashboard.domain.ts` — `DASHBOARD_REPOSITORY`, `IDashboardRepository.findRunners(): Promise<RawRunnerRow[]>`.
- `apps/api/src/fleet/common/runner-online.ts` — `isRunnerOnline(lastSeenAt: Date, now: Date, offlineSec: number): boolean`.
- `apps/api/src/fleet/common/thread-jobs.ts` — `THREAD_WEB_SEARCH_BACKENDS`.
- `apps/api/src/fleet/provider-credentials/provider-credentials.service.ts` —
  `availableProviders(scopes: readonly ProviderLookupScope[]): Promise<ReadonlyMap<string, ReadonlySet<string>>>`
  (empty sets when the vault is off; GLOBAL and PROJECT rows for a `repoId: null` scope).
- `apps/api/src/fleet/provider-credentials/provider-credential.domain.ts` — `providerScopeLookupKey(scope)`.
- `apps/api/src/fleet/dashboard/project-fleet-dashboard.controller.ts` — the project route pattern
  (`ProjectMembershipGuard`, `RequiresGuard`, `@CurrentProject() ctx: ProjectContext`).
- `apps/web/composables/useFleetCredentialBoard.ts` — `{ data, pending, forbidden, failed, load }`.
- `apps/web/components/fleet/credentials/ProfileInventory.vue` — unchanged.
- `apps/web/lib/settings-tabs.ts` — `settingsTab(query)`, the pattern `modelAccessTab` mirrors.

Changed. The baseline only locates the code; implement the target.

- `cellTone(state)` (`lib/fleet-credential-board.ts`) — Baseline: `expired` → `'warn'`. Target: `expired` → `'bad'`.
- `CredentialGrid.vue` — Target: a source line and `data-source` per cell as Design → grid states.
- `pages/admin/fleet/credentials.vue`, `pages/admin/fleet/provider-keys.vue` — Baseline: the board and the GLOBAL
  keys pages. Target: redirects to `MODEL_ACCESS_PATH`.
- `SettingsProviderKeysCard.vue` — Baseline: one list and a free-text add form with placeholders as labels. Target:
  Model keys and Tool tokens sections as Design states; props `{ slug: string }` unchanged.
- `useProjectSetupStatus(slug, can)` — Target: also answers the `model` item.
- `DashboardModule` — Target: also declares `ProjectModelProvidersController` and `ModelProvidersService`.

### Failure Handling

| Case | Behaviour |
|:--|:--|
| A runner's stored capabilities do not parse | the runner contributes no provider and is not usable |
| The API vault is off (no encryption key) | `availableProviders` answers empty sets: every `kodaKey` is false |
| `GET /projects/:slug/fleet/model-providers` without `project.credential.read` | 403 |
| The model-providers read fails on the project card | not toasted; the provider select lists only Other; no vault-off warning |
| The model-providers read fails in setup status | the model item is left out |
| The MCP server read fails on the Tool tokens form | the provider select lists only `tavily`, `brave`, `exa` |
| The credential board answers 403 on Model access | `fleet.common.adminOnly`, no tabs |
| The board read fails on Model access | `ErrorState`, Retry reloads |

## Out of Scope

- US-010 only: counting REPO-scoped keys toward `modelAvailable`; the route reads GLOBAL and PROJECT keys only, so a project whose only key is REPO-scoped keeps the Model access item undone.
- Rewording the MCP card's existing `projects.settings.mcp.tokenMissing` text ("Vault key {provider} is missing."); only the link is added.
- US-006 only: rendering the redirect pages under `Suspense` in tests; their specs assert the `navigateTo` call only.
- Updating `.nax/mono/apps/web/context.md`, which still names `/admin/fleet/credentials`: `.nax/` is read-only to the run; a manual edit after merge.
- Choosing the provider from a list on the admin Stored keys tab: it keeps today's free-text provider id form.
- A per-runner "use koda keys" toggle or any change to how the runner resolves keys (runner login first, vault fills unmet providers).
- Showing, on the Access grid, keys scoped to a project or a repository: the grid shows GLOBAL keys only, as today.
- Renaming the `provider-keys` settings tab value, the `fleet.providerKeys.*` key namespace or the `fleet.credential.*` / `project.credential.*` permission keys.
- A `providerVault` field on `RunnerSummaryDto`: the project vault count comes from the model-providers route.
- Removing now-unused web i18n keys (`nav.fleetCredentials`, `nav.fleetProviderKeys`, `fleet.credentials.manageKeys`, `fleet.providerKeys.form.providerIdPlaceholder`): a later cleanup may drop them.
- Treating an OAuth login whose `expires` date has passed but that nax does not flag `expired` as expired: nax refreshes such a token on use, so the board keeps showing it as expiring.
- US-002 only: caching the model-providers answer; it is read on demand like the credential board.
- US-002 only: paging the runner read; `findRunners` reads every runner, as the credential board does.

## Stories

Ten stories, one capability (#608, model access): the route, the admin page, the project tab and the setup item all
read or explain the same two key sources.

### US-001: Model providers builder

No dependencies. Workdir: `apps/api`.

Adds `apps/api/src/fleet/dashboard/model-providers.ts` with `ModelProviderRow`, `ModelProviders`, `isToolProvider`
and `buildModelProviders` as Design → API: model providers states (pure functions, no I/O).

### US-002: Model providers route

Depends on US-001. Workdir: `apps/api`.

Adds `ModelProvidersService.forProject`, `ProjectModelProvidersController`
(`GET /projects/:slug/fleet/model-providers`, `project.credential.read`) and `dto/model-providers.dto.ts`, registers
them in `DashboardModule`, adds the route to the openapi contract table, and regenerates `openapi.json` and the CLI
client with `bun run generate` from the repo root (the CLI's generated folder is gitignored; only `openapi.json` is tracked).

**Verification note:** `openapi.json` is regenerated, never hand-edited; `bun run type-check` in `apps/api` is the
static gate.

### US-003: Grid source and expired in red

No dependencies. Workdir: `apps/web`.

Adds `CellSource`, `cellSource` and `vaultInUse` to `lib/fleet-credential-board.ts`, makes `cellTone('expired')`
`'bad'`, renders the source line, `data-source`, the koda-source badge and the renew-hint rule in
`components/fleet/credentials/CredentialGrid.vue`, and adds `fleet.credentials.source.*` to both locales.

### US-004: Model access tabs helper and the Stored keys component

No dependencies. Workdir: `apps/web`.

Adds `lib/model-access-tabs.ts` (`MODEL_ACCESS_PATH`, `MODEL_ACCESS_TABS`, `modelAccessTab`) and
`components/fleet/credentials/StoredKeys.vue` (a copy of the provider-keys page body, Design → Model access page), and
registers `FleetCredentialsStoredKeys` in the test harness `mountSfc` fleet component map so pages can mount it.

### US-005: Model access page

Depends on US-003, US-004. Workdir: `apps/web`.

Adds `pages/admin/fleet/model-access.vue` with the Access / Stored keys / Profiles tabs, the `?tab=` query, the
vault-off warning, and the `fleet.modelAccess.*` keys in both locales. The old pages stay until US-006.

### US-006: Old paths redirect, one navigation entry

Depends on US-005. Workdir: `apps/web`.

Turns `pages/admin/fleet/credentials.vue` and `pages/admin/fleet/provider-keys.vue` into awaited redirects, points the
dashboard and runners links at the new page, replaces the two sidebar links, breadcrumb titles and command-palette
entries with one Model access entry, and adds `nav.fleetModelAccess` to both locales.

**Verification note:** `bun run typecheck` in `apps/web` is the static gate for the removed page code.

### US-007: Web model-provider helpers

Depends on US-002. Workdir: `apps/web`.

Adds `TOOL_SEARCH_PROVIDERS` and `isToolProvider` to `lib/provider-credentials.ts`, `lib/model-providers.ts`
(`ModelProviderRow`, `ModelProviders`, `modelProvidersPath`) and `composables/useModelProviders.ts`.

### US-008: Project Model keys section

Depends on US-007. Workdir: `apps/web`.

Rewrites `components/SettingsProviderKeysCard.vue` into the Model keys section (model rows, provider select with
Other, labelled vee-validate form, vault-off warning). Tool-provider rows render in a plain list under it until US-009
completes that section. Renames the tab label to Keys & tokens and adds the `fleet.providerKeys.modelKeys.*` and
`fleet.providerKeys.validation.toolProvider` keys.

### US-009: Project Tool tokens section and the MCP card link

Depends on US-008. Workdir: `apps/web`.

Completes the Tool tokens section of `components/SettingsProviderKeysCard.vue` (heading, description, add form with
the tool provider select fed by `GET /projects/:slug/mcp-servers`) and adds the `mcp-token-link` to
`components/SettingsMcpCard.vue`, with the `fleet.providerKeys.toolTokens.*` and `projects.settings.mcp.addToken`
keys in both locales.

### US-010: Model access in the setup checklist and the wizard Ready check

Depends on US-002. Workdir: `apps/web`.

Adds the `model` item to `composables/useProjectSetupStatus.ts`, its link and hint in
`components/ProjectSetupChecklist.vue`, and `projects.setup.items.model` / `projects.setup.modelHint` in both locales.
The wizard's Ready step (`pages/projects/new.vue`) renders the item through its existing loop.

### Context Files

**US-001**
- `apps/api/src/fleet/dashboard/credential-board.ts` — `BoardRunner` and the provider union the builder mirrors.
- `apps/api/src/fleet/common/thread-jobs.ts` — `THREAD_WEB_SEARCH_BACKENDS`.
- `apps/api/src/fleet/common/protocol.ts` — `RunnerCapabilities`, `RunnerCredential`.

**US-002**
- `apps/api/src/fleet/dashboard/credential-board.service.ts` — the runner mapping to mirror.
- `apps/api/src/fleet/dashboard/project-fleet-dashboard.controller.ts` — the project route pattern.
- `apps/api/src/fleet/provider-credentials/provider-credentials.service.ts` — `availableProviders`.
- `apps/api/test/integration/project-provider-credentials.integration.spec.ts` — the project route integration pattern.

**US-003**
- `apps/web/lib/fleet-capabilities.ts` — `ChipTone`.
- `apps/web/tests/components/fleet-credentials.spec.ts` — the grid mounting harness and board fixture.

**US-004**
- `apps/web/pages/admin/fleet/provider-keys.vue` — the body copied into `StoredKeys.vue`.
- `apps/web/lib/settings-tabs.ts` — the `?tab=` helper pattern.
- `apps/web/tests/pages/admin-fleet-provider-keys.spec.ts` — the cases the component spec reproduces.

**US-005**
- `apps/web/pages/admin/fleet/credentials.vue` — the board page the Access and Profiles tabs reproduce.
- `apps/web/pages/[project]/settings.vue` — how the open tab is read from and written to the query.
- `apps/web/tests/pages/admin-fleet-credentials.spec.ts` — the board page cases.

**US-006**
- `apps/web/lib/model-access-tabs.ts` — created by US-004, `MODEL_ACCESS_PATH` is read here.
- `apps/web/tests/layouts/default-permission-nav.spec.ts` — the harness that renders the layout with a permission set.
- `apps/web/tests/components/command-palette-audit.spec.ts` — the harness that mounts the command palette.

**US-007**
- `apps/web/lib/provider-credentials.ts` — where `isToolProvider` joins the form rules.
- `apps/web/composables/useFleetCredentialBoard.ts` — a load / failed composable pattern.

**US-008**
- `apps/web/composables/useModelProviders.ts` — created by US-007, read here.
- `apps/web/composables/useProviderCredentials.ts` — the project scope store.
- `apps/web/pages/admin/fleet/provider-keys.vue` — a vee-validate + Shadcn `FormField` / `FormLabel` form to follow.

**US-009**
- `apps/web/components/SettingsWebCard.vue` — its existing link to the tab.
- `apps/web/tests/components/settings-mcp-card.spec.ts` — the MCP card mounting harness.

**US-010**
- `apps/web/pages/projects/new.vue` — the Ready step loop over `setupItems`.
- `apps/web/tests/pages/project-wizard-people-ready.spec.ts` — how the Ready step is mounted with stubbed items.

### Creates

**US-001**
- `apps/api/src/fleet/dashboard/model-providers.ts`
- `apps/api/src/fleet/dashboard/model-providers.spec.ts`

**US-002**
- `apps/api/src/fleet/dashboard/model-providers.service.ts`
- `apps/api/src/fleet/dashboard/model-providers.service.spec.ts`
- `apps/api/src/fleet/dashboard/project-model-providers.controller.ts`
- `apps/api/src/fleet/dashboard/dto/model-providers.dto.ts`
- `apps/api/test/integration/model-providers-route.integration.spec.ts`

**US-003**
- `apps/web/tests/components/fleet-credential-grid-source.spec.ts`

**US-004**
- `apps/web/lib/model-access-tabs.ts`
- `apps/web/components/fleet/credentials/StoredKeys.vue`
- `apps/web/tests/lib/model-access-tabs.spec.ts`

**US-005**
- `apps/web/pages/admin/fleet/model-access.vue`
- `apps/web/tests/pages/admin-fleet-model-access.spec.ts`

**US-006**
- `apps/web/tests/pages/admin-fleet-model-access-redirects.spec.ts`
- `apps/web/tests/layouts/model-access-nav.spec.ts`

**US-007**
- `apps/web/lib/model-providers.ts`
- `apps/web/composables/useModelProviders.ts`
- `apps/web/tests/composables/useModelProviders.spec.ts`

**US-008**
- `apps/web/tests/components/settings-model-keys.spec.ts`

**US-009**
- `apps/web/composables/useToolTokenProviders.ts`
- `apps/web/tests/components/settings-tool-tokens.spec.ts`

**US-010**
- None.

### Modifies

**US-002**
- `apps/api/src/fleet/dashboard/dashboard.module.ts` — declares ProjectModelProvidersController and provides ModelProvidersService.
- `apps/api/src/fleet/fleet-openapi.contract.spec.ts` — the project fleet read table (P1d US-004) gains one row for the model-providers GET with key project.credential.read; every existing row keeps its assertion.
- `openapi.json` — regenerated by bun run generate for the new route and DTOs; never hand-edited.

**US-003**
- `apps/web/lib/fleet-credential-board.ts` — gains CellSource, cellSource and vaultInUse; expired maps to the bad tone.
- `apps/web/components/fleet/credentials/CredentialGrid.vue` — renders the source line, data-source, the koda-source badge, and no renew hint on a koda cell.
- `apps/web/tests/lib/fleet-credential-board.spec.ts` — its cellTone case expects expired to be warn; an expired cell is now bad (red), and expiring stays warn.
- `apps/web/i18n/locales/en.json` — gains fleet.credentials.source.runner and fleet.credentials.source.koda.
- `apps/web/i18n/locales/zh.json` — gains fleet.credentials.source.runner and fleet.credentials.source.koda.

**US-004**
- `apps/web/tests/pages/admin-fleet-provider-keys.spec.ts` — mounts pages/admin/fleet/provider-keys.vue; every one of its cases (list, add, validation, rotate, enable, disable, confirm-then-delete, approval-pending notices, pager, concurrent-write guards, gates, toasts) now mounts components/fleet/credentials/StoredKeys.vue with the same fixtures and assertions, so the page can become a redirect in US-006 with no coverage lost; US-004's ACs are written as new cases in this file.
- `apps/web/tests/helpers/mount-sfc.ts` — the FleetComponentName union and the fleet component file map gain FleetCredentialsStoredKeys mapped to credentials/StoredKeys.vue, so a page spec can mount the real component; every existing entry stays.

**US-005**
- `apps/web/tests/pages/admin-fleet-credentials.spec.ts` — mounts pages/admin/fleet/credentials.vue; its cases (board load, both tabs, Refresh, AC-12 to AC-14) now mount pages/admin/fleet/model-access.vue with the same fixtures; the header title assertion reads "Model access", the tabs case also expects the Stored keys trigger, and useRoute / useRouter are supplied; US-005's ACs are written as new cases in this file or in its new page spec.
- `apps/web/i18n/locales/en.json` — gains the fleet.modelAccess keys.
- `apps/web/i18n/locales/zh.json` — gains the fleet.modelAccess keys.

**US-006**
- `apps/web/pages/admin/fleet/credentials.vue` — becomes an awaited redirect to MODEL_ACCESS_PATH.
- `apps/web/pages/admin/fleet/provider-keys.vue` — becomes an awaited redirect to MODEL_ACCESS_PATH with tab keys.
- `apps/web/components/fleet/dashboard/Overview.vue` — the fleet-dashboard-credentials-link points to the model access path.
- `apps/web/pages/admin/fleet/runners.vue` — the fleet-runners-credentials-link points to the model access path.
- `apps/web/layouts/default.vue` — one Model access link replaces the two admin links; the breadcrumb title map gains the model access entry and drops the credentials and provider-keys entries.
- `apps/web/components/CommandPalette.vue` — one fleet-model-access entry replaces the fleet-credentials and fleet-provider-keys entries.
- `apps/web/i18n/locales/en.json` — gains nav.fleetModelAccess; fleet.dashboard.runners.board and fleet.runners.actions.credentials read "Model access".
- `apps/web/i18n/locales/zh.json` — gains nav.fleetModelAccess; fleet.dashboard.runners.board and fleet.runners.actions.credentials read "模型访问".
- `apps/web/tests/pages/admin-fleet-runners.spec.ts` — gains the case that fleet-runners-credentials-link points to the model access path; its existing cases stay.
- `apps/web/tests/pages/fleet-dashboard-pages.spec.ts` — its case pinning the dashboard credentials link to the old credentials path now expects the model access path.
- `apps/web/tests/layouts/sidebar-groups.spec.ts` — pins the two admin links and the fleetCredentials / fleetProviderKeys nav keys; the admin group now has one link to the model access path gated on canReadFleetCredentials, keyed fleetModelAccess.
- `apps/web/tests/layouts/default-breadcrumb-leaves.spec.ts` — the credentials breadcrumb row becomes the model access row titled nav.fleetModelAccess under nav.sectionAdmin.
- `apps/web/tests/e2e/fleet-credentials.e2e.spec.ts` — the page.goto to the credentials path becomes the model access path, and the toHaveURL regex after clicking fleet-dashboard-credentials-link now matches /admin/fleet/model-access; the cell and profile assertions stay.

**US-007**
- `apps/web/lib/provider-credentials.ts` — gains TOOL_SEARCH_PROVIDERS and isToolProvider.

**US-008**
- `apps/web/components/SettingsProviderKeysCard.vue` — rewritten into the Model keys section with the tool rows listed under it.
- `apps/web/i18n/locales/en.json` — projects.settings.tabs.providerKeys reads "Keys & tokens"; gains the fleet.providerKeys.modelKeys keys and fleet.providerKeys.validation.toolProvider.
- `apps/web/i18n/locales/zh.json` — projects.settings.tabs.providerKeys reads "密钥与令牌"; gains the fleet.providerKeys.modelKeys keys and fleet.providerKeys.validation.toolProvider.
- `apps/web/tests/components/SettingsProviderKeysCard.spec.ts` — its add cases (AC-2 project payload, AC-3 repo payload) type into provider-key-provider / provider-key-name / provider-key-secret and click provider-key-add; they now pick the provider in model-key-provider (or Other plus model-key-provider-other) and submit the vee-validate form, with the payloads still { providerId, name, key } plus repoId for REPO. Its default get mock also answers the model-providers path with { providers: [], vaultRunners: 1, modelAvailable: true }. Its grouping, loading, permission, rotate (native onInput) and delete cases keep their assertions.

**US-009**
- `apps/web/components/SettingsProviderKeysCard.vue` — completes the Tool tokens section and its add form.
- `apps/web/components/SettingsMcpCard.vue` — the tokenMissing note gains the mcp-token-link.
- `apps/web/i18n/locales/en.json` — gains the fleet.providerKeys.toolTokens keys and projects.settings.mcp.addToken.
- `apps/web/i18n/locales/zh.json` — gains the fleet.providerKeys.toolTokens keys and projects.settings.mcp.addToken.
- `apps/web/tests/components/SettingsProviderKeysCard.spec.ts` — its default get mock answers every path other than the repos path with a records page; the card now also reads the mcp-servers path, which answers a bare array, so the mock answers that path with [] and every existing case keeps its assertions.
- `apps/web/tests/components/settings-mcp-card.spec.ts` — a case that pins the tokenMissing note's whole text or child count now also finds the mcp-token-link; the status texts stay.

**US-010**
- `apps/web/composables/useProjectSetupStatus.ts` — gains the model item.
- `apps/web/components/ProjectSetupChecklist.vue` — itemHref for model and the model hint.
- `apps/web/i18n/locales/en.json` — gains projects.setup.items.model and projects.setup.modelHint.
- `apps/web/i18n/locales/zh.json` — gains projects.setup.items.model and projects.setup.modelHint.
- `apps/web/tests/composables/useProjectSetupStatus.spec.ts` — its item-keys constant and the all-allowed cases pin keys without model, and its responseFor falls through to the knowledge shape for unknown paths; responseFor now answers the model-providers path explicitly (modelAvailable true by default), the keys constant gains model in order, and the key-list assertions include model exactly where that read answers.
- `apps/web/tests/components/project-setup-checklist.spec.ts` — fixtures that list every item key gain model only where a case covers it; existing items keep their links and hints.
- `apps/web/tests/pages/project-wizard-people-ready.spec.ts` — gains the Ready-step case for the model item; its existing cases stay.

### Seams

- US-001 → US-002: `forProject` answers `buildModelProviders(runners, kodaProviders)` (US-002 AC-1, AC-2).
- US-002 → US-007: `useModelProviders` reads `GET /projects/:slug/fleet/model-providers` (US-007 AC-4).
- US-007 → US-008: the Model keys section renders the provider list and the vault-off warning from `useModelProviders` (US-008 AC-4, AC-6).
- US-002 → US-010: the route's `modelAvailable` is the `model` item's `done` (US-010 AC-2, AC-3).
- US-003 → US-005: `vaultInUse(board)` decides the Stored keys warning (US-005 AC-9, AC-10).
- US-004 → US-005: the Stored keys tab renders `FleetCredentialsStoredKeys` (US-005 AC-6).
- US-004 → US-006: the redirects target `MODEL_ACCESS_PATH` (US-006 AC-1, AC-2).
- US-007 → US-009: `isToolProvider` places a row in the Tool tokens section (US-009 AC-1).

## Acceptance Criteria

### US-001

1. [unit] `isToolProvider('mcp-github')` returns true.
2. [unit] `isToolProvider('searxng')` returns true.
3. [unit] `isToolProvider('anthropic')` returns false.
4. [unit] `buildModelProviders` with one runner whose capabilities report credential `anthropic` and a profile needing `openai`, and `kodaProviders` `{ 'deepseek', 'mcp-github', 'tavily' }`, answers `providers` ids exactly `['anthropic', 'deepseek', 'openai']`.
5. [unit] `buildModelProviders` with only an offline runner reporting available credential `anthropic` lists `anthropic` in `providers`.
6. [unit] `buildModelProviders` with only an offline runner reporting available credential `anthropic` answers `runnerLogin: false` for `anthropic`.
7. [unit] `buildModelProviders` with an online, enabled runner reporting `{ providerId: 'anthropic', available: true, stored: null }` answers `runnerLogin: true` for `anthropic`.
8. [unit] `buildModelProviders` with an online, enabled runner reporting `{ providerId: 'anthropic', available: false }` and no other runner answers `runnerLogin: false` for `anthropic`.
9. [unit] `buildModelProviders` with an online, enabled runner reporting `anthropic` as `available: true` with `stored: { kind: 'oauth', expired: true }` answers `runnerLogin: true` for `anthropic`.
10. [unit] `buildModelProviders` with a single runner whose `capabilities` is null answers an empty `providers` list when `kodaProviders` is empty.
11. [unit] `buildModelProviders` with one online and one offline runner, both with `providerVault: true`, answers `vaultRunners: 1`.
12. [unit] `buildModelProviders` answers `modelAvailable: true` when the only provider has `kodaKey: true` and one online, enabled runner has `providerVault: true`.
13. [unit] `buildModelProviders` answers `modelAvailable: false` when the only provider has `kodaKey: true` and no usable runner has `providerVault: true`.
14. [unit] `buildModelProviders` answers `modelAvailable: true` when one provider has `runnerLogin: true` and `vaultRunners` is 0.

### US-002

1. [unit] `ModelProvidersService.forProject('p1', now)` calls `ProviderCredentialsService.availableProviders` with exactly `[{ projectId: 'p1', repoId: null }]`.
2. [unit] `ModelProvidersService.forProject` answers `kodaKey: true` for a provider in the set `availableProviders` returns at `providerScopeLookupKey({ projectId: 'p1', repoId: null })`.
3. [unit] `ModelProvidersService.forProject` treats a runner whose `lastSeenAt` is more than `runnerOfflineSec` seconds before `now` as not usable, answering `runnerLogin: false` for its available credential.
4. [unit] `ModelProvidersService.forProject` treats a runner whose `lastSeenAt` is null as not usable, answering `runnerLogin: false` for its available credential.
5. [integration] In `model-providers-route.integration.spec.ts`, `GET /api/projects/:slug/fleet/model-providers` by a member without `project.credential.read` answers 403.
6. [integration] In `model-providers-route.integration.spec.ts`, `GET /api/projects/:slug/fleet/model-providers` by a member with `project.credential.read` answers 200 with `data.modelAvailable` a boolean.
7. [integration] In `model-providers-route.integration.spec.ts`, with a GLOBAL provider credential `deepseek` stored, the 200 answer lists `deepseek` with `kodaKey: true`.
8. [unit] `ModelProvidersService.forProject` answers `kodaKey: false` for every provider when `availableProviders` answers an empty set (the vault is off).
9. [unit] In `fleet-openapi.contract.spec.ts`, the generated `openapi.json` documents a 403 response for `GET /api/projects/{slug}/fleet/model-providers`.
10. [unit] In `fleet-openapi.contract.spec.ts`, the summary of `GET /api/projects/{slug}/fleet/model-providers` contains `(project.credential.read`.

**Out of scope:** caching and paging (the feature Out of Scope `US-002 only` bullets).

### US-003

1. [unit] `cellTone('expired')` returns `'bad'`.
2. [unit] `cellSource({ state: 'ok', kind: 'api-key' }, { providerVault: true, online: true, enabled: true }, key)` returns `'runner'`.
3. [unit] `cellSource({ state: 'expiring', kind: 'oauth' }, { providerVault: false, online: true, enabled: true }, undefined)` returns `'runner'`.
4. [unit] `cellSource({ state: 'missing', kind: 'none' }, { providerVault: true, online: true, enabled: true }, key)` returns `'koda'`.
5. [unit] `cellSource({ state: 'expired', kind: 'oauth' }, { providerVault: true, online: true, enabled: true }, key)` returns `'runner'`.
6. [unit] `cellSource({ state: 'missing', kind: 'none' }, { providerVault: true, online: false, enabled: true }, key)` returns `'none'`.
7. [unit] `cellSource({ state: 'missing', kind: 'none' }, { providerVault: false, online: true, enabled: true }, key)` returns `'none'`.
8. [unit] `vaultInUse` returns false for a board whose only `providerVault: true` runner has `online: false`.
9. [unit] `vaultInUse` returns true for a board with one runner `{ enabled: true, online: true, readable: true, providerVault: true }`.
10. [unit] Mounting `CredentialGrid.vue` with an online runner cell in state `ok` renders a `fleet-credentials-source` element reading "Runner login" in that cell.
11. [unit] Mounting `CredentialGrid.vue` with an online vault runner, a missing cell and a GLOBAL koda key for that provider gives that cell `data-source` `koda`.
12. [unit] Mounting `CredentialGrid.vue` with an online vault runner, a missing cell and a GLOBAL koda key for that provider renders the cell's badge text "OK".
13. [unit] Mounting `CredentialGrid.vue` with an online vault runner, an `unavailable` cell and a GLOBAL koda key for that provider renders no `fleet-credentials-renew-hint` in that cell.
14. [unit] Mounting `CredentialGrid.vue` with an online runner cell in state `expired` and no koda key renders its badge with the `destructive` variant.
15. [unit] Mounting `CredentialGrid.vue` with an online non-vault runner, a missing cell and a koda key for that provider renders no `fleet-credentials-source` element in that cell.

### US-004

1. [unit] `modelAccessTab('keys')` returns `'keys'`.
2. [unit] `modelAccessTab('bogus')` returns `'access'`.
3. [unit] `modelAccessTab(undefined)` returns `'access'`.
4. [unit] `modelAccessTab(['profiles', 'keys'])` returns `'profiles'`.
5. [unit] `MODEL_ACCESS_PATH` equals `'/admin/fleet/model-access'`.
6. [unit] Mounting `StoredKeys.vue` reads `GET /fleet/provider-credentials` once.
7. [unit] Mounting `StoredKeys.vue` with one listed key renders a `provider-key-<id>` row showing its provider id.
8. [unit] Submitting `StoredKeys.vue`'s add form posts exactly `{ providerId, name, key }` to `/fleet/provider-credentials`.
9. [unit] A `StoredKeys.vue` add answered with an approval request renders `provider-keys-notice`.
10. [unit] `StoredKeys.vue` without `fleet.credential.create` renders no `provider-key-add-form`.
11. [unit] Clicking `StoredKeys.vue`'s `provider-keys-refresh` reads `GET /fleet/provider-credentials` again.
12. [unit] `StoredKeys.vue` whose list read is refused with 403 renders `provider-keys-forbidden`.

### US-005

1. [unit] Mounting `pages/admin/fleet/model-access.vue` reads `GET /fleet/credential-board` once.
2. [unit] Mounting the page renders the title "Model access".
3. [unit] Mounting the page renders the triggers `fleet-credentials-tab-grid`, `model-access-tab-keys` and `fleet-credentials-tab-profiles` in that order.
4. [unit] Mounting the page with no `tab` query passes `'access'` as the `Tabs` `modelValue`.
5. [unit] Mounting the page with `?tab=profiles` passes `'profiles'` as the `Tabs` `modelValue`.
6. [unit] Mounting the page with `?tab=keys`, with `FleetCredentialsStoredKeys` listed in that case's `fleetComponents` (only that case), renders the real component's `provider-keys-refresh` button.
7. [unit] The `Tabs` `update:modelValue` event with `'keys'` calls `router.replace` with a query whose `tab` is `'keys'`.
8. [unit] A board read refused with 403 renders `fleet-credentials-forbidden`.
9. [unit] On the Stored keys tab, a board whose runners all have `providerVault: false` renders `model-access-vault-off` with the text "No runner uses koda keys yet. Run `koda-runner vault enable` on a runner."
10. [unit] On the Stored keys tab, a board with an enabled, online, readable `providerVault: true` runner renders no `model-access-vault-off`.
11. [unit] A first board read that fails renders `ErrorState`.
12. [unit] Retrying the `ErrorState` reads `GET /fleet/credential-board` a second time.
13. [unit] Clicking `fleet-credentials-refresh` reads `GET /fleet/credential-board` a second time.
14. [unit] A board with no runners and no koda keys renders the `fleet.credentials.empty` message on the Access tab.

### US-006

1. [unit] Mounting `pages/admin/fleet/credentials.vue` calls `navigateTo` with `{ path: '/admin/fleet/model-access' }` and `{ replace: true }`.
2. [unit] Mounting `pages/admin/fleet/provider-keys.vue` calls `navigateTo` with `{ path: '/admin/fleet/model-access', query: { tab: 'keys' } }` and `{ replace: true }`.
3. [unit] In `model-access-nav.spec.ts` (layout rendered with a copy of the `renderLayout` harness from `default-permission-nav.spec.ts` and `tests/helpers/permission-nav.ts`), the default layout's admin group renders a link to `/admin/fleet/model-access` labelled by `nav.fleetModelAccess` when `canReadFleetCredentials` is true.
4. [unit] The default layout renders no link to `/admin/fleet/credentials`.
5. [unit] The default layout renders no link to `/admin/fleet/provider-keys`.
6. [unit] The default layout renders no Model access link when `canReadFleetCredentials` is false.
7. [unit] The breadcrumb for `/admin/fleet/model-access` resolves its leaf title to `nav.fleetModelAccess`.
8. [unit] In `model-access-nav.spec.ts` (palette mounted with a copy of the file-local `mountPalette` harness of `command-palette-audit.spec.ts`, entries read as `palette-<id>` ids), the command palette offers an entry with id `fleet-model-access` whose run navigates to `/admin/fleet/model-access`.
9. [unit] The command palette offers no entry with id `fleet-credentials`.
10. [unit] The fleet dashboard's `fleet-dashboard-credentials-link` points to `/admin/fleet/model-access`.
11. [unit] In `admin-fleet-runners.spec.ts`, the runners page's `fleet-runners-credentials-link` points to `/admin/fleet/model-access`.
12. [unit] `nav.fleetModelAccess` reads "Model access" in `en`.
13. [unit] `nav.fleetModelAccess` reads "模型访问" in `zh`.

### US-007

1. [unit] Web `isToolProvider('mcp-x')` returns true.
2. [unit] Web `isToolProvider('exa')` returns true.
3. [unit] Web `isToolProvider('openai')` returns false.
4. [unit] `useModelProviders(() => 'acme').load()` reads `/projects/acme/fleet/model-providers`.
5. [unit] `useModelProviders` sets `data` to the route's answer after `load()`.
6. [unit] `useModelProviders` sets `failed` to true when the read rejects.
7. [unit] `useModelProviders` leaves `data` null when the read rejects.
8. [unit] `useModelProviders` shows no toast when the read rejects.
9. [unit] `modelProvidersPath('a b')` returns `/projects/a%20b/fleet/model-providers`.

### US-008

1. [unit] Mounting `SettingsProviderKeysCard` with PROJECT rows `openai` and `mcp-github` renders the `openai` row inside `model-keys-section`.
2. [unit] Mounting `SettingsProviderKeysCard` with PROJECT rows `openai` and `mcp-github` renders the `mcp-github` row outside `model-keys-section`.
3. [unit] With the model-providers read rejected, the section renders no `model-keys-vault-off` and shows no toast.
4. [unit] With a model-providers answer `providers` `[anthropic, openai]`, the `model-key-provider` select lists `anthropic`, `openai` and Other, in that order.
5. [unit] With the model-providers read rejected, the `model-key-provider` select lists only Other.
6. [unit] With a model-providers answer whose `vaultRunners` is 0, the section renders `model-keys-vault-off`.
7. [unit] With a model-providers answer whose `vaultRunners` is 1, the section renders no `model-keys-vault-off`.
8. [unit] Choosing `openai`, filling name and key and submitting calls the project create with exactly `{ providerId: 'openai', name, key }`.
9. [unit] Choosing Other renders `model-key-provider-other`.
10. [unit] Choosing Other with `My-Provider` typed and submitting sends no create.
11. [unit] Choosing Other with `mcp-github` typed and submitting renders the `FormMessage` of the provider-id field with `fleet.providerKeys.validation.toolProvider`.
12. [unit] Every Model keys add-form field is wrapped in a `FormItem` with a `FormLabel`.
13. [unit] Without `project.credential.create` the Model keys add form is not rendered.
14. [unit] `projects.settings.tabs.providerKeys` reads "Keys & tokens" in `en`.
15. [unit] Mounting the card without `project.credential.read` reads no `/projects/acme/fleet/model-providers` path.

### US-009

1. [unit] Mounting `SettingsProviderKeysCard` with rows `mcp-github` and `tavily` renders both inside `tool-tokens-section`.
2. [unit] The Tool tokens section renders the heading "Tool tokens".
3. [unit] With MCP servers `[{ serverId: 'github', tokenHeader: 'Authorization' }, { serverId: 'docs' }]`, the `tool-token-provider` select lists `mcp-github`, `tavily`, `brave`, `exa` in that order.
4. [unit] With the MCP server read rejected, the `tool-token-provider` select lists `tavily`, `brave`, `exa` only.
5. [unit] Choosing `mcp-github` with the Repository scope and a repository, then submitting, calls the project create with exactly `{ providerId: 'mcp-github', name, key, repoId }`.
6. [unit] Without `project.credential.create` the Tool tokens add form is not rendered.
7. [unit] Rotating a tool-token row PATCHes the credential with `{ key }` only.
8. [unit] Mounting `SettingsMcpCard` with a token-header server whose status is `missing` renders `mcp-token-link` pointing to `/acme/settings?tab=provider-keys`.
9. [unit] The `mcp-token-link` renders the key `projects.settings.mcp.addToken` (the MCP card spec's `t` returns keys).
10. [unit] Mounting `SettingsMcpCard` with a token-header server whose status is `available` renders no `mcp-token-link`.

### US-010

1. [unit] With `can` granting only `project.credential.read`, `load()` reads `/projects/acme/fleet/model-providers`.
2. [unit] A model-providers answer with `modelAvailable: true` yields the item `{ key: 'model', done: true }`.
3. [unit] A model-providers answer with `modelAvailable: false` yields the item `{ key: 'model', done: false }`.
4. [unit] A model-providers answer with no `modelAvailable` field yields the item `{ key: 'model', done: false }`.
5. [unit] A rejected model-providers read leaves the `model` item out of `items`.
6. [unit] Without `project.credential.read`, `load()` does not read the model-providers path.
7. [unit] With every read answering, `items` keys are `['repos', 'agents', 'runner', 'model', 'knowledge']` in that order.
8. [unit] `ProjectSetupChecklist` with an undone `model` item renders a link to `/acme/settings?tab=provider-keys` for it.
9. [unit] `ProjectSetupChecklist` with an undone `model` item renders the text "A runner needs a working model login, or a koda key and the vault enabled."
10. [unit] In `project-wizard-people-ready.spec.ts`, the wizard's Ready step given the item `{ key: 'model', done: false }` renders `project-ready-model` with the keys `projects.setup.items.model` and `projects.setup.todo`.
11. [unit] `projects.setup.items.model` reads "模型访问" in `zh`.
