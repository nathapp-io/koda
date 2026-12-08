# Thread MCP: SSE, resources and composer mentions + prompts (design)

Date: 2026-12-08. Gap G18 (koda side), parts 1 and 2. Part 3 (OAuth for project servers) is a separate design.

## 1. Intent

nax closed its MCP gaps (G18 steps 0-3, nax #3132 #3134 #3136-#3138 #3142): SDK v2, the SSE transport, read-only
resource tools, `@server:uri` resource mentions and MCP prompts as `/server:prompt` commands in nax chat, and OAuth.
koda native threads should reach the same: an agent in a koda thread can use SSE servers and read MCP resources, and
a person typing in the koda thread composer can mention a resource and run a prompt, the way they can in nax chat.

Why: G18 ("close the gap, no driver server", owner 2026-12-06). koda v0.5.7 is held for the koda side of G18.

## 2. Goals, non-goals, anti-goals

Goals
1. Runner pins the nax release that carries G18 (and the move-down in section 6.1).
2. Repository SSE servers (`transport: "sse"` in `.nax/config.json`) attach to native thread sessions; project
   servers may be SSE too.
3. The resource tools `<server>__list_resources` / `<server>__read_resource` reach native thread sessions, including
   `read` threads.
4. The composer offers an `@` picker of `server:uri` rows and a `/` menu of `server:prompt` rows for the thread's
   attached servers; sending expands them on the runner exactly as nax chat does.
5. The status shows SSE as SSE.

Non-goals
- OAuth (part 3). File mentions (`@path`) in the composer. Prompts or mentions inside a steer (a steer's text is sent
  as typed). Resource templates in the picker (nax's picker lists concrete resources only; the agent still sees
  templates through `list_resources`). ACP threads: their agent brings its own MCP setup, so the composer offers no
  MCP rows for them.

Anti-goals
- The web app or the API connecting to an MCP server. Only the runner talks to servers.
- A second copy of nax's prompt/mention rules in koda: one implementation, shared with nax chat.
- An extra model call to fill prompt arguments.

## 3. Where things are today

- Runner: `apps/runner/src/thread/mcp/session-mcp.ts` merges repo servers (read from the base commit by
  `repo-mcp.ts`) and project servers (ASSIGN `thread.mcp`, HTTP only, static vault token `mcp-<id>`), builds one
  nax-agent pool with `clientName: 'koda-runner'` and the address-checked fetch, prewarms listings for 20 s, and
  writes one `mcp_status` line. `transportOf` answers only `stdio | http`. `wrappedProvider` offers a `read` thread
  only tools in the lock's read-only list (`vouched.has(tool.localName)`), which would drop the resource tools.
- Protocol: `ThreadMcpStatusLine.servers[].transport: 'stdio' | 'http'`; `ThreadMcpServerAssign` has no transport;
  `THREAD_STREAM_LIMITS.lineMaxBytes` = 65,536.
- API: `ProjectMcpServer` row (HTTP url, headers, token header/scheme, lock fields); the ingest folds `mcp_status`
  into `thread.session.mcp` (`mcp-status-fold.ts`); web `ThreadMcpStatus.vue` renders it.
- Web: `ThreadComposer.vue` is a textarea with image attach; no `/` or `@` handling.
- nax-agent (public, `@nathapp/nax-agent/mcp`): pool `listPrompts`/`getPrompt` (`pool-prompts.ts`),
  `resourceEntries`/`listResources`/`readResource` (`pool-resources.ts`), `ProviderTool.builtin`, the `transport`
  field, `McpAuthHook`.
- nax (CLI, not published as a library): prompt argument parser `tui/chat/mcp-prompt-args.ts`, prompt preparation
  `tui/chat/mcp-prompt-send.ts`, prompt render/envelope `chat/mcp-prompt-message.ts`, mention tokens/expand/envelope
  `chat/mentions/*` (files and resources mixed in `mention-expand.ts`), eligibility in `chat/chat-mcp.ts`.

## 4. Constraints

- The thread stream's line cap (64 KiB) bounds anything the runner reports in one line.
- A session closes when idle; the composer must work when no session is open (a send reopens one).
- nax PRs merge with `--admin` by the owner; nax and koda releases are the owner's; batch releases.
- Rulings already made in nax 2b-i/2b-ii stand and are inherited, not re-decided:
  - eligibility: a server is offered for prompts/mentions when attached, it declares the capability, and the session
    offers at least one of the server's own (non-built-in) tools;
  - prompt arguments are positional, quotes keep spaces, the last takes the rest, a missing required argument is a
    usage error; a no-argument prompt with extra text is a usage error;
  - a prompt is sent as ONE user turn in the `<mcp-prompt>` envelope, assistant messages under an `[assistant]`
    label; image parts attach as real images, audio/blob become text notes;
  - a mention resolves to one record per distinct `server:uri`, attached or refused with the shared refusal wording.

## 5. Approaches

Where the composer's list of resources and prompts comes from:
- **A. Snapshot when the session opens (chosen by owner 2026-12-08).** The runner reports each eligible server's
  resources and prompts after the prewarm; the API stores it on the thread's session; the composer offers it. Costs:
  the list can lag a server that changes mid-session, and a thread that never opened a session offers nothing.
- B. Live request through the runner per `@`/`/`. Always fresh, but a round trip per keystroke and only while a
  session is open, so it needs A as a fallback anyway. Rejected.

Where the prompt/mention rules live:
- **1. Move them down into `@nathapp/nax-agent` (chosen by owner 2026-12-08)**, nax chat rewired onto them; koda
  imports them. Same pattern as the web-tools move (`./web`). Costs one nax PR + release before koda uses it.
- 2. Rebuild in koda. Rejected: two copies of the same rules drift.

How a person fills prompt arguments: **typed, nax's grammar (owner 2026-12-08)**. A form was offered and declined;
free text filled by the agent was ruled out because arguments go to the server before the model sees anything.

## 6. Decided

### 6.1 nax part (one nax PR, before the release koda pins)

Move host-neutral code from `packages/nax` into nax-agent's public surface, no behaviour change in nax chat:
- the prompt argument parser (positional grammar, usage text built from `McpPromptInfo`);
- prompt preparation (`getPrompt` + render to one user-turn body + images + the envelope and its inverse parse);
- resource mention tokens (`@server:uri`, quoting, trailing punctuation), the resource branch of expansion (read via
  the pool, one record per distinct ref, limits and refusal wording), the mention envelope and its inverse parse;
- the eligibility predicate (attached + capability + at least one own tool offered).
File mentions stay in nax (they need git and the local filesystem). The image limits used are nax-agent's existing
public ones. nax chat keeps every test green, rewired onto the moved code.

### 6.2 koda part 1: pin, SSE, resource tools

- Runner pins `@nathapp/nax-agent`, `-acp`, `nax-ai` to the release carrying 6.1; `.nax/mono/apps/runner/context.md`
  pin line updated + `nax generate`.
- Protocol: `ThreadMcpStatusLine.servers[].transport` gains `'sse'`; `ThreadMcpServerAssign` gains
  `transport: 'http' | 'sse'`. Runner `transportOf` reads the config's `transport`.
- Project servers: `ProjectMcpServer.transport` String column, default `'http'`, values `http | sse` (String, not a
  Prisma enum, per the existing rule); create/update DTO + settings form select; changing it counts as an endpoint
  change (`endpointChangedAt`), like url and headers. One PostgreSQL migration (koda's only provider). The
  address-checked fetch already applies (nax builds SSE on the injected fetch).
- `read` threads: a tool with `builtin: true` passes the read filter (resource tools are read-only by construction);
  whether the server offers them at all stays nax's rule (lock admits at least one tool).

### 6.3 koda part 2: catalog snapshot

- After the prewarm, the runner asks each eligible server (6.1 predicate) for its resource entries and prompts
  through the pool, bounded by the same open deadline, and writes them as `mcp_catalog` lines: one line per server,
  `{ type, at, serverId, resources: [{ uri, name, description?, mimeType? }], prompts: [{ name, description?,
  arguments: [{ name, description?, required }] }], truncated?: true }`. Each line is cut to fit the stream line cap
  (fields truncated, then rows dropped with `truncated`).
- A failed or timed-out listing writes no line for that server and a job-log warning; it never fails the session.
- API: the ingest folds `mcp_catalog` into `thread.session.mcpCatalog` keyed by server id; a new `session_started`
  clears it (a reopened session reports afresh); a closed session keeps the last one. Exposed on the thread DTO.
- ACP sessions write none, so the composer shows no MCP rows for them.

### 6.4 koda part 2: composer and send

- Composer: `/` at the start of the draft opens a menu of `server:prompt` rows (name, description, usage line); `@`
  anywhere opens a picker of `server:uri` rows (name, uri). Both filter as you type and insert text; the draft stays
  plain text. With no catalog the menu and picker do not open.
- Send: the message is stored and sent as typed (the transcript shows what the person typed). The catalog is
  advisory: the composer shows a prompt's usage line, but neither the web nor the API blocks a send (my call: the API
  does not depend on nax-agent, and a stored catalog can be stale or from a closed session, so only the runner, with
  the live pool, decides).
- Steer (my call): while the composer is steering a running turn, the `/` menu and `@` picker are off and a steer is
  sent literally. A message queued behind a running turn is a normal input and is expanded when the runner takes it.
- Runner, on a turn's input (both `THREAD_INPUT` and a new thread's `initialMessage`; my call): when the text starts with `/server:prompt` for an eligible server, it prepares the
  prompt with the moved code and sends the rendered body (+ images) as the turn; otherwise it expands
  `@server:uri` mentions with the moved code and sends the expanded message. A usage error or a failed `getPrompt`
  refuses the turn the way an image refusal does today (turn errored, reason = the usage line or the server's error).
  A new thread has no catalog yet, so its create form offers no menu, but a typed `/server:prompt` or `@server:uri`
  still expands.
- Eligibility input (my call): the predicate sees the tools the session actually offers, after the `read` filter, as
  nax chat does. A `read` thread whose server has no read-only-approved own tools gets that server's resource tools
  (built-in rule, 6.2) but no prompts or mentions from it.
- Size: the moved code's nax limits apply to the expanded turn. The stream carries only the typed text and the
  `input_expanded` notes, never the expanded body. A resumed session replays nax-agent's own runner-side history, so
  the model keeps seeing the expanded text after a resume. Images from a prompt or a
  resource travel only when the backend reads images, with nax's note otherwise.
- Transcript: the runner writes an `input_expanded` line `{ messageId, prompt?: { serverId, name }, mentions: [{ ref,
  status, note }] }` after `input_consumed` and before the turn's events; the web attaches the notes to the message by
  `messageId` whenever the line arrives, live or on reload (nax shows the same notes in its transcript).
- No retry and no refresh button for the catalog (my call): a server that misses the deadline offers no rows for that
  session, with a job-log warning; the next session reports afresh. A `truncated` catalog shows "list is partial" at
  the foot of the menu/picker.
- Older runners (my call): one capability `threadMcpComposer` covers catalog, expansion and SSE. The ASSIGN leaves an
  `sse` project server out for a runner without it, with a job-log warning naming the server; such a runner writes
  no catalog, so the composer offers no rows.

## 7. Left to the builder

- Public entry name for the moved code in nax-agent (extend `./mcp` or add a sibling entry).
- Exact truncation order for an oversized `mcp_catalog` line, and per-field caps.
- Menu/picker keyboard behaviour and component structure in the composer, within existing shadcn/vue patterns.

## 8. Done when

- nax: the moved code is public in nax-agent, nax chat behaves the same, released.
- koda: a native thread attaches a repo SSE server and a project SSE server; a `read` thread offers resource tools;
  the composer lists a test server's prompts and resources, a prompt with arguments and a resource mention expand on
  the runner (also as a new thread's first message) and the transcript shows their notes; a missing required argument
  refuses the turn with the usage line;
  an ACP thread shows no MCP rows. Deployed to koda-test and live-checked.
