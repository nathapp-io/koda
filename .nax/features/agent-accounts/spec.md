# SPEC: Agent accounts (rename the Agents page, drop unused fields, a create flow that ends connected)

Closes: #609

## Summary

The global Agents page becomes **Agent accounts**: accounts that AI tools use to call koda over MCP or the CLI with
an API key. The page stops asking for and showing the fields no logic reads (capabilities, Max Concurrent Tickets).
Each row shows the account's projects and when its key was last used. The row menu is Rotate key / Pause or Resume /
Edit roles / Delete. Creating an account is three steps: name, then projects and a role in each, then the key
(shown once) with copy-paste setup for Claude Code, Codex and the CLI and a "waiting for first sign-in" check that
turns green when the key is first used. The thread form's "Agent" field becomes "Coding agent". The project
agents page becomes a read-only list that links to Settings → Members, the one place project access is granted.

The API gains `Agent.lastUsedAt`, written by the auth guard at most once a minute per agent, and a paused agent's
key stops working: the guard answers 403 `auth.agentPaused` until an admin resumes it.

## Motivation

"Agent" means three things in the UI: the Agents page (API-key accounts), the thread form's "Agent" (the Native,
Claude Code, Codex and Cursor backends) and nax's agent. On the Agents page (Round 4 UI/UX audit, R4-7):

- Create Agent does not say what it creates, asks for free-text capabilities and a "Max Concurrent Tickets" value,
  has no project step and gives no connect instructions.
- `Agent.capabilities` and `Agent.maxConcurrentTickets` are stored and shown but no logic reads them (the principal
  loader sets capabilities to `[]`; nothing enforces concurrency). The Capabilities column is empty on every row.
- Status is always "Active"; there is no last-used time.
- An agent gets project access in two places (project Settings → Members and the project agents page).
- The row "Actions" trigger looks like plain text.
- Pausing is inconsistent: `CombinedAuthGuard.tryApiKey` lets a `PAUSED` agent sign in ("operationally paused"),
  while `AgentAuthProvider.buildPrincipal` marks it `blacklisted` and `ActorPrincipalLoader` refuses it.

## Design

### Owner decisions (2026-12-12)

1. Rename the page **"Agent accounts"**; rename the thread form field **"Coding agent"**.
2. Remove capabilities and Max Concurrent Tickets from the web UI now; the schema columns, DTO fields and CLI flags
   stay (a later feature drops them unless ticket auto-assignment is built). `Project.autoAssign` has no web UI
   today, so nothing changes for it.
3. Create flow: name → projects and a role in each → the key, shown once, with copy-paste setup for Claude Code /
   Codex MCP config and the CLI environment variables → a "waiting for first sign-in" check that turns green.
4. Rows show projects, last used, and Rotate key / Pause (Resume) / Delete.
5. Project access only through Members; the project agents page becomes a read-only list linking there.
6. Built as a nax feature. `lastUsedAt` is a new column written (throttled) by the auth guard.
7. **Pause blocks API access**: a paused agent's key is refused until the agent is resumed. Nothing is deleted.

### Terms

- **Agent account**: an `Agent` row; it signs in with an API key (`Authorization: Bearer <key>`).
- **First sign-in**: the first request authenticated with the account's key; it sets `lastUsedAt` from null.
- **Pause / Resume**: `PATCH /agents/:slug` with `{ status: 'PAUSED' }` / `{ status: 'ACTIVE' }` (the existing route,
  key `agent.update`, approval-gated).

### Limits and constants

| Constant | Value | Home |
|:--|:--|:--|
| `AGENT_LAST_USED_WRITE_INTERVAL_MS` | `60_000` | `apps/api/src/auth/agent-last-used.ts` |
| `AGENT_PROJECT_ACCESS_READ_CAP` | `10_000` | `apps/api/src/agents/prisma-agent.repository.ts` |
| `FIRST_SIGN_IN_POLL_MS` | `5_000` | `apps/web/composables/useFirstSignIn.ts` |
| `FIRST_SIGN_IN_MAX_POLLS` | `120` (10 minutes) | `apps/web/composables/useFirstSignIn.ts` |
| `DEFAULT_AGENT_PROJECT_ROLE` | `'developer'` | `apps/web/composables/useCreateAgent.ts` |

### Schema and migration

`Agent` gains `lastUsedAt DateTime?` (no default; null means never used). Migration
`apps/api/prisma/migrations/20270113090000_agent_last_used_at/migration.sql`:

```sql
ALTER TABLE "Agent" ADD COLUMN "lastUsedAt" TIMESTAMP(3);
```

### Auth guard (API)

`CombinedAuthGuard.tryApiKey` returns `Promise<boolean | 'paused'>`. After `findAgentByKeyHash` answers an agent, it
applies these checks in order:

1. `status === 'OFFLINE'` → return `false` (unchanged: falls back to JWT, which answers 401).
2. `status === 'PAUSED'` → return `'paused'`. `request.user` is not set and `lastUsedAt` is not written.
   `canActivate` reads that result **after** its `try`/`catch` around `tryApiKey` (whose `catch` turns every throw into
   the 503 `auth.keyLookupUnavailable`) and throws
   `new AppException(HttpStatus.FORBIDDEN, {}, 'auth.agentPaused', HttpStatus.FORBIDDEN)`; no JWT fallback runs. Only
   `=== true` counts as an authenticated agent inside the `try`; `'paused'` is not truthy-tested there.
3. If `agent.lastUsedAt` is null or `now - lastUsedAt >= AGENT_LAST_USED_WRITE_INTERVAL_MS`, await
   `authRepo.touchAgentLastUsed(agent.id, now)`. A rejection is caught and logged, and the request still
   authenticates (fail-open: last-used is a display value, not an auth decision).
4. Build the principal and return `true` (unchanged).

`now` is `new Date()` read once per request. The `PAUSED agents may still authenticate` comment is replaced.

`PrismaAuthRepository.touchAgentLastUsed(agentId: string, now: Date): Promise<void>` runs one conditional write, so
concurrent requests from one agent write at most once per interval:

```typescript
await this.db.agent.updateMany({
  where: {
    id: agentId,
    deletedAt: null,
    OR: [{ lastUsedAt: null }, { lastUsedAt: { lte: new Date(now.getTime() - AGENT_LAST_USED_WRITE_INTERVAL_MS) } }],
  },
  data: { lastUsedAt: now },
});
```

`findAgentByKeyHash` answers `lastUsedAt` too. API i18n: `auth.agentPaused` in `apps/api/src/i18n/en/auth.json`
(`{ "403": "This agent account is paused; an admin can resume it" }`) and `zh/auth.json`
(`{ "403": "此代理账号已暂停，管理员可以恢复它" }`).

An agent can still pause itself through `PATCH /projects/:slug/agents/:agentSlug` (the self-shutdown path); after
that its key is refused until a user with `agent.update` resumes it. A paused agent trying to reactivate itself was
already refused with 403 by that route; it now gets the guard's 403 `auth.agentPaused` first.

### Agent list fields (API)

- `AgentResponseDto` gains `lastUsedAt: string | null` (ISO 8601; `null` when never used). Every route that answers
  an `AgentResponseDto` carries it.
- New `AgentProjectDto { id: string; slug: string; name: string }` and `AgentAccountDto extends AgentResponseDto`
  with `projects: AgentProjectDto[]` (sorted by `name` ascending) and `allProjects: boolean`.
- `GET /agents` answers `AgentAccountDto[]` (`AgentsService.findAll` returns them) and `GET /agents/:slug` answers
  `AgentAccountDto` through the new `AgentsService.findAccountBySlug(slug): Promise<AgentAccountDto>` (404 `agents` when
  missing). `AgentsService.findBySlug` keeps answering `AgentResponseDto` (now with `lastUsedAt`), so the update,
  capabilities, delete and rotate-key routes that use it for their target lookup run no project-access query.
- `projects` lists the non-deleted projects where the agent holds at least one **PROJECT-scope** role binding with a
  `projectId`. `allProjects` is `true` when the agent holds a PROJECT-scope role binding with `projectId` null
  (that binding applies in every project). GLOBAL-scope bindings (the baseline `agent` role) count for neither.
- `PrismaAgentRepository.findProjectAccess(agentIds: readonly string[]): Promise<Map<string, AgentProjectAccess>>`
  reads both with two queries for the whole list (one `roleBinding.findMany` filtered by `principalType: 'AGENT'`,
  `principalId in agentIds` and `role.scope: 'PROJECT'`, `take: AGENT_PROJECT_ACCESS_READ_CAP`; one
  `project.findMany` for the bound ids with `deletedAt: null` and `take: AGENT_PROJECT_ACCESS_READ_CAP`). When the
  binding read returns `AGENT_PROJECT_ACCESS_READ_CAP` rows it logs one `logger.warn` naming the cap. Every id in `agentIds` has an entry; an agent with no
  binding answers `{ projects: [], allProjects: false }`. `AgentProjectAccess` is
  `{ projects: { id: string; slug: string; name: string }[]; allProjects: boolean }`, declared in
  `apps/api/src/agents/domain/agent.domain.ts`.
- `AgentsController` declares the answer types so they reach `openapi.json`: `@ApiResponse({ status: 200, type:
  AgentAccountDto, isArray: true })` on `GET /agents` and `@ApiResponse({ status: 200, type: AgentAccountDto })` on
  `GET /agents/:slug`. Every new DTO field carries `@ApiProperty`; `lastUsedAt` is `@ApiProperty({ type: String,
  nullable: true })`.
- `GET /agents/:slug` overrides the controller's `@Throttle({ default: { limit: 10, ttl: 60000 } })` with
  `@Throttle({ default: { limit: 30, ttl: 60000 } })`: it is a read, and the create dialog's first sign-in check reads
  it every 5 s (12 a minute). The other agent routes keep 10 a minute.
- `ProjectAgentDto` (the project roster row) gains `lastUsedAt: string | null`; `findProjectRoster` selects it.
- `openapi.json` and the CLI client are regenerated with `bun run generate` from the repo root.

### Web: names

| Key | en | zh |
|:--|:--|:--|
| `nav.agents` | Agent accounts | 代理账号 |
| `agents.title` | Agent accounts | 代理账号 |
| `agents.createAgent` | New agent account | 新建代理账号 |
| `nav.allAgents` | All agent accounts | 所有代理账号 |
| `nav.projectAgents` | Agent accounts | 代理账号 |
| `projects.setup.items.agents` | Agent accounts | 代理账号 |
| `fleet.threads.new.agent.label` | Coding agent | 编码代理 |

### Web: Agent accounts rows (`pages/agents.vue`)

- Columns, in order: Name, Slug, Projects, Roles (only with `role.read` and `role.binding.global`, as today), Status,
  Last used, Actions. The Capabilities column is removed.
- Projects cell: `allProjects` → `agents.allProjects` ("All projects"); else one `Badge` per project with its `name`;
  no projects → `agents.noProjects` ("No projects", `text-muted-foreground`).
- Last used cell: `lastUsedAt` null → `agents.neverUsed` ("Never"); else `formatDateTime(lastUsedAt, locale)` from
  `lib/format-date-time.ts`.
- Actions trigger: a `Button` with `variant="ghost"`, `size="icon"`, the `MoreHorizontal` icon from
  `lucide-vue-next` and `aria-label` = `t('agents.actions.menuFor', { name })` ("Actions for {name}"), keeping
  `data-testid="agent-actions"`.
- Menu items: Rotate key (`agent.key.rotate`), Pause when status is `ACTIVE` or Resume when status is `PAUSED` or
  `OFFLINE` (`agent.update`), Edit roles (as today), Delete (`agent.delete`). The Edit capabilities item and the
  three set-status items are removed.
- Pause and Resume go through the page's existing `changeStatus(agent, status)` handler (name kept). Pause sends
  `PATCH /agents/:slug` `{ status: 'PAUSED' }`; Resume sends `{ status: 'ACTIVE' }`. A successful answer
  toasts `agents.toast.paused` / `agents.toast.resumed` and refreshes; an answer for which
  `pendingApproval(result, 'agent.update')` is true toasts `agents.toast.statusPending` and refreshes; a refusal
  toasts `extractApiError(err)`.

### Web: create flow (`components/CreateAgentDialog.vue`)

The dialog is a three-step form (`step: 'name' | 'projects' | 'key'`), title `agents.create.title`
("New agent account") with a step subtitle.

1. **Name**: name and slug (slug auto-derived from name until edited, as today; zod schema
   `name` min 1, `slug` `/^[a-z0-9-]+$/`, messages from i18n keys). Next goes to Projects. No capabilities field and no
   Max Concurrent Tickets field.
2. **Projects**: shown with a project list only when the user holds global `role.read` and `role.binding.global`
   (`useGlobalPermissions().permissions.value.has(key)`). It lists `GET /projects` with one switch per project
   and, for each switched-on project, a role select listing `GET /roles` rows with `scope === 'PROJECT'`, defaulting to
   `DEFAULT_AGENT_PROJECT_ROLE` when that role exists, else the first listed. The switched-on projects and their roles are held in the dialog's vee-validate form as a `grants` array field
   (`z.array(z.object({ projectId: z.string(), roleKey: z.string().min(1) }))`), rendered with the existing Shadcn `Switch`
   (one per project) and `Select` primitives (`components/ui/switch`, `components/ui/select`). Zero projects is allowed. Without
   both keys the step shows `agents.create.projectsLater` ("Add it to projects later in each project's Settings →
   Members") and no list. Back returns to Name with its values kept. Create submits.
3. **Key**: see Web: connect.

`useCreateAgent()` (`composables/useCreateAgent.ts`) owns the writes:

```typescript
export interface AgentGrant { projectId: string; roleKey: string }
export type GrantResult =
  | { projectId: string; kind: 'bound' }
  | { projectId: string; kind: 'pending' }
  | { projectId: string; kind: 'failed'; message: string }
export type CreateAgentOutcome =
  | { kind: 'created'; apiKey: string; agent: { id: string; slug: string; name: string }; grants: GrantResult[] }
  | { kind: 'pending'; request: ApprovalRequestSummary }
export function useCreateAgent(): { create(input: { name: string; slug: string; grants: AgentGrant[] }): Promise<CreateAgentOutcome> }
```

- `create` posts `POST /agents` with exactly `{ name, slug }`.
- When `pendingApproval(result, 'agent.create')` is true it answers `{ kind: 'pending', request }` and posts no
  role binding.
- Otherwise it posts, one at a time in `grants` order, `POST /role-bindings` with
  `{ principalType: 'AGENT', principalId: agent.id, roleKey, projectId }` through `useRoleBindings().create`. A
  binding answer that is a pending approval request (`pendingApproval(res, k)` for `k` in `role.binding.manage`,
  `role.binding.global`, `role.binding.owner`) is `pending`; a rejection is `failed` with `extractApiError(err)`; any other answer is
  `bound`. A failed grant does not stop the next one and does not undo the account.
- A rejected `POST /agents` is thrown to the dialog, which toasts `extractApiError(err)` and stays on Projects.

A `pending` outcome shows `agents.create.pending` ("The new account waits for approval. Its key is shown to whoever
completes the request.") and a Done button, with no key step.

### Web: connect (`lib/agent-connect.ts`, key step)

```typescript
export interface ConnectSnippets { claudeCode: string; codex: string; cli: string }
export function connectSnippets(origin: string, apiKey: string): ConnectSnippets
```

With `base` = `origin` without trailing `/`:

- `claudeCode` = `claude mcp add --transport http koda ${base}/api/mcp --header "Authorization: Bearer ${apiKey}"`
- `codex` = the three lines `[mcp_servers.koda]`, `url = "${base}/api/mcp"`, `bearer_token_env_var = "KODA_API_KEY"`
  joined with `\n`
- `cli` = the two lines `export KODA_API_URL=${base}/api` and `export KODA_API_KEY=${apiKey}` joined with `\n`

The key step shows: the key in a read-only input with Copy (unchanged copy and `agents.rotateKey.apiKeyReveal.*`
texts); one `<pre>` block per snippet (Claude Code, Codex `~/.codex/config.toml`, CLI) each with its own Copy
button; a failed-grants list (`agents.create.grantFailed`, "Could not add to {project}: {message}") and a
pending-grants list (`agents.create.grantPending`, "Adding to {project} waits for approval") when any; and the
first sign-in check. `origin` is `window.location.origin`.

The check runs only when the user holds global `agent.read` (the key `GET /agents/:slug` requires); without it the
Key step shows `agents.connect.unavailable` ("Sign-in check needs permission to read agent accounts") and requests
no poll.

`useFirstSignIn(slug: Ref<string | null>)` (`composables/useFirstSignIn.ts`) answers
`{ state: Ref<'waiting' | 'signedIn' | 'stopped'>, restart(): void, stop(): void }`. While `slug` is set it reads
`GET /agents/:slug` every `FIRST_SIGN_IN_POLL_MS` (the first read one interval after start), up to
`FIRST_SIGN_IN_MAX_POLLS` reads, with its own `setTimeout` chain (not `useVisiblePolling`; a hidden tab keeps
polling):

- an answer with a non-null `lastUsedAt` sets `signedIn` and stops polling;
- a failed read is not shown and counts toward the maximum;
- after the last read without a sign-in, `stopped`; `restart()` resets the count and polls again;
- `stop()` (and the component's unmount) clears the timer and leaves `state` as it was.

The key step renders `waiting` as `agents.connect.waiting` ("Waiting for the first sign-in…") with a spinner,
`signedIn` as a `bg-status-done` dot and `agents.connect.signedIn` ("Signed in"), and `stopped` as
`agents.connect.stillWaiting` ("No sign-in yet") with a Check again button calling `restart()`. Done calls `stop()`,
emits `created` and closes.

### Web: project agents page (`pages/[project]/agents.vue`)

Read-only. Columns: Name, Slug, Status, Open tickets, Last used (same rendering as the global page). No status select,
no actions column, no capabilities column. Under the header, a `NuxtLink` to `/${slug}/settings?tab=members` with
`agents.project.manageAccess` ("Project access is managed in Settings → Members").

### Integration

Read-only (verified 2026-12-12):

- `apps/api/src/agents/agents.controller.ts` — `findAll()` → `listAll()` → `agentsService.findAll()`;
  `findBySlug(@Param('slug'))` → `agentsService.findBySlug(slug)`; `update` (`PATCH /agents/:slug`, `agent.update`,
  `@ApprovalGated()`).
- `apps/api/src/projects/projects.controller.ts` — `getProjectAgents` (`GET /projects/:slug/agents`) →
  `agentsService.listProjectRoster`.
- `apps/api/src/permissions/role-bindings.controller.ts` — `POST /role-bindings` (`@ApprovalGated()`, keys
  `role.binding.manage` | `role.binding.global` | `role.binding.owner`).
- `apps/api/src/auth/principal/actor-principal.loader.ts` — already refuses a `PAUSED` agent; unchanged.
- `apps/api/src/auth/agent-auth.provider.ts` — `blacklisted: agent.status === 'PAUSED'`; unchanged.
- `apps/web/lib/approval-requests.ts` — `pendingApproval(result: unknown, permissionKey: string)`.
- `apps/web/composables/useRoleBindings.ts` — `create(input: NewRoleBinding): Promise<RoleBinding>`.
- `apps/web/composables/useRoles.ts` — `load(): Promise<Role[]>` (`GET /roles`, `Role.scope: 'GLOBAL' | 'PROJECT'`).
- `apps/web/lib/format-date-time.ts` — `formatDateTime(iso: string, locale: string | undefined): string`.
- `apps/web/composables/useCreateProject.ts` — the created/pending outcome pattern `useCreateAgent` mirrors.

Changed. The baseline only locates the code; implement the target.

- `CombinedAuthGuard.tryApiKey(context): Promise<boolean>` — Baseline: `if (agent.status === 'OFFLINE') return false;`
  then builds the principal. Target: `Promise<boolean | 'paused'>` with the four ordered checks in Design → Auth guard.
- `CombinedAuthGuard.canActivate` — Target: throws the 403 `auth.agentPaused` when `tryApiKey` answers `'paused'`,
  outside the `try`/`catch` that maps lookup failures to 503.
- `PrismaAuthRepository.findAgentByKeyHash(keyHash): Promise<AgentDomain | null>` — Baseline answers
  `{ id, slug, status, apiKeyHash }`. Target answers `{ id, slug, status, apiKeyHash, lastUsedAt }`.
- `AgentDomain` (`apps/api/src/auth/domain/auth.domain.ts`) — Target adds `lastUsedAt?: Date | null`.
- `AgentResponseDto` — Target adds `lastUsedAt: string | null`; `from(agent)` maps a `Date` `agent.lastUsedAt` to
  `toISOString()`, and a null or absent one to `null`. `AgentProfileRecord` (`agent-me-response.dto.ts`) gains
  `lastUsedAt?: Date | null`, so `GET /agents/me` answers it too.
- `AgentsService.findAll(): Promise<AgentResponseDto[]>` — Target: `Promise<AgentAccountDto[]>`.
- `AgentsController.findBySlug` (`GET /agents/:slug`) — Baseline calls `getBySlug` → `agentsService.findBySlug`. Target
  answers `agentsService.findAccountBySlug(slug)`.
- `ProjectAgentDto` / `ProjectAgentRecord` — Target add `lastUsedAt` (`string | null` / `Date | null`).
- `components/CreateAgentDialog.vue` — Baseline: one form (name, slug, capabilities, maxConcurrentTickets) then the
  key. Target: the three steps above; props `{ open: boolean }` and emits `update:open`, `created` unchanged.
- `pages/agents.vue`, `pages/[project]/agents.vue` — as Design → Web states.

### Failure Handling

| Case | Behaviour |
|:--|:--|
| Key of a `PAUSED` agent | 403 `auth.agentPaused`; no JWT fallback, no `lastUsedAt` write |
| `touchAgentLastUsed` rejects | logged; request authenticates (fail-open) |
| `POST /agents` refused | dialog toasts `extractApiError(err)`, stays on Projects |
| `POST /agents` answers pending approval | pending message, no binding posted, no key step |
| One `POST /role-bindings` refused | that grant `failed` with its message; later grants still posted |
| One `POST /role-bindings` pending | that grant `pending`, listed on the key step |
| `GET /agents/:slug` poll fails | not shown; counts toward `FIRST_SIGN_IN_MAX_POLLS` |
| User lacks `agent.read` | no poll; Key step shows `agents.connect.unavailable` |
| No sign-in after the last poll | `stopped`, Check again restarts |
| `GET /projects` or `GET /roles` fails on the Projects step | toast `extractApiError(err)`; the step shows no list and Create still creates the account with no grants |

## Out of Scope

- Dropping `Agent.capabilities`, `Agent.maxConcurrentTickets`, `AgentCapabilityEntry` or `Project.autoAssign` from the schema, the API DTOs or `openapi.json`: a later feature drops them unless ticket auto-assignment is built.
- The `PATCH /agents/:slug/update-capabilities` route and the `agent.capabilities.update` permission key: they stay; only the web control goes.
- CLI changes: `koda agent create --capabilities` / `--max-concurrent-tickets` and the other CLI agent commands stay as they are.
- Showing on the setup snippets whether MCP is enabled on the server (`MCP_ENABLED`): the Claude Code and Codex snippets are shown either way.
- Granting project access from the project agents page: it is read-only; access is granted in Settings → Members.
- A per-agent paused banner or reason text: the 403 message is the signal.
- Renaming the `agents.*` i18n key namespace or the `/agents` route path: only the displayed words change.
- Removing now-unused web i18n keys (`agents.form.capabilities*`, `agents.form.maxConcurrentTickets`, `agents.statusAction.*`, `agents.columns.capabilities`, `agents.actions.editCapabilities`, `agents.editCapabilities`, `agents.toast.capabilitiesUpdated`): a later cleanup may drop them.
- US-002 only: listing more than `AGENT_PROJECT_ACCESS_READ_CAP` (10,000) project bindings across the listed agents: beyond the cap the projects shown are truncated and a warning is logged.
- US-001 only: rate limiting the `lastUsedAt` write beyond the one-minute conditional write; the guard already reads the agent on every key request.
- US-001 only: `updatedAt` moving when `lastUsedAt` is written (Prisma's `@updatedAt` sets it on `updateMany`); no logic reads `Agent.updatedAt`.
- US-006 only: server push for the first sign-in; the dialog polls.
- US-001 only: caching the agent's status between requests; the guard reads the agent row on every key request, so a pause takes effect on the next request.

## Stories

### US-001: Last-used time and paused keys refused in the auth guard

No dependencies. Workdir: `apps/api`.

Adds `Agent.lastUsedAt` and the migration `20270113090000_agent_last_used_at`, `AGENT_LAST_USED_WRITE_INTERVAL_MS`
in `apps/api/src/auth/agent-last-used.ts`, `lastUsedAt` on the auth `AgentDomain` and in `findAgentByKeyHash`,
`PrismaAuthRepository.touchAgentLastUsed`, the ordered checks in `CombinedAuthGuard.tryApiKey`, and the
`auth.agentPaused` key in both API locales.

**Verification note:** `bun run db:generate` and `bun run type-check` in `apps/api` are the static gate.

### US-002: Projects and last used on agent rows

Depends on US-001. Workdir: `apps/api`.

Adds `lastUsedAt` to `AgentResponseDto` and `ProjectAgentDto` (and `findProjectRoster`'s select), `AgentProjectDto`,
`AgentAccountDto`, `AgentProjectAccess`, `PrismaAgentRepository.findProjectAccess`, and makes
`AgentsService.findAll` answer `AgentAccountDto[]`, adds `AgentsService.findAccountBySlug` and points `GET /agents/:slug` at it. Regenerates `openapi.json` and the CLI client with
`bun run generate` from the repo root.

**Verification note:** `openapi.json` is regenerated, never hand-edited; `bun run type-check` in `apps/api` is the
static gate.

### US-003: Agent accounts page rows

Depends on US-002. Workdir: `apps/web`.

In `pages/agents.vue`: the Projects and Last used columns, removal of the Capabilities column, the icon actions trigger, and the Pause / Resume items replacing Edit capabilities and the three
set-status items. Adds keys `agents.allProjects`, `agents.noProjects`, `agents.neverUsed`, `agents.columns.projects`,
`agents.columns.lastUsed`, `agents.actions.menuFor`, `agents.actions.pause`, `agents.actions.resume`,
`agents.toast.paused`, `agents.toast.resumed`, `agents.toast.statusPending` to `en.json` and `zh.json`.

### US-004: The create writes (`useCreateAgent`) and the setup snippets (`connectSnippets`)

Depends on US-002. Workdir: `apps/web`.

Adds `composables/useCreateAgent.ts` with the types and `create` behaviour in Design → Web: create flow, including
`DEFAULT_AGENT_PROJECT_ROLE`, and `lib/agent-connect.ts` with `connectSnippets` as Design → Web: connect states.

### US-005: Create dialog: Name and Projects steps

Depends on US-003, US-004. Workdir: `apps/web`.

Rewrites `components/CreateAgentDialog.vue` to the Name and Projects steps (capabilities and Max Concurrent Tickets
fields removed) calling `useCreateAgent().create`, the pending-approval view, and keys under `agents.create` in both
locales. After a created answer the dialog shows the existing key reveal (read-only key, Copy, Done) until US-006
replaces it.

### US-006: Create dialog: the key step with setup snippets and the first sign-in check

Depends on US-005. Workdir: `apps/web`.

Adds `composables/useFirstSignIn.ts` and the Key step of `components/CreateAgentDialog.vue`
(key, three snippets from `connectSnippets` with Copy, grant results, first sign-in state gated on `agent.read`), and
keys under `agents.connect` and
`agents.create.grantFailed` / `grantPending` in both locales.

### US-007: Project agents page becomes a read-only list, and the new names

Depends on US-003. Workdir: `apps/web`.

Applies the names table (Design → Web: names) in `en.json` and `zh.json`. Rewrites `pages/[project]/agents.vue` to
the read-only columns with the Last used column and the link to Settings → Members, adds `lastUsedAt: string | null`
to the `ProjectAgent` type in `composables/useProjectAgents.ts`, and adds `agents.project.manageAccess` in both
locales.

### US-008: Remove the capabilities editor and the roster status write

Depends on US-006, US-007. Workdir: `apps/web`.

Removes `components/EditAgentCapabilitiesDialog.vue` and its specs, `normalizeCapabilities` from `lib/utils.ts` and
its spec, `useProjectAgents().changeStatus`, and `tests/components/capabilities-tag-ux.spec.ts`, which then pins only
removed code.

**Verification note:** `bun run type-check` and `bun run lint` in `apps/web` are the static gate (no reference to the
removed component or functions compiles).

### Context Files

**US-001**
- `apps/api/src/auth/guards/combined-auth.guard.ts`
- `apps/api/src/auth/prisma-auth.repository.ts`
- `apps/api/src/auth/domain/auth.domain.ts`
- `apps/api/prisma/schema.prisma`
- `apps/api/src/i18n/en/auth.json`

**US-002**
- `apps/api/src/agents/agents.controller.ts`
- `apps/api/src/agents/dto/agent-response.dto.ts`
- `apps/api/src/agents/dto/project-agent.dto.ts`
- `apps/api/src/agents/prisma-agent.repository.ts`
- `apps/api/src/agents/agents.service.ts`

**US-003**
- `apps/web/pages/agents.vue`
- `apps/web/i18n/locales/en.json`
- `apps/web/lib/format-date-time.ts`
- `apps/web/lib/approval-requests.ts`
- `apps/web/layouts/default.vue`

**US-004**
- `apps/web/composables/useCreateProject.ts`
- `apps/web/composables/useRoleBindings.ts`
- `apps/web/lib/approval-requests.ts`
- `apps/web/composables/useApi.ts`

**US-005**
- `apps/web/components/CreateAgentDialog.vue`
- `apps/web/composables/useCreateAgent.ts` — created by US-004, used here
- `apps/web/composables/useRoles.ts`
- `apps/web/composables/usePermissions.ts`
- `apps/web/components/ProjectMembersPanel.vue`

**US-006**
- `apps/web/components/CreateAgentDialog.vue`
- `apps/web/composables/useCreateAgent.ts` — created by US-004, used here
- `apps/web/lib/agent-connect.ts` — created by US-004, used here
- `apps/web/components/RotateKeyDialog.vue`

**US-007**
- `apps/web/pages/[project]/agents.vue`
- `apps/web/composables/useProjectAgents.ts`
- `apps/web/pages/[project]/settings.vue`

**US-008**
- `apps/web/components/EditAgentCapabilitiesDialog.vue`
- `apps/web/lib/utils.ts`
- `apps/web/composables/useProjectAgents.ts`

### Creates

**US-001**
- `apps/api/prisma/migrations/20270113090000_agent_last_used_at/migration.sql`
- `apps/api/src/auth/agent-last-used.ts`

**US-004**
- `apps/web/composables/useCreateAgent.ts`
- `apps/web/lib/agent-connect.ts`

**US-006**
- `apps/web/composables/useFirstSignIn.ts`

### Modifies

**US-001**
- `apps/api/src/auth/guards/combined-auth.guard.spec.ts` — its `makeAuthRepo` stub has no `touchAgentLastUsed` and its agent fixtures carry no `lastUsedAt`; the stub gains `touchAgentLastUsed` (resolving) and the existing cases keep their outcomes, with an ACTIVE agent whose `lastUsedAt` is null now also expected to touch once.
- `apps/api/test/e2e/agents.e2e.spec.ts` — its PATCH scalar-fields case leaves the agent PAUSED, and the later rotate-key case then expects 200 from GET /agents/me with the agent's key; the PATCH case now resumes the agent (status ACTIVE) after asserting PAUSED, so later key-authenticated cases still run against an active agent.
- `apps/api/src/auth/prisma-auth.repository.spec.ts` — `findAgentByKeyHash returns AgentDomain` pins `toEqual({ id, slug, status, apiKeyHash })`; the answer now also carries `lastUsedAt` (null when the row's is null).

**US-002**
- `apps/api/src/agents/agents.service.spec.ts` — `findAll` / `findBySlug` cases pin the `AgentResponseDto` shape; they now answer `AgentAccountDto` with `projects`, `allProjects` and `lastUsedAt`, and the repository mock gains `findProjectAccess`.
- `apps/api/src/agents/agents.controller.spec.ts` — its GET /api/agents/:slug cases mock and assert `findBySlug`; they now mock `findAccountBySlug` and assert it is called with `'test-agent'`.
- `apps/api/src/agents/dto/project-agent.dto.spec.ts` — the mapped row now also carries `lastUsedAt` (ISO string or null).
- `openapi.json` — regenerated by `bun run generate` for the new DTO fields; never hand-edited.
- `apps/cli/src/generated/types.gen.ts` — regenerated by `bun run generate`; never hand-edited.

**US-003**
- `apps/web/i18n/locales/en.json` — gains the new US-003 keys (projects, last used, menu, pause and resume texts).
- `apps/web/i18n/locales/zh.json` — gains the new US-003 keys (projects, last used, menu, pause and resume texts).
- `apps/web/tests/pages/agents-role-bindings.spec.ts` — its AC-4 gate cases count row actions including the capabilities and `agent-status-*` items, its F2 refused-status case clicks `agent-status-PAUSED`, its trigger check compares the trigger text to `agents.actions.menu`, and its `agent()` fixtures carry no `projects`, `allProjects` or `lastUsedAt`; the row menu is now Rotate key, Pause or Resume, Edit roles and Delete (each still gated on its own key), the refused-status case uses Pause, the trigger is checked by its `Actions for {name}` accessible name, and the fixtures gain the three fields.
- `apps/web/tests/pages/agents.actions.spec.ts` — pins the Edit Capabilities item and the `EditAgentCapabilitiesDialog` import on the page; the page no longer offers or imports it, and Edit roles keeps its `PrincipalRolesDialog` wiring.
- `apps/web/tests/pages/agents-standalone.spec.ts` — its changeStatus case (PATCH /agents/:slug) stays true, now sent by Pause / Resume with `{ status: 'PAUSED' }` / `{ status: 'ACTIVE' }` only.
- `apps/web/tests/components/agents-page-wiring.spec.ts` — its all-dialog-imports case expects the page to import `EditAgentCapabilitiesDialog`; the page now imports CreateAgentDialog, PrincipalRolesDialog, RotateKeyDialog and DeleteAgentDialog only.

**US-005**
- `apps/web/i18n/locales/en.json` — gains the `agents.create.*` keys.
- `apps/web/i18n/locales/zh.json` — gains the `agents.create.*` keys.
- `apps/web/tests/pages/agents-role-bindings.spec.ts` — its create cases (AC-5 body `{ name, slug, capabilities: [], maxConcurrentTickets: 3 }`, creating reloads the bindings, F2 refused create) drive the old single `create-agent-form`; they now drive the Name and Projects steps, the AC-5 body is `{ name, slug }`, and a created answer still reloads the bindings.
- `apps/web/tests/components/CreateAgentDialog.spec.ts` — pins the capabilities and maxConcurrentTickets form fields; the dialog now has Name and Projects steps, still with the `open` prop, `update:open` and `created` emits and vee-validate + zod.
- `apps/web/tests/components/create-agent-dialog-validation.spec.ts` — pins the single-form fields; name required and the slug pattern still hold on the Name step, and no capabilities or maxConcurrentTickets field exists.
- `apps/web/tests/components/api-submission.spec.ts` — pins `$api.post` called by the dialog with the form values; the dialog now calls `useCreateAgent().create`, which posts exactly `{ name, slug }`, and a rejection still toasts `extractApiError`.
- `apps/web/tests/components/capabilities-string-array.spec.ts` — pins the capabilities zod array in `CreateAgentDialog.vue`; the dialog has no capabilities field; its remaining cases pin `EditAgentCapabilitiesDialog`, which US-008 deletes, so the file is deleted.
- `apps/web/tests/components/capabilities-tag-ux.spec.ts` — its `CreateAgentDialog` cases pin `normalizeCapabilities` in the dialog; those cases are removed (the `EditAgentCapabilitiesDialog` cases stay until US-008).
- `apps/web/tests/components/slug-auto-derivation.spec.ts` — still true on the Name step; update only the source locations it reads if the derivation moves.
- `apps/web/tests/components/create-agent-button.spec.ts` — `created` still refreshes the page; update only if the dialog wiring in the agents page moves.
- `apps/web/tests/components/key-reveal-view.spec.ts` — pins the key reveal straight after the POST; the reveal now follows a created `useCreateAgent` answer, still read-only with Copy writing `navigator.clipboard.writeText(apiKey)`.

**US-006**
- `apps/web/i18n/locales/en.json` — gains the `agents.connect.*`, `agents.create.grantFailed` and `agents.create.grantPending` keys.
- `apps/web/i18n/locales/zh.json` — gains the `agents.connect.*`, `agents.create.grantFailed` and `agents.create.grantPending` keys.
- `apps/web/tests/components/key-reveal-view.spec.ts` — the key now shows on the Key step, still in a read-only input with Copy writing `navigator.clipboard.writeText(apiKey)`.
- `apps/web/tests/components/create-agent-dialog-i18n.spec.ts` — the Key step keeps `agents.rotateKey.apiKeyReveal.message`, `.copy`, `.copied` and `common.done`; update only the source locations it reads.

**US-007**
- `apps/web/i18n/locales/en.json` — the en values of every names-table key change to the table's values, and `agents.project.manageAccess` is added.
- `apps/web/i18n/locales/zh.json` — the zh values of every names-table key change to the table's values, and `agents.project.manageAccess` is added.
- `apps/web/tests/e2e/auth-outage-retry.e2e.spec.ts` — the heading assertion on the /agents page reads `Agents`; it now reads `Agent accounts`.
- `apps/web/tests/e2e/project-agents-nav.spec.ts` — the roster breadcrumb assertion reads `Agents`; it now reads `Agent accounts`.
- `apps/web/tests/e2e/command-palette.spec.ts` — the palette option name `Agents ${slug}` now reads `Agent accounts ${slug}`.
- `apps/web/tests/components/thread-backend-picker.spec.ts` — an assertion on the agent select's label text `Agent` now reads `Coding agent`.
- `apps/web/tests/pages/agents.spec.ts` — AC1 / AC-4 pin the capabilities column and an actions column with `agent.update`, WEB-1 / WEB-5 pin the status select; the page now has Name, Slug, Status, Open tickets and Last used columns, no actions column and no status select, and links to the project's Settings members tab.
- `apps/web/tests/pages/project-agents-status-copy.spec.ts` — the status chip translation stays; the actions-control cases are removed because the page has no status control.
- `apps/web/tests/pages/project-permission-gates.spec.ts` — AC-12 (the status menu follows global `agent.update`) is removed; the page renders the same read-only rows with or without `agent.update`.
- `apps/web/tests/components/raw-select-height.spec.ts` — `roster status select restores ACTIVE after a rejected mutation and refresh` is removed because the roster has no status select; the other select-height cases stay.
- `apps/web/tests/pages/loading-states.spec.ts` — AC5 (the project agents page renders the loading state while pending) stays true; update only the source locations it reads.

**US-008**
- `apps/web/tests/components/EditAgentCapabilitiesDialog.spec.ts` — deleted with the component.
- `apps/web/tests/components/edit-agent-capabilities-dialog.spec.ts` — deleted with the component.
- `apps/web/tests/components/capabilities-tag-ux.spec.ts` — deleted: its remaining cases pin only `EditAgentCapabilitiesDialog`.
- `apps/web/tests/lib/normalizeCapabilities.spec.ts` — deleted with `normalizeCapabilities`.
- `apps/web/tests/components/agent-action-refusals.spec.ts` — its F2 case mounts `EditAgentCapabilitiesDialog.vue`; that case is removed with the component, the other refusal cases stay.
- `apps/web/tests/composables/useProjectAgents.spec.ts` — its changeStatus case is removed with `changeStatus`; the load and refresh cases stay.

### Seams

- US-002 → US-003: `GET /agents` rows carry `projects`, `allProjects` and `lastUsedAt`; US-003 renders them (US-003 AC-2..AC-6).
- US-004 → US-005: the dialog's Create calls `useCreateAgent().create` (US-005 AC-12).
- US-002 → US-006: `GET /agents/:slug` carries `lastUsedAt`; the Key step's `useFirstSignIn` polls it for the created slug (US-006 AC-5, AC-7).
- US-004 → US-006: `useCreateAgent` answers `apiKey`, `agent.slug` and `grants`; the Key step renders them (US-006 AC-1, AC-3).

## Acceptance Criteria

### US-001

1. [integration] After applying the migration, an `Agent` row created without `lastUsedAt` reads back with `lastUsedAt` null.
2. [unit] `PrismaAuthRepository.findAgentByKeyHash` answers `lastUsedAt` equal to the row's `lastUsedAt` when the row has one.
3. [integration] `touchAgentLastUsed(agentId, now)` on an agent whose `lastUsedAt` is null sets it to `now`.
4. [integration] `touchAgentLastUsed(agentId, now)` on an agent whose `lastUsedAt` is 30 seconds before `now` leaves `lastUsedAt` unchanged.
5. [integration] `touchAgentLastUsed(agentId, now)` on an agent whose `lastUsedAt` is 61 seconds before `now` sets it to `now`.
6. [integration] `touchAgentLastUsed` on a soft-deleted agent leaves its `lastUsedAt` unchanged.
7. [unit] `CombinedAuthGuard.canActivate` with the key of a `PAUSED` agent throws an `AppException` with status 403 and key `auth.agentPaused`.
8. [unit] For a `PAUSED` agent's key, `CombinedAuthGuard.canActivate` does not call `touchAgentLastUsed`.
9. [unit] For a `PAUSED` agent's key, `CombinedAuthGuard.canActivate` does not call the JWT `canActivate` fallback.
10. [unit] For an `OFFLINE` agent's key, `CombinedAuthGuard.canActivate` does not call `touchAgentLastUsed`.
11. [unit] For an `ACTIVE` agent whose `lastUsedAt` is null, `canActivate` calls `touchAgentLastUsed` with the agent's id and a `Date`.
12. [unit] For an `ACTIVE` agent whose `lastUsedAt` is 10 seconds old, `canActivate` does not call `touchAgentLastUsed`.
13. [unit] When `touchAgentLastUsed` rejects for an `ACTIVE` agent, `canActivate` still answers `true`.
14. [integration] `GET /agents/me` with a key whose agent was set to `PAUSED` through `PATCH /agents/:slug` answers 403 with the English message `This agent account is paused; an admin can resume it`.
15. [integration] After `PATCH /agents/:slug` `{ status: 'ACTIVE' }` on that paused agent, `GET /agents/me` with the same key answers 200.

### US-002

1. [unit] `AgentResponseDto.from` answers `lastUsedAt` as that date's `toISOString()` when it is a `Date`, and `null` when it is null.
2. [integration] `PrismaAgentRepository.findProjectAccess([a])` for an agent with a `developer` binding in project P answers for `a` the `projects` list `[{ id: P.id, slug: P.slug, name: P.name }]`.
3. [integration] `findProjectAccess([a])` for an agent whose only binding is the GLOBAL `agent` role answers `{ projects: [], allProjects: false }` for `a`.
4. [integration] `findProjectAccess([a])` for an agent with a PROJECT-scope binding whose `projectId` is null answers `allProjects` true for `a`.
5. [integration] `findProjectAccess([a])` leaves out a project the agent is bound to once that project is soft-deleted.
6. [integration] `findProjectAccess([a, b])` answers `b`'s entry without the projects only `a` is bound to.
7. [integration] `findProjectAccess` lists an agent's projects sorted by `name` ascending.
8. [integration] `GET /agents` answers each row with `projects`, `allProjects` and `lastUsedAt` keys.
9. [integration] `GET /agents/:slug` for an agent bound in project P answers `projects` containing P's `slug`.
10. [integration] `GET /agents/:slug` after the agent's key authenticated one request answers a non-null `lastUsedAt`.
11. [integration] `GET /projects/:slug/agents` answers each roster item with a `lastUsedAt` key.
12. [unit] The `@Throttle` metadata on `AgentsController.prototype.findBySlug` sets the `default` limit to 30 per 60000 ms.
13. [unit] In the regenerated `openapi.json`, the `AgentAccountDto` schema lists `projects`, `allProjects` and `lastUsedAt` properties.
14. [unit] `AgentsService.findBySlug` does not call `findProjectAccess`.
15. [unit] `AgentsService.findAccountBySlug('missing-agent')` throws a `NotFoundAppException` with the `agents` key.

### US-003

1. [unit] For a user without `role.read`, `pages/agents.vue` renders the header cells Name, Slug, Projects, Status, Last used and Actions in that order.
2. [unit] A row whose `projects` is `[{ name: 'Web' }, { name: 'Api' }]` renders one badge reading `Web` and one reading `Api` in its Projects cell.
3. [unit] A row whose `allProjects` is true renders `All projects` in its Projects cell.
4. [unit] A row with no projects and `allProjects` false renders `No projects` in its Projects cell.
5. [unit] A row whose `lastUsedAt` is null renders `Never` in its Last used cell.
6. [unit] A row whose `lastUsedAt` is an ISO time renders `formatDateTime(lastUsedAt, locale)` in its Last used cell.
7. [unit] The actions trigger of a row for agent `Bot` has the accessible name `Actions for Bot`.
8. [unit] Holding every agent and role key, an `ACTIVE` row's menu items are exactly Rotate key, Pause, Edit roles and Delete.
9. [unit] Holding every agent and role key, a `PAUSED` row's menu items are exactly Rotate key, Resume, Edit roles and Delete.
10. [unit] Choosing Pause on agent `bot` sends `PATCH /agents/bot` with the body `{ status: 'PAUSED' }`.
11. [unit] Choosing Resume on an `OFFLINE` agent `bot` sends `PATCH /agents/bot` with the body `{ status: 'ACTIVE' }`.
12. [unit] When the Pause PATCH answers the updated agent, the page toasts the `agents.toast.paused` text.
13. [unit] When the Resume PATCH answers the updated agent, the page toasts the `agents.toast.resumed` text.
14. [unit] Choosing Resume when the PATCH answers a pending `agent.update` approval request toasts the `agents.toast.statusPending` text.
15. [unit] Choosing Pause when the PATCH rejects toasts `extractApiError` of the rejection.

### US-004

1. [unit] `useCreateAgent().create({ name: 'Bot', slug: 'bot', grants: [] })` posts `POST /agents` with exactly the body `{ name: 'Bot', slug: 'bot' }`.
2. [unit] When `POST /agents` answers a pending `agent.create` approval request, `create` answers `{ kind: 'pending', request }` carrying that request.
3. [unit] When `POST /agents` answers a pending `agent.create` approval request, `create` posts no `/role-bindings` request.
4. [unit] When `POST /agents` answers `{ apiKey: 'k', agent: { id: 'a1', slug: 'bot', name: 'Bot' } }`, `create` with grants for P1 then P2 (role `developer`) posts `/role-bindings` with the bodies `{ principalType: 'AGENT', principalId: 'a1', roleKey: 'developer', projectId: 'P1' }` then the same with `projectId: 'P2'`, in that order.
5. [unit] When the first `/role-bindings` post rejects, `create` still posts the second one.
6. [unit] When the first `/role-bindings` post rejects, `create` answers that grant as `{ projectId: 'P1', kind: 'failed', message }` with `message` equal to `extractApiError` of the rejection.
7. [unit] When a `/role-bindings` post answers a pending `role.binding.manage` approval request, `create` answers that grant with `kind: 'pending'`.
8. [unit] When a `/role-bindings` post answers a pending `role.binding.global` approval request, `create` answers that grant with `kind: 'pending'`.
9. [unit] When both `/role-bindings` posts answer a binding, `create` answers `{ kind: 'created', apiKey: 'k', agent, grants }` with both grants `kind: 'bound'`.
10. [unit] When `POST /agents` rejects, `create` rejects with that same error.
11. [unit] `connectSnippets('https://koda.example.com/', 'k1').claudeCode` equals `claude mcp add --transport http koda https://koda.example.com/api/mcp --header "Authorization: Bearer k1"`.
12. [unit] `connectSnippets('https://koda.example.com', 'k1').codex` equals the lines `[mcp_servers.koda]`, `url = "https://koda.example.com/api/mcp"` and `bearer_token_env_var = "KODA_API_KEY"` joined with a newline.
13. [unit] `connectSnippets('https://koda.example.com', 'k1').cli` equals `export KODA_API_URL=https://koda.example.com/api` and `export KODA_API_KEY=k1` joined with a newline.

### US-005

1. [unit] The dialog's Name step shows the name and slug fields and no capabilities or Max Concurrent Tickets field.
2. [unit] On the Name step, Next with an empty name shows the `agents.form.validation.nameRequired` text and stays on Name.
3. [unit] For a user holding global `role.read` and `role.binding.global`, the Projects step lists one switch per project answered by `GET /projects`.
4. [unit] Switching on a project on the Projects step shows a role select listing only the `GET /roles` rows whose `scope` is `PROJECT`.
5. [unit] The role select of a newly switched-on project is preselected to `developer` when `GET /roles` lists it.
6. [unit] For a user holding `role.read` but not `role.binding.global`, the Projects step shows the `agents.create.projectsLater` text.
7. [unit] For a user without `role.read`, opening the Projects step requests neither `GET /projects` nor `GET /roles`.
8. [unit] Back on the Projects step returns to Name with the entered name kept.
9. [unit] When `GET /projects` rejects, Create calls `useCreateAgent().create` with `grants` `[]`.
10. [unit] When `GET /projects` rejects, the Projects step toasts `extractApiError` of the rejection.
11. [unit] When `GET /roles` rejects, Create calls `useCreateAgent().create` with `grants` `[]`.
12. [unit] Create with one switched-on project P1 calls `useCreateAgent().create` with `grants` `[{ projectId: 'P1', roleKey: 'developer' }]`.
13. [unit] When `create` rejects, the dialog toasts `extractApiError` of the rejection.
14. [unit] When `create` rejects, the dialog stays on the Projects step.
15. [unit] When `create` answers `pending`, the dialog shows the `agents.create.pending` text and no API key input.

### US-006

1. [unit] After a created answer, the Key step renders the Claude Code, Codex and CLI snippets built from `window.location.origin` and the key.
2. [unit] Clicking a snippet's Copy button calls `navigator.clipboard.writeText` with that snippet's text.
3. [unit] A created answer with a grant `{ projectId: 'P1', kind: 'failed', message: 'nope' }` for project `Web` renders `Could not add to Web: nope` on the Key step.
4. [unit] A created answer with a grant `{ projectId: 'P1', kind: 'pending' }` for project `Web` renders `Adding to Web waits for approval` on the Key step.
5. [unit] After a created answer for agent slug `bot`, the dialog requests `GET /agents/bot` 5000 ms later.
6. [unit] For a user without global `agent.read`, the Key step shows the `agents.connect.unavailable` text and requests no `GET /agents/bot`.
7. [unit] When a poll answers a non-null `lastUsedAt`, `useFirstSignIn` sets `state` to `signedIn` and requests no further poll.
8. [unit] When a poll rejects, `state` stays `waiting` and the next poll is still requested.
9. [unit] After 120 polls without a sign-in, `state` is `stopped` and no further poll is requested.
10. [unit] `restart()` after `stopped` sets `state` to `waiting` and requests `GET /agents/bot` again after 5000 ms.
11. [unit] The Key step shows `Waiting for the first sign-in…` while `state` is `waiting`.
12. [unit] The Key step shows `Signed in` once `state` is `signedIn`.
13. [unit] After Done on the Key step, the dialog emits `created` and requests no further `GET /agents/bot` poll.

### US-007

1. [unit] `pages/[project]/agents.vue` renders the header cells Name, Slug, Status, Open tickets and Last used, and no Capabilities or Actions cell.
2. [unit] Holding global `agent.update`, the page renders no status select.
3. [unit] A roster row whose `lastUsedAt` is null renders `Never` in its Last used cell.
4. [unit] For project `web`, the page renders a link to `/web/settings?tab=members` with the `agents.project.manageAccess` text.
5. [unit] The page renders the status chip `Paused` for a `PAUSED` roster row.
6. [unit] An empty roster renders the `agents.project.empty` text.
7. [unit] Mounting `pages/agents.vue` with the en locale renders the page heading `Agent accounts`.
8. [unit] Mounting `layouts/default.vue` with the zh locale renders the sidebar link `所有代理账号` for `/agents`.
9. [unit] Mounting `components/fleet/threads/BackendPicker.vue` with the en locale renders the agent select's label `Coding agent`.

### US-008

1. [unit] After the removal, mounting `pages/agents.vue` holding every agent and role key renders exactly Rotate key, Pause, Edit roles and Delete in an `ACTIVE` row's menu.
2. [unit] After the removal, `useProjectAgents('web').refresh()` still requests `GET /projects/web/agents`.
