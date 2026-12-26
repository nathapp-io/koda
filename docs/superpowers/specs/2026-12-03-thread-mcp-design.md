# Thread MCP servers: design

Date: 2026-12-03. Gap G2c in the koda + nax coding-agent gap SSOT (approved order D2: web tools, then images, then
MCP); this design settles decision D3 (where a runner's server list comes from, and koda's lock rule).
Status: draft, builder-checked, awaiting approval.

## 1. Intent

A native koda thread can call tools on MCP servers, the way a `nax run`, nax chat or Claude Code can. A thread on a
repo gets the servers that repo already declares for its nax runs; a project can also add remote servers of its
own in koda's settings, without a commit.

Why: native threads are koda's coding-agent surface. Without MCP a thread cannot reach the code graph, a
framework's docs server or a hosted service that a nax run on the same repo can reach.

## 2. Goals, non-goals, anti-goals

Goals
- REPO threads get the repo's MCP servers (stdio and HTTP) from `<checkout>/.nax/config.json` `mcp.servers`,
  gated by the repo's `<checkout>/.nax/mcp-lock.json`, with nax's rules unchanged.
- Any thread of a project (REPO, PROJECT and WORKSPACE modes) gets the project's koda-configured remote servers,
  gated by a lock koda stores, approved by a project admin.
- Tokens for koda-configured servers live in koda's provider-key vault and reach the runner only per job.
- People see which servers a thread got, and which tools were withheld and why.

Non-goals
- stdio (command) servers configured in koda. Commands come only from a repo, through a commit.
- koda's own tools (memory, tickets, approvals) as MCP tools in a thread. A later, separate design.
- MCP on ACP backends (Claude Code, Codex): they read their own MCP config. Native backend only.
- OAuth flows for remote servers. Static headers only, as in nax (`headers` "carried literally ... no OAuth").
- The runner host's global `~/.nax/config.json` servers and global lock. The host operator's servers are not the
  project's; a thread gets only repo and project servers (owner call, see 6.1).
- `nax run` jobs dispatched by koda: unchanged, they keep reading the repo config themselves.

Anti-goals (a failure even if it works)
- A project setting that makes the runner start a program on the runner host.
- A tool offered to a thread that no lock approved, or whose input schema changed after approval.
- A server token in an ASSIGN, a `FleetCommand`, the runner's config or environment, a log or an activity row.
- A second copy of nax's pool, lock or provider logic in koda.

## 3. Constraints found in the code

- nax reads servers from `mcp.servers` (`packages/nax/src/config/schemas-mcp.ts:34-64`, `.strict()`): stdio
  `command`/`args`/`env`, HTTP `url`/`headers`, plus `allowedTools`, `timeoutMs` (default 60 s), `enabled`,
  `instructions`, `stages`. Server ids match `^[a-z0-9][a-z0-9_-]*$` and may not contain `__`.
- The lock (`packages/nax/src/mcp/lock.ts`) pins each tool's input-schema hash (16 hex of sha256 of the canonical
  schema), per server: `{ version: 1, servers: { <id>: { <tool>: <hash> } }, readOnly?: {...} }`. A tool absent from
  the lock, or with a changed hash, is withheld (`absent-from-lock`, `schema-changed`). A malformed project lock
  withholds everything. `readOnly` hints are trusted only when the lock lists the tool under `readOnly`.
  **Changed in nax 0.96.16:** the lock is version 2, a pin is the full sha256 (64 hex) of the tool's description and
  input schema, and `instructions?: { <id>: <hash> }` pins a server's own instructions. Version 1 reads as no lock.
- `createMcpPool` (`packages/nax/src/mcp/pool.ts`) keys connections by `(serverId, workdir)`, 15 s connect
  timeout, 3 retries, up to 3 reconnects; calls are at-most-once unless vouched read-only.
  `createMcpProviders` (`packages/nax/src/mcp/provider.ts`) makes one `ToolProvider` per server, tool names
  `<serverId>__<tool>`, `allowedTools` applied after the lock, and reports withheld tools through `onWithheld`.
- nax chat (`packages/nax/src/chat/chat-mcp.ts:95-150`) is the embedder shape koda needs: it merges servers from
  several sources, attaches only locked servers, forces `stages: ["*"]` ("a chat session is not one"), passes the
  lock in through `readLock`, and collects withheld tools.
- Only the connection layer is public today: `@nathapp/nax-agent/mcp` exports `connectMcp`, `McpCallError`,
  `McpConnectError`, `resultText` and types. Pool, lock and providers live in `packages/nax/src/mcp`.
- `nativeBackend({ toolProviders })` is public (`packages/nax-agent/src/session/native-backend.ts:118-122`);
  tool-name collisions with embedder tools throw.
- stdio servers are spawned by `StdioClientTransport` with `cwd` = workdir (`packages/nax-agent/src/mcp/transport.ts:25-29`),
  as host processes, not through the session sandbox (read in code, not verified at run time).
- koda runner: `apps/runner/src/thread/session-factory.ts:225` passes `toolProviders: [web.provider]` when
  `thread.web` is set; the thread's checkout is `prepared.worktree` (`apps/runner/src/thread/thread-job-run.ts`).
- koda web tools (#566) set the patterns to reuse: project fields on `PATCH /projects/:slug` (approval-gated),
  a placement helper that attaches a non-secret block to the ASSIGN only when the runner advertises a capability
  (`withThreadWeb`, `capabilities.threadWeb`), the vault key fetched per use through
  `CredentialBroker.providerKeyReply(job, providerId)`, and a key-status route.
- koda's own repo already uses this: `.nax/config.json` declares `codebase-memory` (stdio) and
  `nathapp-nestjs-docs` (stdio, `bunx`), locked in `.nax/mcp-lock.json`.

## 4. Approaches

1. **Publish nax's pool, lock and provider code from `@nathapp/nax-agent/mcp`; koda passes one merged server list
   and one merged lock (chosen, owner 2026-12-03).** One tested copy for nax and koda. Costs a nax change and release
   before the koda side, the order web tools took (#3102, nax 0.95.0).
2. Rebuild pool, lock and providers in the koda runner. No nax release to wait for, but a second copy of the lock and
   reconnect logic, the larger half of it koda's (settings servers), drifting from nax. Rejected.
3. The thread shells out to `nax` for MCP. A process per thread and a new protocol between them. Dropped.

Sources (D3, owner 2026-12-03): repo servers plus koda project settings. Owner first said they had no preference
on the source; the repo-only proposal was accepted, then widened to add project settings.

## 5. Decided

### 5.1 nax side (one nax PR, then a release)

- Move `createMcpPool`, `createMcpProviders`, the lock parse/apply/hash functions and their types into
  `packages/nax-agent/src/mcp` and export them from `@nathapp/nax-agent/mcp`. nax keeps importing them from there;
  nax's behaviour does not change.
- The lock reaches providers as data (`readLock: () => Promise<McpLock | undefined>`, as nax chat does), so an
  embedder can pass a lock that did not come from a file. The file reader (`readMcpLockAt(path)`) is exported too.
- Export the schema-hash function, so koda can compute the same hashes nax writes.
- Export the server-config schema (or a parse function), so koda validates a repo's `mcp.servers` exactly as nax
  does instead of copying the zod schema.
- nax-only parts stay in nax: the config-file loader and global merge, catalog/plugin merge, `nax mcp lock` CLI.

### 5.2 Sources and merge (runner, per thread session)

- **Repo servers** (REPO threads only): the runner reads `.nax/config.json` `mcp.servers` and
  `.nax/mcp-lock.json` from the thread's base commit (the commit the worktree was prepared from, read with
  `git show <base>:<path>`), never from the working tree or the thread's own branch. The thread's agent can write
  to its worktree; reading the working tree would let it add a stdio server and a lock approving it. A change to a
  repo's MCP config reaches threads once it is on the base the thread starts from (Claude call, builder check). Parsed with nax's exported schema. A
  missing lock withholds every repo tool; a malformed lock withholds everything from the repo (nax's rule). A parse
  error in `mcp` drops all repo servers with one job-log warning; the thread still runs.
- **Project servers** (every thread mode): from the ASSIGN's `thread.mcp` block (5.4). HTTP only.
- **Merge:** one server map and one lock: repo entries keyed by their own ids, project entries by theirs. Ids are
  unique across the two (5.3 refuses a clash at save time; if a repo later adds a clashing id, the repo server wins
  and the project server is dropped with a job-log warning).
- `stages` is ignored (forced to `["*"]`), as in nax chat. `enabled: false` servers are skipped.
- `allowedTools`, `timeoutMs` and `instructions` apply as in nax.
- Tool-call approval is nax-agent's, unchanged: in an `ask` thread every MCP tool that is not vouched read-only asks
  before running, through the existing `approval_requested` path and approval card; in a `full` thread it runs.
  A repo tool is vouched read-only by the repo lock's `readOnly` list; a project tool by the koda lock's `readOnly`
  list, which the admin sets when approving (Claude call, builder check).

### 5.3 Project settings (API, web)

- A project holds a list of MCP servers: `id` (nax's id rule), `url` (5.3a), optional
  `headers` with non-secret values, optional `tokenHeader` (the header name the vault token is sent in, e.g.
  `Authorization` with a `Bearer ` prefix), `allowedTools`, `timeoutMs`, `enabled`, `instructions`.
- Adding, editing or removing a server goes through the existing approval-gated project update path.
- Ids that clash with a server id in the project's repos' `.nax/config.json` cannot be checked at save time without
  reading every repo; the API refuses ids reserved by koda, and the runner applies the clash rule in 5.2.
- The token is a vault credential under provider id `mcp-<serverId>`, PROJECT or REPO scope only. A GLOBAL
  `mcp-*` credential is never granted to a thread: the runner sends the token to a URL a project admin chose, so a
  global token would leak to any project admin (Claude call, builder check). A status route answers `available | missing | vault_off` per server, as for the search key.

### 5.3a Which addresses a project server may reach (owner 2026-12-03: public plus an admin allowlist)

- By default a project server URL must be `https` and resolve to a public address. Loopback, private (RFC 1918,
  RFC 4193), link-local (including cloud metadata `169.254.169.254`), CGNAT and unspecified addresses are refused.
- An instance admin keeps an allowlist of private hosts (host, optionally with port) that project servers may use,
  in the instance settings, behind the global-admin approval gate like other instance security settings. An
  allowlisted host may use `http`.
- The API checks the URL's form at save time (scheme, an allowlisted host when the name is not public). The runner
  enforces the rule on every connection against the resolved addresses, so DNS that changes after save cannot reach
  a refused address. Redirects are not followed.
- The runner receives the allowlist with the ASSIGN's `thread.mcp` block; it is not runner configuration. After
  the native SESSION and `threadMcp` capability gate (5.5), an enabled project server carries the block for every
  thread kind. With no enabled project server, a nonempty allowlist carries the block only for `REPO` or an absent
  kind (absent means `REPO`); otherwise the block is omitted. Only REPO threads read repository MCP configuration
  (5.2), and their HTTP servers are checked against the same allowlist. This lets an allowlisted repository endpoint
  work without an unrelated project server, without sending an unused allowlist-only block to PROJECT or WORKSPACE
  threads (review B6 / D-8).

### 5.4 Lock for project servers (koda's equivalent of `nax mcp lock`)

- koda stores, per project server, the approved tools: `{ <tool>: <schemaHash> }` plus an optional `readOnly`
  list, the same shape as one server's entry in `.nax/mcp-lock.json`. The API and the runner accept 64 hex pins and
  the older 16 hex ones; an old pin no longer admits a tool, so it shows as `schema-changed` until approved again.
- koda has no approval for a project server's own instructions, so nax withholds them. The `instructions` a person
  writes in the project settings are trusted and still reach the agent. A repository's instruction pins are passed on.
- The runner discovers tools, not the API: the API never connects to a configured URL (no outbound calls from the
  API to user-supplied hosts). At session open the runner connects, applies the koda lock, and reports each
  withheld tool (`absent-from-lock`, `schema-changed`) with its name, description and schema hash in a thread event.
- The API keeps the latest reported tool list per project server ("pending tools"). The project's MCP settings page
  shows them; a project admin approves a set, which writes the lock through koda's approval gate.
- Approval applies from the next session open of any thread (a running session keeps its tool set).
- Changing a server's `url`, `headers` or `tokenHeader` clears its approved tools and pending list: an approval
  is for one endpoint, not for an id (Claude call, builder check). Changing `allowedTools`, `timeoutMs`,
  `enabled` or `instructions` keeps it.
- Consequence: the first thread that uses a new server sees no tools from it until a person approves them. That
  matches nax: an unlocked server is withheld until `nax mcp lock`.

### 5.5 Placement and protocol

- A `thread.mcp` block on ASSIGN carries the project servers and their locks, never tokens.
- A runner capability `threadMcp: true` (advertised only when the runner's nax-agent exports the 5.1 API). Without
  it, placement does not attach `thread.mcp`, and the runner opens repo servers only if it has the capability.
- At session open the runner fetches each project server's token through the vault grant
  (`providerKeyReply(job, 'mcp-<id>')`); a missing token drops that server with one job-log warning.

### 5.6 Visibility

- The thread shows which MCP servers attached, their source (repo or project) and transport, and the withheld tools
  with reason, read from a thread event the runner writes at session open.
- Tool calls appear in the thread like other tool calls, named `<serverId>__<tool>`.

## 6. Owner calls recorded, and calls left to the builder

6.1 Owner/Claude calls, 2026-12-03 (Claude's proposals the owner accepted, unless marked):
- Repo plus project servers (owner). Approach 1 (owner). Public addresses plus an instance-admin allowlist (owner, 5.3a).
- Project servers are HTTP only (Claude, accepted).
- Tokens in the vault (Claude, accepted).
- koda's lock mirrors nax's, approved through koda's approval gate (Claude, accepted).
- Repo wins a name clash (Claude, accepted).
- Runner host global servers are not used (Claude call in this doc, not yet put to the owner).
- Tool discovery by the runner, not the API (Claude call in this doc, not yet put to the owner).
- After the builder check (Claude calls): repo config read from the base commit, not the working tree; tool-call
  approval as nax-agent's; vault tokens PROJECT/REPO scope only; endpoint changes clear the approval.

6.2 Left to the builder
- Field names, DTO and table layout for project servers, pending tools and the koda lock.
- Exact event names and payloads for "servers attached" and "tools withheld".
- How the web page lays out servers, pending tools and approval.
- Whether pool lifetime is per session or per thread (nax chat closes the pool with the session).

## 7. Risks

- stdio repo servers run on the runner host outside the thread sandbox, as for a koda-dispatched `nax run` today.
  A repo commit can add one; the lock only pins tool schemas, not the command. Unchanged risk, now reachable from
  threads too. Documented, not mitigated in this design.
- A repo server needs its binary on the runner host (`codebase-memory-mcp`); a missing binary fails to connect and
  the pool pins it unavailable; the thread runs without it.
- An HTTP server is reached from the runner host; its sandbox rules do not apply to the MCP connection.
