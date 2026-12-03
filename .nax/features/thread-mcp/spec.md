# SPEC: MCP servers for native koda threads

## Summary

A native koda thread can call tools on MCP servers, the way a `nax run` or nax chat on the same repository can. Two sources feed one thread:

- **Repo servers** (REPO threads only): the `mcp.servers` block of the repository's `.nax/config.json`, gated by the repository's `.nax/mcp-lock.json`. Both are read at the commit the thread's base ref points to, never from the thread's worktree or branch.
- **Project servers** (every thread kind): remote (HTTP) servers a project admin adds in koda's project settings. Their tokens live in koda's provider-key vault. koda keeps their lock: the runner reports each tool no lock pins, and a project admin approves the tools in the settings page.

Every HTTP connection goes through an address-checked `fetch`: `https` to a public address, or a private host an instance admin put on an allowlist. The thread shows which servers attached and which tools were withheld.

The runner builds the pool and the tool providers with `@nathapp/nax-agent/mcp` (nax-agent 0.95.2, nax PR #3113), the same code `nax run` and nax chat use. Design: `docs/superpowers/specs/2026-12-03-thread-mcp-design.md` (approved 2026-12-03).

## Motivation

A native thread cannot reach the code graph, a framework's docs server or a hosted service that a `nax run` on the same repository can reach. That is the next gap between a koda thread and Claude Code or Codex after web tools and images (gap row G2c; ruling D2 of 2026-11-30: web, then images, then MCP). nax 0.95.2 published the MCP server layer for embedders, so koda passes a merged server list and a merged lock instead of copying nax's pool, lock or provider logic.

## Design

### Owner decisions (2026-12-03)

- Sources: repo servers plus koda project settings (ruling D3).
- Project servers are HTTP only. A command (stdio) server comes only from a repository, through a commit.
- Server tokens live in the vault under provider id `mcp-<serverId>`, PROJECT or REPO scope only. A GLOBAL `mcp-*` credential is never resolved: the runner sends the token to a URL a project admin chose.
- koda's lock mirrors nax's: a tool is advertised only when its input-schema hash is approved. The runner discovers tools; the API never connects to a configured URL.
- Addresses: an MCP HTTP connection reaches a public address over `https`, or a host on an instance-admin allowlist (which may use `http`). The runner checks the resolved addresses on every connection and follows no redirect.
- Repo config and lock are read at the base ref's commit, so a thread's agent cannot add a server or approve its own tools by editing its worktree.
- Editing a project server's endpoint (`url`, `headers`, `tokenHeader`, `tokenScheme`) clears its approved and pending tools.
- On a server id clash the repo server wins; the project server is dropped with a job-log warning.
- Repo command (stdio) servers start only when the repository lock, at the base commit, has an entry for the server id. An unlocked command server is never spawned and is reported `dropped` with reason `not in the repository lock`. HTTP repo servers start no process and are not affected (review finding M7, owner 2026-12-03).
- In a `read` thread only MCP tools a lock marks read-only are offered (the repository lock's `readOnly` list, or the read-only switch an admin sets when approving a project tool). An `ask` thread asks before every other MCP tool; a `full` thread runs it (review finding M2, owner 2026-12-03).
- Permissions: project server reads use `project.read`; edits and tool approval use `project.update` behind the approval gate; the allowlist uses `instance.security.read` / `instance.security.update`. No new permission key.

### Calls made in this spec (2026-12-03)

- The address check applies to every HTTP MCP server a thread connects to, repo servers included: the pool takes one `fetch`. A repo HTTP server at a private address needs an allowlist entry; stdio servers are unaffected.
- The allowlist has its own routes, `GET` / `PATCH /admin/security/mcp-hosts`, so the existing `/admin/security` body and answer stay unchanged.
- Project server ids `web` and `koda` are reserved: `web` is the web tool provider's id (`WEB_PROVIDER_ID` in nax-agent), and nax-agent throws when two providers share an id.
- The pool lives as long as the thread session and closes with it.
- Before the session opens, the runner lists every server's tools in parallel under one deadline (`MCP_OPEN_DEADLINE_MS` = 20000), using a pool with one connect attempt per open (`retry: { maxAttempts: 1, baseDelayMs: 0 }`). A server that has not answered by then offers no tools for that session. This bounds the session open, because `nativeBackend` otherwise lists providers one after another during open, each up to a 15-second connect timeout.
- The runner announces itself to MCP servers as `koda-runner`.
- Repo servers named `web` or `koda` are skipped with a warning, for the same reason project ids are reserved.
- The allowlist entry grammar and matching rule are implemented twice, in the API (`apps/api/src/projects/mcp/mcp-host-rule.ts`) and in the runner (`apps/runner/src/thread/mcp/mcp-host-rule.ts`), and tested with the same vectors: the API may import `@nathapp/fleet-protocol` for types only, and the runner cannot import the API.
- The status is computed by that listing, so the run writes `mcp_status` right after `createStream` writes `session_started`.
- The runner keeps the `mcp_status` line under the 64 KiB thread line cap (`threads.ts:172`): descriptions are cut to 200 characters, and while the line is longer than 60000 bytes the last withheld entry is dropped and counted in `withheldOmitted`.
- `foldMcpStatusLine` writes pending tools through `ProjectMcpService.replacePendingTools`, exported by `ProjectMcpModule` and imported by `ThreadIngestModule`; the repository stays module-private (`.nax/rules/api-data.md`). The fold marks the thread changed, so the thread's live stream refreshes.
- An MCP build that throws (for example an invalid provider id) leaves the thread without MCP and writes the warning `MCP: could not start MCP servers: <message>`; it never fails the session.
- The `mcp` session input is ignored for an ACP backend.

### Integration

Read-only symbols (verified on koda `main` `3932f532d` and nax `main` `209b41850`):

- `@nathapp/nax-agent/mcp` (0.95.2):
  - `parseMcpConfig(raw: unknown): { ok: true; config: McpConfig } | { ok: false; error: string }`.
  - `McpServerConfig` = `{ command?: string; url?: string; headers?: Record<string, string>; instructions?: string; args: string[]; env: Record<string, string>; stages: McpStage[]; allowedTools?: string[]; timeoutMs: number; enabled: boolean }`.
  - `McpLockFile` = `{ version: 1; servers: Record<string, Record<string, string>>; readOnly?: Record<string, string[]> }`; `parseMcpLock(raw: unknown): McpLockFile | undefined`.
  - `schemaHash(schema: unknown): string` (16 lowercase hex characters).
  - `createMcpPool({ servers, retry?, storyId?, beforeConnect?, connectServer?, clientName?, fetch? }): McpPool`. `fetch` is used for every request of every HTTP server; stdio servers ignore it. `McpPool.close(): Promise<void>`, `McpPool.events()`.
  - `createMcpProviders({ config, pool, projectRoot, readLock, lockRefreshHint, onWithheld? }): readonly ToolProvider[]`. `readLock` is read once per call; a failed read is retried on the next listing. `onWithheld(entry: McpWithheldEntry)`, with `McpWithheldEntry` = `{ serverId; name; reason: 'absent-from-lock' | 'schema-changed'; lockSource: 'project' | 'global' | 'none'; schemaHash; description }`. It fires on every listing.
  - `ToolProvider.tools(workdir): Promise<readonly ProviderTool[]>`.
- `nativeBackend({ toolProviders })` (root `@nathapp/nax-agent`): a tool-name collision between providers throws.
- `ProviderCredentialsService.resolve({ projectId, repoId, providerId })` (`apps/api/src/fleet/provider-credentials/provider-credentials.service.ts:87-101`), priorities `['REPO','PROJECT','GLOBAL']` with a repo, else `['PROJECT','GLOBAL']`. `PROVIDER_ID_PATTERN` = `/^[a-z0-9][a-z0-9._-]{0,47}$/` (`provider-credential.domain.ts:21`).
- `GET /projects/:slug/provider-credentials/status/:providerId` (web tools US-003) answers `{ status: 'available' | 'missing' | 'vault_off' }`.
- `CredentialBroker.providerKey(job, providerId)` and `ThreadProviderKeys` `{ socket; granted(providerId); key?(providerId) }` (`apps/runner/src/thread/session-factory.ts`, web tools US-007/US-011).
- `Git.ok(args, options): Promise<string>` (`apps/runner/src/executor/git.ts:45`); `GIT_REF_RE` (`apps/runner/src/executor/refs.ts`); `isOperationalFailure` (used by `refSha`). `resolveTip(git, repoDir, feature, baseRef)` (`apps/runner/src/thread/thread-worktree.ts:101`) tries the thread's own `refs/heads/feat/<feature>` first, which is why the MCP read does not use it.
- `McpServerEvent` (`@nathapp/nax-agent/mcp`): `{ serverId; workdir; at }` and one of `{ kind: 'connected'; pid; toolCount }`, `{ kind: 'connect-failed'; reason; attempt }`, `{ kind: 'disconnected'; reason; reconnect }`, `{ kind: 'closed' }`. `reason` is already redacted. `pool.listTools` answers `[]` for a server that could not connect; it does not reject.
- `canAttachThreadWeb(thread, capabilities)` (`apps/api/src/fleet/jobs/thread-web-assign.ts:6`) and its call in `PlacementService.assign` (`placement.service.ts:320-322`) gate the project read.
- `ThreadEventWriter.appendRunner` (`apps/runner/src/thread/thread-event-writer.ts`) writes runner lines such as `session_started` (`:217`).
- `PrismaThreadIngestRepository.foldSessionLine` (`apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts:493`) folds session lines into `ChatThread.session` (JSON, no migration needed for a new key); `StoredSession` (`:35`).
- Patterns to follow:
  - project-scoped list routes behind the approval gate: `apps/api/src/fleet/schedules/project-fleet-schedules.controller.ts` (`ProjectMembershipGuard`, `RequiresGuard`, `@Requires`, `@ApprovalGated()`, `ApprovalRouteGate`);
  - an instance setting behind the gate: `apps/api/src/auth/two-factor/instance-security.controller.ts` and `instance-security-route.commands.ts`;
  - a project settings card: `apps/web/components/SettingsWebCard.vue` (`can('project.update')`, `can('project.credential.read')`), rendered in `apps/web/pages/[project]/settings.vue:133-137`;
  - the admin security page: `apps/web/pages/admin/security.vue` (`instance.security.update`).

Symbols this feature changes. The baseline only locates the code; implement the target. New API code imports the protocol types from `@nathapp/fleet-protocol` directly (type-only), not through the `apps/api/src/fleet/common/thread-jobs.ts` mirror.

- `refSha(git, repoDir, ref)` (`apps/runner/src/thread/thread-worktree.ts:89`).
  - Baseline: module-private.
  - Target: exported, unchanged otherwise, so `readRepoMcp` resolves refs the same way.

- `ThreadAssign` (`packages/fleet-protocol/src/threads.ts`).
  - Baseline: no `mcp` field.
  - Target: `mcp?: ThreadMcpAssign`, with:
    - `export type ThreadMcpTokenScheme = 'bearer' | 'raw'`;
    - `export interface ThreadMcpServerAssign { id: string; url: string; headers: Record<string, string>; tokenHeader: string | null; tokenScheme: ThreadMcpTokenScheme; allowedTools: string[] | null; timeoutMs: number; instructions: string | null; approvedTools: Record<string, string>; readOnlyTools: string[] }`;
    - `export interface ThreadMcpAssign { servers: ThreadMcpServerAssign[]; privateHosts: string[] }`.
- `ThreadMcpStatusLine` (new, same file, added to the `ThreadRunnerLine` union at `threads.ts:181`): `{ type: 'mcp_status'; at: string; withheldOmitted?: number; servers: Array<{ id: string; source: 'repo' | 'project'; transport: 'stdio' | 'http'; state: 'attached' | 'dropped'; reason?: string }>; withheld: Array<{ serverId: string; source: 'repo' | 'project'; name: string; reason: 'absent-from-lock' | 'schema-changed'; schemaHash: string; description: string }> }`.
- `RunnerCapabilities` (`packages/fleet-protocol/src/index.ts:92-94`).
  - Target: adds `threadMcp?: true`.
- `parseCapabilitiesCore(raw)` (`apps/api/src/fleet/common/capabilities-core.ts:181-244`).
  - Target: `threadMcp` is strict like `threadWeb`: absent, or exactly `true`; any other value fails with `fail('threadMcp')`.
- `Project` relations and the new model `ProjectMcpServer` (`apps/api/prisma/schema.prisma`), migration `20261223090000_project_mcp_servers`:
  - `id String @id @default(cuid())`, `projectId String` (relation to `Project`, `onDelete: Cascade`), `serverId String`, `url String`, `headers Json @default("{}")`, `tokenHeader String?`, `tokenScheme String @default("bearer")`, `allowedTools Json?`, `timeoutMs Int @default(60000)`, `enabled Boolean @default(true)`, `instructions String?`, `approvedTools Json @default("{}")`, `readOnlyTools Json @default("[]")`, `pendingTools Json @default("[]")`, `createdAt`, `updatedAt`, `@@unique([projectId, serverId])`.
- `InstanceSecuritySetting` (`apps/api/prisma/schema.prisma:100-104`).
  - Target: adds `mcpPrivateHosts Json @default("[]")`, migration `20261223091000_instance_mcp_private_hosts`.
- `ProviderCredentialsService.resolve` (same file as above).
  - Target: for a `providerId` starting with `mcp-`, GLOBAL is never in the priority list.
- `PlacementService.assign` (`apps/api/src/fleet/jobs/placement.service.ts`).
  - Target: when `canAttachThreadMcp(thread, capabilities)` holds (a `SESSION` action on a native backend, any thread kind, and `capabilities.threadMcp === true`), the thread block also passes through `withThreadMcp` (new file `apps/api/src/fleet/jobs/thread-mcp-assign.ts`), fed by a new repository method `findProjectMcp(projectId): Promise<ProjectMcpForAssign>` with `ProjectMcpForAssign = { servers: ThreadMcpServerAssign[]; privateHosts: string[] }` (enabled servers only).
- `ThreadLine` union and its parser (`apps/api/src/fleet/threads/ingest/thread-line.ts:174`, `:364`).
  - Target: adds `McpStatusThreadLine` for `type: 'mcp_status'`, parsed as untrusted input (see "API: mcp_status ingest").
- `PrismaThreadIngestRepository` (same ingest folder).
  - Target: an `mcp_status` line is folded by a new `foldMcpStatusLine` in `apps/api/src/fleet/threads/ingest/mcp-status-fold.ts`, called from the ingest loop; `StoredSession` gains `mcp?: ThreadMcpStatus`, and `foldSessionLine` keeps a same-job session's `mcp` on `session_closed` and `session_failed`, as it keeps `kodaToolsUnavailableOn`.
- `ThreadSession` (`apps/api/src/fleet/threads/domain/chat-thread.domain.ts:55`) and its DTO (`apps/api/src/fleet/threads/dto/thread.dto.ts`).
  - Target: adds `mcp?: ThreadMcpStatus`, `ThreadMcpStatus = { servers: ThreadMcpStatusLine['servers']; withheld: ThreadMcpStatusLine['withheld']; withheldOmitted?: number }`.
- `parseAssign` (`apps/runner/src/supervisor/assign-parser.ts`).
  - Target: validates an optional `thread.mcp` through a new `cleanThreadMcp` in `apps/runner/src/supervisor/assign-mcp.ts`.
- `NaxCapabilityProbe` (`apps/runner/src/capabilities/nax-probe.ts:230-231`).
  - Target: the report adds `threadMcp: true` beside `threadWeb` and `threadImages`.
- `OpenThreadSessionOptions` / `OpenThreadSessionResult` / `AgentSessionFactory` (`apps/runner/src/thread/session-factory.ts:26-92`).
  - Target: options add `mcp?: ThreadMcpInput` = `{ repo?: RepoMcp; project?: ThreadMcpAssign; mode: 'read' | 'ask' | 'full'; tokens(serverId: string): Promise<string | undefined>; warn(message: string): void; signal: AbortSignal }`. The ok result adds `mcp?: SessionMcp` = `{ status: ThreadMcpStatus; close(): Promise<void> }`. The factory set adds optional `buildThreadMcp?`, defaulting to the real one. `toolProviders` is passed to `nativeBackend` outside the web block: the web provider when `thread.web` is set, followed by the MCP providers; with MCP and no web, it holds the MCP providers only, and no web `sandbox` or `webExposure` is set.
- `ThreadJobRun` (`apps/runner/src/thread/thread-job-run.ts`): `providerKeysFor` (~643), the two `sessions.open` calls (REPO `:429`, PROJECT/WORKSPACE `:518`) and `startSessionClose` (`:1534-1542`).
  - Target: call sites only. The MCP logic lives in new modules under `apps/runner/src/thread/mcp/`.
- `ThreadEventWriter` (`apps/runner/src/thread/thread-event-writer.ts`).
  - Target: adds `mcpStatus(status: ThreadMcpStatus): void`, appending an `mcp_status` runner line, refused after the writer is sealed exactly as `started` and `closed` are, and bounded as in "Calls made in this spec".
- `PrismaThreadIngestRepository` constructor (`apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts`), provided by `ThreadIngestModule` (`thread-ingest.module.ts:25-34`).
  - Target: adds a `ProjectMcpService` parameter; `ThreadIngestModule` imports `ProjectMcpModule`.
- `ThreadSession` (`apps/web/lib/thread-types.ts:60`) and `ThreadTimeline.vue` (`apps/web/components/fleet/threads/ThreadTimeline.vue`).
  - Target: `mcp?: ThreadMcpStatus`, rendered by a new `ThreadMcpStatus.vue`.

### API: project MCP servers (US-003, US-004, US-005)

Routes under `projects/:slug/mcp-servers`, guarded like the fleet schedule routes:

- `GET` (`project.read`): the project's servers, ordered by `serverId`, each as `ProjectMcpServerDto` = `{ serverId, url, headers, tokenHeader, tokenScheme, allowedTools, timeoutMs, enabled, instructions, approvedTools, readOnlyTools, pendingTools, updatedAt }`.
- `POST` (`project.update`, approval-gated): creates a server.
- `PATCH /:serverId` (`project.update`, approval-gated): updates the given fields.
- `DELETE /:serverId` (`project.update`, approval-gated): removes it.
- `POST /:serverId/approve` (`project.update`, approval-gated), body `{ tools: Array<{ name: string; schemaHash: string }>; readOnly: string[] }`: replaces `approvedTools` with the given map, sets `readOnlyTools` to `readOnly`, and removes every approved name from `pendingTools`. Approving an empty list revokes every tool.

Validation (400 on a breach, with the field named):

- `serverId`: matches `^[a-z0-9][a-z0-9_-]{0,43}$`, contains no `__`, and is not `web` or `koda`. It is unique per project (409 on a duplicate). It cannot change on `PATCH`.
- `url`: at most 2048 characters, an absolute URL with no user info. Scheme `https`; `http` only when the host is on the instance allowlist. A host that is an IP literal in a blocked range, or `localhost`, is refused unless allowlisted. The API never resolves or connects to the host.
- `headers`: an object of at most 10 entries, names matching `^[A-Za-z0-9-]{1,64}$`, values strings of at most 1024 characters. A header named like `tokenHeader` (case-insensitive) is refused. Header values are not secret: tokens belong in the vault.
- `tokenHeader`: null or a name matching the header-name rule; `tokenScheme`: `'bearer'` (the value sent is `Bearer <token>`) or `'raw'`.
- `allowedTools`: null or at most 100 names of 1 to 128 characters.
- `timeoutMs`: an integer from 1000 to 600000. `instructions`: null or at most 2000 characters.
- Approve body: each `schemaHash` matches `^[0-9a-f]{16}$`; at most 200 tools; every `readOnly` name is in `tools`.

A `PATCH` that changes `url`, `headers`, `tokenHeader` or `tokenScheme` also sets `approvedTools` to `{}`, `readOnlyTools` to `[]` and `pendingTools` to `[]`. A `PATCH` of other fields keeps them.

### API: instance MCP host allowlist (US-002)

- `GET /admin/security/mcp-hosts` (`instance.security.read`) answers `{ hosts: string[] }`.
- `PATCH /admin/security/mcp-hosts` (`instance.security.update`, approval-gated, `projectId: null`) with `{ hosts: string[] }` replaces the list.
- Entry grammar: `host`, `host:port`, `[ipv6]` or `[ipv6]:port`. `host` is a DNS name or an IPv4 literal; an IPv6 literal is always bracketed; `port` is 1 to 65535. No scheme, path or user info. Entries are stored in canonical form (the `host` of `new URL('http://' + entry)`, which lowercases names and compresses IPv6), at most 50, and duplicates are removed.
- Matching, `matchesMcpHost(url: URL, entries: string[]): boolean` (used by the US-004 URL rule and the US-010 fetch): an entry matches when its host equals `url.hostname` (brackets kept for IPv6) and, if it has a port, that port equals the URL's effective port. An entry without a port matches the host on any port; an entry with a port matches only the URL's effective port, which is its explicit port or the scheme's default (443 for `https`, 80 for `http`). So `mcp.lan:443` matches `https://mcp.lan/`.

### API: placement (US-007)

`PlacementService.assign` calls `findProjectMcp` and `withThreadMcp(thread, projectMcp)` only when `canAttachThreadMcp(thread, capabilities)` holds. After that eligibility gate, `withThreadMcp` attaches `mcp: { servers, privateHosts }` for every thread kind when the project has an enabled server. With no enabled project server, it attaches an allowlist-only block only when `privateHosts` is nonempty and the kind is `REPO` or absent (absent means `REPO`); only those threads read repository MCP configuration whose HTTP endpoints need the allowlist. Otherwise it returns the thread unchanged. The block never carries a token.

### API: mcp_status ingest (US-008)

The line is untrusted input:

- `servers` keeps at most 50 entries and `withheld` at most 200; extra entries are dropped.
- An entry with a missing or wrongly typed field is dropped, never fatal.
- `description` is cut to 500 characters, `reason` to 300, names and ids to 128.
- A `schemaHash` that does not match `^[0-9a-f]{16}$` drops the entry.

The fold:

- When the thread's stored session belongs to the line's job and is not stale, `session.mcp` is set to the parsed status.
- For every project server of the thread's project named by a `source: 'project'` withheld entry, `ProjectMcpService.replacePendingTools(projectId, serverId, entries)` sets `pendingTools` to the withheld entries for that server: one per tool name, the last one winning, each `{ name, reason, schemaHash, description, at }`. Tools already in `approvedTools` with the same hash are not pending.
- Withheld entries with `source: 'repo'` change no project server.
- A same-job `session_closed` or `session_failed` keeps `session.mcp`.
- `withheldOmitted`, when present and a non-negative integer, is kept on `session.mcp`.

### Runner: address-checked fetch (US-010)

`createMcpFetch({ privateHosts, lookup?, fetch? }): typeof fetch` in `apps/runner/src/thread/mcp/mcp-fetch.ts`:

1. Parse the request URL. Its host is allowlisted when `matchesMcpHost(url, privateHosts)` answers true.
2. Scheme: `https` passes; `http` passes only for an allowlisted host; anything else rejects with `McpAddressError`.
3. Addresses: an IP literal host (an IPv6 hostname has its brackets stripped first) is checked with `isBlockedAddress` directly, without `lookup`; a name is resolved with `lookup` (default `dns.promises.lookup(host, { all: true })`). A non-allowlisted host with ANY address that `isBlockedAddress` classifies as blocked rejects with `McpAddressError('MCP host <host> is not allowed')`.
4. The request goes to the underlying `fetch` with `redirect: 'manual'`. A 3xx answer rejects with `McpAddressError('MCP server <host> redirected; redirects are not followed')`.

`isBlockedAddress(ip: string): boolean` in `apps/runner/src/thread/mcp/blocked-address.ts` uses a `net.BlockList` with exactly the ranges of `BLOCKED_RANGES` in `apps/api/src/webhook/outbound/address-classifier.ts:15-30`: `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.168.0.0/16`, `224.0.0.0/3`, `::`, `::1`, `fc00::/7`, `fe80::/10`, `ff00::/8`. An IPv6 address inside `::ffff:0:0/96`, in dotted (`::ffff:10.0.0.1`) or hex (`::ffff:7f00:1`) form, is checked as its IPv4 address.

Step 1's allowlist match uses `matchesMcpHost(url, privateHosts)` from `apps/runner/src/thread/mcp/mcp-host-rule.ts` (the matching rule in "API: instance MCP host allowlist").

### Runner: repo MCP config (US-011)

`readRepoMcp({ git, repoDir, baseRef }): Promise<RepoMcp>` in `apps/runner/src/thread/mcp/repo-mcp.ts` (`RepoMcp` is defined at the end of this section):

1. Base commit: `refSha(refs/remotes/origin/<baseRef>)`, else `<baseRef>^{commit}`; a `baseRef` failing `GIT_REF_RE` or resolving to nothing gives no servers and the warning `MCP: base ref <baseRef> not found`. The base commit is resolved with the exported `refSha`.
2. Config: `git show <sha>:.nax/config.json`. No file, or no `mcp` key: no servers, no warning. JSON that does not parse, or an `mcp` block `parseMcpConfig` refuses: no servers and the warning `MCP: the repository's .nax/config.json mcp block is invalid: <error>`.
3. Lock: `git show <sha>:.nax/mcp-lock.json` parsed with `parseMcpLock`. No file or an invalid lock gives `lock: undefined`, which withholds every repo tool (nax's rule).
4. A `git show` that git ran and refused (the path is not in the commit) means the file is absent. A git that could not run at all (`isOperationalFailure`) gives no servers and the warning `MCP: could not read the repository MCP config: <message>`.
5. A server id `web` or `koda` is removed with the warning `MCP: repository server <id> uses a reserved id; skipped`.
6. A `command` server whose id has no entry in the lock's `servers` (including when `lock` is undefined) is removed, and reported through `RepoMcp.unlocked: string[]`, so the session reports it `dropped` with reason `not in the repository lock`. It is never spawned.

`RepoMcp` is therefore `{ servers: Record<string, McpServerConfig>; lock: McpLockFile | undefined; unlocked: string[]; warnings: string[] }`.

### Runner: session MCP (US-012, US-013, US-014)

`buildThreadMcp(input): Promise<BuiltThreadMcp>` in `apps/runner/src/thread/mcp/session-mcp.ts`, with input `ThreadMcpInput & { workdir: string; createMcpPool?; createMcpProviders?; createMcpFetch? }` and `BuiltThreadMcp = { providers: readonly ToolProvider[]; status: ThreadMcpStatus; close(): Promise<void> }`:

1. Repo servers are taken as parsed, with `stages: ['*']`; `enabled: false` servers are skipped.
2. Each project server becomes an `McpServerConfig` with `url`, `headers`, `args: []`, `env: {}`, `stages: ['*']`, `allowedTools` (when not null), `timeoutMs`, `instructions` (when not null), `enabled: true`.
   - When `tokenHeader` is set, the token comes from `tokens(id)`; the header is `Bearer <token>` for `bearer` and the token for `raw`. A missing token drops the server with the warning `MCP: no "mcp-<id>" key in the koda vault for this project; server <id> skipped`.
   - A project server whose id is also a repo server's id is dropped with the warning `MCP: server <id> is defined by the repository; the project server is skipped`.
3. The merged lock is `{ version: 1, servers, readOnly }`: the repo lock's entries for repo servers, plus each kept project server's `approvedTools` and `readOnlyTools`.
4. `createMcpPool({ servers, clientName: 'koda-runner', retry: { maxAttempts: 1, baseDelayMs: 0 }, fetch: createMcpFetch({ privateHosts: project?.privateHosts ?? [] }) })`, then `createMcpProviders({ config: { servers }, pool, projectRoot: workdir, readLock: async () => mergedLock, lockRefreshHint: 'approve the tools in the project settings (MCP servers), or pin them in the repository .nax/mcp-lock.json', onWithheld })`.
5. Prewarm: `buildThreadMcp` starts every provider's `tools(workdir)` at once and waits until all settle, `MCP_OPEN_DEADLINE_MS` (20000) passes, or `input.signal` aborts. On abort it closes the pool and rejects with the abort reason.
6. Each provider is wrapped: a server whose listing had not settled answers `[]`; in a `read` thread only tools with `readOnly: true` are offered.
7. The status is fixed by the prewarm, in this order of precedence per server: named in `RepoMcp.unlocked` → `dropped`, reason `not in the repository lock`; listing not settled → `dropped`, reason `listing timed out`; latest pool event for the workdir `connect-failed`, or `disconnected` with `reconnect: false` → `dropped` with the event's `reason`; otherwise `attached` (including a latest `disconnected` with `reconnect: true`). The withheld entries reported through `onWithheld` are de-duplicated by `(serverId, name)`.
8. No server at all gives no pool and no providers. `close()` closes the pool once.

`ThreadSessionFactory.open` with `mcp` input and a native backend calls `buildThreadMcp` before `createAgentSession`. A throw degrades to no MCP with the warning above. Any later failure of `open` closes the built pool before answering.

### Runner: job run (US-015)

- REPO: `readRepoMcp` with the worktree's repo directory and `row.assign.ref`, plus `thread.mcp`. PROJECT and WORKSPACE: `thread.mcp` only.
- `tokens(id)` answers `providerKeys.key('mcp-<id>')` when `providerKeys.granted('mcp-<id>')` answers true; with no `providerKeys`, no `key`, or no grant it answers `undefined`.
- The `mcp` input's `signal` is the run's halt signal.
- Every collected warning (from `readRepoMcp` and from the `mcp` input's `warn`) is written as a lifecycle `warn`.
- Right after `createStream` writes `session_started`, the run writes the session's `mcp.status` with `writer.mcpStatus` when the session has MCP.
- Every path that ends the session closes its MCP pool: `startSessionClose`, and the halted, cancelled and not-ok branches after `sessions.open` (`thread-job-run.ts:456-465`).

### Web (US-016 to US-019)

- `SettingsMcpCard.vue`, rendered in the project tab after `SettingsWebCard`: lists the servers (`GET /projects/:slug/mcp-servers`), with add, edit and remove forms when `can('project.update')`. Each server with a `tokenHeader` shows its key status from `GET /projects/:slug/provider-credentials/status/mcp-<serverId>` when `can('project.credential.read')`.
- `SettingsMcpPendingTools.vue`, inside each server row: the pending tools (name, reason, description) with an approve checkbox and a read-only switch, and the approved tools. Saving posts the full approved set to `POST .../approve`. A 202 answer shows the approval-pending notice the other gated settings show.
- `pages/admin/security.vue` gains an "MCP private hosts" section: the list from `GET /admin/security/mcp-hosts`, editable when `instance.security.update` is held, saved with `PATCH /admin/security/mcp-hosts`.
- `ThreadMcpStatus.vue`, rendered by `ThreadTimeline.vue` when `thread.session.mcp` is present: one row per server (id, source, transport, state, reason), and the withheld tools with their reason and a hint naming where to approve them (project settings for `project`, the repository lock for `repo`).
- Copy lives in `apps/web/i18n/locales/{en,zh}.json` under `projects.settings.mcp.*`, `admin.security.mcpHosts.*` and `fleet.threads.mcp.*`.

### Failure Handling

| Failure | Behaviour | Story |
|:--|:--|:--|
| Runner without `threadMcp` | Placement attaches no `thread.mcp`; the thread runs without project servers. | US-007 |
| Project server token missing in the vault | That server is dropped with a lifecycle warning naming `mcp-<id>`. | US-012 |
| GLOBAL `mcp-*` credential only | `resolve` does not find it; the server is dropped as missing. | US-006, US-012 |
| Repo `.nax/config.json` absent or without `mcp` | No repo servers, no warning. | US-011 |
| Repo `mcp` block invalid | No repo servers; one lifecycle warning with the parse error. | US-011 |
| Repo lock absent or invalid | Repo HTTP servers attach with every tool withheld and reported; repo command servers are not started and are reported `dropped`. | US-011, US-013 |
| Server id clash | The repo server is used; the project server is dropped with a warning. | US-012 |
| Host not allowed (blocked address, `http` to a non-allowlisted host) | The connection fails with `McpAddressError`; the server is reported `dropped` with the message. | US-010, US-013 |
| Redirect | The request fails with `McpAddressError`; no redirect is followed. | US-010 |
| Server unreachable or listing fails | The server is reported `dropped` with the error; other servers still attach. | US-013 |
| Server does not answer within 20 seconds | It offers no tools this session and is reported `dropped`, reason `listing timed out`; the session opens. | US-013 |
| MCP build throws | The thread runs without MCP; one lifecycle warning. | US-014 |
| Session open fails or the run halts after the build | The MCP pool is closed. | US-014, US-015 |
| Status line over 60000 bytes | Withheld entries are dropped from the end and counted in `withheldOmitted`. | US-015 |
| Malformed `mcp_status` line | Bad entries are dropped; the rest is folded. | US-008 |
| `mcp_status` from an older job or a stale attempt | `session.mcp` is not changed; pending tools are still updated. | US-008 |
| Endpoint edited after approval | Approved, read-only and pending tools are cleared. | US-005 |

## Out of Scope

- MCP servers for ACP backends (Claude Code, Codex): they read their own MCP configuration.
- Command (stdio) servers configured in koda; commands come only from a repository's `.nax/config.json`.
- koda's own tools (memory, tickets, approvals) as MCP tools in a thread.
- OAuth flows for remote MCP servers; only static headers and a vault token.
- The runner host's global `~/.nax/config.json` servers and its global MCP lock.
- Changes to `nax run` jobs dispatched by koda; they keep reading the repository config themselves.
- Pinning DNS answers between the address check and the connection: a host whose DNS changes in that window is not caught. The check runs on every connection.
- A sandbox for stdio repo servers: they run as host processes on the runner, as they do for a koda-dispatched `nax run`.
- Updating the runner context's nax-agent pin note in `.nax/mono/apps/runner/context.md` to 0.95.2: `.nax/` is read-only to the run, so the owner edits it and runs `nax generate` after the feature.
- Showing a thread's MCP status in the CLI.
- US-006 only: `ProviderCredentialsService.availableProviders` keeps counting a GLOBAL `mcp-*` row for placement and the dashboard; only `resolve` ignores it, which is what grants use.
- US-006 only: refusing the creation of a GLOBAL `mcp-*` credential; such a credential is stored but never resolved.
- US-005 only: checking an approved hash against `pendingTools`; an admin may approve a hash learned elsewhere, and the runner only admits a tool whose live schema hashes to it.
- US-008 only: concurrent `mcp_status` lines for one project server are last-write-wins on `pendingTools`; no merge across sessions.
- US-013 only: refreshing a running session's tools after an approval; approved tools appear from the next session open.



## Stories

### US-001: Protocol MCP block, status line and the threadMcp capability

No dependencies. Workdir: `apps/api`.

Adds `ThreadMcpTokenScheme`, `ThreadMcpServerAssign`, `ThreadMcpAssign`, `ThreadMcpStatusLine` (in the `ThreadRunnerLine` union) and the optional `ThreadAssign.mcp` to `@nathapp/fleet-protocol`, the optional `RunnerCapabilities.threadMcp`, and strict parsing of `threadMcp` in `parseCapabilitiesCore`.

### US-002: Instance MCP host allowlist

No dependencies. Workdir: `apps/api`.

Adds `InstanceSecuritySetting.mcpPrivateHosts`, `InstanceSecurityService.mcpPrivateHosts()` and `updateMcpPrivateHosts(hosts)`, `normalizeMcpHostEntry` and `matchesMcpHost` in `apps/api/src/projects/mcp/mcp-host-rule.ts`, and the gated `GET` / `PATCH /admin/security/mcp-hosts` routes with their approval command variant.

### US-003: Project MCP servers

No dependencies. Workdir: `apps/api`.

Adds the `ProjectMcpServer` model and migration, and a `ProjectMcpModule` in `apps/api/src/projects/mcp/` with the list, create, update and delete routes, the `serverId` rules, their approval command variants, and `ProjectMcpService.replacePendingTools(projectId, serverId, entries)`. The module exports `ProjectMcpService` only.

### US-004: Project MCP server validation

Depends on US-002, US-003. Workdir: `apps/api`.

Adds the URL rule (reading `InstanceSecurityService.mcpPrivateHosts()` and `matchesMcpHost`), and the header, token, tool-list, timeout and instructions rules, to the create and update routes.

### US-005: Approving project server tools

Depends on US-003. Workdir: `apps/api`.

Adds the gated `POST /projects/:slug/mcp-servers/:serverId/approve` route and the rule that an endpoint edit clears approved, read-only and pending tools.

### US-006: mcp- credentials never resolve from global scope

No dependencies. Workdir: `apps/api`.

`ProviderCredentialsService.resolve` drops GLOBAL from the priority list for a provider id starting with `mcp-`, so the sync grant path and the key status route never answer a global `mcp-*` key.

### US-007: Placement attaches the MCP block

Depends on US-001, US-002, US-003, US-005. Workdir: `apps/api`.

Adds `canAttachThreadMcp`, `withThreadMcp` and `findProjectMcp`, and calls them in `PlacementService.assign` after the web block.

### US-008: mcp_status ingest

Depends on US-001, US-003. Workdir: `apps/api`.

Parses `mcp_status` lines, folds them into `ChatThread.session.mcp` and, through `ProjectMcpService.replacePendingTools`, into each named project server's `pendingTools`; keeps `session.mcp` on a same-job close; exposes `session.mcp` on the thread DTO.

### US-009: Runner on nax-agent 0.95.2, MCP block parsing and capability

Depends on US-001. Workdir: `apps/runner`.

Pins `@nathapp/nax-agent` and `@nathapp/nax-agent-acp` to `0.95.2`, validates `thread.mcp` in `cleanThreadMcp`, and reports `threadMcp: true` from `NaxCapabilityProbe`.

### US-010: Address-checked fetch for MCP

Depends on US-009. Workdir: `apps/runner`.

Adds `isBlockedAddress`, the runner's `matchesMcpHost` (the rule and vectors of "API: instance MCP host allowlist"), and `createMcpFetch`.

### US-011: Repo MCP config from the base commit

Depends on US-009. Workdir: `apps/runner`.

Exports `refSha` and adds `readRepoMcp`, including the reserved-id rule and the rule that an unlocked command server is never started.

### US-012: Session MCP build: merge, tokens, lock, pool and providers

Depends on US-010, US-011. Workdir: `apps/runner`.

Adds `buildThreadMcp` steps 1 to 4 and 8 of "Runner: session MCP": the merged server list, tokens, the merged lock, the pool, the providers and `close()`.

### US-013: Session MCP prewarm, status and read-mode filter

Depends on US-012. Workdir: `apps/runner`.

Adds steps 5 to 7 of "Runner: session MCP" to `buildThreadMcp`: the bounded parallel listing, the wrapped providers (timed-out servers and the `read` filter) and the fixed status.

### US-014: Session factory wiring and MCP lifecycle

Depends on US-013. Workdir: `apps/runner`.

Wires `buildThreadMcp` into `ThreadSessionFactory.open` through `OpenThreadSessionOptions.mcp`, passes `toolProviders` outside the web block, degrades a build throw to no MCP, and closes the pool when `open` fails after the build.

### US-015: Job run: MCP input, the mcp_status line and closing the pool

Depends on US-014. Workdir: `apps/runner`.

Passes the MCP input to both `sessions.open` calls, writes the warnings and the bounded `mcp_status` line after `createStream`, and closes the pool on every path that ends the session.

### US-016: Settings MCP servers card

Depends on US-004, US-006. Workdir: `apps/web`.

Adds `SettingsMcpCard.vue` and renders it in the project settings tab.

### US-017: Approving tools in settings

Depends on US-005, US-008, US-016. Workdir: `apps/web`.

Adds `SettingsMcpPendingTools.vue` inside each server row of `SettingsMcpCard.vue`.

### US-018: Admin MCP private hosts

Depends on US-002. Workdir: `apps/web`.

Adds the MCP private hosts section to `pages/admin/security.vue`.

### US-019: Thread MCP status

Depends on US-008. Workdir: `apps/web`.

Adds `ThreadMcpStatus.vue`, rendered by `ThreadTimeline.vue`.

### Context Files

**US-001**
- `packages/fleet-protocol/src/threads.ts` — ThreadAssign, the runner line union and the web/images blocks to mirror.
- `apps/api/src/fleet/common/capabilities-core.ts` — strict flag parsing for threadWeb and threadImages.
- `apps/api/src/fleet/common/capabilities-thread.spec.ts` — the threadImages capability tests to mirror.

**US-002**
- `apps/api/src/auth/two-factor/instance-security.controller.ts` — the gated instance route to mirror.
- `apps/api/src/auth/two-factor/instance-security-route.commands.ts` — the approval command registration to mirror.
- `apps/api/src/auth/two-factor/instance-security.service.ts` — the setting row reads and writes.
- `apps/api/test/integration/auth/instance-security.integration.spec.ts` — the integration harness to mirror.

**US-003**
- `apps/api/src/fleet/schedules/project-fleet-schedules.controller.ts` — project-scoped list routes behind the approval gate.
- `apps/api/src/projects/project-membership.guard.ts` — the project guard and `@CurrentProject`.
- `.nax/rules/api-data.md` — repositories stay module-private; other modules call the service.

**US-004**
- `apps/api/src/webhook/outbound/address-classifier.ts` — the blocked address ranges for IP-literal hosts.
- `apps/api/src/projects/mcp/mcp-host-rule.ts` — created by US-002, used here.
- `apps/api/src/projects/mcp/project-mcp.service.ts` — created by US-003, extended here.

**US-005**
- `apps/api/src/projects/mcp/project-mcp-servers.controller.ts` — created by US-003, extended here.
- `apps/api/src/projects/mcp/project-mcp.service.ts` — created by US-003, extended here.

**US-006**
- `apps/api/src/fleet/provider-credentials/provider-credentials.service.ts` — `resolve` priorities.
- `apps/api/src/fleet/provider-credentials/provider-credential.domain.ts` — scopes and the provider id pattern.

**US-007**
- `apps/api/src/fleet/jobs/thread-web-assign.ts` — `canAttachThreadWeb` and `withThreadWeb` to mirror.
- `apps/api/src/fleet/jobs/placement.service.ts` — `assign` and the ASSIGN build.
- `apps/api/src/fleet/jobs/placement.service.project-thread.spec.ts` — the placement harness, including the no-read-for-ACP test to mirror.

**US-008**
- `apps/api/src/fleet/threads/ingest/thread-line.ts` — the line union and parser.
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts` — the ingest loop and `foldSessionLine`.
- `apps/api/src/fleet/threads/ingest/thread-ingest.module.ts` — the module that provides the ingest repository.
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — `ThreadSession`.
- `apps/api/src/projects/mcp/project-mcp.service.ts` — `replacePendingTools` (created by US-003).

**US-009**
- `apps/runner/src/supervisor/assign-web.ts` — `cleanThreadWeb` to mirror.
- `apps/runner/src/supervisor/assign-parser.ts` — where the thread block is validated.
- `apps/runner/src/capabilities/nax-probe.ts` — the capability report.

**US-010**
- `apps/api/src/webhook/outbound/address-classifier.ts` — the ranges to mirror (read only; the runner cannot import it).

**US-011**
- `apps/runner/src/thread/thread-worktree.ts` — `refSha` and why `resolveTip` is not used.
- `apps/runner/src/executor/refs.ts` — `GIT_REF_RE`.
- `apps/runner/src/executor/git.ts` — `Git.ok`.

**US-012**
- `apps/runner/src/thread/web/session-web.ts` — how a per-session tool piece is built.
- `apps/runner/src/thread/mcp/repo-mcp.ts` — `RepoMcp` (created by US-011).
- `apps/runner/src/thread/mcp/mcp-fetch.ts` — `createMcpFetch` (created by US-010).

**US-013**
- `apps/runner/src/thread/mcp/session-mcp.ts` — created by US-012, extended here.

**US-014**
- `apps/runner/src/thread/session-factory.ts` — the session factory and the web provider wiring.
- `apps/runner/test/unit/thread-session-factory-web.spec.ts` — the factory test harness to mirror.
- `apps/runner/src/thread/mcp/session-mcp.ts` — `buildThreadMcp` (created by US-012).

**US-015**
- `apps/runner/src/thread/thread-job-run.ts` — the open calls, `createStream`, the halted/cancelled/not-ok branches, `providerKeysFor` and `startSessionClose`.
- `apps/runner/src/thread/thread-event-writer.ts` — runner lines and the `sealed` guard.
- `apps/runner/test/unit/thread-job-run-web-open.spec.ts` — the job-run test harness to mirror.

**US-016**
- `apps/web/components/SettingsWebCard.vue` — the settings card to mirror.
- `apps/web/pages/[project]/settings.vue` — the project tab.
- `apps/web/tests/components/settings-web-card.spec.ts` — the card test harness to mirror.

**US-017**
- `apps/web/components/SettingsMcpCard.vue` — created by US-016, extended here.

**US-018**
- `apps/web/pages/admin/security.vue` — the admin security page.
- `apps/web/tests/pages/admin-security.spec.ts` — the page test harness.

**US-019**
- `apps/web/components/fleet/threads/ThreadTimeline.vue` — where session notices render.
- `apps/web/lib/thread-types.ts` — `ThreadSession`.
- `apps/web/tests/components/thread-timeline.spec.ts` — the timeline test harness.

### Creates

**US-001**
- `apps/api/src/fleet/common/capabilities-mcp.spec.ts`

**US-002**
- `apps/api/prisma/migrations/20261223091000_instance_mcp_private_hosts/migration.sql`
- `apps/api/src/auth/two-factor/instance-mcp-hosts.controller.ts`
- `apps/api/src/auth/two-factor/dto/instance-mcp-hosts.dto.ts`
- `apps/api/src/projects/mcp/mcp-host-rule.ts`
- `apps/api/src/projects/mcp/mcp-host-rule.spec.ts`
- `apps/api/test/integration/auth/instance-mcp-hosts.integration.spec.ts`

**US-003**
- `apps/api/prisma/migrations/20261223090000_project_mcp_servers/migration.sql`
- `apps/api/src/projects/mcp/project-mcp.module.ts`
- `apps/api/src/projects/mcp/project-mcp-servers.controller.ts`
- `apps/api/src/projects/mcp/project-mcp.service.ts`
- `apps/api/src/projects/mcp/prisma-project-mcp.repository.ts`
- `apps/api/src/projects/mcp/project-mcp-route.commands.ts`
- `apps/api/src/projects/mcp/dto/project-mcp-server.dto.ts`
- `apps/api/test/integration/projects/project-mcp-servers.integration.spec.ts`

**US-004**
- `apps/api/src/projects/mcp/mcp-url-rule.ts`
- `apps/api/test/integration/projects/project-mcp-validation.integration.spec.ts`

**US-005**
- `apps/api/test/integration/projects/project-mcp-approve.integration.spec.ts`

**US-006**
- `apps/api/src/fleet/provider-credentials/provider-credentials.mcp-scope.spec.ts`

**US-007**
- `apps/api/src/fleet/jobs/thread-mcp-assign.ts`
- `apps/api/src/fleet/jobs/placement.service.thread-mcp.spec.ts`

**US-008**
- `apps/api/src/fleet/threads/ingest/mcp-status-fold.ts`
- `apps/api/test/integration/fleet/thread-mcp-status.integration.spec.ts`

**US-009**
- `apps/runner/src/supervisor/assign-mcp.ts`
- `apps/runner/src/supervisor/assign-mcp.spec.ts`

**US-010**
- `apps/runner/src/thread/mcp/blocked-address.ts`
- `apps/runner/src/thread/mcp/mcp-host-rule.ts`
- `apps/runner/src/thread/mcp/mcp-fetch.ts`
- `apps/runner/test/unit/thread-mcp-fetch.spec.ts`

**US-011**
- `apps/runner/src/thread/mcp/repo-mcp.ts`
- `apps/runner/test/unit/thread-mcp-repo.spec.ts`

**US-012**
- `apps/runner/src/thread/mcp/session-mcp.ts`
- `apps/runner/test/unit/thread-mcp-session.spec.ts`

**US-013**
- `apps/runner/test/unit/thread-mcp-prewarm.spec.ts`

**US-014**
- `apps/runner/test/unit/thread-session-factory-mcp.spec.ts`
- `apps/runner/test/integration/thread-mcp-http.integration.spec.ts`

**US-015**
- `apps/runner/test/unit/thread-job-run-mcp.spec.ts`

**US-016**
- `apps/web/components/SettingsMcpCard.vue`
- `apps/web/tests/components/settings-mcp-card.spec.ts`

**US-017**
- `apps/web/components/SettingsMcpPendingTools.vue`
- `apps/web/tests/components/settings-mcp-pending-tools.spec.ts`

**US-018**
- `apps/web/tests/pages/admin-security-mcp-hosts.spec.ts`

**US-019**
- `apps/web/components/fleet/threads/ThreadMcpStatus.vue`
- `apps/web/tests/components/thread-mcp-status.spec.ts`

### Modifies

**US-001**
- `packages/fleet-protocol/src/threads.ts` — adds ThreadMcpTokenScheme, ThreadMcpServerAssign, ThreadMcpAssign, ThreadMcpStatusLine (in the ThreadRunnerLine union) and the optional ThreadAssign.mcp field.
- `packages/fleet-protocol/src/index.ts` — adds the optional RunnerCapabilities.threadMcp flag and exports the new types.
- `apps/api/src/fleet/common/capabilities-core.ts` — validates threadMcp strictly and keeps it on the parsed capabilities.

**US-002**
- `apps/api/prisma/schema.prisma` — adds mcpPrivateHosts Json default [] to model InstanceSecuritySetting.
- `apps/api/src/auth/two-factor/instance-security.service.ts` — adds mcpPrivateHosts() and updateMcpPrivateHosts(hosts).
- `apps/api/src/auth/two-factor/instance-security-route.commands.ts` — registers the mcp-hosts update variant.
- `apps/api/src/auth/two-factor/two-factor.module.ts` — registers InstanceMcpHostsController.
- `apps/api/src/i18n/en/auth.json` — adds the mcp-hosts validation messages.
- `apps/api/src/i18n/zh/auth.json` — adds the mcp-hosts validation messages.
- `openapi.json` — regenerated for the mcp-hosts routes.

**US-003**
- `apps/api/prisma/schema.prisma` — adds model ProjectMcpServer and the Project relation.
- `apps/api/src/app.module.ts` — imports ProjectMcpModule.
- `apps/api/src/i18n/en/projects.json` — adds the mcp server id and conflict messages.
- `apps/api/src/i18n/zh/projects.json` — adds the mcp server id and conflict messages.
- `openapi.json` — regenerated for the mcp-servers routes.

**US-004**
- `apps/api/src/i18n/en/projects.json` — adds the mcp server url, header, token, tool-list, timeout and instructions messages.
- `apps/api/src/i18n/zh/projects.json` — adds the same messages.
- `openapi.json` — regenerated for the validated create and update bodies.

**US-005**
- `openapi.json` — regenerated for the approve route; the route, service method, command variant and body DTO extend the project MCP module US-003 creates in this branch.

**US-006**
- `apps/api/src/fleet/provider-credentials/provider-credentials.service.ts` — drops GLOBAL from resolve's priorities for an mcp- provider id.

**US-007**
- `apps/api/src/fleet/jobs/placement.service.ts` — calls findProjectMcp and withThreadMcp in assign() when canAttachThreadMcp holds, after the web block.
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts` — adds findProjectMcp.
- `apps/api/src/fleet/jobs/domain/fleet-job.domain.ts` — declares findProjectMcp on the repository interface beside findProjectWeb.

**US-008**
- `apps/api/src/fleet/threads/ingest/thread-line.ts` — adds McpStatusThreadLine to the union and parses it as untrusted input.
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts` — takes ProjectMcpService, calls foldMcpStatusLine for an mcp_status line, adds mcp to StoredSession, and keeps a same-job session's mcp in foldSessionLine on close and failure.
- `apps/api/src/fleet/threads/ingest/thread-ingest.module.ts` — imports ProjectMcpModule for ProjectMcpService.
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.spec.ts` — the `new PrismaThreadIngestRepository(...)` construction at line 110 passes a ProjectMcpService stub as the added argument; every assertion is unchanged.
- `apps/api/src/fleet/threads/ingest/prisma-thread-cost-review.spec.ts` — the `new PrismaThreadIngestRepository(...)` construction at line 27 passes a ProjectMcpService stub as the added argument; every assertion is unchanged.
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — adds the optional ThreadSession.mcp.
- `apps/api/src/fleet/threads/dto/thread.dto.ts` — exposes session.mcp.
- `openapi.json` — regenerated for session.mcp.

**US-009**
- `apps/runner/package.json` — pins @nathapp/nax-agent and @nathapp/nax-agent-acp to 0.95.2.
- `apps/runner/src/supervisor/assign-parser.ts` — validates thread.mcp through cleanThreadMcp.
- `apps/runner/src/capabilities/nax-probe.ts` — adds threadMcp true to the capability report.
- `apps/runner/src/capabilities/nax-probe.spec.ts` — the exact capability report objects at lines 240 and 532 gain threadMcp true; every other key is unchanged.
- `bun.lock` — refreshed for the nax-agent 0.95.2 pin.

**US-011**
- `apps/runner/src/thread/thread-worktree.ts` — exports refSha, unchanged otherwise.

**US-014**
- `apps/runner/src/thread/session-factory.ts` — adds OpenThreadSessionOptions.mcp, the ok result's mcp and the injectable buildThreadMcp; passes toolProviders outside the web block; degrades a build throw; closes the pool when open fails after the build.

**US-015**
- `apps/runner/src/thread/thread-job-run.ts` — passes the MCP input to both sessions.open calls, writes warnings and mcp_status after createStream, and closes the pool on every path that ends the session.
- `apps/runner/src/thread/thread-event-writer.ts` — adds mcpStatus with the sealed guard and the 60000-byte bound.

**US-016**
- `apps/web/pages/[project]/settings.vue` — renders SettingsMcpCard after SettingsWebCard in the project tab.
- `apps/web/i18n/locales/en.json` — adds projects.settings.mcp keys.
- `apps/web/i18n/locales/zh.json` — adds projects.settings.mcp keys.

**US-017**
- `apps/web/i18n/locales/en.json` — adds projects.settings.mcp.pending keys; the pending tools component renders inside the SettingsMcpCard US-016 creates in this branch.
- `apps/web/i18n/locales/zh.json` — adds projects.settings.mcp.pending keys.

**US-018**
- `apps/web/pages/admin/security.vue` — adds the MCP private hosts section.
- `apps/web/i18n/locales/en.json` — adds admin.security.mcpHosts keys.
- `apps/web/i18n/locales/zh.json` — adds admin.security.mcpHosts keys.

**US-019**
- `apps/web/components/fleet/threads/ThreadTimeline.vue` — renders ThreadMcpStatus when session.mcp is present.
- `apps/web/lib/thread-types.ts` — adds ThreadMcpStatus and the optional ThreadSession.mcp.
- `apps/web/i18n/locales/en.json` — adds fleet.threads.mcp keys.
- `apps/web/i18n/locales/zh.json` — adds fleet.threads.mcp keys.

### Seams

- **US-004 reads US-002.** A US-004 integration AC enters at `POST /api/projects/:slug/mcp-servers` with an `http` URL whose host the instance allowlist holds, proving the URL rule reads `InstanceSecurityService.mcpPrivateHosts()` and `matchesMcpHost`.
- **US-007 placement.** Its ACs enter at `PlacementService.placeJob` for a queued native THREAD job whose project has an enabled server, with a runner whose capabilities carry `threadMcp: true`, and assert the ASSIGN payload's `thread.mcp`; an ACP thread asserts no `findProjectMcp` read.
- **US-008 ingest.** Its integration ACs enter at the runner thread-stream ingest route (`ThreadIngestor.ingest`) with an `mcp_status` line, and assert the stored `session.mcp` and `pendingTools`.
- **US-014 factory.** Its unit ACs spy the injected `buildThreadMcp` and enter at `ThreadSessionFactory.open`; its integration AC runs the real `createMcpFetch`, `createMcpPool` and `createMcpProviders` against a local streamable-HTTP MCP server on an allowlisted `127.0.0.1:<port>`.
- **US-015 job run.** Its ACs enter at `ThreadJobRun.start` with an ASSIGN carrying `thread.mcp`, and assert the `sessions.open` input, the written `mcp_status` line and the pool close.
- **US-016 to US-019.** The web tests stub `$api` and assert the exact paths and bodies of the routes in "Web".

## Acceptance Criteria

### US-001

1. [unit] `parseCapabilitiesCore` given an otherwise valid report with `threadMcp: true` returns capabilities whose `threadMcp` is `true`.
2. [unit] `parseCapabilitiesCore` given a valid report without `threadMcp` returns capabilities with no `threadMcp` property.
3. [unit] `parseCapabilitiesCore` given `threadMcp: 'yes'` throws `CapabilityValidationError` naming `threadMcp`.

Verification note: `bun run type-check` from the repo root compiles every `ThreadAssign`, `ThreadRunnerLine` and `RunnerCapabilities` consumer with the new members.

### US-002

1. [integration] `GET /api/admin/security/mcp-hosts` by a global admin on a fresh instance answers 200 with a body deep-equal to `{ hosts: [] }`.
2. [integration] `PATCH /api/admin/security/mcp-hosts` with `{ hosts: ['MCP.lan:8080', '10.0.0.5', '[FD00:0::5]:8443'] }` by a holder of `instance.security.update` answers 200 with a body deep-equal to `{ hosts: ['mcp.lan:8080', '10.0.0.5', '[fd00::5]:8443'] }`.
3. [integration] `PATCH /api/admin/security/mcp-hosts` with `{ hosts: ['mcp.lan', 'mcp.lan'] }` answers a body deep-equal to `{ hosts: ['mcp.lan'] }`.
4. [integration] `PATCH /api/admin/security/mcp-hosts` with `'https://mcp.lan'` answers 400.
5. [integration] `PATCH /api/admin/security/mcp-hosts` with `'mcp.lan/x'` answers 400.
6. [integration] `PATCH /api/admin/security/mcp-hosts` with the unbracketed IPv6 literal `'fd00::5'` answers 400.
7. [integration] `PATCH /api/admin/security/mcp-hosts` with `'mcp.lan:70000'` answers 400.
8. [integration] `PATCH /api/admin/security/mcp-hosts` with 51 distinct hosts answers 400.
9. [integration] `PATCH /api/admin/security/mcp-hosts` by an authenticated user without `instance.security.update` answers 403.
10. [integration] `GET /api/admin/security/mcp-hosts` by an authenticated user without `instance.security.read` answers 403.
11. [integration] After `PATCH /api/admin/security/mcp-hosts`, `GET /api/admin/security` answers the same `requireTwoFactor` value it answered before the patch.
12. [unit] `InstanceSecurityService.mcpPrivateHosts()` answers `[]` when no setting row exists.
13. [unit] `matchesMcpHost(new URL('https://mcp.lan/x'), ['mcp.lan:443'])` answers true.
14. [unit] `matchesMcpHost(new URL('http://mcp.lan:9090/x'), ['mcp.lan:8080'])` answers false.
15. [unit] `matchesMcpHost(new URL('http://[fd00::5]:8443/x'), ['[fd00::5]:8443'])` answers true.

Verification note: from `apps/api`, `prisma migrate diff` from the migrations to the schema shows no change for `mcpPrivateHosts`. `bun run generate` from the repo root leaves `openapi.json` in sync.

### US-003

1. [integration] `POST /api/projects/:slug/mcp-servers` with `{ serverId: 'docs', url: 'https://mcp.example.com/mcp' }` by a holder of `project.update` answers 201 with a body that matches `{ serverId: 'docs', url: 'https://mcp.example.com/mcp', headers: {}, tokenHeader: null, tokenScheme: 'bearer', allowedTools: null, timeoutMs: 60000, enabled: true, instructions: null, approvedTools: {}, readOnlyTools: [], pendingTools: [] }`.
2. [integration] `GET /api/projects/:slug/mcp-servers` by a project member with `project.read` answers the project's server ids in `serverId` order.
3. [integration] `GET /api/projects/:slug/mcp-servers` answers none of another project's servers.
4. [integration] `POST /api/projects/:slug/mcp-servers` with a `serverId` the project already has answers 409.
5. [integration] `POST /api/projects/:slug/mcp-servers` with `serverId` `'web'` answers 400.
6. [integration] `POST /api/projects/:slug/mcp-servers` with `serverId` `'koda'` answers 400.
7. [integration] `POST /api/projects/:slug/mcp-servers` with `serverId` `'a__b'` answers 400.
8. [integration] `POST /api/projects/:slug/mcp-servers` with `serverId` `'Docs'` answers 400.
9. [integration] `PATCH /api/projects/:slug/mcp-servers/docs` with `{ enabled: false }` answers 200 with `enabled` false.
10. [integration] After `DELETE /api/projects/:slug/mcp-servers/docs`, `GET /api/projects/:slug/mcp-servers` lists no server `docs`.
11. [integration] `PATCH /api/projects/:slug/mcp-servers/docs` with a `serverId` field answers 400.
12. [integration] `POST /api/projects/:slug/mcp-servers` by a project member without `project.update` answers 403.
13. [integration] Deleting the project removes its `ProjectMcpServer` rows.
14. [integration] `ProjectMcpService.replacePendingTools(projectId, 'docs', entries)` stores `entries` as the server's `pendingTools`.

Verification note: from `apps/api`, `prisma migrate diff` from the migrations to the schema shows no change for `ProjectMcpServer`. `bun run generate` from the repo root leaves `openapi.json` in sync.

### US-004

1. [integration] `POST /api/projects/:slug/mcp-servers` with `url` `'http://mcp.example.com/mcp'` answers 400 while `mcp.example.com` is not on the instance allowlist.
2. [integration] `POST /api/projects/:slug/mcp-servers` with `url` `'http://mcp.lan:8080/mcp'` answers 201 when the instance allowlist holds `'mcp.lan:8080'`.
3. [integration] `POST /api/projects/:slug/mcp-servers` with `url` `'https://127.0.0.1/mcp'` answers 400 when `127.0.0.1` is not allowlisted.
4. [integration] `POST /api/projects/:slug/mcp-servers` with `url` `'https://localhost/mcp'` answers 400 when `localhost` is not allowlisted.
5. [integration] `POST /api/projects/:slug/mcp-servers` with `url` `'https://[::1]/mcp'` answers 400 when `[::1]` is not allowlisted.
6. [integration] `POST /api/projects/:slug/mcp-servers` with `url` `'https://user:pw@mcp.example.com/mcp'` answers 400.
7. [integration] `POST /api/projects/:slug/mcp-servers` with a 2049-character `https` `url` answers 400.
8. [integration] `POST /api/projects/:slug/mcp-servers` with `tokenHeader` `'Authorization'` and `headers` `{ authorization: 'x' }` answers 400.
9. [integration] `POST /api/projects/:slug/mcp-servers` with 11 `headers` entries answers 400.
10. [integration] `POST /api/projects/:slug/mcp-servers` with a header named `'bad name'` answers 400.
11. [integration] `POST /api/projects/:slug/mcp-servers` with `tokenScheme` `'basic'` answers 400.
12. [integration] `POST /api/projects/:slug/mcp-servers` with `timeoutMs` 999 answers 400.
13. [integration] `POST /api/projects/:slug/mcp-servers` with `allowedTools` holding 101 names answers 400.
14. [integration] `POST /api/projects/:slug/mcp-servers` with a 2001-character `instructions` answers 400.
15. [integration] `PATCH /api/projects/:slug/mcp-servers/docs` with `url` `'http://mcp.example.com/mcp'` answers 400 while `mcp.example.com` is not allowlisted.

### US-005

1. [integration] `POST /api/projects/:slug/mcp-servers/docs/approve` with `{ tools: [{ name: 'search', schemaHash: '0123456789abcdef' }], readOnly: ['search'] }` answers 200 with `approvedTools` deep-equal to `{ search: '0123456789abcdef' }`.
2. [integration] The same approve answers `readOnlyTools` deep-equal to `['search']`.
3. [integration] Approving `search` on a server whose `pendingTools` holds `search` and `fetch` answers `pendingTools` whose names are exactly `['fetch']`.
4. [integration] Approving `{ tools: [], readOnly: [] }` on a server with approved tools answers `approvedTools` deep-equal to `{}`.
5. [integration] Approving a tool whose `schemaHash` is `'XYZ'` answers 400.
6. [integration] Approving with `readOnly: ['other']` where `other` is not in `tools` answers 400.
7. [integration] Approving 201 tools answers 400.
8. [integration] `PATCH /api/projects/:slug/mcp-servers/docs` with a new `url`, on a server with approved, read-only and pending tools, answers a body whose `approvedTools`, `readOnlyTools` and `pendingTools` deep-equal `{}`, `[]` and `[]`.
9. [integration] `PATCH` with new `headers` answers `approvedTools` deep-equal to `{}`.
10. [integration] `PATCH` with a new `tokenScheme` answers `approvedTools` deep-equal to `{}`.
11. [integration] `PATCH` with a new `tokenHeader` answers `approvedTools` deep-equal to `{}`.
12. [integration] `PATCH` with only a new `timeoutMs` answers the `approvedTools` the server had before.
13. [integration] `POST /api/projects/:slug/mcp-servers/docs/approve` by a project member without `project.update` answers 403.
14. [integration] Approving on a `serverId` the project does not have answers 404.

Verification note: `bun run generate` from the repo root leaves `openapi.json` in sync.

### US-006

1. [unit] `ProviderCredentialsService.resolve({ projectId, repoId: null, providerId: 'mcp-docs' })` with only a GLOBAL `mcp-docs` credential answers no credential.
2. [unit] `resolve` with a PROJECT `mcp-docs` credential answers that credential.
3. [unit] `resolve` with a REPO `mcp-docs` credential and a `repoId` answers the REPO credential.
4. [unit] `resolve({ providerId: 'tavily' })` with only a GLOBAL `tavily` credential answers it.
5. [integration] `GET /api/projects/:slug/provider-credentials/status/mcp-docs` answers `missing` when only a GLOBAL `mcp-docs` credential exists.

### US-007

1. [unit] `canAttachThreadMcp` answers true for a native `SESSION` thread of kind REPO on a runner with `threadMcp: true`.
2. [unit] `canAttachThreadMcp` answers true for a native `SESSION` thread of kind WORKSPACE on a runner with `threadMcp: true`.
3. [unit] `canAttachThreadMcp` answers false for an ACP backend thread.
4. [unit] `canAttachThreadMcp` answers false for a thread whose action is not `SESSION`.
5. [unit] `canAttachThreadMcp` answers false on a runner without `threadMcp`.
6. [unit] `withThreadMcp(thread, { servers: [docs], privateHosts: ['mcp.lan'] })` answers the thread with `mcp` deep-equal to `{ servers: [docs], privateHosts: ['mcp.lan'] }`.
7. [unit] `withThreadMcp(thread, { servers: [], privateHosts: [] })` answers the thread with no `mcp` property.
8. [integration] `PrismaFleetJobRepository.findProjectMcp(projectId)` answers only the project's enabled servers, each mapped to `ThreadMcpServerAssign` with its `approvedTools` and `readOnlyTools`.
9. [integration] `findProjectMcp` answers the instance's `mcpPrivateHosts` as `privateHosts`.
10. [integration] `PlacementService.placeJob` for a queued native THREAD job of a project with an enabled server, on a runner whose capabilities carry `threadMcp: true`, writes an ASSIGN whose `thread.mcp.servers[0].id` is the server's `serverId`.
11. [integration] The same placement on a runner without `threadMcp` writes an ASSIGN with no `thread.mcp`.
12. [unit] `PlacementService.assign` for an ACP thread never calls `findProjectMcp`.
13. [integration] For a project whose `mcp-docs` PROJECT credential exists, the ASSIGN that placement writes on a `threadMcp` runner carries no field whose value is that credential's key.

### US-008

1. [unit] `parseThreadLine` given a valid `mcp_status` line answers an `McpStatusThreadLine` deep-equal to the line's `servers` and `withheld`.
2. [unit] `parseThreadLine` drops a withheld entry whose `schemaHash` is `'nothex'` and keeps the others.
3. [unit] `parseThreadLine` cuts a 600-character `description` to 500 characters.
4. [unit] `parseThreadLine` keeps at most 200 `withheld` entries.
5. [unit] `parseThreadLine` keeps at most 50 `servers` entries.
6. [integration] Ingesting an `mcp_status` line for the job that owns the thread's live session sets the thread's stored `session.mcp` deep-equal to the parsed status.
7. [integration] `GET /api/projects/:slug/threads/:id` answers the folded status under `session.mcp`.
8. [integration] Ingesting an `mcp_status` line for a job whose session is not the thread's stored session leaves `session.mcp` unchanged.
9. [integration] The same line still sets the named project server's `pendingTools`.
10. [integration] Ingesting a line with a `source: 'project'` withheld entry for server `docs` sets that server's `pendingTools` to one entry matching the line's `name`, `reason`, `schemaHash` and `description`.
11. [integration] Ingesting a line that names the same tool of `docs` twice stores exactly one pending entry for it, carrying the second entry's `schemaHash`.
12. [integration] Ingesting a line whose withheld tool is already in `docs`'s `approvedTools` with the same hash stores no pending entry for it.
13. [integration] Ingesting a line with only `source: 'repo'` withheld entries changes no `ProjectMcpServer` row.
14. [integration] Ingesting a line naming a `serverId` the thread's project does not have changes no `ProjectMcpServer` row.
15. [integration] After an `mcp_status` line, ingesting the same job's `session_closed` line keeps `session.mcp`.

Verification note: `bun run generate` from the repo root leaves `openapi.json` in sync.

### US-009

1. [unit] `cleanThreadMcp` given a valid block answers a value deep-equal to it.
2. [unit] `cleanThreadMcp` drops a server whose `id` contains `__`, and keeps the others.
3. [unit] `cleanThreadMcp` drops a server whose `url` is not an absolute `http` or `https` URL.
4. [unit] `cleanThreadMcp` drops a server whose `tokenScheme` is not `'bearer'` or `'raw'`.
5. [unit] `cleanThreadMcp` given a block whose `privateHosts` is not an array of strings answers `privateHosts` `[]`.
6. [unit] `parseAssign` given a THREAD ASSIGN with a valid `thread.mcp` answers a job whose thread carries `mcp`.
7. [unit] `parseAssign` given a THREAD ASSIGN without `thread.mcp` answers a job whose thread has no `mcp`.
8. [unit] `NaxCapabilityProbe` reports `threadMcp: true`.
9. [unit] `createMcpPool` imported from `@nathapp/nax-agent/mcp` in the runner is a function.

Verification note: `bun install --frozen-lockfile` passes with the 0.95.2 pins.

### US-010

1. [unit] `isBlockedAddress` answers true for every address of the vector list `['0.1.2.3', '10.1.2.3', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '192.168.1.1', '224.0.0.1', '255.255.255.255', '::', '::1', 'fd00::1', 'fe80::1', 'ff02::1', '::ffff:10.0.0.1', '::ffff:7f00:1']`.
2. [unit] `isBlockedAddress` answers false for every address of the vector list `['93.184.216.34', '2606:4700::1111']`.
3. [unit] The runner's `matchesMcpHost` answers the same value as the API vectors: `(new URL('https://mcp.lan/x'), ['mcp.lan:443'])` true, `(new URL('http://mcp.lan:9090/x'), ['mcp.lan:8080'])` false, `(new URL('http://[fd00::5]:8443/x'), ['[fd00::5]:8443'])` true.
4. [unit] A `fetch` from `createMcpFetch({ privateHosts: [] })` for `https://mcp.example.com/mcp`, with `lookup` answering `93.184.216.34`, calls the underlying `fetch` once with `redirect: 'manual'`.
5. [unit] The same `fetch` for `http://mcp.example.com/mcp` rejects with `McpAddressError`.
6. [unit] The same `fetch` for `http://mcp.example.com/mcp` never calls the underlying `fetch`.
7. [unit] The same `fetch` for `https://mcp.example.com/mcp`, with `lookup` answering `93.184.216.34` and `10.0.0.5`, rejects with `McpAddressError` naming `mcp.example.com`.
8. [unit] The same `fetch` for `https://127.0.0.1/mcp` rejects with `McpAddressError`.
9. [unit] The same `fetch` for `https://[::1]/mcp` rejects with `McpAddressError`.
10. [unit] The same `fetch` for an IP-literal host never calls `lookup`.
11. [unit] A `fetch` from `createMcpFetch({ privateHosts: ['mcp.lan:8080'] })` for `http://mcp.lan:8080/mcp`, with `lookup` answering `192.168.1.10`, calls the underlying `fetch`.
12. [unit] When the underlying `fetch` answers 302, the request rejects with `McpAddressError` naming the host.
13. [unit] A URL whose scheme is `ftp` rejects with `McpAddressError`.

### US-011

1. [unit] `readRepoMcp` with a base ref whose commit's `.nax/config.json` declares HTTP server `graph`, and whose `.nax/mcp-lock.json` pins it, answers a value whose `servers` has key `graph` and whose `lock` deep-equals that lock.
2. [unit] `readRepoMcp` reads the files at the commit `refSha` answers for `refs/remotes/origin/<baseRef>`.
3. [unit] `readRepoMcp` never asks `refSha` for `refs/heads/feat/<feature>`.
4. [unit] `readRepoMcp` falls back to `<baseRef>^{commit}` when `refs/remotes/origin/<baseRef>` resolves to nothing.
5. [unit] `readRepoMcp` with `baseRef` `'bad ref'` answers a value deep-equal to `{ servers: {}, lock: undefined, unlocked: [], warnings: ['MCP: base ref bad ref not found'] }`.
6. [unit] `readRepoMcp` when git refuses `git show <sha>:.nax/config.json` (the file is not in the commit) answers a value deep-equal to `{ servers: {}, lock: undefined, unlocked: [], warnings: [] }`.
7. [unit] `readRepoMcp` when `.nax/config.json` has no `mcp` key answers a value deep-equal to `{ servers: {}, lock: undefined, unlocked: [], warnings: [] }`.
8. [unit] `readRepoMcp` when `.nax/config.json` is not JSON answers one warning starting `MCP: the repository's .nax/config.json mcp block is invalid`.
9. [unit] `readRepoMcp` when the `mcp` block has a server setting both `command` and `url` answers one warning starting `MCP: the repository's .nax/config.json mcp block is invalid`.
10. [unit] `readRepoMcp` when git cannot run (an operational failure) answers one warning starting `MCP: could not read the repository MCP config`.
11. [unit] `readRepoMcp` when `.nax/mcp-lock.json` is `{ "version": 2 }` answers `lock` undefined.
12. [unit] A `command` server named `graph` with no `graph` entry in the lock answers `unlocked` deep-equal to `['graph']` and `servers` without `graph`.
13. [unit] A `command` server named `graph` whose lock has a `graph` entry is present in `servers`.
14. [unit] With no lock file, an HTTP server named `docs` stays in `servers`.
15. [unit] A repo server named `web` is absent from `servers`, with the warning `MCP: repository server web uses a reserved id; skipped`.

### US-012

1. [unit] `buildThreadMcp` with one repo server and one project server passes `createMcpPool` a `servers` map whose keys are exactly those two ids.
2. [unit] Every server passed to `createMcpPool` has `stages` deep-equal to `['*']`.
3. [unit] `createMcpPool` receives `clientName` `'koda-runner'`.
4. [unit] `createMcpPool` receives `retry` deep-equal to `{ maxAttempts: 1, baseDelayMs: 0 }`.
5. [unit] `createMcpPool` receives the `fetch` that `createMcpFetch` built from the project block's `privateHosts`.
6. [unit] A project server with `tokenHeader` `'Authorization'`, `tokenScheme` `'bearer'` and `tokens('docs')` answering `'t0k'` reaches `createMcpPool` with header `Authorization` `'Bearer t0k'`.
7. [unit] The same server with `tokenScheme` `'raw'` reaches `createMcpPool` with header `Authorization` `'t0k'`.
8. [unit] A project server with a `tokenHeader` whose `tokens` answers `undefined` is not passed to `createMcpPool`, and `warn` receives `MCP: no "mcp-docs" key in the koda vault for this project; server docs skipped`.
9. [unit] A project server whose id equals a repo server's id is not passed to `createMcpPool`, and `warn` receives `MCP: server <id> is defined by the repository; the project server is skipped`.
10. [unit] The lock `readLock` answers has `servers` deep-equal to the repo lock's entries for the repo servers plus each project server's `approvedTools`.
11. [unit] The same lock has `readOnly` deep-equal to the repo lock's `readOnly` for the repo servers plus each project server's `readOnlyTools`.
12. [unit] `createMcpProviders` receives `lockRefreshHint` `'approve the tools in the project settings (MCP servers), or pin them in the repository .nax/mcp-lock.json'`.
13. [unit] `buildThreadMcp` with no repo servers and no project block answers no providers and never calls `createMcpPool`.
14. [unit] `close()` closes the pool once.

### US-013

1. [unit] `buildThreadMcp` starts every provider's `tools(workdir)` before awaiting any of them.
2. [unit] A provider whose listing has not settled after `MCP_OPEN_DEADLINE_MS` makes `buildThreadMcp` answer without waiting further.
3. [unit] That server's wrapped provider answers `[]`.
4. [unit] That server's status entry is `dropped` with reason `listing timed out`.
5. [unit] A server whose latest pool event is `connect-failed` has a status entry of `dropped` with the event's `reason`.
6. [unit] A server whose latest pool event is `disconnected` with `reconnect: false` has a status entry of `dropped` with the event's `reason`.
7. [unit] A server whose latest pool event is `disconnected` with `reconnect: true` has a status entry of `attached`.
8. [unit] A server whose listing settled and whose latest pool event is `connected` has a status entry of `attached` with its source and transport.
9. [unit] A repo server named in `RepoMcp.unlocked` has a status entry of `dropped` with reason `not in the repository lock`.
10. [unit] The status's `withheld` holds the entries reported through `onWithheld`, one per server and tool name.
11. [unit] In a thread with `mode` `'read'`, a wrapped provider offers only the tools whose `readOnly` is `true`.
12. [unit] In a thread with `mode` `'ask'`, a wrapped provider offers every tool its provider answered.
13. [unit] Aborting `input.signal` during the listing makes `buildThreadMcp` reject with the abort reason.
14. [unit] Aborting `input.signal` during the listing closes the pool once.

### US-014

1. [unit] `ThreadSessionFactory.open` with `mcp` input and `thread.web` passes `nativeBackend` `toolProviders` holding the web provider first, then the providers `buildThreadMcp` answered.
2. [unit] `ThreadSessionFactory.open` with `mcp` input and no `thread.web` passes `toolProviders` holding only the MCP providers.
3. [unit] In that case `nativeBackend` receives no `webExposure`.
4. [unit] `ThreadSessionFactory.open` without `mcp` input never calls `buildThreadMcp`.
5. [unit] `ThreadSessionFactory.open` for an ACP backend thread with `mcp` input never calls `buildThreadMcp`.
6. [unit] `ThreadSessionFactory.open` answers `mcp` on its ok result with the built `status`.
7. [unit] When `buildThreadMcp` throws, `ThreadSessionFactory.open` still answers ok with no `mcp`.
8. [unit] In that case `warn` receives a message starting `MCP: could not start MCP servers:`.
9. [unit] When `createAgentSession` throws after `buildThreadMcp` succeeded, the built `close` is called once.
10. [integration] With a local streamable-HTTP MCP server on an allowlisted `127.0.0.1:<port>` that serves one tool `echo`, approved in the project block, the opened session's tool list holds `<serverId>__echo`.
11. [integration] Calling that tool through the session answers the server's text.

### US-015

1. [unit] `ThreadJobRun.start` for a REPO THREAD job calls `readRepoMcp` with the worktree's repository directory and the ASSIGN's `ref`.
2. [unit] The same run passes `sessions.open` an `mcp` input whose `repo` is the `readRepoMcp` result.
3. [unit] The same run passes `sessions.open` an `mcp` input whose `project` is `thread.mcp`.
4. [unit] `ThreadJobRun.start` for a PROJECT THREAD job never calls `readRepoMcp`.
5. [unit] The `mcp` input's `tokens('docs')` answers the broker's `providerKey` value for `'mcp-docs'` when `granted('mcp-docs')` answers true.
6. [unit] The `mcp` input's `tokens('docs')` answers `undefined` when `granted('mcp-docs')` answers false.
7. [unit] In that case `providerKey` is never called.
8. [unit] A warning passed to the `mcp` input's `warn` reaches the job log as a lifecycle `warn` with the same text.
9. [unit] A `readRepoMcp` warning reaches the job log as a lifecycle `warn`.
10. [unit] The run writes one `mcp_status` line, after the `session_started` line, carrying the session's `mcp.status`.
11. [unit] Closing the session through `startSessionClose` calls the session's `mcp.close()` once.
12. [unit] A halt between `sessions.open` and `createStream` calls the session's `mcp.close()` once.
13. [unit] A session opened without MCP writes no `mcp_status` line.
14. [unit] `ThreadEventWriter.mcpStatus(status)` with 300 withheld entries of 400-byte descriptions appends a line of at most 60000 bytes whose `withheldOmitted` equals the number of entries dropped.
15. [unit] `ThreadEventWriter.mcpStatus` after the writer is sealed appends nothing.

### US-016

1. [unit] The project settings tab renders `SettingsMcpCard` after `SettingsWebCard`.
2. [unit] `SettingsMcpCard` lists the servers `GET /projects/:slug/mcp-servers` answers, each with its `serverId` and `url`.
3. [unit] With `project.update`, submitting the add form with `serverId` `docs` and `url` `https://mcp.example.com/mcp` posts `POST /projects/:slug/mcp-servers` with those two fields and the form's `tokenHeader` and `tokenScheme`.
4. [unit] Without `project.update`, the card shows no add, edit or remove control.
5. [unit] Saving an edit posts `PATCH /projects/:slug/mcp-servers/docs` with the changed fields.
6. [unit] Removing a server after confirming calls `DELETE /projects/:slug/mcp-servers/docs`.
7. [unit] A server with a `tokenHeader` shows the status from `GET /projects/:slug/provider-credentials/status/mcp-docs` when `project.credential.read` is held.
8. [unit] A `missing` status shows the text of `projects.settings.mcp.tokenMissing` naming `mcp-docs`.
9. [unit] A 202 answer to an add, edit or remove shows the approval-pending notice.
10. [unit] A 400 answer shows the API's message beside the form and keeps the form's values.

### US-017

1. [unit] A server row with `pendingTools` lists each tool's name, reason and description.
2. [unit] Checking `search` and saving posts `POST /projects/:slug/mcp-servers/docs/approve` with `tools` holding the already approved tools plus `search` with its `schemaHash`.
3. [unit] Turning on the read-only switch of an approved tool and saving posts its name in `readOnly`.
4. [unit] Unchecking an approved tool and saving posts `tools` without it.
5. [unit] Without `project.update`, the pending tools list shows no checkbox or switch.
6. [unit] A 202 answer to the approve post shows the approval-pending notice.
7. [unit] A server with no pending and no approved tools shows the text of `projects.settings.mcp.pending.none`.

### US-018

1. [unit] The admin security page lists the hosts `GET /admin/security/mcp-hosts` answers.
2. [unit] With `instance.security.update`, adding `mcp.lan:8080` and saving posts `PATCH /admin/security/mcp-hosts` with `hosts` holding the existing hosts plus `mcp.lan:8080`.
3. [unit] Removing a host and saving posts `hosts` without it.
4. [unit] Without `instance.security.update`, the section shows no add, remove or save control.
5. [unit] A 202 answer shows the approval-pending notice.
6. [unit] A 400 answer shows the API's message and keeps the edited list.

### US-019

1. [unit] `ThreadTimeline` renders `ThreadMcpStatus` when `thread.session.mcp` is present.
2. [unit] `ThreadTimeline` does not render `ThreadMcpStatus` when `thread.session.mcp` is absent.
3. [unit] `ThreadMcpStatus` shows one row per server with its id, source, transport and state.
4. [unit] A `dropped` server shows its `reason`.
5. [unit] A withheld tool with `source: 'project'` shows its name, reason and the text of `fleet.threads.mcp.approveInSettings`.
6. [unit] A withheld tool with `source: 'repo'` shows the text of `fleet.threads.mcp.pinInRepoLock`.
7. [unit] A status with `withheldOmitted` shows the text of `fleet.threads.mcp.withheldOmitted` with that number.
