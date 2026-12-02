# SPEC: Web search and fetch for native koda threads

## Summary

Native koda threads in a project that turns the web on get nax-agent's two web tools, `web__search` and `web__fetch`, with the same exposure guard `nax chat` uses. A project admin turns the web on and picks a search backend in project settings: `tavily`, `brave`, `exa`, `searxng`, or none for fetch only.

The search key is a koda provider-key vault credential whose provider id is the backend id. The runner asks the job's vault grant for it on every search, so it never sits in the ASSIGN, the runner's config or environment, the transcript or a log line. A revoked key stops working when the runner's cached grant for the job expires (the grant lease is 10 minutes).

The runner builds the web pieces with nax-agent's public `createSessionWeb` (`@nathapp/nax-agent/web`, released in nax-agent 0.95.0). It keeps each thread's exposure in `web-exposure.json` beside the thread's transcript, so a resumed thread keeps it. A thread that has been exposed keeps the guard even after the project turns the web off. An approval the guard raises shows a "web exposure" tag on the thread's approval card.

## Motivation

A native koda thread cannot look up a library's docs or an error message today. That is the largest day-to-day gap between a koda thread and Claude Code or Codex (gap row G2a; ruling D2 of 2026-11-30: web first, then images, then MCP). ACP threads already bring their own agent's web tools, so this is native-only. Native is the backend with the OS sandbox, real cost tracking and koda's key vault.

nax 0.95.0 moved the host-neutral web wiring into the public `@nathapp/nax-agent/web` entry (approach B of the design, user ruling 2026-12-01), so the sandbox, exposed-allowlist and searxng rules live in one copy that `nax chat` and koda both call. Design doc: workspace `projects/koda/thread-web-tools-design-2026-12-01.md` (approved 2026-12-01).

## Design

### Owner decisions (2026-12-01)

- The search key lives in the vault (option b), scoped GLOBAL, PROJECT or REPO like model keys, under the provider id `tavily`, `brave` or `exa`. `searxng` needs no key.
- Web is a per-project setting. WORKSPACE (personal) threads get no web in this feature.
- Search limits are nax chat's defaults, not project settings: 8 results per search, 200000 bytes and 15000 ms per page fetch.
- The key-status read is `GET /projects/:slug/provider-credentials/status/:providerId`, needs `project.credential.read`, and answers only `{ status }`.
- Choosing a backend other than `searxng` clears the stored base URL.
- A missing search key shows as one warning line in the job log, not as a new thread-stream line type.
- The guard's asks apply in `full` mode too. A `full` thread that has read the web starts asking before push, unsandboxed commands, full network and unseen URLs. This cost is accepted.
- Fail closed on exposure. A native thread whose stored exposure is exposed always opens with the guard and the proxied sandbox, even when its ASSIGN carries no `web` block (the project turned the web off). It gets no web tools in that case.

### Integration

Read-only symbols (verified on koda `main` `a86636017` and nax `v0.95.0`):

- `@nathapp/nax-agent/web` (0.95.0):
  - `createSessionWeb(opts: SessionWebOptions): SessionWeb`.
    - `SessionWebOptions` = `{ search?: SearchBackend; searchBaseUrl?: string; maxResults: number; fetch: { maxBytes: number; timeoutMs: number }; exposedAllowedDomains?: readonly string[]; remoteHosts: readonly string[]; sandbox?: SandboxConfig; snapshot?: WebExposureSnapshot }`.
    - `SessionWeb` = `{ provider: ToolProvider; guard: WebExposureGuard; exposure: WebExposure; sandbox: SandboxConfig }`.
  - `createSearchBackend({ id, apiKey?: SearchKey, baseUrl? })`. For `searxng` it throws when `baseUrl` is absent or blank (`backends/searxng.ts`).
  - `SearchKey = string | (() => Promise<string | undefined>)`. The function form is called once per search and never cached.
  - `extractWebUrls(text)`, `gitRemoteHostsOf(remoteVerboseOutput)`, `remoteUrlHost(url)`.
  - `WebExposure`, with `isExposed`, `markExposed`, `recordUrls`, `hasSeen`, `snapshot`, and `onChange(listener)` returning the unsubscribe.
  - `WebExposureSnapshot` = `{ exposedAt: string | null; seenUrls: readonly string[]; searches: number }`.
- nax-agent session events: an `approval_requested` event carries `webExposure?: true` when the guard raised it (`agent-session-types.ts`), next to the existing `unsandboxed?: true`.
- `ProviderCredentialsService.resolve({ projectId, repoId, providerId })` and `isEnabled()` (`apps/api/src/fleet/provider-credentials/provider-credentials.service.ts`). `PROVIDER_ID_PATTERN` = `/^[a-z0-9][a-z0-9._-]{0,47}$/`.
- The API's provider-key sync (`SyncService`, `apps/api/src/fleet/sync/sync.service.ts`) resolves ANY provider id for a job's scope with a 10-minute lease and records the issue. No API change is needed for a search key grant.
- `CredentialBroker.providerKeyReply(job, providerId): Promise<ProviderReply>` (`apps/runner/src/credentials/broker.ts`), where `ProviderReply` is `{ ok: true; key; expiresAt; account } | { ok: false; reason }`. It serves a cached grant while more than the refresh margin of its lease is left.
- `Git.ok(args, options): Promise<string>` (`apps/runner/src/executor/git.ts`).
- `threadTranscriptDir(homeDir, threadId)` (`apps/runner/src/thread/thread-paths.ts`). nax-agent's file transcript store creates that directory lazily, on the first transcript save.
- `useProjectPermissions(slug)` (`apps/web/composables/usePermissions.ts`). The settings cards gate their controls with `can('<key>')`.

Symbols this feature changes. The baseline only locates the code; implement the target.

- `ThreadAssign` (`packages/fleet-protocol/src/threads.ts`).
  - Baseline: no `web` field.
  - Target: `web?: ThreadWebAssign`, with:
    - `export type ThreadWebSearchBackend = 'tavily' | 'brave' | 'exa' | 'searxng'`;
    - `export interface ThreadWebAssign { search?: { backend: ThreadWebSearchBackend; baseUrl?: string } }`;
    - `export const THREAD_WEB_SEARCH_BACKENDS: readonly ThreadWebSearchBackend[] = ['tavily', 'brave', 'exa', 'searxng']`.
- `RunnerCapabilities` (`packages/fleet-protocol/src/index.ts`).
  - Target: adds `threadWeb?: true`.
- `apps/api/src/fleet/common/thread-jobs.ts`.
  - Target: adds a mirror `THREAD_WEB_SEARCH_BACKENDS`. The production API image does not ship workspace packages, and `thread-jobs.spec.ts` pins mirrors equal, as for `PROJECT_CODE_LIMITS`.
- `parseCapabilitiesCore(raw)` (`apps/api/src/fleet/common/capabilities-core.ts`).
  - Target: `threadWeb` is strict like `kodaTools`: absent, or exactly `true`. Any other value fails with `fail('threadWeb')`.
- `Project` (Prisma model, `apps/api/prisma/schema.prisma`).
  - Target: adds `webEnabled Boolean @default(false)`, `webSearchBackend String?` and `webSearchBaseUrl String?`, in migration `20261221120000_project_web_settings`.
- `ProjectDomain` (`apps/api/src/projects/domain/project.domain.ts`).
  - Target: adds `webEnabled?: boolean`, `webSearchBackend?: string | null` and `webSearchBaseUrl?: string | null`. They are optional, as `brief` is, so existing typed literals stay valid.
  - `ProjectResponseDto.from` maps them with `?? false` / `?? null`.
- `UpdateProjectDto`, `PrismaProjectRepository` and `ProjectsService.update` (`apps/api/src/projects/`).
  - Target: carry the three fields, with the validation in "API: project web settings".
- `PlacementService.assign` (`apps/api/src/fleet/jobs/placement.service.ts`). It builds the ASSIGN with `withKodaTools`, then `attachProjectRepos`.
  - Target: the thread block also passes through `withThreadWeb` (new file, `apps/api/src/fleet/jobs/thread-web-assign.ts`).
  - The project's web settings come from the new repository method `findProjectWeb(projectId): Promise<ProjectWebSettings | null>`, with `ProjectWebSettings = { webEnabled: boolean; webSearchBackend: string | null; webSearchBaseUrl: string | null }`. A missing project answers `null`, which `withThreadWeb` treats as web off.
- Approval line ingest: `apps/api/src/fleet/threads/ingest/thread-line.ts` `withApprovalFields`, `prisma-thread-ingest.repository.ts`, `domain/pending-approvals.ts` `readPendingApprovals` and `dto/thread.dto.ts` `ThreadPendingApprovalDto`.
  - Target: `webExposure?: true` is handled exactly like `unsandboxed?: true`. The pending approvals live in a JSON column, so there is no migration.
- `parseAssign` (`apps/runner/src/supervisor/assign-parser.ts`, 453 lines).
  - Target: validates an optional `thread.web` through a new `cleanThreadWeb` in `apps/runner/src/supervisor/assign-web.ts`.
- `NaxCapabilityProbe` (`apps/runner/src/capabilities/nax-probe.ts`).
  - Target: the report adds `threadWeb: true` beside `kodaTools: true` and `projectCode: true`.
- `ThreadProviderKeys` (`apps/runner/src/thread/session-factory.ts`).
  - Baseline: `{ socket: string; granted(providerId): Promise<boolean> }`.
  - Target: adds optional `key?(providerId: string): Promise<string | undefined>`.
- `OpenThreadSessionOptions` / `OpenThreadSessionResult` (same file).
  - Target: options add `web?: ThreadWebInput`, with `ThreadWebInput = { remoteHosts: readonly string[]; snapshot?: WebExposureSnapshot }`.
  - The ok result adds `web?: { exposure: WebExposure; search: 'on' | 'no_key' | 'off' }`.
- `AgentSessionFactory` (same file, the injectable factory set).
  - Target: adds optional `createSessionWeb?` and `createSearchBackend?`. When absent, the real ones from `@nathapp/nax-agent/web` are used.
- `JobCredentials` and `CredentialBroker` (`apps/runner/src/credentials/broker.ts`).
  - Target: `providerKey?(job: JobRow, providerId: string): Promise<string | undefined>` on the interface. The broker implements it as `providerKeyReply`, answering the key on `ok` and `undefined` otherwise.
- `ThreadJobRun` (`apps/runner/src/thread/thread-job-run.ts`, 1358 lines): `providerKeysFor` (~643), the two `sessions.open` calls (REPO ~388, PROJECT ~471), `runTurn` (~906) and `applyInput` (~1205).
  - Target: call sites only. The web logic lives in new modules under `apps/runner/src/thread/web/`.
- `ThreadPendingApprovalDto` (`apps/web/lib/thread-types.ts`) and `ThreadApprovalCard.vue`.
  - Target: `webExposure?: true`, and a Badge like the `unsandboxed` one.

### API: project web settings (US-002)

- `PATCH /projects/:slug` (the existing route, `project.update`, approval-gated as today) accepts:
  - `webEnabled`: a boolean;
  - `webSearchBackend`: `'tavily' | 'brave' | 'exa' | 'searxng'`, or `null`;
  - `webSearchBaseUrl`: a string, or `null`.

  The DTO messages are `common.validation.isBoolean`, `common.validation.isIn` and `common.validation.isUrl`.
- `webSearchBaseUrl` must be an `http` or `https` URL of at most 2048 characters. The TLD is not required, so a private host such as `http://searx.lan:8080` is allowed.
- Cross-field rules in `ProjectsService.update`, applied only when the patch carries `webSearchBackend` or `webSearchBaseUrl`:
  - A non-null `webSearchBaseUrl` whose effective backend (the patch's, else the stored one) is not `searxng` answers 400 with message key `projects.webSearchBaseUrlNeedsSearxng` (en + zh).
  - A patch that sets `webSearchBackend` to a value other than `searxng` (including `null`) also stores `webSearchBaseUrl` null.

  A patch carrying neither `webSearchBackend` nor `webSearchBaseUrl` leaves those two columns unchanged.
  `webEnabled` is updated independently when supplied and otherwise remains unchanged. A patch carrying
  none of the three web fields leaves all three columns unchanged.
- `GET /projects/:slug` and the PATCH response carry the three fields.

### API: search key status (US-003)

`GET /projects/:slug/provider-credentials/status/:providerId` lives on `ProjectProviderCredentialsController`, with `ProjectMembershipGuard` + `RequiresGuard` and `@Requires('project.credential.read')`. A `providerId` failing `PROVIDER_ID_PATTERN` answers 400.

It answers `{ status: 'available' | 'missing' | 'vault_off' }`, through a new `ProviderCredentialsService.keyStatus(projectId, providerId)`:
- `vault_off` when `isEnabled()` is false;
- `available` when `resolve({ projectId, repoId: null, providerId })` returns a credential;
- `missing` otherwise.

It reads the PROJECT then GLOBAL chain only, so a REPO-scoped key does not count. A REPO thread can still use one at run time. The body carries no id, name, fingerprint or key.

### API: placement (US-004)

`withThreadWeb(thread, capabilities, projectWeb)` returns the thread unchanged unless all of these hold:
- `thread.action === 'SESSION'`;
- `thread.backend.kind === 'native'`;
- `thread.kind` is `REPO`, `PROJECT` or absent (absent means REPO);
- `capabilities.threadWeb === true`;
- `projectWeb?.webEnabled === true`.

When they hold, it returns the thread with:
- `web: { search: { backend } }` for `tavily`, `brave` or `exa`;
- `web: { search: { backend: 'searxng', baseUrl } }` for `searxng` with a stored base URL;
- `web: {}` for `searxng` with no stored base URL, a null backend, or a stored backend not in `THREAD_WEB_SEARCH_BACKENDS`.

A stored base URL is sent only with `searxng`. `findProjectWeb(job.projectId)` is read only after the cheap checks pass. No key, credential id or account is ever placed in the block.

### Runner: assign parsing (US-006)

`cleanThreadWeb(raw, ctx)`, where `ctx = { kind, backendKind, action }`, returns a `ThreadWebAssign` or `null`. `parseAssign` answers `{ ok: false, detail: 'web' }` on `null`.

It refuses:
- a `web` on a WORKSPACE thread, an `acp` backend or a non-SESSION action;
- a `web` that is not an object;
- an unknown key in `web` or `search`;
- a backend outside `THREAD_WEB_SEARCH_BACKENDS`;
- a `searxng` search with no `baseUrl`;
- a `baseUrl` on a backend other than `searxng`;
- a `baseUrl` that is not an `http:` or `https:` URL, or is longer than 2048 characters.

### Runner: exposure store and remote hosts (US-007)

New modules in `apps/runner/src/thread/web/`:

`remote-hosts.ts`: `remoteHostsForThread(thread: ThreadAssign, worktree: string, git: Git, onWarn: (message: string) => void): Promise<readonly string[]>`.
- REPO: `git.ok(['remote', '-v'], { cwd: worktree })`, parsed with `gitRemoteHostsOf`. When git rejects, it calls `onWarn` once and answers `[]`, so the default exposed list still applies.
- PROJECT: `remoteUrlHost` of each `projectRepos[].cloneUrl`, with nulls dropped, deduped, in first-seen order.
- WORKSPACE: `[]` with no git call.

`exposure-store.ts`: `createThreadExposureStore(homeDir: string, now: () => Date, onWarn: (message: string) => void): ThreadExposureStore`, with:
- `load(threadId): Promise<WebExposureSnapshot | undefined>`;
- `persist(threadId, exposure: WebExposure): ExposurePersistence`, where `ExposurePersistence = { flush(): Promise<void>; stop(): Promise<void> }`.

How it reads and writes:
- The file is `join(threadTranscriptDir(homeDir, threadId), 'web-exposure.json')`.
- Each exposure change queues a write of the latest snapshot. Writes run one at a time in change order, so a later snapshot never lands before an earlier one.
- Each write first creates the directory (`recursive`, mode `0o700`), then writes a temp file in the same directory with mode `0o600`, then renames it over the file. A change before nax-agent's first transcript save is therefore persisted.
- `flush()` resolves once every queued write has settled.
- `stop()` unsubscribes, then flushes.
- A failed write calls `onWarn` and is not thrown. The next change writes the latest snapshot again.
- No file: `undefined` (a fresh exposure).
- An unreadable, unparsable or wrong-shaped file: `{ exposedAt: now().toISOString(), seenUrls: [], searches: 0 }`. That is exposed, failing closed.
- The module exports no delete.

### Runner: session factory (US-008, US-009)

New module `apps/runner/src/thread/web/session-web.ts`. It holds:
- `THREAD_WEB_LIMITS = { maxResults: 8, fetch: { maxBytes: 200000, timeoutMs: 15000 } }`;
- `selectSearchBackend(...)` (US-008);
- `buildThreadWeb(...)` (US-009).

`ThreadSessionFactory.open` builds web pieces for a native thread when `input.web` is present, after `credentialSource`. The job run passes `input.web` whenever the thread has `web`, or its stored exposure is exposed (US-010).

1. Search (US-008), from `thread.web?.search`:
   - `tavily`, `brave` or `exa`:
     - if `providerKeys?.granted(backend)` resolves true: `createSearchBackend({ id: backend, apiKey: () => providerKeys.key?.(backend) ?? Promise.resolve(undefined) })`, and `search: 'on'`;
     - if it resolves false or rejects, or there are no `providerKeys`: no backend, and `search: 'no_key'`.
   - `searxng`: `createSearchBackend({ id: 'searxng', baseUrl })` and `search: 'on'`. `granted` is not consulted.
   - No `search` block, or no `thread.web` at all: no backend, and `search: 'off'`.
   - A `createSearchBackend` that throws: no backend, and `search: 'off'`. The open goes on.
2. Pieces (US-009): `createSessionWeb({ search?, searchBaseUrl? (searxng only), maxResults: 8, fetch: { maxBytes: 200000, timeoutMs: 15000 }, remoteHosts: input.web.remoteHosts, snapshot: input.web.snapshot })`.
   - `sandbox` and `exposedAllowedDomains` stay unset, so nax-agent's defaults apply. koda configures no sandbox list today, and an absent list already means an unrestricted network.
3. Native backend options (US-009):
   - `sandbox: web.sandbox`;
   - `hostPorts` gains `webExposure: web.guard` beside the existing `protectedPaths`;
   - `toolProviders: [web.provider]` only when `thread.web` is present. An exposed thread without `web` gets the guard and the sandbox, and no tools.
4. The ok result carries `web: { exposure: web.exposure, search }`.

An ACP thread, or an open without `input.web`, builds the native options exactly as today.

### Runner: job run (US-010, US-011)

New module `apps/runner/src/thread/web/thread-web-run.ts` holds the helpers. `ThreadJobRun` only calls them.

US-010, keys and open input:
- `providerKeysFor` adds `key: (providerId) => this.halted ? Promise.resolve(undefined) : credentials.providerKey(row, providerId)` when `credentials.providerKey` exists.
- For a native REPO or PROJECT thread, before each `sessions.open`, `prepareThreadWeb(...)`:
  - loads `store.load(thread.threadId)`;
  - resolves `remoteHostsForThread`, with its warning going to `this.deps.log.warn` (an operator log line, not a job-log line);
  - answers `{ remoteHosts, snapshot }` when `thread.web` is present or the snapshot is exposed, and `undefined` otherwise.
- The answer is passed as `web` to `sessions.open`.
- The store is `createThreadExposureStore(this.deps.host.homeDir, () => this.deps.now(), warn)`, where `warn` writes to `this.deps.log.warn`.

US-011, after an ok open with `web`:
- `trackThreadWeb(...)` keeps the exposure, calls `store.persist(threadId, exposure)`, and awaits its `stop()` when the session closes.
- When `search === 'no_key'`, it writes one job-log warning through `this.events.lifecycle('warn', ...)`: `web search off: add a "<backend>" key to the koda vault for this project`.
- Before `session.send(text)` in `runTurn`, when the run holds an exposure: `exposure.recordUrls(extractWebUrls(text))`.
  - Both `runTurn` callers carry message text from the thread: the initial message (start) and `THREAD_INPUT` (`applyInput`).
  - Model output and tool results never reach `recordUrls`.

### Web (US-012, US-013, US-014)

US-012, `ThreadApprovalCard.vue`:
- It shows a Badge with `data-testid="thread-approval-web-exposure"` and `t('fleet.threads.approval.webExposure')` when `approval.webExposure` is true.
- The text is en `web exposure`, zh `网页暴露`.
- It uses the variant the `unsandboxed` Badge uses.

US-013, `SettingsWebCard.vue`:
- It takes `project` (`slug`, `webEnabled`, `webSearchBackend`, `webSearchBaseUrl`) and emits `saved`.
- Its controls are disabled unless `useProjectPermissions(slug).can('project.update')`.
- Every change calls `$api.patch(apiPath`/projects/${slug}`, body)` with only the changed fields:
  - a switch saves `webEnabled`;
  - a backend select (None, Tavily, Brave, Exa, SearXNG) saves `webSearchBackend`, with None saved as `null`;
  - a base URL form shows only for SearXNG. It is validated with vee-validate and zod (an http or https URL), with the i18n message `projects.settings.web.baseUrlInvalid`.
- For tavily, brave or exa, and only when `can('project.credential.read')`, it calls `$api.get(apiPath`/projects/${slug}/provider-credentials/status/${backend}`)` and shows:
  - `available`: `projects.settings.web.keyAvailable`;
  - `missing`: `projects.settings.web.keyMissing`, with a link to `?tab=provider-keys`;
  - `vault_off`: `projects.settings.web.vaultOff`.
- A failed PATCH shows an error toast and puts the control back to its previous value.
- Its copy says web applies to native threads only, and that a thread that has read the web asks before push, unsandboxed commands and unseen URLs.

US-014, page wiring: `[project]/settings.vue` renders `SettingsWebCard` on the `project` tab, after the details card and before `SettingsDangerZoneCard`, once the project has loaded. It widens `ProjectDetails` with the three web fields and refreshes the project on `saved`.

### Failure Handling

| Case | Behaviour | Story |
| ---- | --------- | ----- |
| No vault grant for the backend at open | Fetch-only session and one lifecycle warning naming the provider id. The thread runs. | US-008, US-011 |
| Vault grant lookup rejects at open | Same as no grant. | US-008 |
| `createSearchBackend` throws | No search (`'off'`). The thread opens. | US-008 |
| Key revoked or disabled mid-session | The next search after the cached grant's lease runs out (at most 10 minutes) gets no key. nax-agent fails that one search as a tool error; fetch and the session continue. | US-008 (passes the key function), nax-agent (tool error) |
| Run halted | `key()` answers `undefined` without asking the broker. | US-010 |
| `git remote -v` fails in a REPO worktree | One warning, and `remoteHosts: []`, so only the default exposed list applies. | US-007, US-010 |
| `web-exposure.json` missing | Fresh exposure. | US-007 |
| `web-exposure.json` unreadable, unparsable or wrong-shaped | Exposed snapshot (fail closed). | US-007 |
| Exposure write fails | One warning. The session continues, and the next change writes the latest snapshot. | US-007 |
| Exposure change before the transcript directory exists | The write creates the directory. | US-007 |
| Project turns web off after a thread was exposed | Guard and sandbox stay on; no web tools. | US-009, US-010 |
| Malformed `web` block on the ASSIGN | `parseAssign` refuses the ASSIGN with detail `web`. | US-006 |
| Runner without `threadWeb` | No `web` block is sent. | US-004 |
| `searxng` with no stored base URL | Placement sends `web: {}` (fetch only). | US-004 |
| Stored backend not in the list | `web: {}` (fetch only). | US-004 |
| Base URL on a non-searxng backend | PATCH answers 400 `projects.webSearchBaseUrlNeedsSearxng`. | US-002 |
| Vault off | Status `vault_off`. At run time the grant fails, so the session is fetch only. | US-003 |

## Out of Scope

- Web tools for ACP threads. Their agents bring their own.
- Web tools for WORKSPACE (personal) threads.
- Web tools for `nax run`, story, bot or subagent sessions. nax keeps its chat-only rule.
- Images (G2b), MCP (G2c) and steer (G2d) for native threads.
- Project settings for search limits (results per search, fetch size or timeout). nax chat's defaults apply.
- A koda sandbox allowlist setting. koda configures none today, and web only adds the narrowing after exposure.
- Revoking a search key faster than the runner's cached grant lease (10 minutes). Model keys behave the same.
- Restricting which origin a project admin may set as the searxng base URL. A `project.update` holder is trusted to choose the one origin that nax-agent exempts from the fetch address check, including a private host.
- Separating koda's assistant-action delivery notes from the person's text in an initial message. URLs in those notes, which are outcomes of actions the person approved, are recorded as seen along with the person's own.
- Recording URLs from a person's answer to a pending question (`THREAD_ANSWER`) as seen. Only message text is recorded, so fetching a URL first typed in an answer asks; this fails safe.
- US-007 only: a test of the rewrite after a failed exposure write. The queue writes the latest snapshot on the next change.
- A new thread-stream line type or a thread-page banner for the missing-key notice. It is a job-log warning only.
- Relaxing the exposure guard's asks for `full` mode.
- Showing REPO-scoped search keys in the settings key status. The status reads the PROJECT and GLOBAL chain only.
- Redacting userinfo in a stored `webSearchBaseUrl`. The admin chooses the URL, and it is shown back as stored.
- A CLI command for project web settings. Only `openapi.json` is regenerated, because the generated CLI client is gitignored and CI's `generate:cli` rebuilds it.
- Updating `.nax/mono/apps/runner/context.md` for the 0.95.0 pin. `.nax/` is read-only to the run, so the maintainer updates it and runs `nax generate` after merge.
- Deploying the runner (`bun install` and a kickstart on the host) and the live check on koda-test.
- Pruning `web-exposure.json` files of deleted threads. They go with the thread's transcript directory.
- US-008 only: testing nax-agent's own tool-error answer for a key function that answers `undefined`. nax-agent 0.95.0 owns and tests that; this story asserts that koda passes the function.
- US-007 only: a crash between the temp-file write and the rename. The previous file stays, which is the atomic-write guarantee this story relies on.

## Stories

### US-001: Protocol web block, backend list mirror and the threadWeb capability

No dependencies. Workdir: `apps/api`.

This story adds:
- `ThreadWebSearchBackend`, `ThreadWebAssign`, `THREAD_WEB_SEARCH_BACKENDS` and `ThreadAssign.web` to `packages/fleet-protocol/src/threads.ts`;
- `RunnerCapabilities.threadWeb` to `packages/fleet-protocol/src/index.ts`;
- the API mirror of `THREAD_WEB_SEARCH_BACKENDS` in `thread-jobs.ts`;
- the strict `threadWeb` check in `parseCapabilitiesCore`.

### US-002: Project web settings

No dependencies. Workdir: `apps/api`.

This story:
- adds the three `Project` columns and migration `20261221120000_project_web_settings`;
- carries the columns through the domain (as optional fields), the repository, the update DTO, the service and the response DTO;
- adds the cross-field rules with the `projects.webSearchBaseUrlNeedsSearxng` key (en + zh);
- runs `bun run generate` from the repo root.

### US-003: Search key status route

No dependencies. Workdir: `apps/api`.

This story:
- adds `ProviderCredentialsService.keyStatus`;
- adds `GET /projects/:slug/provider-credentials/status/:providerId` to `ProjectProviderCredentialsController`, with a `ProviderKeyStatusDto` (`status`);
- runs `bun run generate` from the repo root.

### US-004: Placement attaches the web block

Depends on US-001, US-002. Workdir: `apps/api`.

This story:
- adds `withThreadWeb` and `ProjectWebSettings` in `thread-web-assign.ts`;
- adds `findProjectWeb` on the fleet job repository interface and its Prisma implementation;
- chains `withThreadWeb` into `PlacementService.assign`.

### US-005: webExposure on thread approvals

No dependencies. Workdir: `apps/api`.

This story carries `webExposure?: true` from the runner's `approval_requested` line through ingest, `readPendingApprovals` and `ThreadPendingApprovalDto`, exactly like `unsandboxed`. It then runs `bun run generate` from the repo root.

### US-006: Runner on nax-agent 0.95.0, web block parsing and capability

Depends on US-001. Workdir: `apps/runner`.

This story:
- pins `@nathapp/nax-agent` and `@nathapp/nax-agent-acp` to exactly `0.95.0` and runs `bun install`;
- adds `cleanThreadWeb` in `assign-web.ts` and calls it from `parseAssign`;
- advertises `threadWeb: true` from `NaxCapabilityProbe`.

Any call site 0.95.0 breaks is fixed here.

### US-007: Exposure store and remote hosts

Depends on US-006. Workdir: `apps/runner`.

This story adds `exposure-store.ts` and `remote-hosts.ts` under `apps/runner/src/thread/web/`, as in Design.

### US-008: Search backend selection in the session factory

Depends on US-006. Workdir: `apps/runner`.

This story:
- creates `apps/runner/src/thread/web/session-web.ts` with `THREAD_WEB_LIMITS` and `selectSearchBackend`;
- extends `ThreadProviderKeys` (`key?`), `OpenThreadSessionOptions` (`web?`), `OpenThreadSessionResult` (`web?`) and `AgentSessionFactory` (`createSearchBackend?`, `createSessionWeb?`);
- implements step 1 of "Runner: session factory", with the result's `web.search`.

### US-009: Session web pieces wired into the native backend

Depends on US-008. Workdir: `apps/runner`.

This story adds `buildThreadWeb` to `session-web.ts` and implements steps 2 to 4 of "Runner: session factory": the `createSessionWeb` call, the native options, guard-only for an exposed thread without `web`, and the result's `web.exposure`.

### US-010: Job run: key lookup and web input at open

Depends on US-007, US-009. Workdir: `apps/runner`.

This story:
- adds `providerKey` to `JobCredentials` and `CredentialBroker`;
- creates `apps/runner/src/thread/web/thread-web-run.ts` with `prepareThreadWeb`;
- adds `key` to `providerKeysFor`;
- passes `web` to both `sessions.open` paths.

### US-011: Job run: exposure persistence, typed URLs and the missing-key warning

Depends on US-010. Workdir: `apps/runner`.

This story adds `trackThreadWeb` to `thread-web-run.ts` and calls it after an ok open. It also records URLs in `runTurn` and writes the missing-key warning.

### US-012: Web exposure tag on approval cards

Depends on US-005. Workdir: `apps/web`.

This story adds:
- `webExposure?: true` to `ThreadPendingApprovalDto` in `thread-types.ts`;
- the Badge in `ThreadApprovalCard.vue`;
- the `fleet.threads.approval.webExposure` key in en and zh.

### US-013: Settings web card

Depends on US-002, US-003. Workdir: `apps/web`.

This story adds `SettingsWebCard.vue` and its `projects.settings.web.*` keys (en + zh), as in Design.

### US-014: Settings page renders the web card

Depends on US-013. Workdir: `apps/web`.

This story renders `SettingsWebCard` on the `project` tab of `[project]/settings.vue`, widens `ProjectDetails`, and refreshes the project on `saved`.

### Context Files

**US-001**
- `apps/api/src/fleet/common/thread-jobs.spec.ts`
- `apps/api/src/fleet/common/capabilities-thread.spec.ts`
- `apps/api/src/fleet/jobs/placement.service.ts`

**US-002**
- `apps/api/src/projects/projects.controller.ts`
- `apps/api/src/projects/projects.service.spec.ts`
- `apps/api/src/i18n/en/common.json`
- `apps/api/test/integration/projects/project-membership-gate.integration.spec.ts`

**US-003**
- `apps/api/src/fleet/provider-credentials/provider-credential.domain.ts`
- `apps/api/src/fleet/provider-credentials/dto/provider-credential.dto.ts`
- `apps/api/test/integration/fleet-provider-credentials-create.integration.spec.ts`

**US-004**
- `apps/api/src/fleet/jobs/project-repos-assign.ts`
- `apps/api/test/integration/fleet/fleet-project-thread-placement.integration.spec.ts`
- `packages/fleet-protocol/src/threads.ts`

**US-005**
- `apps/api/src/fleet/threads/ingest/thread-line.spec.ts`
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.spec.ts`

**US-006**
- `apps/runner/src/supervisor/assign-parser.spec.ts`
- `packages/fleet-protocol/src/threads.ts`

**US-007**
- `apps/runner/src/thread/thread-paths.ts`
- `apps/runner/src/executor/git.ts`

**US-008**
- `apps/runner/test/unit/thread-session-factory.spec.ts`
- `apps/runner/test/unit/thread-provider-credentials.spec.ts`

**US-009**
- `apps/runner/src/thread/web/session-web.ts` — created by US-008, extended here
- `apps/runner/test/unit/thread-session-factory-approval.spec.ts`

**US-010**
- `apps/runner/src/thread/web/exposure-store.ts` — created by US-007, used here
- `apps/runner/src/thread/web/remote-hosts.ts` — created by US-007, used here
- `apps/runner/test/unit/thread-job-run-project.spec.ts`
- `apps/runner/test/unit/thread-provider-credentials.spec.ts`

**US-011**
- `apps/runner/src/thread/web/thread-web-run.ts` — created by US-010, extended here
- `apps/runner/src/thread/web/exposure-store.ts` — created by US-007, used here
- `apps/runner/test/unit/thread-job-run-turns.spec.ts`
- `apps/runner/test/unit/thread-job-run-commands.spec.ts`

**US-012**
- `apps/web/tests/components/thread-approval-card.spec.ts`

**US-013**
- `apps/web/components/SettingsProviderKeysCard.vue`
- `apps/web/composables/usePermissions.ts`
- `apps/web/lib/settings-tabs.ts`
- `apps/web/tests/components/settings-project-card.spec.ts`

**US-014**
- `apps/web/components/SettingsWebCard.vue` — created by US-013, rendered here
- `apps/web/tests/pages/settings-tabs.spec.ts`

### Creates

**US-001**
- (no new files)

**US-002**
- `apps/api/prisma/migrations/20261221120000_project_web_settings/migration.sql`

**US-003**
- `apps/api/src/fleet/provider-credentials/dto/provider-key-status.dto.ts`
- `apps/api/test/integration/fleet-provider-credentials-status.integration.spec.ts`

**US-004**
- `apps/api/src/fleet/jobs/thread-web-assign.ts`
- `apps/api/src/fleet/jobs/thread-web-assign.spec.ts`

**US-005**
- (no new files)

**US-006**
- `apps/runner/src/supervisor/assign-web.ts`
- `apps/runner/src/supervisor/assign-web.spec.ts`

**US-007**
- `apps/runner/src/thread/web/exposure-store.ts`
- `apps/runner/src/thread/web/exposure-store.spec.ts`
- `apps/runner/src/thread/web/remote-hosts.ts`
- `apps/runner/src/thread/web/remote-hosts.spec.ts`

**US-008**
- `apps/runner/src/thread/web/session-web.ts`
- `apps/runner/test/unit/thread-session-factory-search.spec.ts`

**US-009**
- `apps/runner/test/unit/thread-session-factory-web.spec.ts`

**US-010**
- `apps/runner/src/thread/web/thread-web-run.ts`
- `apps/runner/test/unit/thread-job-run-web-open.spec.ts`

**US-011**
- `apps/runner/test/unit/thread-job-run-web-track.spec.ts`

**US-012**
- (no new files)

**US-013**
- `apps/web/components/SettingsWebCard.vue`
- `apps/web/tests/components/settings-web-card.spec.ts`

**US-014**
- `apps/web/tests/pages/settings-web-tab.spec.ts`

### Modifies

**US-001**
- `packages/fleet-protocol/src/threads.ts` — adds ThreadWebSearchBackend, ThreadWebAssign, THREAD_WEB_SEARCH_BACKENDS and the optional ThreadAssign.web field.
- `packages/fleet-protocol/src/index.ts` — adds the optional RunnerCapabilities.threadWeb flag.
- `apps/api/src/fleet/common/thread-jobs.ts` — adds the THREAD_WEB_SEARCH_BACKENDS mirror.
- `apps/api/src/fleet/common/capabilities-core.ts` — validates threadWeb strictly and keeps it on the parsed capabilities.

**US-002**
- `apps/api/prisma/schema.prisma` — adds webEnabled, webSearchBackend and webSearchBaseUrl to model Project.
- `apps/api/src/projects/domain/project.domain.ts` — adds the three fields as optional, as brief is, so existing typed literals stay valid.
- `apps/api/src/projects/prisma-project.repository.ts` — maps and updates the three fields.
- `apps/api/src/projects/dto/update-project.dto.ts` — adds the three optional, validated fields.
- `apps/api/src/projects/dto/project-response.dto.ts` — adds the three fields to the response, mapped in from() with false or null defaults.
- `apps/api/src/projects/projects.service.ts` — passes the fields to updateBySlug and applies the cross-field rules.
- `apps/api/src/i18n/en/projects.json` — adds webSearchBaseUrlNeedsSearxng.
- `apps/api/src/i18n/zh/projects.json` — adds webSearchBaseUrlNeedsSearxng.
- `openapi.json` — regenerated for the three project fields.

**US-003**
- `apps/api/src/fleet/provider-credentials/project-provider-credentials.controller.ts` — adds the status route.
- `apps/api/src/fleet/provider-credentials/provider-credentials.service.ts` — adds keyStatus over isEnabled and resolve.
- `openapi.json` — regenerated for the status route.

**US-004**
- `apps/api/src/fleet/jobs/placement.service.ts` — chains withThreadWeb into the ASSIGN build in assign().
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts` — adds findProjectWeb.
- `apps/api/src/fleet/jobs/domain/fleet-job.domain.ts` — declares findProjectWeb on the repository interface beside findThreadAssign.

**US-005**
- `apps/api/src/fleet/threads/ingest/thread-line.ts` — keeps webExposure true on an approval_requested line, as it keeps unsandboxed.
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts` — stores webExposure on the pending approval.
- `apps/api/src/fleet/threads/domain/pending-approvals.ts` — reads webExposure back in readPendingApprovals.
- `apps/api/src/fleet/threads/dto/thread.dto.ts` — adds webExposure to ThreadPendingApprovalDto.
- `openapi.json` — regenerated for ThreadPendingApprovalDto.webExposure.

**US-006**
- `apps/runner/package.json` — pins @nathapp/nax-agent and @nathapp/nax-agent-acp to exactly 0.95.0.
- `bun.lock` — lockfile update from bun install for that pin.
- `apps/runner/src/supervisor/assign-parser.ts` — calls cleanThreadWeb and copies thread.web onto the parsed ThreadAssign.
- `apps/runner/src/capabilities/nax-probe.ts` — advertises threadWeb true.
- `apps/runner/src/capabilities/nax-probe.spec.ts` — its two deep-equal capability expectations (the blocks listing kodaTools true and projectCode true) gain threadWeb true; every other key stays.

**US-007**
None. Both modules are new files.

**US-008**
- `apps/runner/src/thread/session-factory.ts` — extends ThreadProviderKeys, OpenThreadSessionOptions, OpenThreadSessionResult and AgentSessionFactory, and selects the search backend in the native open.

**US-009**
- `apps/runner/src/thread/session-factory.ts` — calls buildThreadWeb in the native open and spreads its sandbox, tool provider and guard into the native backend options.

**US-010**
- `apps/runner/src/credentials/broker.ts` — adds providerKey to JobCredentials and CredentialBroker.
- `apps/runner/src/thread/thread-job-run.ts` — adds key to providerKeysFor and the prepareThreadWeb result as web on both sessions.open calls.

**US-011**
- `apps/runner/src/thread/thread-job-run.ts` — calls trackThreadWeb after an ok open, stops it at session close, and records typed URLs in runTurn.

**US-012**
- `apps/web/lib/thread-types.ts` — adds webExposure to ThreadPendingApprovalDto.
- `apps/web/components/fleet/threads/ThreadApprovalCard.vue` — adds the web exposure Badge.
- `apps/web/i18n/locales/en.json` — adds fleet.threads.approval.webExposure.
- `apps/web/i18n/locales/zh.json` — adds fleet.threads.approval.webExposure.

**US-013**
- `apps/web/i18n/locales/en.json` — adds the projects.settings.web keys.
- `apps/web/i18n/locales/zh.json` — adds the projects.settings.web keys.

**US-014**
- `apps/web/pages/[project]/settings.vue` — renders SettingsWebCard on the project tab and widens ProjectDetails with the three web fields.

### Seams

- **US-004 placement.** Its integration AC enters at `PlacementService.placeJob` for a queued native THREAD job. The fixture has a web-enabled project and a runner whose stored capabilities carry `threadWeb: true`. The AC asserts the ASSIGN command payload's `thread.web`, proving `withThreadWeb` and `findProjectWeb` are wired.
- **US-008 and US-009 factory.** Their ACs spy the injected `createSearchBackend` and `createSessionWeb` and enter at `ThreadSessionFactory.open`.
- **US-010 job run.** Its ACs enter at `ThreadJobRun.start` with an ASSIGN carrying `thread.web`. They assert the `sessions.open` input and the broker's `providerKey` call through the `key` function, proving US-007's store and hosts are reached.
- **US-011 job run.** Its ACs enter at `ThreadJobRun.start` (initial message) and at the `THREAD_INPUT` command handler. They assert the stored file and `hasSeen` before `session.send`.
- **US-012, US-013 and US-014.** The web tests stub `$api` and assert the exact paths and bodies:
  - `PATCH /projects/:slug` with the web fields;
  - `GET /projects/:slug/provider-credentials/status/:providerId`;
  - the `webExposure` field on a pending approval.

## Acceptance Criteria

### US-001

1. [unit] The API's `THREAD_WEB_SEARCH_BACKENDS` deep-equals the `THREAD_WEB_SEARCH_BACKENDS` exported by `@nathapp/fleet-protocol`.
2. [unit] The API's `THREAD_WEB_SEARCH_BACKENDS` equals `['tavily', 'brave', 'exa', 'searxng']`.
3. [unit] `parseCapabilitiesCore` given an otherwise valid report with `threadWeb: true` returns capabilities whose `threadWeb` is `true`.
4. [unit] `parseCapabilitiesCore` given a valid report without `threadWeb` returns capabilities with no `threadWeb` property.
5. [unit] `parseCapabilitiesCore` given `threadWeb: 'yes'` throws `CapabilityValidationError` naming `threadWeb`.

Verification note: `bun run type-check` from the repo root compiles every `ThreadAssign` and `RunnerCapabilities` consumer with the new optional fields.

### US-002

1. [integration] A project created through `POST /api/projects` answers `GET /api/projects/:slug` with `webEnabled` false, `webSearchBackend` null and `webSearchBaseUrl` null.
2. [integration] `PATCH /api/projects/:slug` with `{ webEnabled: true, webSearchBackend: 'tavily' }` by a holder of `project.update` answers 200 with `webEnabled` true and `webSearchBackend` `'tavily'`.
3. [integration] `PATCH /api/projects/:slug` with `{ webSearchBackend: 'searxng', webSearchBaseUrl: 'http://searx.lan:8080' }` answers 200 with `webSearchBaseUrl` `'http://searx.lan:8080'`.
4. [integration] `PATCH /api/projects/:slug` with `webSearchBackend: 'google'` answers 400.
5. [integration] `PATCH /api/projects/:slug` with `{ webSearchBackend: 'searxng', webSearchBaseUrl: 'ftp://searx.lan' }` answers 400.
6. [integration] `PATCH /api/projects/:slug` with `webSearchBackend: 'searxng'` and a 2049-character `https` `webSearchBaseUrl` answers 400.
7. [integration] `PATCH /api/projects/:slug` with only `{ webSearchBaseUrl: 'https://search.example.com' }` on a project whose stored backend is `'tavily'` answers 400 with message key `projects.webSearchBaseUrlNeedsSearxng`.
8. [integration] `PATCH /api/projects/:slug` with `{ webSearchBackend: 'brave' }` on a project storing `searxng` and a base URL answers 200 with `webSearchBaseUrl` null.
9. [integration] `PATCH /api/projects/:slug` with `{ webSearchBackend: null }` answers 200 with `webSearchBackend` null.
10. [integration] `PATCH /api/projects/:slug` with `{ name: 'Renamed' }` on a project storing `searxng` and a base URL leaves `webSearchBaseUrl` unchanged.
11. [integration] `PATCH /api/projects/:slug` with `{ webEnabled: 'yes' }` answers 400.
12. [integration] `PATCH /api/projects/:slug` with `{ webEnabled: true }` by a project member without `project.update` answers 403.
13. [integration] `PATCH /api/projects/:slug` with `{ webSearchBackend: 'tavily', webSearchBaseUrl: 'https://search.example.com' }` answers 400 with message key `projects.webSearchBaseUrlNeedsSearxng`.

Verification note: from `apps/api`, `prisma migrate diff` from the migrations to the schema shows no change for the three columns. `bun run generate` from the repo root leaves `openapi.json` in sync. `bun run type-check:spec` passes with no existing `ProjectDomain` literal edited.

### US-003

1. [integration] `GET /api/projects/:slug/provider-credentials/status/tavily` with an active PROJECT key for `tavily` answers 200 with `status` `'available'`.
2. [integration] The same route with only an active GLOBAL `tavily` key answers `status` `'available'`.
3. [integration] The same route with no `tavily` key answers `status` `'missing'`.
4. [integration] The same route with only a disabled PROJECT `tavily` key answers `status` `'missing'`.
5. [integration] The same route with only a REPO-scoped `tavily` key on one of the project's repos answers `status` `'missing'`.
6. [unit] `ProviderCredentialsService.keyStatus` answers `'vault_off'` when `isEnabled()` is false, without calling `resolve`.
7. [integration] `GET /api/projects/:slug/provider-credentials/status/Bad%20Id` answers 400.
8. [integration] The route answers 403 for a project member without `project.credential.read`.
9. [integration] The 200 body's `data` object has exactly one property, `status`.

### US-004

1. [unit] `withThreadWeb` for a native SESSION REPO thread, capabilities `{ threadWeb: true }` and project web `{ webEnabled: true, webSearchBackend: 'tavily', webSearchBaseUrl: null }` returns the thread with `web` `{ search: { backend: 'tavily' } }`.
2. [unit] `withThreadWeb` for a native SESSION PROJECT thread with the same inputs returns `web` `{ search: { backend: 'tavily' } }`.
3. [unit] `withThreadWeb` with `webSearchBackend: null` returns `web` `{}`.
4. [unit] `withThreadWeb` with `webSearchBackend: 'searxng'` and `webSearchBaseUrl: 'http://searx.lan:8080'` returns `web` `{ search: { backend: 'searxng', baseUrl: 'http://searx.lan:8080' } }`.
5. [unit] `withThreadWeb` with `webSearchBackend: 'searxng'` and `webSearchBaseUrl: null` returns `web` `{}`.
6. [unit] `withThreadWeb` with `webSearchBackend: 'exa'` and a stored `webSearchBaseUrl` returns `web` `{ search: { backend: 'exa' } }`.
7. [unit] `withThreadWeb` with a stored `webSearchBackend: 'google'` returns `web` `{}`.
8. [unit] `withThreadWeb` returns the thread without `web` when capabilities lack `threadWeb`.
9. [unit] `withThreadWeb` returns the thread without `web` when `webEnabled` is false.
10. [unit] `withThreadWeb` returns the thread without `web` when the project web settings are `null`.
11. [unit] `withThreadWeb` returns the thread without `web` for an `acp` backend.
12. [unit] `withThreadWeb` returns the thread without `web` for kind `WORKSPACE`.
13. [unit] `withThreadWeb` returns the thread without `web` for action `PUBLISH`.
14. [integration] `PlacementService.placeJob` for a queued native REPO THREAD SESSION job in a project with `webEnabled` true and backend `tavily`, on a runner whose capabilities carry `threadWeb: true`, writes an ASSIGN command whose payload `thread.web` deep-equals `{ search: { backend: 'tavily' } }`.
15. [unit] `PlacementService` does not call `findProjectWeb` when placing an `acp` THREAD SESSION job on a runner with `threadWeb: true`.

### US-005

1. [unit] Parsing an `approval_requested` thread line with valid `tool`, `summary`, `expiresAt` and `webExposure: true` yields a line with `webExposure` true.
2. [unit] Parsing the same line with `webExposure: 'yes'` yields a line that keeps `tool` and has no `webExposure` property.
3. [unit] `readPendingApprovals` maps a stored JSON array whose entry has `webExposure: true` to an approval with `webExposure` true.
4. [integration] After the ingest repository stores an `approval_requested` line with `webExposure: true`, the thread's pending approval read back through the repository carries `webExposure` true.
5. [integration] An `approval_requested` line without `webExposure` is read back with no `webExposure` property.

Verification note: `bun run generate` from the repo root leaves `openapi.json` in sync.

### US-006

1. [unit] `NaxCapabilityProbe`'s report for a machine that passes today's probe carries `threadWeb: true`.
2. [unit] `parseAssign` for a native SESSION REPO thread with `web: {}` yields a parsed `thread.web` that deep-equals `{}`.
3. [unit] `parseAssign` for a native SESSION PROJECT thread with `web: { search: { backend: 'searxng', baseUrl: 'http://searx.lan:8080' } }` yields a parsed `thread.web` that deep-equals that block.
4. [unit] `parseAssign` answers `{ ok: false, detail: 'web' }` for `web: { search: { backend: 'google' } }`.
5. [unit] `parseAssign` answers `{ ok: false, detail: 'web' }` for `web: { search: { backend: 'searxng' } }`.
6. [unit] `parseAssign` answers `{ ok: false, detail: 'web' }` for `web: { search: { backend: 'tavily', baseUrl: 'https://x.example' } }`.
7. [unit] `parseAssign` answers `{ ok: false, detail: 'web' }` for a searxng `baseUrl` of `'file:///etc/passwd'`.
8. [unit] `parseAssign` answers `{ ok: false, detail: 'web' }` for a searxng `baseUrl` of 2049 characters.
9. [unit] `parseAssign` answers `{ ok: false, detail: 'web' }` for `web: {}` on a `WORKSPACE` thread.
10. [unit] `parseAssign` answers `{ ok: false, detail: 'web' }` for `web: {}` on an `acp` backend.
11. [unit] `parseAssign` answers `{ ok: false, detail: 'web' }` for `web: {}` on a `PUBLISH` action.
12. [unit] `parseAssign` answers `{ ok: false, detail: 'web' }` for `web: { search: { backend: 'tavily' }, apiKey: 'k' }`.
13. [unit] `parseAssign` for a thread without `web` yields a `thread` with no `web` property.

Verification note: `bun run type-check` and `bun run test` in `apps/runner` pass on 0.95.0, including `test/unit` and the fake-ACP-agent real-process spec.

### US-007

1. [unit] `createThreadExposureStore(home, now, warn).load('t1')` resolves `undefined` when no `web-exposure.json` exists for `t1`.
2. [unit] After `persist('t1', exposure)`, `exposure.markExposed(at)` and an awaited `flush()`, `load('t1')` resolves a snapshot whose `exposedAt` equals `at.toISOString()`.
3. [unit] After `persist('t1', exposure)`, `exposure.recordUrls(['https://example.com/a'])` and an awaited `flush()`, `load('t1')` resolves a snapshot whose `seenUrls` contains `'https://example.com/a'`.
4. [unit] With no transcript directory yet for `t1`, an exposure change followed by `flush()` creates `web-exposure.json` under `threadTranscriptDir(home, 't1')`.
5. [unit] Two exposure changes in a row, `markExposed` then `recordUrls(['https://example.com/b'])`, followed by `flush()`, leave a file whose snapshot's `seenUrls` contains `'https://example.com/b'`.
6. [unit] `load('t1')` on a file holding `{"exposedAt":` resolves `{ exposedAt: now().toISOString(), seenUrls: [], searches: 0 }`.
7. [unit] `load('t1')` on a file holding valid JSON with `seenUrls: 'x'` resolves `{ exposedAt: now().toISOString(), seenUrls: [], searches: 0 }`.
8. [unit] `load('t1')` when `web-exposure.json` is a directory (unreadable as a file) resolves `{ exposedAt: now().toISOString(), seenUrls: [], searches: 0 }`.
9. [unit] The file `persist` writes has mode `0o600`.
10. [unit] After an awaited `stop()`, a further exposure change leaves the stored file unchanged.
11. [unit] When the path of the thread's transcript directory is taken by a regular file, an exposure change followed by `flush()` calls `warn` once.
12. [unit] `remoteHostsForThread` for a REPO thread whose `git.ok(['remote', '-v'], ...)` answers an `origin	git@github.com:o/r.git (fetch)` line resolves `['github.com']`.
13. [unit] `remoteHostsForThread` for a REPO thread whose `git.ok` rejects resolves `[]`.
14. [unit] `remoteHostsForThread` for a PROJECT thread with `projectRepos` clone URLs `https://github.com/o/a.git`, `https://gitlab.example.com/o/b.git` and `https://github.com/o/c.git` resolves `['github.com', 'gitlab.example.com']`.
15. [unit] `remoteHostsForThread` for a WORKSPACE thread does not call `git`.

### US-008

1. [unit] `ThreadSessionFactory.open` for a native thread with `web: { search: { backend: 'tavily' } }`, `input.web` `{ remoteHosts: [] }` and `providerKeys.granted('tavily')` resolving true calls the injected `createSearchBackend` once with `id` `'tavily'`.
2. [unit] In that open, the `apiKey` the spied `createSearchBackend` received is a function.
3. [unit] In that open, `providerKeys.key` is not called before the open resolves.
4. [unit] For a tavily web thread opened with a grant, calling the `apiKey` function the spied `createSearchBackend` received resolves the value `providerKeys.key('tavily')` answers.
5. [unit] That open resolves `web.search` `'on'`.
6. [unit] With `providerKeys.granted('tavily')` resolving false, `createSearchBackend` is not called.
7. [unit] With `providerKeys.granted('tavily')` resolving false, the open resolves `web.search` `'no_key'`.
8. [unit] With `providerKeys.granted` rejecting, the open resolves `ok` true and `web.search` `'no_key'`.
9. [unit] With no `providerKeys`, a `tavily` web thread resolves `web.search` `'no_key'`.
10. [unit] For `web: { search: { backend: 'searxng', baseUrl: 'http://searx.lan:8080' } }`, `createSearchBackend` is called with `{ id: 'searxng', baseUrl: 'http://searx.lan:8080' }`.
11. [unit] For that searxng thread, `providerKeys.granted` is not called.
12. [unit] For `web: {}`, `createSearchBackend` is not called and the open resolves `web.search` `'off'`.
13. [unit] When the injected `createSearchBackend` throws, the open resolves `ok` true and `web.search` `'off'`.

### US-009

1. [unit] `ThreadSessionFactory.open` for a native thread with `web: {}` and `input.web` `{ remoteHosts: ['github.com'] }` passes native backend options whose `toolProviders` has length 1.
2. [unit] In that open, the native backend options carry a `sandbox` whose `network.allowedDomains` is `['*']`.
3. [unit] In that open, the native backend options' `hostPorts.webExposure` has an `assess` function.
4. [unit] In that open, the native backend options' `hostPorts.protectedPaths.credentialDir` is still `naxHome`.
5. [unit] In that open, the injected `createSessionWeb` receives `maxResults` 8.
6. [unit] In that open, `createSessionWeb` receives `fetch` `{ maxBytes: 200000, timeoutMs: 15000 }`.
7. [unit] In that open, `createSessionWeb` receives `remoteHosts` `['github.com']`.
8. [unit] For an open whose `input.web.snapshot` has `exposedAt` `'2026-12-01T00:00:00.000Z'`, the resolved `web.exposure.isExposed()` is true.
9. [unit] For a searxng thread with base URL `http://searx.lan:8080`, `createSessionWeb` receives `searchBaseUrl` `'http://searx.lan:8080'`.
10. [unit] For a native thread without `web` but with `input.web` carrying an exposed snapshot, the native backend options carry `hostPorts.webExposure`.
11. [unit] For that exposed thread without `web`, the native backend options have no `toolProviders` property.
12. [unit] For a native thread with no `input.web`, the native backend options have no `toolProviders`, no `sandbox` and no `hostPorts.webExposure`.
13. [unit] For a native thread with no `input.web`, the open result has no `web` property.
14. [unit] For an `acp` thread carrying `web: {}` and `input.web`, `createSessionWeb` is not called.

### US-010

1. [unit] `CredentialBroker.providerKey(job, 'tavily')` resolves `'k1'` when `providerKeyReply` answers `{ ok: true, key: 'k1', expiresAt, account }`.
2. [unit] `CredentialBroker.providerKey(job, 'tavily')` resolves `undefined` when `providerKeyReply` answers `{ ok: false, reason: 'revoked' }`.
3. [unit] `ThreadJobRun.start` for a REPO THREAD SESSION ASSIGN with `web: {}` calls `sessions.open` with `web.remoteHosts` equal to the hosts of the worktree's `git remote -v`.
4. [unit] `ThreadJobRun.start` for a PROJECT THREAD SESSION ASSIGN with `web: {}` and `projectRepos` on `github.com` calls `sessions.open` with `web.remoteHosts` `['github.com']`.
5. [unit] When the thread's `web-exposure.json` holds `exposedAt` `'2026-12-01T00:00:00.000Z'`, `sessions.open` receives `web.snapshot.exposedAt` `'2026-12-01T00:00:00.000Z'`.
6. [unit] `ThreadJobRun.start` for a native ASSIGN without `web` and no `web-exposure.json` calls `sessions.open` with no `web` property.
7. [unit] `ThreadJobRun.start` for a native ASSIGN without `web` whose `web-exposure.json` is exposed calls `sessions.open` with a `web` input.
8. [unit] The `providerKeys.key` function passed to `sessions.open` calls the broker's `providerKey` with the job row and `'tavily'`.
9. [unit] After the run is halted, that `key` function resolves `undefined`.
10. [unit] After the run is halted, calling that `key` function does not call the broker's `providerKey`.
11. [unit] For a REPO thread whose `git remote -v` fails, the run calls `deps.log.warn` once.
12. [unit] For a REPO thread whose `git remote -v` fails, the run calls `sessions.open` with `web.remoteHosts` `[]`.

### US-011

1. [unit] An exposure change after a web session opened through `ThreadJobRun.start` writes `web-exposure.json` under `threadTranscriptDir(homeDir, threadId)`.
2. [unit] For an initial message `see https://example.com/a`, the opened exposure's `hasSeen('https://example.com/a')` is true when `session.send` is called.
3. [unit] For a `THREAD_INPUT` command with text `read https://example.com/b`, `hasSeen('https://example.com/b')` is true when `session.send` is called for it.
4. [unit] For a session opened without `web`, `runTurn` calls `session.send` and records no URL anywhere.
5. [unit] When `sessions.open` resolves `web.search` `'no_key'` for backend `tavily`, the run calls `events.lifecycle('warn', ...)` exactly once with `web search off: add a "tavily" key to the koda vault for this project`.
6. [unit] When `sessions.open` resolves `web.search` `'on'`, the run writes no lifecycle warning starting with `web search off`.
7. [unit] When `sessions.open` resolves `web.search` `'off'`, the run writes no lifecycle warning starting with `web search off`.
8. [unit] After the session closes, an exposure change no longer writes `web-exposure.json`.

### US-012

1. [unit] `ThreadApprovalCard` with an approval carrying `webExposure: true` renders `data-testid="thread-approval-web-exposure"` with the text of `fleet.threads.approval.webExposure`.
2. [unit] `ThreadApprovalCard` with an approval without `webExposure` renders no `thread-approval-web-exposure` element.
3. [unit] `ThreadApprovalCard` with `unsandboxed: true` and `webExposure: true` renders both badges.
4. [unit] The en locale file defines `fleet.threads.approval.webExposure` as `'web exposure'`.
5. [unit] The zh locale file defines `fleet.threads.approval.webExposure` as `'网页暴露'`.

### US-013

1. [unit] Turning on the `SettingsWebCard` switch calls `$api.patch` on `/projects/<slug>` with body `{ webEnabled: true }`.
2. [unit] Choosing Tavily in the backend select calls `$api.patch` with body `{ webSearchBackend: 'tavily' }`.
3. [unit] Choosing None calls `$api.patch` with body `{ webSearchBackend: null }`.
4. [unit] The base URL input renders only while the selected backend is SearXNG.
5. [unit] Saving base URL `ftp://searx.lan` shows the text of `projects.settings.web.baseUrlInvalid`.
6. [unit] Saving base URL `ftp://searx.lan` makes no `$api.patch` call.
7. [unit] Saving base URL `http://searx.lan:8080` with SearXNG selected calls `$api.patch` with body `{ webSearchBaseUrl: 'http://searx.lan:8080' }`.
8. [unit] With backend `tavily` and `project.credential.read` held, the card calls `$api.get` on `/projects/<slug>/provider-credentials/status/tavily`.
9. [unit] A status `available` renders the text of `projects.settings.web.keyAvailable`.
10. [unit] A status `missing` renders a link whose target carries `tab=provider-keys`.
11. [unit] A status `vault_off` renders the text of `projects.settings.web.vaultOff`.
12. [unit] Without `project.credential.read`, the card makes no status call.
13. [unit] With backend `searxng`, the card makes no status call.
14. [unit] Without `project.update`, the switch is disabled.
15. [unit] A `$api.patch` that rejects with 403 returns the switch to its previous value.

### US-014

1. [unit] The `[project]/settings` page renders `SettingsWebCard` on the `project` tab once the project has loaded.
2. [unit] The page passes the loaded project's `webEnabled`, `webSearchBackend` and `webSearchBaseUrl` to `SettingsWebCard`.
3. [unit] A `saved` event from `SettingsWebCard` makes the page fetch `GET /projects/<slug>` again.
4. [unit] Every `projects.settings.web` key in the en locale file exists in the zh locale file.
