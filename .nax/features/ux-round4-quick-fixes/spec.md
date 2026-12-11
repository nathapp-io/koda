<!-- spec-writing: completed-through-phase-5 -->
# SPEC: UI/UX Round 4 quick fixes (thread creators, credential staleness, MCP and web-search settings form)

Closes: #612, #613, #614

## Summary

Three small, independent defects from the Round 4 UI/UX audit (`docs/ux/redesign/AUDIT-2026-11.md`, rows R4-13,
R4-18 and R4-19), bundled by owner ruling on 2026-12-11 as the first fix after the audit:

1. **Thread creators (#612, R4-13).** The project Threads list shows a raw user id as Creator whenever the creator is
   not a project member (for example a global Owner or a removed member). The API now names the creator on every
   list row, and the project list gains a text filter and a "Mine" filter.
2. **Credential staleness (#614, R4-19).** The Credential board shows the last report of an offline runner as if it
   were current, so an OAuth access-token date that passed while the runner was offline reads as "Expiring". The
   board now carries each runner's `lastSeenAt`, offline columns say when they last reported and their cells stop
   asking for a renewal, and the Runners page warns about an OAuth login inside the expiry window the way the board
   does.
3. **Unstyled settings form (#613, R4-18).** On project Settings → General the "Search provider" select and the whole
   "Add MCP server" form are bare native controls with labels running into each other. They stay native controls but take
   one shared field class and a stacked label layout, with a timeout in seconds and header rows instead of a JSON
   textarea.

## Motivation

- `ThreadListTable.vue` renders `nameOf(thread.createdById) ?? thread.createdById`, and the project page's `nameOf`
  (`useProjectMemberNames`) only knows current project members. A thread created by a global Owner, an agent, or a
  member who was removed shows a cuid such as `cmutp0nwu0000pd089bn6iizb`. The list also has no way to find a thread
  among dozens.
- The board derives cell state from the runner's last capabilities report (`credential-board.ts`, no storage). For a
  runner offline for 11 days the report is 11 days old, yet its cells render with the same tone and the same "Renew
  the login on <runner>" hint as an online runner. OAuth `expires` is the access-token expiry that nax refreshes on
  use (S2b-c design §287; `attention-runners.ts` "nax refreshes"), so a past date in an old report is not evidence
  of an expired login. The audit read it as one; this spec fixes what is actually wrong (staleness shown as current)
  and does not invent an "expired by date" state.
- The Runners page (`lib/fleet-capabilities.ts` `credentialChip`) shows an OAuth login 2 days from its expiry in the
  same `ok` tone as an API key, while the board flags the same credential as `expiring` (D473, 7-day window).
- `SettingsMcpCard.vue` lines 299-329 and `SettingsWebCard.vue` line 59 use bare `<label><input>`, `<select>` and
  `<textarea>` with no shared component or class. The MCP timeout is asked in milliseconds and headers as raw JSON.

## Design

### Owner decisions (2026-12-11)

- Bundle #612, #613 and #614 as one feature, `ux-round4-quick-fixes`, on branch `feat/ux-round4-quick-fixes`.
- #612 includes the list filters the issue asks for (text and "Mine"), on the project list only.
- #614 is corrected as described in Motivation: staleness, not a date-derived "expired" state.

### Limits and constants

- Thread list text filter `q`: trimmed first; empty after trimming means no filter; the trimmed value may hold at most
  100 characters (101 or more is a 400 with reason `q`).
- Thread list `mine`: accepted values `1` and `true`; any other present value is a 400 with reason `mine`.
- A `q` or `mine` that arrives as anything but a single string (for example `?q=a&q=b`, which Fastify parses as an
  array) is a 400 with reason `q` or `mine`. `%` and `_` in `q` match literally (no wildcard meaning).
- Web search debounce on the threads page: 300 ms.
- MCP connect timeout in the form: whole seconds matching `^\d+$`, 1 to 600 inclusive (the API keeps its
  1000..600000 ms range in `project-mcp.service.ts`); default 30. In edit mode the field shows `timeoutMs / 1000`
  (which may be fractional, for example `1.5`); when the field still equals that loaded text, the form neither
  validates it nor sends `timeoutMs`.
- Runners page OAuth warning window: 7 days, the default of `FLEET_CREDENTIAL_EXPIRY_WARN_DAYS`, held in one exported
  web constant `CREDENTIAL_EXPIRY_WARN_DAYS = 7` in `apps/web/lib/fleet-capabilities.ts`.

### Integration

Read only (verified on `main` 1e99a7f5c):

- `readPrincipalNames(client, ids): Promise<Map<string, string>>` in `apps/api/src/common/utils/event-labels.ts`: a
  user maps to its trimmed `name`, else the part of its email before `@`; an agent maps to its `name`; an unknown id
  is absent from the map.
- `KodaPrincipal.actorType` (`'user' | 'agent' | 'runner'`, `apps/api/src/auth/principal/koda-principal.types.ts`) and the
  mapping `principal.actorType === 'agent' ? 'AGENT' : 'USER'` used at `apps/api/src/fleet/threads/threads.service.ts:177`.
- `isRunnerOnline(lastSeenAt, now, offlineSec)` in `apps/api/src/fleet/common/runner-online.ts`, used by
  `credential-board.service.ts`.
- `FleetAge` component (`:iso`, `:now`, `mode="ago"`) as used by `apps/web/pages/admin/fleet/runners.vue`.
- `FILTER_CONTROL_CLASS` in `apps/web/lib/form-control.ts` and `NativeSelect.vue`: the existing precedent for a native
  control styled by one shared class constant. The `components/ui/input` class list is the visual reference.

Changed. The baseline exists only to locate the code and is never the interface to implement:

- `ChatThreadRepository.list` (`apps/api/src/fleet/threads/domain/chat-thread.domain.ts`)
  - Baseline: `list(scope: ThreadScope, status: ThreadListStatus | undefined, skip: number, take: number): Promise<ChatThreadRecord[]>`
  - Target: `list(scope: ThreadScope, status: ThreadListStatus | undefined, skip: number, take: number, filter?: ThreadListFilter): Promise<ChatThreadRecord[]>`
    where `ThreadListFilter = { q?: string; createdBy?: { id: string; type: 'USER' | 'AGENT' } }`, exported from the
    same domain file. Every record `list` returns carries `createdByName: string | null`.
- `ChatThreadRecord` (`chat-thread.domain.ts`) gains the optional field `createdByName?: string | null`. Only `list`
  sets it; `get`, `create` and every other method leave it absent, so existing record fixtures stay valid.
- `ThreadsService.list` (`apps/api/src/fleet/threads/threads.service.ts`)
  - Baseline: `list(projectId, status, skip, take)`
  - Target: `list(projectId, status, skip, take, filter?: ThreadListFilter)`, passing `filter` to the repository.
- `ThreadsController.list` (`apps/api/src/fleet/threads/threads.controller.ts`)
  - Baseline: `list(@Query() query, @CurrentProject() ctx)`
  - Target: `list(@Query() query, @CurrentProject() ctx, @Principal() principal: KodaPrincipal)`; parses `q` and
    `mine` as in Limits; `mine` becomes `createdBy: { id: principal.id, type: principal.actorType === 'agent' ? 'AGENT' : 'USER' }`. It calls
    `ThreadsService.list` with a fifth argument only when at least one filter is set.
- `ThreadDto` (`apps/api/src/fleet/threads/dto/thread.dto.ts`) gains
  `@ApiProperty({ nullable: true, required: false }) createdByName?: string | null` ("Display name of the creator on
  list rows; null when the user or agent no longer exists"). `openapi.json` is regenerated.
- `CredentialBoardRunner` (`apps/api/src/fleet/dashboard/credential-board.ts`) and its DTO
  (`dto/credential-board.dto.ts`) gain `lastSeenAt: string | null` (ISO 8601). `BoardRunner` gains
  `lastSeenAt: Date | null`, filled by `credential-board.service.ts` from `Runner.lastSeenAt`; `buildCredentialBoard`
  maps it with `lastSeenAt?.toISOString() ?? null`, so an absent value becomes `null`, never `undefined`.
- `RunnerCapabilityChips.vue` (`apps/web/components/fleet/RunnerCapabilityChips.vue`)
  - Baseline: props `{ capabilities: Record<string, unknown> }`; `computed(() => capabilityChips(props.capabilities))`
  - Target: props `{ capabilities: Record<string, unknown>; now?: Date }`; `capabilityChips(props.capabilities, props.now ?? new Date())`.
    `pages/admin/fleet/runners.vue` renders it with `:now="now"`.
- `capabilityChips` (`apps/web/lib/fleet-capabilities.ts`)
  - Baseline: `capabilityChips(capabilities: unknown): CapabilityChip[]`
  - Target: `capabilityChips(capabilities: unknown, now: Date = new Date()): CapabilityChip[]`
- `useThreads(slug).load` (`apps/web/composables/useThreads.ts`)
  - Baseline: `load(next: ThreadStatus = 'ACTIVE'): Promise<boolean>`
  - Target: `load(next: ThreadStatus = 'ACTIVE', filter: { q?: string; mine?: boolean } = {}): Promise<boolean>`; the
    query object gains `q` only when it is non-empty after trimming and `mine: '1'` only when `mine` is true, and
    `loadMore` repeats the filter of the last `load`.
- `apps/web/lib/form-control.ts` gains `FORM_FIELD_CLASS`, a class string with the same tokens as the
  `components/ui/input` control (`flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm`
  plus its focus-visible ring and disabled tokens), and `FORM_LABEL_CLASS = 'text-sm font-medium'`.
- Web `ThreadDto` (`apps/web/lib/thread-types.ts`) gains `createdByName?: string | null`; web `BoardRunner`
  (`apps/web/lib/fleet-credential-board.ts`) gains `lastSeenAt: string | null`.

### API behaviour

- Repository `list`: when `filter.q` is set, a row matches when its `title` or its `feature` contains `q`,
  case-insensitively. When `filter.createdBy` is set, a row matches only when both `createdById` and `createdByType`
  equal it. Both filters combine with AND, and with the status filter and the scope. Order and paging are unchanged.
- Repository `list` names creators with one `readPrincipalNames` call over the page's `createdById` values, never one
  query per row. A creator id absent from the map yields `createdByName: null`.
- The workspace list (`GET /threads`) gets `createdByName` through the same repository method and no new filters.

### Web behaviour

- `ThreadListTable.vue` Creator cell and its `title`: `thread.createdByName`, else `nameOf(thread.createdById)`, else
  the i18n label `fleet.threads.list.unknownCreator` (en "Former member", zh "前成员"). It never renders `createdById`.
- Project threads page (`pages/[project]/threads/index.vue`): a native `<input type="search">`
  (`data-testid="thread-list-search"`, `FILTER_CONTROL_CLASS`, `:value` plus `@input`) and a "Mine" toggle that is a
  `Button` with `aria-pressed` and `@click` (`data-testid="thread-list-mine"`) above the table. The page holds the
  filter in local refs seeded once at mount from `route.query?.q` and `route.query?.mine` (optional chaining), and
  passes `useThreads.load` the object `{ q, mine: true }` with each key present only when set (`q` non-empty after
  trimming, `mine` only when on). A filter change first writes the route query with `router.replace` (status kept,
  `q` / `mine` added or removed), then loads, so the URL holds the filter whether or not the load succeeds. The Mine
  toggle reloads at once; the search reloads after the debounce; "Clear filters" cancels a pending debounce. A filter
  change does not call `members.load()` again. A tab click while a filter is set loads the new status with the same
  filter object and keeps `q` / `mine` in the query it writes. Their values live in the URL query (`q`, `mine=1`)
  next to `status`; `useThreads(slug).load` sends them to `GET /projects/:slug/threads` only when set. Typing reloads
  after 300 ms of no input. With no filter set the page calls `load(status)` with exactly one argument, as today, and
  the route query it writes holds no `q` or `mine` key. The search input and the toggle render outside the
  `pending` / error branches, so typing never unmounts them. With a filter set and no rows, the page renders
  `fleet.threads.list.noMatch` and a "Clear filters" button (`data-testid="thread-list-clear"`) in place of the table;
  the button removes `q` and `mine` and reloads. When a load fails with a filter set, the existing error state shows
  and the route query keeps `q` and `mine`
  (they were written before the load).
- `CredentialGrid.vue`: a runner whose `online` is false shows, under its name, `fleet.credentials.grid.lastReported`
  with the `FleetAge` of `lastSeenAt` measured against `board.generatedAt` as `now` (or `fleet.credentials.grid.neverReported` when null). The header renders the label
  text followed by the `FleetAge` element. Each cell of that runner carries `data-stale="true"` and shows no renewal
  hint; a cell whose state is `ok`, `expiring`, `expired` or `unavailable` renders with the neutral (secondary) variant
  and prefixes its text with `fleet.credentials.grid.asReported`, while a `missing` cell and a no-data cell (`-`) keep
  their text and variant. A missing `lastSeenAt` (undefined) is treated as null. Online runners render as today.
- `capabilityChips(caps, now)`: an available credential whose `credentialKind(...)` is `oauth` and whose
  `stored.expired` is false, with an `expires` is at or before
  `now + CREDENTIAL_EXPIRY_WARN_DAYS` days gets key `fleet.runners.chip.credentialExpiring` and tone `warn`
  (a past date counts, matching the board's D473 rule; the boundary is inclusive; an `expires` that does not parse
  as a date gets no warning). Other chips are unchanged. `RunnerCapabilityChips`
  passes its `now` prop, and `pages/admin/fleet/runners.vue` passes its own `now` to it.
- `SettingsWebCard.vue`: the Search provider control stays a native `<select>` (so `data-testid="web-backend"`, its
  `value` and its `change` handling are unchanged) and gains `FORM_FIELD_CLASS`; its label becomes a separate
  `<label>` with `FORM_LABEL_CLASS` above it, associated by `for`/`id`.
- `SettingsMcpCard.vue` add/edit form: every field is a block with a separate `<label>` (`FORM_LABEL_CLASS`) above
  its control, associated by `for`/`id`, in a `space-y-*` stack. Controls stay native `<input>`, `<select>` and
  `<textarea>` elements, keep their `value` / `:value` bindings and `input` / `change` handlers, and gain
  `FORM_FIELD_CLASS` (checkboxes keep their own inline label). Existing `data-testid` values stay; the instructions
  textarea gains `data-testid="mcp-instructions"`. The OAuth sub-fields (grant, client id, scope, issuer) sit in one
  indented element `data-testid="mcp-oauth-group"` under Authentication. The timeout field, the header name inputs and the header value inputs bind with `:value` plus `@input` (never
  `v-model`). The timeout field becomes `data-testid="mcp-timeout-seconds"` in seconds (Limits), sent and compared as
  `timeoutMs = seconds * 1000`. The JSON headers textarea becomes header rows: name (`mcp-header-name`) and value
  (`mcp-header-value`) inputs with `data-index`, an "Add header" button (`mcp-header-add`) and a remove button per
  row (`mcp-header-remove`); a new form starts with zero header rows; the rows serialise to the same `headers` object the API takes, skipping rows whose
  trimmed name is empty.

### Failure Handling

| Case | Behaviour |
|:--|:--|
| `q` longer than 100 characters | 400 `threads.input` with reason `q`; no query runs |
| `mine` present with a value other than `1`/`true` | 400 `threads.input` with reason `mine` |
| Thread list load fails with a filter set | existing load-failure state, filters kept in the URL |
| A runner never reported (`lastSeenAt` null) and is offline | header shows `neverReported` |
| MCP timeout empty, not a whole number, or outside 1..600 | inline error `projects.settings.mcp.timeoutRange`; no request |
| Two header rows with the same trimmed name (case-insensitive) | inline error `projects.settings.mcp.headerDuplicate`; no request |

## Out of Scope

- Text and "Mine" filters on the workspace threads list (`GET /threads`): it already lists only the caller's threads.
- A creator picker other than "Mine" (filter by any member).
- Showing `createdByName` on thread detail or in the thread header.
- An "expired by date" credential state, or any change to the API's credential `state` values, `isExpiring`, or the
  dashboard attention rules: OAuth access tokens refresh on use (S2b-c §287).
- Reading the configured `FLEET_CREDENTIAL_EXPIRY_WARN_DAYS` on the Runners page; it uses the default constant.
- The Model access redesign that merges the Credential board and Provider keys (#608).
- Migrating the MCP form to `vee-validate` + `zod`; it keeps its own validation and save logic.
- Replacing the native controls of the MCP and web-search cards with Shadcn `Input` / `Select` / `Textarea`
  (`.nax/rules/web.md` prefers them): the existing card tests drive native props, so this feature styles the native
  controls with `FORM_FIELD_CLASS` instead.
- Any change to the MCP API, its DTOs or its timeout range.
- The remaining Round 4 audit findings (R4-1..R4-12, R4-14..R4-17, R4-20..R4-29).

## Stories

### US-001: Creator names and list filters in the thread list API

No dependencies. Workdir: `apps/api`.

Adds `ThreadListFilter`, the optional `filter` argument on `ChatThreadRepository.list` and `ThreadsService.list`,
`createdByName` on every listed record and on `ThreadDto`, and the `q` / `mine` query parameters on
`GET /projects/:slug/threads` (Design → Integration, API behaviour, Limits, Failure Handling). Runs `bun run generate`
from the repo root (exports `openapi.json` and refreshes the CLI client).

### US-002: Creator label and list filters on the threads page

Depends on US-001. Workdir: `apps/web`.

The Creator cell never shows an id; the project threads page gets the search input, the "Mine" toggle, URL state, the
no-match state and "Clear filters" (Design → Web behaviour). Adds the en and zh keys
`fleet.threads.list.unknownCreator`, `fleet.threads.list.search`, `fleet.threads.list.mine`,
`fleet.threads.list.noMatch` and `fleet.threads.list.clearFilters`.

### US-003: Runner last-seen time on the credential board

No dependencies. Workdir: `apps/api`.

`BoardRunner` and `CredentialBoardRunner` gain `lastSeenAt`, the service fills it from `Runner.lastSeenAt`, the DTO
documents it, and `bun run generate` runs from the repo root (exports `openapi.json` and refreshes the CLI client).

### US-004: Stale board columns and the Runners page expiry warning

Depends on US-003. Workdir: `apps/web`.

`CredentialGrid.vue` marks offline runners as last reported and neutralises their cells; `capabilityChips` takes
`now` and warns inside the 7-day window; the Runners page passes `now` (Design → Web behaviour). Adds the en and zh
keys `fleet.credentials.grid.lastReported`, `fleet.credentials.grid.neverReported`, `fleet.credentials.grid.asReported`
and `fleet.runners.chip.credentialExpiring`.

### US-005: Styled MCP server and web-search settings form

No dependencies. Workdir: `apps/web`.

Restyles `SettingsWebCard.vue` and the `SettingsMcpCard.vue` add/edit form with the shared controls and stacked
labels, moves the timeout to seconds and the headers to rows (Design → Web behaviour, Failure Handling). Adds the en
and zh keys `projects.settings.mcp.timeoutSeconds`, `projects.settings.mcp.timeoutRange`,
`projects.settings.mcp.headerName`, `projects.settings.mcp.headerValue`, `projects.settings.mcp.addHeader`,
`projects.settings.mcp.removeHeader` and `projects.settings.mcp.headerDuplicate`; changes the en text of
`projects.settings.mcp.headers` from "Static headers (JSON)" to "Static headers" (zh to match); removes the keys
`projects.settings.mcp.headersInvalid` and `projects.settings.mcp.timeoutMs`, which nothing reads afterwards.

### Context Files

**US-001**
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts`
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts`
- `apps/api/src/fleet/threads/threads.controller.ts`
- `apps/api/src/fleet/threads/dto/thread.dto.ts`
- `apps/api/src/common/utils/event-labels.ts`

**US-002**
- `apps/web/components/fleet/threads/ThreadListTable.vue`
- `apps/web/pages/[project]/threads/index.vue`
- `apps/web/composables/useThreads.ts`
- `apps/web/lib/thread-list.ts`
- `apps/web/lib/thread-types.ts`

**US-003**
- `apps/api/src/fleet/dashboard/credential-board.ts`
- `apps/api/src/fleet/dashboard/credential-board.service.ts`
- `apps/api/src/fleet/dashboard/dto/credential-board.dto.ts`

**US-004**
- `apps/web/components/fleet/credentials/CredentialGrid.vue`
- `apps/web/lib/fleet-credential-board.ts`
- `apps/web/lib/fleet-capabilities.ts`
- `apps/web/components/fleet/RunnerCapabilityChips.vue`
- `apps/web/components/fleet/Age.vue`

**US-005**
- `apps/web/components/SettingsMcpCard.vue`
- `apps/web/components/SettingsWebCard.vue`
- `apps/web/lib/form-control.ts`
- `apps/web/components/ui/input/Input.vue`
- `apps/web/components/fleet/NativeSelect.vue`

### Creates

None. Every story changes existing files only.

### Modifies

**US-001**
- `apps/api/src/fleet/threads/threads.controller.spec.ts` — AC-9 asserts `ThreadsService.list` is called with exactly `('p1', 'CLOSED', 0, 20)`; the controller now takes a principal argument, so the test passes one; the invariant that a request with no `q` and no `mine` calls `list` with exactly those four arguments stays asserted. The controller reads `principal` only when `mine` is set, so AC-10's call `list({ status: 'OPEN' }, ctx)` without a principal still rejects with the `threads.input` prefix.

**US-002**
- `apps/web/tests/components/thread-list-table.spec.ts` — AC7 asserts that when `nameOf` returns null the raw `createdById` `u1` is shown; replaced by the invariant that the cell shows `fleet.threads.list.unknownCreator` and never `u1`.
- `apps/web/tests/pages/threads-page.spec.ts` — its assertions pin `load` calls to one argument (`[['CLOSED']]`, `toHaveBeenCalledWith('ARCHIVED')`) and the replaced route query with `toEqual`; they stay true because the page calls `load(status)` alone and omits `q` and `mine` when no filter is set, and only the page's mocked `useThreads` / route fixtures gain what the new filter tests need.
- `apps/web/tests/composables/useThreads.spec.ts` — the GET assertions pin the query object to `{ status, size[, page] }`; they keep that exact object when no filter is set, and new cases add `q` and `mine`.

**US-003**
- `apps/api/src/fleet/dashboard/credential-board.service.spec.ts` — `board.runners` is compared with `toEqual` against objects without `lastSeenAt`; each expected runner gains its `lastSeenAt` value, every other field unchanged.
- `apps/api/src/fleet/dashboard/credential-board.spec.ts` — the `board()` fixture helper builds a `BoardRunner` without `lastSeenAt`; it gains `lastSeenAt: null` as its default, and the expected `runners` objects compared with `toEqual` gain `lastSeenAt: null`, every other field unchanged.

**US-004**
- `apps/web/tests/lib/fleet-capabilities.spec.ts` — the expected chips depend on the current date now that `capabilityChips` takes `now`; the test passes the fixed `now` 2026-10-20T00:00:00Z so the anthropic OAuth fixture (expires 2026-11-02) is outside the 7-day window and keeps tone `ok`, the expired zai fixture keeps its `credentialExpired` key and `warn` tone, and the locale key-existence check gains `fleet.runners.chip.credentialExpiring`.

**US-005**
None. The controls stay native elements with the same `data-testid`, `value` and handler props, so the existing
`settings-mcp-card.spec.ts` and `settings-web-card.spec.ts` helpers and assertions keep working unchanged; the
default timeout of 30 seconds still sends `timeoutMs: 30000`. New tests cover the new fields.

### Seams

- US-001 → US-002: `createdByName` on `GET /projects/:slug/threads` rows and the `q` / `mine` query parameters. US-002
  consumes the field as optional, so it renders correctly against an API without it.
- US-003 → US-004: `lastSeenAt` on `GET /fleet/credential-board` runners, consumed as `string | null`.

## Acceptance Criteria

### US-001

1. [integration] Listing a project's threads with no filter returns each row with `createdByName` equal to the creating user's `name` when that user has a non-empty name.
2. [integration] A thread whose creating user has an empty name is listed with `createdByName` equal to the part of that user's email before `@`.
3. [integration] A thread created by an agent is listed with `createdByName` equal to the agent's `name`.
4. [integration] A thread whose `createdById` matches no user and no agent is listed with `createdByName` null.
5. [unit] With the mocked Prisma client's `chatThread.findMany` returning three rows by three different creators, `list` calls `user.findMany` exactly once.
6. [integration] `GET /projects/:slug/threads?q=NEGATE` returns a thread titled `Add negate helper` and omits a thread titled `Fix login` whose feature is `login-redirect`.
7. [integration] `GET /projects/:slug/threads?q=redirect` returns the thread titled `Fix login` because its feature is `login-redirect`.
8. [integration] `GET /projects/:slug/threads?mine=1` called by user A returns only threads whose `createdById` is A and `createdByType` is `USER`.
9. [integration] `GET /projects/:slug/threads?mine=true&q=negate&status=ARCHIVED` returns only archived threads created by the caller whose title or feature contains `negate`.
10. [integration] `GET /projects/:slug/threads?q=%20%20` returns the same rows as the request without `q`.
11. [integration] `GET /projects/:slug/threads` with a `q` of 101 characters answers 400 with the `threads.input` prefix and reason `q`.
12. [integration] `GET /projects/:slug/threads?mine=yes` answers 400 with the `threads.input` prefix and reason `mine`.
13. [integration] `GET /threads` (workspace list) returns each row with `createdByName` set by the same rules as acceptance criteria 1 and 4.
14. [integration] `GET /projects/:slug/threads?q=a&q=b` answers 400 with the `threads.input` prefix and reason `q`.
15. [integration] `GET /projects/:slug/threads?q=100%25` returns a thread titled `Cap at 100% load` and omits a thread titled `Cap at 1000 items`.

### US-002

1. [unit] `ThreadListTable` given a row with `createdByName: 'Dana'` and a `nameOf` that returns null renders `Dana` in the Creator cell.
2. [unit] `ThreadListTable` given a row without `createdByName` and a `nameOf` returning `Eve` renders `Eve` in the Creator cell.
3. [unit] `ThreadListTable` given a row with `createdByName: null`, `createdById: 'u1'` and a `nameOf` returning null renders the `fleet.threads.list.unknownCreator` label and the cell text does not include `u1`.
4. [unit] The Creator cell's `title` attribute equals the same label the cell renders, for the row in acceptance criterion 3.
5. [unit] `useThreads('web').load('ACTIVE', { q: 'negate', mine: true })` calls `GET /projects/web/threads` with query `{ status: 'ACTIVE', size: '100', q: 'negate', mine: '1' }`.
6. [unit] `useThreads('web').load('ACTIVE', {})` calls `GET /projects/web/threads` with query exactly `{ status: 'ACTIVE', size: '100' }`.
7. [unit] With fake timers, an input event of `neg` on `thread-list-search` triggers no load before 300 ms have passed and exactly one load with `q: 'neg'` after 300 ms.
8. [unit] Turning on `thread-list-mine` replaces the route query with one that holds `mine: '1'` and keeps the current `status`.
9. [unit] Opening the project threads page with route query `{ q: 'neg', mine: '1' }` loads with `q: 'neg'` and `mine: true` and shows `neg` in the search input.
10. [unit] With `q` set and an empty result, the page shows `fleet.threads.list.noMatch` and the `thread-list-clear` button.
11. [unit] Clicking `thread-list-clear` removes `q` and `mine` from the route query and loads with no filter.
12. [unit] After `useThreads('web').load('ACTIVE', { q: 'negate' })` returns a full page, `loadMore()` calls `GET /projects/web/threads` with query `{ status: 'ACTIVE', size: '100', page: '2', q: 'negate' }`.
13. [unit] With fake timers, an input event of `neg` on `thread-list-search` whose load rejects leads to `router.replace` having been called with a query holding `q: 'neg'`, and the page shows its error state.
14. [unit] After an input event on `thread-list-search` and the 300 ms debounce, the members loader has been called exactly once (at mount).
15. [unit] With `q: 'neg'` set, clicking the Closed tab calls `load` with `'CLOSED'` and `{ q: 'neg' }` and writes a route query holding both `status` and `q: 'neg'`.


### US-003

1. [unit] `buildCredentialBoard` given a `BoardRunner` with `lastSeenAt` `2026-12-10T08:00:00.000Z` returns that runner with `lastSeenAt: '2026-12-10T08:00:00.000Z'`.
2. [unit] `buildCredentialBoard` given a `BoardRunner` with `lastSeenAt: null` returns that runner with `lastSeenAt: null`.
3. [unit] The credential board service builds each `BoardRunner` with `lastSeenAt` equal to the stored `Runner.lastSeenAt`.
4. [integration] `GET /fleet/credential-board` returns every runner with a `lastSeenAt` field that is an ISO 8601 string or null.

### US-004

1. [unit] `CredentialGrid` given an offline runner with `lastSeenAt` 11 days before `generatedAt` renders `fleet.credentials.grid.lastReported` in that runner's header.
2. [unit] `CredentialGrid` given an offline runner with `lastSeenAt: null` renders `fleet.credentials.grid.neverReported` in that runner's header.
3. [unit] Every cell of an offline runner carries `data-stale="true"`, and no cell of an online runner carries it.
4. [unit] An offline runner's cell in state `expiring` renders with the secondary variant and without the review-token warning class.
5. [unit] An offline runner's cell in state `expiring` renders its text prefixed with `fleet.credentials.grid.asReported` and shows no renewal hint naming the runner, while that runner's `missing` cell renders exactly the `missing` state label.
6. [unit] An online runner's cell in state `expiring` keeps the warning class and its renewal hint naming the runner.
7. [unit] `capabilityChips` with `now` 2026-12-11 and an available OAuth credential expiring 2026-12-13, not flagged expired, returns that chip with key `fleet.runners.chip.credentialExpiring` and tone `warn`.
8. [unit] `capabilityChips` with `now` 2026-12-11 and an available OAuth credential expiring 2026-12-25 returns that chip with key `fleet.runners.chip.credentialExpires` and tone `ok`.
9. [unit] `capabilityChips` with `now` 2026-12-11 and an available OAuth credential expiring 2026-12-03, not flagged expired, returns tone `warn` with key `fleet.runners.chip.credentialExpiring`.
10. [unit] `capabilityChips` given an API-key credential returns tone `ok` whatever `now` is.
11. [unit] `capabilityChips` with `now` 2026-12-11T00:00:00Z and an available OAuth credential expiring exactly 2026-12-18T00:00:00Z returns tone `warn`.
12. [unit] `RunnerCapabilityChips` mounted with `now` 2026-12-11 and capabilities holding an available OAuth credential expiring 2026-12-13 renders the `fleet.runners.chip.credentialExpiring` chip.

### US-005

1. [unit] `SettingsWebCard`'s `web-backend` control has every class in `FORM_FIELD_CLASS`, and a `<label>` element's `for` equals that control's `id`.
2. [unit] Choosing `tavily` in the restyled Search provider control patches `/projects/web` with `{ webSearchBackend: 'tavily' }`.
3. [unit] In `SettingsMcpCard`'s add form, the controls `mcp-server-id`, `mcp-server-url` and `mcp-token-header` each have every class in `FORM_FIELD_CLASS` and a `<label>` whose `for` equals the control's `id`.
4. [unit] The add form's `mcp-transport`, `mcp-token-scheme` and `mcp-auth-kind` selects each have every class in `FORM_FIELD_CLASS` and an associated `<label>`.
5. [unit] The add form's `mcp-instructions` textarea has every class in `FORM_FIELD_CLASS` and an associated `<label>`.
6. [unit] A new add form shows `30` in `mcp-timeout-seconds`, and submitting it with the default value sends `timeoutMs: 30000`.
7. [unit] Entering `45` in `mcp-timeout-seconds` and submitting the add form sends `timeoutMs: 45000`.
8. [unit] Editing a server whose `timeoutMs` is 1500 shows `1.5` in `mcp-timeout-seconds`, and saving without changing it shows no `projects.settings.mcp.timeoutRange` error and sends a patch without `timeoutMs`.
9. [unit] Entering `0`, `601`, `1.5`, `1e2` or an empty value in `mcp-timeout-seconds` shows `projects.settings.mcp.timeoutRange` and sends no request.
10. [unit] Clicking `mcp-header-add`, entering name `X-Team` and value `core`, and submitting sends `headers: { 'X-Team': 'core' }`.
11. [unit] A header row whose name is blank after trimming is left out of the submitted `headers` object.
12. [unit] Two header rows named `X-Team` and `x-team` show `projects.settings.mcp.headerDuplicate` and send no request.
13. [unit] Editing a server whose `headers` is `{ 'X-Team': 'core' }` shows one header row with name `X-Team` and value `core`.
14. [unit] Clicking `mcp-header-remove` on that row and saving sends a patch whose `headers` is `{}`.
15. [unit] Choosing OAuth authentication with the `client_credentials` grant renders the grant, client id, scope and issuer fields inside one group element marked `data-testid="mcp-oauth-group"` (the issuer field keeps showing only for that grant, as today).
