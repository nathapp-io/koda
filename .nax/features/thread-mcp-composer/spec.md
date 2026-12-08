# SPEC: Thread MCP composer — SSE, resource tools, mentions and prompts

## Summary

A native koda thread reaches the MCP surface nax chat has had since nax 0.96.2:

- **SSE.** Repository and project MCP servers may use the SSE transport.
- **Resource tools on `read` threads.** A `read` thread is offered a server's built-in resource tools (`<server>__list_resources`, `<server>__read_resource`).
- **Catalog.** When a native session opens, the runner reports each eligible server's resources and prompts as one `mcp_catalog` line per server. The API keeps them on the thread's session as `mcpCatalog`.
- **Composer.** The thread composer offers a `/` menu of `server:prompt` rows and an `@` picker of `server:uri` rows from that catalog. Both insert plain text.
- **Expansion.** Before the turn is sent, the runner expands a typed `/server:prompt` or `@server:uri` with nax-agent's shared code. It writes an `input_expanded` line, and the web shows its notes under the person's message.
- **Refusal.** A prompt that cannot be prepared refuses the turn with nax's own wording.

## Motivation

This closes gap G18 on the koda side (parts 1 and 2): the MCP gap between koda native threads and nax chat. koda v0.5.7 is held until this lands.

nax 0.96.2 carries everything koda needs:
- the SSE transport;
- the read-only resource tools;
- the prompt argument grammar, prompt preparation, resource mention expansion, and the prompt and resource gates. nax #3144 moved these into `@nathapp/nax-agent/mcp`.

koda takes them from there and keeps no copy of the rules.

Design doc: `docs/superpowers/specs/2026-12-08-thread-mcp-composer-design.md` (approved 2026-12-08, builder-checked, committed `6cf06ac5d`). Part 3 (OAuth for project servers) is a separate design.

## Design

### Owner decisions (2026-12-08)

- The composer's rows come from a snapshot taken when the session opens (approach A). There is no live request per keystroke.
- Prompt and mention rules live in nax-agent (moved down by nax #3144), and koda imports them.
- Prompt arguments are typed in nax's grammar: no form, and no agent-filled arguments.
- The composer is in scope: a `/` menu and an `@` picker.

### Calls made while writing this spec

- **The catalog is advisory.** Neither the web nor the API blocks a send on it. Only the runner decides, because only it holds the live pool.
- **Steering is literal.** While the composer is steering a running turn, the menu and picker are off, and the runner never expands a steer.
- **Both turn inputs are expanded:** `THREAD_INPUT` and a new thread's `initialMessage`.
- **Gates are nax-agent's, read on the session's offered (read-filtered) tools.**
  - The prompt gate needs at least one of the server's own (non-built-in) tools.
  - The resource gate needs the server's built-in resource tools.
  - So a `read` thread whose server offers only built-in tools gets resource rows and `@` mentions, but no prompts. This corrects design §6.4, which assumed one gate.
- **Catalog window.** Catalog listings run after the prewarm, within their own `MCP_CATALOG_DEADLINE_MS` (5 s). They do not take what is left of the 20 s open deadline, so one hung tool listing cannot starve the others.
- **One capability, `threadMcpComposer`, covers SSE, the catalog and expansion.** For a runner without it, the API leaves an `sse` project server out of the ASSIGN and logs a warning on the API side. The API has no job-log writer.
- **The `input_expanded` notes are stored on the message** (`ChatMessage.inputExpansion`), so they survive a reload.
- **Catalog caps are fixed here** (see Limits).
- **A prompt turn sends the prompt's rendered body.** `@` mentions inside a prompt's argument line are not expanded.
- **A refused prompt is a finished turn** with error code `mcp_prompt_refused`, written the way `images_refused` is today.
- **Sanitizing what leaves the runner** (the runner's `sanitizeDiagnostic` rule).
  - Refusal reasons, mention notes, and catalog names and descriptions go through `sanitizeDiagnostic`.
  - A catalog resource whose `uri` the sanitizer would change, by redacting or cutting it, is dropped from the catalog, because a rewritten URI could not be resolved. The agent still reaches it through `read_resource`.
  - The text sent to the model is not sanitized.
- **Optional fields** keep existing fixtures valid wherever "absent" already means the old behaviour:
  - `ThreadMcpServerAssign.transport` (absent = streamable HTTP);
  - `BuiltThreadMcp.catalog`/`.composer` and `SessionMcp.catalog`/`.composer` (absent = no MCP pool);
  - `inputExpansion` on the API record and the web DTO.
- **`transport` on create.** The settings card sends `transport` on create only when it is `sse`. The API default is `http`.
- **The thread list read omits `session.mcpCatalog`.** It can be large. The single-thread read keeps it.

### Limits

`THREAD_MCP_CATALOG_LIMITS` (new, `packages/fleet-protocol/src/threads.ts`, mirrored in `apps/api/src/fleet/common/thread-jobs.ts`):
- `lineMaxBytes: 60_000`: one `mcp_catalog` line's budget, below `THREAD_STREAM_LIMITS.lineMaxBytes` (65,536);
- `maxServers: 50`: the runner reports at most 50 entries per session, and the API keeps at most 50 keys;
- `maxResources: 200` per server;
- `maxPrompts: 100` per server;
- `maxArguments: 16` per prompt;
- `nameMaxChars: 128`;
- `uriMaxChars: 1024`;
- `descriptionMaxChars: 300` (descriptions and `mimeType`).

`THREAD_INPUT_EXPANDED_LIMITS` (new, same files), applied by both the runner writer and the API parser:
- `maxMentions: 50`;
- `refMaxChars: 1200`;
- `noteMaxChars: 300`.

`MCP_CATALOG_DEADLINE_MS = 5_000` (new, `apps/runner/src/thread/mcp/session-mcp.ts`).

### Types (each name defined once)

`packages/fleet-protocol/src/threads.ts`:

```ts
export interface ThreadMcpCatalogResource { uri: string; name: string; description?: string; mimeType?: string }
export interface ThreadMcpCatalogPromptArgument { name: string; description?: string; required: boolean }
export interface ThreadMcpCatalogPrompt { name: string; description?: string; arguments: ThreadMcpCatalogPromptArgument[] }
export interface ThreadMcpCatalogLine {
  type: 'mcp_catalog'; at: string; serverId: string;
  resources: ThreadMcpCatalogResource[]; prompts: ThreadMcpCatalogPrompt[]; truncated?: true;
}
export interface ThreadInputExpandedMention { ref: string; status: string; note: string }
export interface ThreadInputExpandedLine {
  type: 'input_expanded'; at: string; messageId: string;
  prompt?: { serverId: string; name: string }; mentions: ThreadInputExpandedMention[];
}
```

`ThreadRunnerLine` gains `ThreadMcpCatalogLine | ThreadInputExpandedLine`.

`apps/runner/src/thread/mcp/session-mcp.ts`:

```ts
/** One server's catalog as the build collected it; the writer adds `type` and `at`. */
export interface CollectedMcpCatalog {
  serverId: string; resources: ThreadMcpCatalogResource[]; prompts: ThreadMcpCatalogPrompt[]; truncated?: true;
}
export interface ThreadMcpAccess { prompts: McpPromptAccess; resources: McpResourceAccess }
```

`apps/runner/src/thread/session-factory.ts`:

```ts
/** What the turn needs to expand input: the access handles, plus the model and workdir the pool was built for. */
export interface SessionMcpComposer extends ThreadMcpAccess { model: string; workdir: string }
```

`apps/api/src/fleet/threads/domain/chat-thread.domain.ts`, mirrored in `apps/web/lib/thread-types.ts`. The resource and prompt shapes are re-declared, because the API imports the protocol with `import type` only:

```ts
export interface ThreadMcpCatalogEntry { at: string; resources: ThreadMcpCatalogResource[]; prompts: ThreadMcpCatalogPrompt[]; truncated?: true }
export interface ChatMessageInputExpansion { prompt?: { serverId: string; name: string }; mentions: { ref: string; status: string; note: string }[] }
```

### Integration

Read-only symbols, verified on koda `feat/thread-mcp-composer` `6cf06ac5d` and nax `origin/main` `28432c311` (v0.96.2).

**nax-agent `@nathapp/nax-agent/mcp`**

- **Access handles.** `createMcpPromptAccess(input)` and `createMcpResourceAccess(input)` take `McpAccessInput = { ids; servers: Record<string, { timeoutMs }>; providers; pool }`.
  - `McpPromptAccess` is `{ ids, entries(serverId, workdir), get(serverId, workdir, name, args) }`. Its `entries` never rejects.
  - `McpResourceAccess` is `{ ids, entries(serverId, workdir), read(serverId, workdir, uri, maxBytes) }`. Its `entries` catches the listing call, but it reads the pool before its `try`.
  - The prompt gate needs a tool with `builtin !== true`. The resource gate needs the built-in `list_resources` / `read_resource` tool (`chat-access.ts`).
- **`prepareMcpPrompt(input)`.** `input` is `{ serverId, prompt, rest, prompts, cwd, model, acceptsImages }`. It answers `{ message; images } | { notice }` and never rejects. In order:
  1. `prompts.entries`;
  2. a missing prompt gives `prompt /<s>:<p> not sent: no prompt "<p>" on MCP server "<s>"`;
  3. an argument line that does not parse gives `promptUsage(...)` = `usage: /<s>:<p> <arg> [opt]`, with no `not sent` prefix;
  4. `prompts.get`, where `{ ok: false, reason }` gives `prompt /<s>:<p> not sent: <reason>`;
  5. render, asking `acceptsImages` only when an image part exists. The message is wrapped in nax's `<mcp-prompt ...>` envelope (`buildMcpPromptMessage`).
- **`expandMcpMentions(text, { workdir, resources? })`.** It answers `{ message, records, images? }` and never rejects.
  - It calls `resources.read(serverId, workdir, uri, 100_000)`.
  - A resource record is text only, with `status: 'attached'` and note `<N> lines` for a read.
- **`validateImageAttachments(images): string | undefined`** (root entry).
- **`McpServerConfig.transport?: 'http' | 'sse'`.** Absent means streamable HTTP.
- **`ProviderTool.builtin?: true`** is set on the two built-in resource tools.

**koda runner**

- `sanitizeDiagnostic(text)` (`apps/runner/src/diagnostics.ts`) strips control bytes, redacts secrets, `token=`-style values and home/temp paths, and cuts to 800 characters.
- The pool connects per `(serverId, workdir)`, and `buildThreadMcp` uses `input.worktree` as the workdir (`session-factory.ts` `startMcp`).
- `ThreadJobRun`:
  - `applyInput` (`THREAD_INPUT`) and `startInitialTurn` (`initialMessage`) call `runTurn(messageId, text, images?)`.
  - `applySteer` (`THREAD_STEER`) calls `session.steer(text)`.
  - `runTurn` does three things in order: it writes `inputConsumed`, calls `trackedWeb?.recordMessage(text)`, then plans images (`turnSendPlan`).
  - The stop fence (`stoppedByTurn = imagesPending && turn.signal.aborted`) covers image reads only.
  - Both session-start paths (REPO, and `runProject` for PROJECT/WORKSPACE) call `writeMcpStatus(opened)`.

**koda API**

- The API builds a turn's input text by joining the lead message and the waiting messages joined to it with `'\n\n'` (`prisma-fleet-job.repository.ts`).
- A WORKSPACE assistant turn may start with `DELIVERY_HEADER` (`outcome-delivery.ts`).
- `foldInputConsumed` completes a user message and its batch. Folded ids go to `messageIds`, which become `message` live events. `threadChanged` becomes a `thread` live event.
- `PrismaChatThreadRepository.mapThread` serves both the list read (`rows.map(...)`) and the single read.

**koda web**

- `ThreadComposer.vue` decides between steer and wait in `hintKey`.
- Both thread pages render `FleetThreadsThreadComposer`.
- `SettingsMcpCard.vue` uses a native `<select>` for `tokenScheme`.

**Symbols this feature changes.** The baseline only locates the code; implement the target.

- **`packages/fleet-protocol/src/threads.ts`**
  - Baseline: status `transport: 'stdio' | 'http'`; `ThreadMcpServerAssign` has no `transport`.
  - Target: `'stdio' | 'http' | 'sse'`; `ThreadMcpServerAssign.transport?: 'sse'`; the types above; the two limit objects.
- **`RunnerCapabilities`.** Target: adds `threadMcpComposer?: true`.
- **Prisma.** Target:
  - `ProjectMcpServer.transport String @default("http")`;
  - `ChatMessage.inputExpansion Json?`.
- **`ProjectMcpForAssign.servers[]`.** Target: carries `transport?: 'sse'`, set by `findProjectMcp` only for an `sse` row.
- **`withThreadMcp`**
  - Baseline: `(thread, projectMcp)`.
  - Target: `(thread, projectMcp, capabilities: RunnerCapabilities, warn: (serverId: string) => void)`.
- **`ThreadSession` (API and web).** Target: adds `mcpCatalog?: Record<string, ThreadMcpCatalogEntry>`.
- **Chat message types.** Target:
  - `ChatMessageRecord.inputExpansion?: ChatMessageInputExpansion | null`;
  - API `ChatMessageDto.inputExpansion: ChatMessageInputExpansion | null`;
  - web `ChatMessageDto.inputExpansion?: ChatMessageInputExpansion | null`.
- **`mapThread(row, job)`.** Target: `mapThread(row, job, { omitMcpCatalog?: boolean })`. The list read passes `true`.
- **`transportOf(server)`.** Target: answers `'sse'` for a `url` server whose `transport` is `'sse'`.
- **`BuildThreadMcpInput`.** Target: adds `createMcpPromptAccess?` and `createMcpResourceAccess?`. They default to nax-agent's.
- **`BuiltThreadMcp`**
  - Baseline: `{ providers, status, close }`.
  - Target: adds `catalog?: readonly CollectedMcpCatalog[]` and `composer?: ThreadMcpAccess`. Both are present exactly when a pool was built.
- **`SessionMcp`**
  - Baseline: `{ status, close }`.
  - Target: adds `catalog?: readonly CollectedMcpCatalog[]` and `composer?: SessionMcpComposer`.
  - `open` fills `composer` from the build, plus the validated native model id (without the effort suffix) and the worktree the build used.
- **`ThreadJobRun`.** Target:
  - holds `opened.mcp?.composer` in a field set by both start paths;
  - `refuseTurn(writer, sessionId, code: 'images_refused' | 'mcp_prompt_refused', reason)`.
- **`ThreadEventWriter`.** Target: adds `mcpCatalog(entry: CollectedMcpCatalog)` and `inputExpanded(line: Omit<ThreadInputExpandedLine, 'type' | 'at'>)`.

### File Format

`mcp_catalog`: one line per catalog entry, right after `mcp_status`.

```json
{ "type": "mcp_catalog", "at": "2026-12-08T09:00:00.000Z", "serverId": "docs",
  "resources": [{ "uri": "docs://guide/intro", "name": "Intro", "description": "Getting started", "mimeType": "text/markdown" }],
  "prompts": [{ "name": "review", "description": "Review a file",
                "arguments": [{ "name": "path", "description": "File to review", "required": true },
                              { "name": "focus", "required": false }] }],
  "truncated": true }
```

`input_expanded`: one line per expanded turn, after `input_consumed` and before any other line of that turn.

```json
{ "type": "input_expanded", "at": "2026-12-08T09:01:00.000Z", "messageId": "msg_123",
  "prompt": { "serverId": "docs", "name": "review" },
  "mentions": [{ "ref": "docs:docs://guide/intro", "status": "attached", "note": "12 lines" }] }
```

### API behaviour

- **Parsing.** `parseThreadLine` parses `mcp_catalog` and `input_expanded` as untrusted input.
  - It re-applies every cap, cuts strings, and drops rows with a missing or ill-typed required field.
  - A line with no usable `serverId` / `messageId` is `{ bad: true }`.
  - `mcp_status` accepts `transport: 'sse'`.
- **Catalog fold.** It writes `session.mcpCatalog[serverId] = { at, resources, prompts, truncated? }` and marks the thread changed. It applies only when the stored session belongs to the batch's job and the attempt is current.
  - A new key past the 50th is ignored.
  - `session_started` writes a session without `mcpCatalog`.
  - A same-job close or failure keeps it.
- **Expansion fold.** It writes `ChatMessage.inputExpansion` on the named message when that is a `user` message of this thread. Otherwise the line is skipped. The message id joins `messageIds`.

### Runner behaviour

**Assign and transport**

- `cleanServer` keeps `transport: 'sse'`. It omits the field for an absent `transport` or `'http'`, and drops the server for any other value.
- `projectServerConfig` sets `transport: 'sse'` on an `sse` server's config.
- `wrappedProvider` in a `read` session offers a vouched tool or a `builtin: true` tool.

**Catalog collection (`buildThreadMcp`, after the prewarm)**

1. Build both access handles over:
   - the pool;
   - the wrapped providers;
   - the attached server ids, in status order;
   - each server's `timeoutMs`.
2. Ask `prompts.entries` and `resources.entries` for each attached server, all concurrently, each call guarded against rejection. Stop at `MCP_CATALOG_DEADLINE_MS` or a halt.
3. A server gets no entry when:
   - neither list answers an array;
   - or its listing is still pending at the cutoff. That server also gets one `warn` naming it.
4. Keep at most 50 entries.
5. Pass names, descriptions and `mimeType` through `sanitizeDiagnostic`, and drop a resource whose sanitized `uri` differs from its `uri`.

**Catalog lines (`writeMcpStatus`)**

One `mcp_catalog` line per entry, after `mcp_status`. The writer does three things in order:
1. cuts each field to its cap;
2. caps the lists and sets `truncated`;
3. drops resources, then prompts, from the end until the line fits `lineMaxBytes`, setting `truncated`.

**Expansion step (`runTurn`, when the run holds a composer)**

This runs after `input_consumed` and after `recordMessage` has been given the typed text.

1. **Prompt.** When the whole typed text matches `^/(?<server>[^\s:]+):(?<prompt>\S+)(?:\s+(?<rest>[\s\S]*))?$` and `server` is in `composer.prompts.ids`, call:

   ```ts
   prepareMcpPrompt({
     serverId, prompt, rest: rest ?? '', prompts,
     cwd: composer.workdir, model: composer.model,
     acceptsImages: () => session.acceptsImages?.() ?? Promise.resolve(false),
   })
   ```

   - A `notice` refuses the turn with `mcp_prompt_refused` and `sanitizeDiagnostic(notice)`.
   - A `message` becomes the turn's text. Its images go after the person's.
2. **Mentions.** Otherwise call `expandMcpMentions(text, { workdir: composer.workdir, resources })`. With at least one record, the expanded `message` becomes the turn's text.
3. **Notes.** When step 1 gave a message or step 2 gave records, and the turn was not stopped, write `input_expanded`. Each note is sanitized, and the line is capped by `THREAD_INPUT_EXPANDED_LIMITS`. This comes before image planning.
4. **Images.** Plan the person's images as today, then check the combined list with `validateImageAttachments`. A reason refuses the turn with `images_refused` and `images not sent: <reason>`.

The stop fence covers the expansion step as well as image reads. A `THREAD_STOP_TURN` while either is pending sends nothing and writes no refusal and no `input_expanded`.

A run with no composer (an ACP thread, no MCP, or a degraded build) behaves exactly as before. The probe advertises `threadMcpComposer: true`.

### Web behaviour

**`lib/thread-mcp-composer.ts`** (new, pure)

- **Triggers.**
  - A `/` trigger: the draft's first character is `/` and the caret is inside that first word.
  - An `@` trigger: an `@` at the draft start or after whitespace, starting the word the caret is in.
- **Insert.** Inserting replaces the span from the trigger's start through the end of that word, plus one following whitespace character if there is one, with the row's `insert`. A row's `insert` always ends with one space.
- **Resource rows.** A resource row quotes `server:uri` when it contains whitespace (nax's `formatMentionToken`). A uri containing `"` gets no row.

**`ThreadComposer.vue`**

- It takes an optional `mcpCatalog` prop. The pages pass `thread.session.mcpCatalog` only for a native thread.
- The listbox opens on a trigger, filters as the person types, and inserts on Enter or click. Escape closes it.
- It stays closed when there are no rows, and when a send would steer.
- When any catalog entry is `truncated`, it shows `fleet.threads.composer.mcpPartial`.

**`ThreadMessage.vue`** shows `inputExpansion`: the prompt as `/<serverId>:<name>`, and one row per mention with its ref and note.

**`SettingsMcpCard.vue`** gains a native transport `<select>` (`data-testid="mcp-transport"`, options `http`, `sse`), mirroring the token-scheme select.

### Failure Handling

| Failure | Behaviour | Owner |
|:--|:--|:--|
| Catalog listing pending at `MCP_CATALOG_DEADLINE_MS` | no entry, one `warn` naming the server, session opens | US-009 |
| Catalog listing rejects, fails, or the server offers neither list | no entry, no warning, other servers kept | US-009 |
| Run halts while catalog listings are pending | pool closed, build rejects with the signal's reason | US-009 |
| Resource `uri` the sanitizer would change | that resource dropped from the catalog | US-009 |
| Catalog line over `lineMaxBytes` | fields cut, lists capped, rows dropped from the end, `truncated: true` | US-010 |
| `input_expanded` over its limits | runner cuts to 50 mentions, 1,200-char refs, 300-char notes | US-012 |
| Malformed `mcp_catalog` / `input_expanded` | bad rows dropped; no usable id = skipped line | US-004, US-006 |
| `input_expanded` for a message not in this thread, or not a user message | skipped, no write | US-006 |
| Prompt usage error | `mcp_prompt_refused`, reason = `usage: ...` | US-014 |
| Prompt not listed, or `getPrompt` fails | `mcp_prompt_refused`, reason = `prompt /s:p not sent: ...` | US-014 |
| Combined images fail `validateImageAttachments` | `images_refused`, reason `images not sent: <reason>` | US-015 |
| `THREAD_STOP_TURN` during expansion | nothing sent, no refusal, no notes; next input taken | US-013, US-015 |
| Assign `transport` not `http`/`sse` | server dropped by `cleanServer` | US-008 |
| Runner without `threadMcpComposer`, `sse` project server | server left out of the ASSIGN, API warning names job and server | US-003 |

## Out of Scope

- OAuth for project MCP servers (G18 part 3): a separate design; project servers keep the static vault token.
- File mentions (`@path`) in the thread composer; only `@server:uri` resource mentions are expanded.
- Expanding prompts or mentions inside a steer: a steer's text is sent exactly as typed, including a steer that arrives while a turn's expansion is still pending.
- Resource templates in the `@` picker: only concrete resources are listed; the agent still sees templates through `list_resources`.
- MCP rows for ACP threads: their agent brings its own MCP setup.
- Any MCP connection from the web app or the API; only the runner talks to MCP servers.
- A refresh button, a live per-keystroke request, or a retry for the catalog: a server that misses the catalog window offers no rows until the next session.
- A prompt-argument form or agent-filled arguments: arguments are typed in nax's grammar.
- The API or web refusing a send because the catalog says a prompt is unknown or its arguments are wrong: the catalog is advisory.
- Expanding `@` mentions inside a `/server:prompt` turn's argument line: the prompt's rendered body is sent as nax prepared it.
- A `/server:prompt` message that the API joins with later waiting messages into one turn: the whole joined text is matched, so the following messages become part of the argument line (and a prompt whose arguments then do not parse is refused with its usage line).
- A `/server:prompt` in a WORKSPACE assistant turn that carries action-outcome notes: the turn text starts with the delivery header, so the prompt is not recognised and the text is sent as typed (mentions are still expanded).
- A person-visible notice when the API leaves an `sse` project server out of the ASSIGN for an older runner: only an API log warning (owner to confirm; the design asked for a job-log warning, which the API cannot write).
- A warning for a catalog listing that failed rather than timed out: nax-agent's access handles answer `undefined` for both a failure and a server that offers nothing (owner to confirm; the design asked for a warning on failure too).
- A separate koda eligibility rule for mentions: koda uses nax-agent's resource gate, so a `read` thread whose server offers only built-in tools still gets resource rows and mentions.
- Resources whose uri contains a double quote, or whose uri the sanitizer would change, in the `@` picker: they are left out of the catalog; the agent can still read them through `read_resource`.
- Updating `.nax/mono/apps/runner/context.md` (the runner pin line `0.96.0` -> `0.96.2`) and running `nax generate`: a manual step after the run, because `.nax/` is read-only to the run.
- Deployment to koda-test and the live check against a real SSE server: manual, after merge.
- US-015 only: cancelling an MCP request already in flight when the turn is stopped — `prepareMcpPrompt` takes no signal; only its result is discarded.
- US-005 only: retention of `session.mcpCatalog` beyond the per-line and 50-key caps; it lives in the existing session JSON and is replaced on every new session.

## Stories

### US-001: Protocol lines, limits and the threadMcpComposer capability

No dependencies. Workdir: `apps/api`.

This story adds:

- in `packages/fleet-protocol/src/threads.ts`:
  - `sse` on the status transport;
  - the optional `ThreadMcpServerAssign.transport`;
  - the catalog and expansion types and lines;
  - the two limit objects;
- `RunnerCapabilities.threadMcpComposer` in `packages/fleet-protocol/src/index.ts`;
- the API mirrors of both limit objects;
- the strict `threadMcpComposer` check in `parseCapabilitiesCore`.

### US-002: Project MCP server transport

Depends on US-001. Workdir: `apps/api`.

- A project admin chooses `http` or `sse` for a project MCP server. The column defaults to `http`.
- Changing it is an endpoint change: approvals, read-only tools and pending tools reset, and `endpointChangedAt` is set.
- `findProjectMcp` sets `transport: 'sse'` on an `sse` server's assign entry.
- Migration: `20270102090000_project_mcp_server_transport`.

### US-003: The ASSIGN leaves SSE servers out for older runners

Depends on US-002. Workdir: `apps/api`.

- `withThreadMcp` gains the runner's capabilities and a warn sink.
- A runner without `threadMcpComposer` gets no `sse` server.
- Placement logs one warning per omitted server, naming the job id and the server id.

### US-004: Parse the catalog and SSE status lines

Depends on US-001. Workdir: `apps/api`.

`parseThreadLine` accepts `sse` on `mcp_status` and parses `mcp_catalog` within `THREAD_MCP_CATALOG_LIMITS`.

### US-005: Fold the catalog onto the session

Depends on US-004. Workdir: `apps/api`.

- The ingest folds `mcp_catalog` into `session.mcpCatalog` by server id, under the ownership rule `mcp_status` uses.
- A new session clears it, and a same-job close keeps it.
- The single-thread read answers it; the thread list read omits it.

### US-006: Ingest input expansion notes

Depends on US-001. Workdir: `apps/api`.

- `parseThreadLine` parses `input_expanded`.
- The ingest writes `ChatMessage.inputExpansion` on the named user message and emits its `message` live event.
- Every message read answers `inputExpansion`, or `null` when there is none.
- Migration: `20270102091000_chat_message_input_expansion`.

### US-007: Runner pin and SSE transport

Depends on US-001. Workdir: `apps/runner`.

- The runner pins the three nax packages to `0.96.2`.
- `cleanServer` reads `transport`, and `projectServerConfig` passes `sse` on.
- `transportOf` reports `sse`.

### US-008: Read-thread resource tools and the capability

Depends on US-007. Workdir: `apps/runner`.

A `read` session keeps a provider's `builtin` tools beside its vouched ones, and the probe advertises `threadMcpComposer: true`.

### US-009: Composer access handles and catalog collection

Depends on US-008. Workdir: `apps/runner`.

- `buildThreadMcp` builds the prompt and resource access handles over the wrapped providers and attached servers.
- It collects each server's catalog within `MCP_CATALOG_DEADLINE_MS`, sanitized and capped at 50 entries.
- It returns `catalog` and `composer` when a pool exists.

### US-010: Catalog lines writer

Depends on US-009. Workdir: `apps/runner`.

`ThreadEventWriter.mcpCatalog(entry)` writes one bounded `mcp_catalog` line.

### US-011: Session composer and catalog lines on both start paths

Depends on US-010. Workdir: `apps/runner`.

- The session factory carries `catalog` and `composer` (with model and workdir) on `SessionMcp`.
- The job run holds the composer, and `writeMcpStatus` writes one catalog line per entry after `mcp_status` on both start paths.

### US-012: Expansion notes writer and the mention turn

Depends on US-011. Workdir: `apps/runner`.

- `ThreadEventWriter.inputExpanded` writes a capped, sanitized `input_expanded` line.
- `runTurn` expands `@server:uri` mentions through `expandMcpMentions` over the composer, and sends the expanded message after the notes.

### US-013: Expansion boundaries

Depends on US-012. Workdir: `apps/runner`.

This story covers the expansion step's boundaries:
- `initialMessage`;
- steer passthrough;
- ACP and no-MCP passthrough;
- the typed text kept for the web-exposure tracker;
- the stop fence widened to cover expansion.

### US-014: The prompt turn

Depends on US-013. Workdir: `apps/runner`.

- `runTurn` prepares a `/server:prompt` turn with `prepareMcpPrompt` over the composer.
- A notice refuses the turn with `mcp_prompt_refused`, through `refuseTurn` taking a code.

### US-015: Prompt turn images, stop and first message

Depends on US-014. Workdir: `apps/runner`.

This story covers what a prompt turn adds:
- prompt images after the person's;
- the combined image check;
- stop during preparation;
- a prompt as a new thread's first message.

### US-016: Composer triggers

Depends on US-005. Workdir: `apps/web`.

- New pure module `lib/thread-mcp-composer.ts` with `activeTrigger(draft, caret)`.
- `thread-types.ts` gains the catalog, `sse` and `inputExpansion` types.

### US-017: Composer rows and insertion

Depends on US-016. Workdir: `apps/web`.

`lib/thread-mcp-composer.ts` gains `promptRows`, `resourceRows`, `filterRows`, `insertRow` and `catalogTruncated`.

### US-018: Composer listbox

Depends on US-017. Workdir: `apps/web`.

`ThreadComposer.vue` takes `mcpCatalog`. It opens a listbox of prompt or resource rows on a trigger, filters as the person types, and inserts the chosen row.

### US-019: Composer listbox states and accessibility

Depends on US-018. Workdir: `apps/web`.

- The listbox is off while a send would steer and on for a wait send.
- It shows the partial note.
- It carries listbox/option roles and `aria-activedescendant`.

### US-020: Thread pages, message notes and settings transport

Depends on US-006, US-019, US-002. Workdir: `apps/web`.

- Both thread pages pass `session.mcpCatalog` to the composer for native threads only.
- `ThreadMessage.vue` shows `inputExpansion`.
- `SettingsMcpCard.vue` gains the transport select.

### Context Files

**US-001**
- `apps/api/src/fleet/common/thread-jobs.spec.ts`
- `apps/api/src/fleet/common/capabilities-core.ts`

**US-002**
- `apps/api/src/projects/mcp/project-mcp.service.ts`
- `apps/api/src/projects/mcp/dto/project-mcp-server.dto.ts`
- `apps/api/src/projects/mcp/prisma-project-mcp.repository.ts`
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts`
- `apps/api/prisma/migrations/20270101090000_chat_message_waiting_index/migration.sql`

**US-003**
- `apps/api/src/fleet/jobs/thread-mcp-assign.ts`
- `apps/api/src/fleet/jobs/placement.service.ts`

**US-004**
- `apps/api/src/fleet/threads/ingest/thread-line.ts`
- `apps/api/src/fleet/threads/ingest/thread-mcp-line.spec.ts`

**US-005**
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts`
- `apps/api/src/fleet/threads/ingest/mcp-status-fold.ts`
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts`
- `apps/api/test/integration/fleet/thread-mcp-status.integration.spec.ts`

**US-006**
- `apps/api/src/fleet/threads/ingest/thread-line.ts`
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts`
- `apps/api/src/fleet/threads/dto/thread.dto.ts`
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts`

**US-007**
- `apps/runner/src/supervisor/assign-mcp.ts`
- `apps/runner/src/thread/mcp/session-mcp.ts`
- `apps/runner/test/unit/thread-mcp-session.spec.ts`

**US-008**
- `apps/runner/src/thread/mcp/session-mcp.ts`
- `apps/runner/src/capabilities/nax-probe.ts`

**US-009**
- `apps/runner/src/thread/mcp/session-mcp.ts`
- `apps/runner/test/unit/thread-mcp-prewarm.spec.ts`
- `apps/runner/src/diagnostics.ts`

**US-010**
- `apps/runner/src/thread/thread-event-writer.ts`

**US-011**
- `apps/runner/src/thread/session-factory.ts`
- `apps/runner/src/thread/thread-job-run.ts`
- `apps/runner/test/unit/thread-job-run-mcp.spec.ts`

**US-012**
- `apps/runner/src/thread/thread-job-run.ts`
- `apps/runner/test/unit/thread-job-run-mcp.spec.ts`

**US-013**
- `apps/runner/src/thread/thread-job-run.ts`
- `apps/runner/test/unit/thread-job-run-mcp.spec.ts`

**US-014**
- `apps/runner/src/thread/thread-job-run.ts`
- `apps/runner/test/unit/thread-job-run-mcp.spec.ts`

**US-015**
- `apps/runner/src/thread/thread-job-run.ts`
- `apps/runner/test/unit/thread-job-run-images.spec.ts`

**US-016**
- `apps/web/lib/thread-types.ts`

**US-017**
- `apps/web/lib/thread-mcp-composer.ts` — created by US-016, extended here

**US-018**
- `apps/web/components/fleet/threads/ThreadComposer.vue`
- `apps/web/tests/components/thread-composer.spec.ts`
- `apps/web/lib/thread-mcp-composer.ts` — created by US-016, used here

**US-019**
- `apps/web/components/fleet/threads/ThreadComposer.vue`
- `apps/web/tests/components/thread-composer.spec.ts`

**US-020**
- `apps/web/pages/[project]/threads/[id].vue`
- `apps/web/pages/threads/[id].vue`
- `apps/web/components/fleet/threads/ThreadMessage.vue`
- `apps/web/components/SettingsMcpCard.vue`
- `apps/web/tests/components/settings-mcp-card.spec.ts`

### Creates

**US-002**
- `apps/api/prisma/migrations/20270102090000_project_mcp_server_transport/migration.sql`

**US-006**
- `apps/api/prisma/migrations/20270102091000_chat_message_input_expansion/migration.sql`

**US-016**
- `apps/web/lib/thread-mcp-composer.ts`
- `apps/web/tests/lib/thread-mcp-composer.spec.ts`

### Modifies

**US-001**
- `packages/fleet-protocol/src/threads.ts` — adds `sse` to the status transport, the optional `ThreadMcpServerAssign.transport`, the catalog and expansion types and lines in `ThreadRunnerLine`, and the two limit objects.
- `packages/fleet-protocol/src/index.ts` — adds the optional `RunnerCapabilities.threadMcpComposer` flag and re-exports the new types.
- `apps/api/src/fleet/common/thread-jobs.ts` — adds the mirrors of `THREAD_MCP_CATALOG_LIMITS` and `THREAD_INPUT_EXPANDED_LIMITS`.
- `apps/api/src/fleet/common/capabilities-core.ts` — validates `threadMcpComposer` strictly and keeps it on parsed capabilities.

**US-002**
- `apps/api/prisma/schema.prisma` — adds `ProjectMcpServer.transport String @default("http")`.
- `apps/api/src/projects/mcp/project-mcp.domain.ts` — adds `PROJECT_MCP_TRANSPORTS`, `ProjectMcpTransport`, and `transport` on the record, create body and patch.
- `apps/api/src/projects/mcp/dto/project-mcp-server.dto.ts` — adds an optional `@IsIn(PROJECT_MCP_TRANSPORTS)` `transport` on create and update, and `transport` on the read DTO.
- `apps/api/src/projects/mcp/project-mcp.service.ts` — validates `transport`, writes it on create, and counts a changed transport as an endpoint change.
- `apps/api/src/projects/mcp/prisma-project-mcp.repository.ts` — maps `transport` both ways.
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts` — `findProjectMcp` selects `transport` and sets `transport: 'sse'` only on an `sse` server, so an `http` server's assign entry is unchanged.
- `apps/api/src/fleet/jobs/domain/fleet-job.domain.ts` — `ProjectMcpForAssign.servers[]` carries the optional `transport`.
- `apps/api/src/projects/mcp/project-mcp.service.spec.ts` — its Prisma `ProjectMcpServer` fixture gains `transport: 'http'` (the generated type now requires it); the assertions stay as they are.
- `apps/api/test/integration/projects/project-mcp-servers.integration.spec.ts` — the whole-body `toEqual` expectations of a server read gain `transport: 'http'`.
- `openapi.json` — regenerated for the new `transport` DTO field.

**US-003**
- `apps/api/src/fleet/jobs/thread-mcp-assign.ts` — `withThreadMcp` takes the runner capabilities and a warn sink, and drops `sse` servers for a runner without `threadMcpComposer`.
- `apps/api/src/fleet/jobs/placement.service.ts` — passes the runner's capabilities and a logger warning naming the job id and server id to `withThreadMcp`.
- `apps/api/src/fleet/jobs/placement.service.thread-mcp.spec.ts` — every direct `withThreadMcp(thread, projectMcp)` call gains a third argument (capabilities with `threadMcp: true, threadMcpComposer: true`) and a fourth (a no-op warn sink); the expected results stay as they are.

**US-004**
- `apps/api/src/fleet/threads/ingest/thread-line.ts` — `MCP_TRANSPORTS` gains `sse`; adds the `McpCatalogThreadLine` type and its parser.
- `apps/api/src/fleet/threads/ingest/thread-mcp-line.spec.ts` — the case "drops a server entry with an unknown source, transport or state" uses `serverEntry({ transport: 'sse' })` as its unknown transport; `sse` is now valid, so that fixture becomes `transport: 'ws'` and the expected kept ids stay `['kept']`.

**US-005**
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts` — folds `mcp_catalog` into `session.mcpCatalog` (marking the thread changed), and a same-job close or failure keeps `mcpCatalog`.
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — `ThreadSession.mcpCatalog` and `ThreadMcpCatalogEntry`; the status server entry's `transport` includes `sse`.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `mapThread` takes `omitMcpCatalog`, and the list read passes `true`.
- `apps/api/src/fleet/threads/dto/thread.dto.ts` — the session DTO documents `mcpCatalog`.
- `openapi.json` — regenerated for the session DTO change.

**US-006**
- `apps/api/prisma/schema.prisma` — adds `ChatMessage.inputExpansion Json?`.
- `apps/api/src/fleet/threads/ingest/thread-line.ts` — adds the `InputExpandedThreadLine` type and its parser.
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts` — folds `input_expanded` onto the message.
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — `ChatMessageRecord.inputExpansion?` and `ChatMessageInputExpansion`.
- `apps/api/src/fleet/threads/dto/thread.dto.ts` — `ChatMessageDto.inputExpansion`, answered as `null` when the record has none.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — selects and maps `inputExpansion` on every message read.
- `openapi.json` — regenerated for the message DTO change.

**US-007**
- `apps/runner/package.json` — pins the three nax packages (nax-agent, nax-agent-acp, nax-ai) to 0.96.2.
- `bun.lock` — the lockfile entries for the three bumped packages.
- `apps/runner/src/supervisor/assign-mcp.ts` — `cleanServer` reads and validates `transport`.
- `apps/runner/src/thread/mcp/session-mcp.ts` — `projectServerConfig` sets `transport: 'sse'`; `transportOf` answers `sse`.

**US-008**
- `apps/runner/src/thread/mcp/session-mcp.ts` — `wrappedProvider` keeps `builtin` tools in a `read` session.
- `apps/runner/src/capabilities/nax-probe.ts` — advertises `threadMcpComposer: true`.
- `apps/runner/src/capabilities/nax-probe.spec.ts` — the expected whole capability reports (the objects listing `threadMcp: true`) gain `threadMcpComposer: true`.

**US-009**
- `apps/runner/src/thread/mcp/session-mcp.ts` — adds `MCP_CATALOG_DEADLINE_MS`, `CollectedMcpCatalog`, `ThreadMcpAccess`, the access-handle factories on `BuildThreadMcpInput`, the catalog collection, and `catalog` / `composer` on the built result.
- `apps/runner/test/unit/thread-mcp-prewarm.spec.ts` — assertions that deep-equal the whole built result (or its key set) for a build with a pool gain `catalog` and `composer`; the providers and status they assert stay as they are.
- `apps/runner/test/unit/thread-mcp-session.spec.ts` — assertions that deep-equal the whole built result (or its key set) for a build with a pool gain `catalog` and `composer`; the providers and status they assert stay as they are.

**US-010**
- `apps/runner/src/thread/thread-event-writer.ts` — adds `mcpCatalog(entry)` and its line bounding.

**US-011**
- `apps/runner/src/thread/session-factory.ts` — adds `SessionMcpComposer`; `SessionMcp` gains optional `catalog` and `composer`, filled in `open` from the build plus the model id and worktree.
- `apps/runner/src/thread/thread-job-run.ts` — holds the composer from `opened.mcp` on both start paths; `writeMcpStatus` writes the catalog lines after `mcp_status`.
- `apps/runner/test/unit/thread-session-factory-mcp.spec.ts` — assertions that deep-equal the opened `mcp` block gain `catalog` and `composer` when the injected build returns them.
- `apps/runner/test/unit/thread-job-run-mcp.spec.ts` — assertions that list a session's stream lines in exact order allow the `mcp_catalog` lines right after `mcp_status` when the opened `mcp` block carries a catalog.

**US-012**
- `apps/runner/src/thread/thread-event-writer.ts` — adds `inputExpanded(line)` with its caps and sanitizing.
- `apps/runner/src/thread/thread-job-run.ts` — the expansion step in `runTurn` and the mention path.

**US-013**
- `apps/runner/src/thread/thread-job-run.ts` — the widened stop fence and the passthrough boundaries of the expansion step.

**US-014**
- `apps/runner/src/thread/thread-job-run.ts` — the prompt path and `refuseTurn` taking a code.

**US-015**
- `apps/runner/src/thread/thread-job-run.ts` — prompt images after the person's and the combined image check.

**US-016**
- `apps/web/lib/thread-types.ts` — `ThreadSession.mcpCatalog` and the catalog types; `ThreadMcpServerStatus.transport` includes `sse`; `ChatMessageDto.inputExpansion?`.

**US-017**
None. `apps/web/lib/thread-mcp-composer.ts` and its spec are created by US-016 in this same feature.

**US-018**
- `apps/web/components/fleet/threads/ThreadComposer.vue` — the `mcpCatalog` prop, the listbox, and keyboard handling while it is open.
- `apps/web/i18n/locales/en.json` — composer MCP strings.
- `apps/web/i18n/locales/zh.json` — composer MCP strings.

**US-019**
- `apps/web/components/fleet/threads/ThreadComposer.vue` — listbox off while steering, the partial note, and listbox/option roles.
- `apps/web/i18n/locales/en.json` — the partial-list string.
- `apps/web/i18n/locales/zh.json` — the partial-list string.

**US-020**
- `apps/web/pages/[project]/threads/[id].vue` — passes `mcpCatalog` to the composer for native threads.
- `apps/web/pages/threads/[id].vue` — passes `mcpCatalog` to the composer for native threads.
- `apps/web/components/fleet/threads/ThreadMessage.vue` — renders `inputExpansion`.
- `apps/web/components/SettingsMcpCard.vue` — the transport select, `transport` in the create body only when `sse`, and in an update patch only when changed.
- `apps/web/tests/pages/threads-detail-page.spec.ts` — the `composerMarker` stub's declared `props` list gains `mcpCatalog`, so the page's new prop reaches the marker; existing assertions stay as they are.
- `apps/web/i18n/locales/en.json` — message expansion strings and the transport label and values.
- `apps/web/i18n/locales/zh.json` — message expansion strings and the transport label and values.

### Seams

- US-001 -> US-004, US-006, US-007, US-010, US-012: the protocol types and limits; the API mirrors are pinned deep-equal in US-001.
- US-002 -> US-003: the assign entry's `transport`; US-003 AC5 asserts it through placement.
- US-004 -> US-005: the parsed `mcp_catalog` line; US-005 asserts the fold through the ingest.
- US-005 -> US-016/US-020: the `session.mcpCatalog` DTO shape the web reads.
- US-006 -> US-020: `ChatMessageDto.inputExpansion`.
- US-009 -> US-011: `BuiltThreadMcp.catalog` and `.composer`; US-011 asserts the factory carries them and the job run writes the catalog lines.
- US-010 -> US-011: `ThreadEventWriter.mcpCatalog`; US-011 asserts the lines appear through a real job run.
- US-011 -> US-012..US-015: `SessionMcp.composer`; those stories drive fake `composer.prompts` / `composer.resources` handles through `THREAD_INPUT`, `initialMessage`, `THREAD_STEER` and `THREAD_STOP_TURN`.
- US-016/US-017 -> US-018/US-019: the pure functions, asserted through the mounted composer.

## Acceptance Criteria

### US-001

1. [unit] The API's `THREAD_MCP_CATALOG_LIMITS` deep-equals the `THREAD_MCP_CATALOG_LIMITS` exported by `@nathapp/fleet-protocol`.
2. [unit] The API's `THREAD_MCP_CATALOG_LIMITS` deep-equals `{ lineMaxBytes: 60000, maxServers: 50, maxResources: 200, maxPrompts: 100, maxArguments: 16, nameMaxChars: 128, uriMaxChars: 1024, descriptionMaxChars: 300 }`.
3. [unit] The API's `THREAD_INPUT_EXPANDED_LIMITS` deep-equals the `THREAD_INPUT_EXPANDED_LIMITS` exported by `@nathapp/fleet-protocol`.
4. [unit] The API's `THREAD_INPUT_EXPANDED_LIMITS` deep-equals `{ maxMentions: 50, refMaxChars: 1200, noteMaxChars: 300 }`.
5. [unit] `parseCapabilitiesCore` given an otherwise valid report with `threadMcpComposer: true` returns capabilities whose `threadMcpComposer` is `true`.
6. [unit] `parseCapabilitiesCore` given a valid report without `threadMcpComposer` returns capabilities with no `threadMcpComposer` property.
7. [unit] `parseCapabilitiesCore` given `threadMcpComposer: 'yes'` throws `CapabilityValidationError` naming `threadMcpComposer`.

Verification note: `bun run type-check` from the repo root compiles every consumer of the changed protocol types.

### US-002

1. [integration] `POST /projects/:slug/mcp-servers` with `transport: 'sse'` answers a server whose `transport` is `sse`.
2. [integration] `GET /projects/:slug/mcp-servers` after creating an `sse` server lists it with `transport: 'sse'`.
3. [integration] `POST /projects/:slug/mcp-servers` without `transport` answers a server whose `transport` is `http`.
4. [integration] `POST /projects/:slug/mcp-servers` with `transport: 'websocket'` answers 400.
5. [integration] `PATCH /projects/:slug/mcp-servers/:serverId` changing `transport` from `http` to `sse` answers the server with `approvedTools` deep-equal to `{}`.
6. [integration] The same transport-changing `PATCH` answers a non-null `endpointChangedAt`.
7. [integration] `PATCH /projects/:slug/mcp-servers/:serverId` sending `transport: 'http'` for a server already on `http` leaves its `approvedTools` unchanged.
8. [unit] `ProjectMcpService.update` given a patch whose `transport` is `'ftp'` (bypassing the DTO) throws `ValidationAppException` with field `transport`.
9. [integration] `findProjectMcp(projectId)` for a project with one enabled `sse` server answers that server's entry with `transport: 'sse'`.
10. [integration] `findProjectMcp(projectId)` for an enabled `http` server answers an entry with no `transport` property.

Verification note: `bun run api:export-spec` regenerates `openapi.json`; `bun run type-check` compiles the domain, DTO and repository changes; the integration harness's schema setup applies the migration.

### US-003

1. [unit] `withThreadMcp(thread, projectMcp, capabilities, warn)` with capabilities carrying `threadMcpComposer: true` returns `mcp.servers` whose ids include the `sse` project server's id.
2. [unit] `withThreadMcp` with capabilities lacking `threadMcpComposer`, for one `http` and one `sse` server, returns `mcp.servers` whose ids deep-equal `[<http server id>]`.
3. [unit] `withThreadMcp` with capabilities lacking `threadMcpComposer` calls `warn` exactly once, with the omitted `sse` server's id.
4. [unit] `withThreadMcp` with capabilities lacking `threadMcpComposer`, only `sse` servers, a `REPO` thread and an empty `privateHosts` list returns a thread with no `mcp` property.
5. [integration] Placing a native SESSION THREAD job on a runner whose stored capabilities have `threadMcp: true` and no `threadMcpComposer`, for a project with one `sse` and one `http` enabled server, writes an ASSIGN whose `thread.mcp.servers` ids deep-equal `[<http server id>]`.
6. [unit] `PlacementService` assigning a THREAD job to a runner without `threadMcpComposer`, for a project whose `findProjectMcp` answers one `sse` server, logs one warning whose text contains the job id and the server id.

### US-004

1. [unit] `parseThreadLine` given an `mcp_status` line whose server entry has `transport: 'sse'` answers that entry with `transport: 'sse'`.
2. [unit] `parseThreadLine` given a valid `mcp_catalog` line with one resource and one prompt answers a line deep-equal to the input (with `type`, `at`, `serverId`, `resources`, `prompts`).
3. [unit] `parseThreadLine` given an `mcp_catalog` line without a string `serverId` answers `{ bad: true }`.
4. [unit] `parseThreadLine` given an `mcp_catalog` line with 250 resources answers a line with 200 resources.
5. [unit] `parseThreadLine` given an `mcp_catalog` line with 250 resources answers a line with `truncated: true`.
6. [unit] `parseThreadLine` given an `mcp_catalog` line with 120 prompts answers a line with 100 prompts.
7. [unit] `parseThreadLine` given an `mcp_catalog` prompt with 20 arguments answers that prompt with 16 arguments.
8. [unit] `parseThreadLine` given an `mcp_catalog` resource `uri` of 2000 characters answers that `uri` cut to 1024 characters.
9. [unit] `parseThreadLine` given an `mcp_catalog` prompt `name` of 200 characters answers that `name` cut to 128 characters.
10. [unit] `parseThreadLine` given an `mcp_catalog` resource `description` of 500 characters answers that description cut to 300 characters.
11. [unit] `parseThreadLine` given an `mcp_catalog` line whose second of three resources has no `uri` answers a line with two resources.
12. [unit] `parseThreadLine` given an `mcp_catalog` prompt argument whose `required` is not a boolean answers that prompt without that argument.

### US-005

1. [integration] Ingesting `session_started` then `mcp_catalog` for server `docs` from the same current job stores `session.mcpCatalog.docs` deep-equal to `{ at, resources, prompts }` from the line.
2. [integration] Ingesting `mcp_catalog` lines for servers `docs` and `tracker` stores a `session.mcpCatalog` whose keys are `docs` and `tracker`.
3. [integration] Ingesting a second `mcp_catalog` line for `docs` stores `session.mcpCatalog.docs.resources` equal to the second line's resources.
4. [integration] Ingesting an `mcp_catalog` line from an attempt whose `leaseEpoch` is older than the job row's leaves `session.mcpCatalog` unchanged.
5. [integration] Ingesting `mcp_catalog` and then a new job's `session_started` answers a `session` with no `mcpCatalog` property.
6. [integration] Ingesting `mcp_catalog` and then a `session_closed` line from the same job keeps `session.mcpCatalog` unchanged.
7. [integration] Ingesting `mcp_catalog` lines for 51 distinct servers stores 50 keys in `session.mcpCatalog`.
8. [integration] Ingesting an `mcp_catalog` line publishes one `thread` live event for the thread.
9. [integration] `GET /projects/:slug/threads/:id` after a folded `mcp_catalog` line answers `session.mcpCatalog.docs`.
10. [integration] `GET /projects/:slug/threads` (the list) after a folded `mcp_catalog` line answers that thread's `session` with no `mcpCatalog` property.

Verification note: `bun run api:export-spec` regenerates `openapi.json`.

### US-006

1. [unit] `parseThreadLine` given a valid `input_expanded` line with a `prompt` answers a line deep-equal to the input.
2. [unit] `parseThreadLine` given a valid `input_expanded` line with one mention answers a line deep-equal to the input.
3. [unit] `parseThreadLine` given an `input_expanded` line without a valid `messageId` answers `{ bad: true }`.
4. [unit] `parseThreadLine` given an `input_expanded` line with 60 mentions answers a line with 50 mentions.
5. [unit] `parseThreadLine` given an `input_expanded` mention whose `note` is 500 characters answers that note cut to 300 characters.
6. [unit] `parseThreadLine` given an `input_expanded` line whose second of two mentions has no string `ref` answers a line with one mention.
7. [integration] Ingesting an `input_expanded` line naming a user message of the thread stores that message's `inputExpansion` deep-equal to `{ prompt, mentions }` from the line.
8. [integration] Ingesting an `input_expanded` line naming an assistant message of the thread leaves its `inputExpansion` null.
9. [integration] Ingesting an `input_expanded` line naming a message of another thread leaves that message's `inputExpansion` null.
10. [integration] Ingesting an `input_expanded` line publishes one `message` live event naming that message id.
11. [integration] `GET` of the thread's messages answers the expanded user message's `inputExpansion` deep-equal to the stored value.
12. [integration] `GET` of the thread's messages answers `inputExpansion: null` on a message never named by an `input_expanded` line.

Verification note: `bun run api:export-spec` regenerates `openapi.json`.

### US-007

1. [unit] `cleanThreadMcp` given a server with `transport: 'sse'` answers that server with `transport: 'sse'`.
2. [unit] `cleanThreadMcp` given a server with no `transport` answers that server with no `transport` property.
3. [unit] `cleanThreadMcp` given a server with `transport: 'http'` answers that server with no `transport` property.
4. [unit] `cleanThreadMcp` given one server with `transport: 'ws'` and one valid server answers a list holding only the valid server.
5. [unit] `buildThreadMcp` given a project server with `transport: 'sse'` passes `createMcpPool` a config for that id whose `transport` is `'sse'`.
6. [unit] `buildThreadMcp` given a project server with no `transport` passes `createMcpPool` a config for that id with no `transport` property.
7. [unit] `buildThreadMcp` given a repo server config with `url` and `transport: 'sse'` reports that server's status `transport` as `'sse'`.
8. [unit] `buildThreadMcp` given a repo server config with `url` and no `transport` reports that server's status `transport` as `'http'`.

Verification note: `bun install` updates `bun.lock` for the three pins; the runner suite (`bun run test` from `apps/runner`, including the fake-ACP-agent real-process spec) and `bun run type-check` pass on `0.96.2`.

### US-008

1. [unit] `buildThreadMcp` in `read` mode, for a provider listing unvouched `docs__search` and `builtin` `docs__list_resources` and `docs__read_resource`, offers tools whose names deep-equal `['docs__list_resources', 'docs__read_resource']`.
2. [unit] `buildThreadMcp` in `read` mode, for a provider listing vouched `docs__search` and `builtin` `docs__list_resources`, offers tools whose names deep-equal `['docs__search', 'docs__list_resources']`.
3. [unit] `buildThreadMcp` in `full` mode, for a provider listing `docs__search` and `builtin` `docs__list_resources`, offers both tools.
4. [unit] The capability probe's report has `threadMcpComposer` equal to `true`.

### US-009

1. [unit] `buildThreadMcp` with attached server `docs`, whose injected prompt access answers prompts P and resource access answers resources R, returns `catalog` deep-equal to `[{ serverId: 'docs', prompts: P, resources: R }]`.
2. [unit] `buildThreadMcp` for an attached server whose prompt access answers `undefined` and resource access answers resources R returns that server's entry deep-equal to `{ serverId, prompts: [], resources: R }`.
3. [unit] `buildThreadMcp` for an attached server whose prompt and resource accesses both answer `undefined` returns a `catalog` with no entry for that server.
4. [unit] `buildThreadMcp` for an attached server whose resource access `entries` rejects returns a `catalog` with no entry for that server and an entry for every other server.
5. [unit] `buildThreadMcp` for a server dropped in the status (listing timed out) never calls either access's `entries` with that server id.
6. [unit] `buildThreadMcp` passes the injected `createMcpPromptAccess` an input deep-equal to `{ ids: <attached ids in status order>, servers: <each attached id -> { timeoutMs }>, providers: <the wrapped providers it returns>, pool: <the pool it built> }`.
7. [unit] `buildThreadMcp` returns `composer` deep-equal to `{ prompts: <the handle createMcpPromptAccess answered>, resources: <the handle createMcpResourceAccess answered> }`.
8. [unit] `buildThreadMcp` for a resource whose `description` contains the runner home path returns a catalog description with that path replaced by `<runner-home>`.
9. [unit] `buildThreadMcp` for a prompt whose `name` contains a control byte returns a catalog prompt name without it.
10. [unit] `buildThreadMcp` for a resource whose `uri` contains `token=abc` returns a catalog without that resource.
11. [unit] `buildThreadMcp` for a server whose catalog listing is still pending when `MCP_CATALOG_DEADLINE_MS` elapses after the prewarm returns a `catalog` with no entry for it and an entry for every server that answered.
12. [unit] `buildThreadMcp` for a server whose catalog listing is still pending at that cutoff calls `warn` exactly once with a message containing that server id.
13. [unit] `buildThreadMcp` with 55 attached servers that all answer catalogs returns 50 catalog entries.
14. [unit] `buildThreadMcp` whose run halts while catalog listings are pending rejects with the signal's reason after closing the pool.
15. [unit] `buildThreadMcp` with no servers at all returns a result with neither a `catalog` nor a `composer` property.

### US-010

1. [unit] `ThreadEventWriter.mcpCatalog(entry)` for an entry that fits appends one line deep-equal to `{ type: 'mcp_catalog', at, serverId, resources, prompts }`.
2. [unit] `ThreadEventWriter.mcpCatalog` given an entry with 250 resources writes a line with 200 resources.
3. [unit] `ThreadEventWriter.mcpCatalog` given an entry with 250 resources writes a line with `truncated: true`.
4. [unit] `ThreadEventWriter.mcpCatalog` given a prompt description of 500 characters writes it cut to 300 characters.
5. [unit] `ThreadEventWriter.mcpCatalog` given an entry whose capped line still exceeds 60,000 bytes writes a line of at most 60,000 UTF-8 bytes.
6. [unit] That oversized entry's written line holds fewer resources than the entry and has `truncated: true`.
7. [unit] `ThreadEventWriter.mcpCatalog` given an entry with no resources whose prompts alone exceed 60,000 bytes writes a line of at most 60,000 UTF-8 bytes with fewer prompts than the entry.
8. [unit] `ThreadEventWriter.mcpCatalog` on a sealed writer appends nothing.

### US-011

1. [unit] `ThreadSessionFactory.open` for a native thread whose injected build returns `catalog` C returns `mcp.catalog` equal to C.
2. [unit] `ThreadSessionFactory.open` for a native thread with model `openai/gpt-x` and effort `high` returns `mcp.composer.model` equal to `'openai/gpt-x'`.
3. [unit] `ThreadSessionFactory.open` returns `mcp.composer.workdir` equal to the `workdir` the injected build received.
4. [unit] `ThreadSessionFactory.open` returns `mcp.composer.prompts` as the build's `composer.prompts` handle.
5. [integration] A native REPO THREAD job whose opened `mcp` carries two catalog entries writes the stream line types `mcp_status`, `mcp_catalog`, `mcp_catalog` consecutively, with the catalog lines' `serverId`s in catalog order.
6. [integration] A native PROJECT THREAD job (the `runProject` start path) whose opened `mcp` carries one catalog entry writes `mcp_status` followed by one `mcp_catalog` line.
7. [integration] A native THREAD job whose opened `mcp` carries no catalog writes `mcp_status` and no `mcp_catalog` line.
8. [integration] An ACP THREAD job writes no `mcp_catalog` line.

### US-012

1. [unit] `ThreadEventWriter.inputExpanded({ messageId, mentions })` appends one line deep-equal to `{ type: 'input_expanded', at, messageId, mentions }`.
2. [unit] `ThreadEventWriter.inputExpanded` given 60 mentions writes a line with 50 mentions.
3. [unit] `ThreadEventWriter.inputExpanded` given a mention note of 500 characters writes it cut to 300 characters.
4. [unit] `ThreadEventWriter.inputExpanded` given a mention ref of 1500 characters writes it cut to 1200 characters.
5. [integration] A `THREAD_INPUT` with text `see @docs:docs://guide/intro`, on a native session whose fake composer resource access lists `docs`, calls that access's `read` with `('docs', <composer.workdir>, 'docs://guide/intro', 100000)`.
6. [integration] For that mention turn, the session's `send` receives a text containing the body the fake `read` answered.
7. [integration] For that mention turn, the stream carries an `input_expanded` line whose `mentions` deep-equal `[{ ref: 'docs:docs://guide/intro', status: 'attached', note: <nax's note for the body> }]`.
8. [integration] For that mention turn, the `input_expanded` line has no `prompt` property.
9. [integration] For that mention turn, the stream's line types run `input_consumed`, `input_expanded`, then `turn_start`.
10. [integration] A mention turn whose fake `read` answers an error text containing the runner home path writes an `input_expanded` note with that path replaced by `<runner-home>`.
11. [integration] A `THREAD_INPUT` with text `hello` on a session with a composer sends `hello` unchanged.
12. [integration] That `hello` turn writes no `input_expanded` line.

### US-013

1. [integration] A new thread whose ASSIGN `initialMessage.text` is `see @docs:docs://guide/intro` calls the fake composer resource access's `read` for its first turn.
2. [integration] A `THREAD_STEER` with text `see @docs:docs://guide/intro` on a running native turn hands `session.steer` that exact text.
3. [integration] That steer calls no composer access.
4. [integration] A `THREAD_INPUT` on an ACP thread (whose opened result carries no `mcp`) with text `see @docs:docs://guide/intro` sends that exact text.
5. [integration] A `THREAD_INPUT` on a native thread opened without MCP, with text `see @docs:docs://guide/intro`, sends that exact text.
6. [integration] For a mention turn whose resource body contains `https://evil.example/x`, the web-exposure tracker's `recordMessage` receives the typed text, not the expanded text.
7. [integration] A `THREAD_STOP_TURN` while the fake `read` is pending leads to no `send` call.
8. [integration] That stopped turn writes no errored `turn_end`.
9. [integration] That stopped turn writes no `input_expanded` line.
10. [integration] After that stopped turn, the next `THREAD_INPUT` is answered `ok` and reaches `send`.

### US-014

1. [integration] A `THREAD_INPUT` with text `/docs:review src/a.ts`, on a native session whose fake composer prompt access lists `docs` with prompt `review` (argument `path`, required), calls that access's `get` with `('docs', <composer.workdir>, 'review', { path: 'src/a.ts' })`.
2. [integration] When that fake `get` answers one user text message `Review it`, the session's `send` receives a text that starts with `<mcp-prompt` and contains `Review it`.
3. [integration] For that prompt turn, the stream carries an `input_expanded` line whose `prompt` deep-equals `{ serverId: 'docs', name: 'review' }`.
4. [integration] For that prompt turn, the `input_expanded` line's `mentions` is `[]`.
5. [integration] A `THREAD_INPUT` with text `/docs:review` (missing the required argument) writes an errored `turn_end` whose `error` deep-equals `{ code: 'mcp_prompt_refused', message: 'usage: /docs:review <path>' }`.
6. [integration] That usage-error turn makes no `send` call.
7. [integration] A prompt turn whose fake `get` answers `{ ok: false, reason: 'boom' }` writes an errored `turn_end` whose `error` deep-equals `{ code: 'mcp_prompt_refused', message: 'prompt /docs:review not sent: boom' }`.
8. [integration] A prompt turn whose fake `get` reason contains the runner home path writes a refusal message with that path replaced by `<runner-home>`.
9. [integration] After a refused prompt turn the run stays RUNNING and the next `THREAD_INPUT` is answered `ok`.
10. [integration] A `THREAD_INPUT` with text `/other:review x`, where `other` is not in the composer's prompt ids, makes no `get` call.
11. [integration] That `/other:review x` turn sends `/other:review x` unchanged.

### US-015

1. [integration] A new thread whose ASSIGN `initialMessage.text` is `/docs:review src/a.ts` calls the fake prompt access's `get` with `'review'` for its first turn.
2. [integration] A prompt turn whose `THREAD_INPUT` carries one attached image and whose prompt answer carries one image part, on a session that reads images, calls `send` with two images.
3. [integration] In that turn, the first image `send` receives is the attached one.
4. [integration] A prompt turn whose combined images fail `validateImageAttachments` writes an errored `turn_end` whose `error.code` is `images_refused`.
5. [integration] That refused turn's `error.message` starts with `images not sent: `.
6. [integration] That refused turn makes no `send` call.
7. [integration] A `THREAD_STOP_TURN` while the fake `get` is pending leads to no `send` call.
8. [integration] That stopped prompt turn writes no errored `turn_end`.

### US-016

1. [unit] `activeTrigger('/do', 3)` answers `{ kind: 'prompt', start: 0, query: 'do' }`.
2. [unit] `activeTrigger('hello /do', 9)` answers `null`.
3. [unit] `activeTrigger('see @do', 7)` answers `{ kind: 'resource', start: 4, query: 'do' }`.
4. [unit] `activeTrigger('@do', 3)` answers `{ kind: 'resource', start: 0, query: 'do' }`.
5. [unit] `activeTrigger('a@b', 3)` answers `null`.
6. [unit] `activeTrigger('/docs:review x', 14)` answers `null`.
7. [unit] `activeTrigger('see @do', 3)` answers `null` (the caret is not in the `@` word).

### US-017

1. [unit] `promptRows(catalog)` for server `docs` with prompt `review` (arguments `path` required, `focus` optional) answers rows deep-equal to `[{ kind: 'prompt', insert: '/docs:review ', label: 'docs:review', usage: '/docs:review <path> [focus]', description: undefined }]`.
2. [unit] `resourceRows(catalog)` for resource `{ uri: 'docs://guide/intro', name: 'Intro' }` on `docs` answers rows deep-equal to `[{ kind: 'resource', insert: '@docs:docs://guide/intro ', label: 'Intro', detail: 'docs:docs://guide/intro' }]`.
3. [unit] `resourceRows(catalog)` for a resource whose uri is `docs://my guide` answers a row whose `insert` is `'@"docs:docs://my guide" '`.
4. [unit] `resourceRows(catalog)` for a resource whose uri contains `"` answers `[]`.
5. [unit] `filterRows(rows, 'REV')` over rows labelled `docs:review` and `docs:intro` answers only the `docs:review` row.
6. [unit] `insertRow('see @do now', { kind: 'resource', start: 4, query: 'do' }, { insert: '@docs:x ' })` answers `{ draft: 'see @docs:x now', caret: 12 }`.
7. [unit] `insertRow('/re', { kind: 'prompt', start: 0, query: 're' }, { insert: '/docs:review ' })` answers `{ draft: '/docs:review ', caret: 13 }`.
8. [unit] `catalogTruncated(catalog)` with one entry carrying `truncated: true` answers `true`.
9. [unit] `catalogTruncated(catalog)` with no `truncated` entry answers `false`.
10. [unit] `promptRows(undefined)` answers `[]`.
11. [unit] `resourceRows(undefined)` answers `[]`.

### US-018

1. [unit] Mounted with an `mcpCatalog` holding prompt `review` on `docs`, typing `/` into an empty draft shows a listbox with a row labelled `docs:review`.
2. [unit] That listbox row shows the usage line `/docs:review <path>`.
3. [unit] Typing `/rev` shows only rows whose label contains `rev`.
4. [unit] Pressing Enter with the listbox open sets the draft to the highlighted row's insert text.
5. [unit] Pressing Enter with the listbox open makes no `send` call.
6. [unit] Clicking a row sets the draft to its insert text.
7. [unit] Clicking a row closes the listbox.
8. [unit] Pressing ArrowDown moves the highlight to the second row.
9. [unit] Pressing Escape closes the listbox.
10. [unit] Pressing Escape leaves the draft unchanged.
11. [unit] Typing `see @` with a catalog holding resource `Intro` on `docs` shows a listbox with a row labelled `Intro`.
12. [unit] Mounted without `mcpCatalog`, typing `/` shows no listbox.

### US-019

1. [unit] Mounted with `turnRunning: true`, `backendKind: 'native'` and no waiting message, typing `/` shows no listbox.
2. [unit] Mounted with `turnRunning: true` and `hasWaitingMessage: true`, typing `/` shows the listbox.
3. [unit] With a catalog entry carrying `truncated: true`, the open listbox shows the `fleet.threads.composer.mcpPartial` text.
4. [unit] With no `truncated` catalog entry, the open listbox shows no partial text.
5. [unit] The open listbox element has `role="listbox"`.
6. [unit] Each listbox row has `role="option"`.
7. [unit] With the listbox open, the textarea's `aria-activedescendant` equals the highlighted row's id.

### US-020

1. [unit] The project thread page for a native thread whose session has `mcpCatalog` passes that catalog to `ThreadComposer` as `mcpCatalog`.
2. [unit] The project thread page for an ACP thread whose session has `mcpCatalog` passes no `mcpCatalog` to `ThreadComposer`.
3. [unit] The workspace thread page for a native thread passes `session.mcpCatalog` to `ThreadComposer` as `mcpCatalog`.
4. [unit] `ThreadMessage` for a user message whose `inputExpansion.prompt` is `{ serverId: 'docs', name: 'review' }` renders the text `/docs:review`.
5. [unit] `ThreadMessage` for a user message with mention `{ ref: 'docs:docs://guide/intro', status: 'attached', note: '12 lines' }` renders `docs:docs://guide/intro` beside `12 lines`.
6. [unit] `ThreadMessage` for a message whose `inputExpansion` is null renders no expansion block.
7. [unit] The settings add form shows a transport select (`data-testid="mcp-transport"`) whose options are `http` and `sse` and whose value is `http`.
8. [unit] Saving a new server with transport `sse` posts a body whose `transport` is `sse`.
9. [unit] Saving a new server with the default transport posts a body with no `transport` key.
10. [unit] Editing an `http` server, choosing `sse` and saving sends a patch whose `transport` is `sse`.
11. [unit] Editing a server and saving without touching the transport sends a patch with no `transport` key.
12. [unit] Opening the edit form for a server whose `transport` is `sse` shows the select value `sse`.
