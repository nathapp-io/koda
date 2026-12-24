# mock-workspace-threads Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An agent in a WORKSPACE thread can publish and revise mocks; the thread's owner views them, comments, sends comments to the agent (also with live edit), renames, archives and deletes them. A workspace mock is private to its thread and appears on no project surface.

**Architecture:** A workspace thread is stored under its creator's home project, so a workspace mock keeps a `projectId` like any other; what changes is who may reach it and through which door. One `MockScope` value (`project` or `workspace`) replaces the bare project id at the service boundary: the read rule, the owner rule, the permission keys, the audit key and the message send path all branch on it in one place. Workspace routes live under `threads/:id/mocks`, guarded by "owns the thread" plus new global `mock.workspace.*` keys, following the thread image routes. The executor gains a third tool scope, `thread`, so the six mock tools run in the thread's home project without a project argument. The web's mock composables take an API base instead of a project slug, and the viewer becomes one shared component mounted by a project page and a workspace page.

**Tech Stack:** NestJS 12 / Prisma / Vitest (api), Nuxt 4 / Vue 3 / Jest / Playwright (web). The runner and the protocol package are not changed.

**Spec:** `docs/superpowers/specs/2026-12-23-mock-artifacts-design.md`: the planning amendment "WORKSPACE threads move to their own later feature (6)", section 5.2 (tool scope), 5.7 ("Workspace mocks are listed on the workspace thread only"), 5.8 (`mock.workspace.*`). This is feature 6 of 6. Code map: the workspace repository's `mock-workspace-threads-code-map-2026-12-24.md` (not in this repository; its facts are restated in the tasks that need them).

**Branch:** `feat/mock-workspace-threads`, cut from `main` after `mock-live-edit` is merged.

## Global Constraints

- **Privacy is the binding rule.** A mock made in a WORKSPACE thread is reachable only by the thread's creator (and the thread's own agent through its tools). It never appears on, and is never readable through, any project surface: the project Mocks page and its list route, the ticket card, the project thread routes, the project mock routes (view, content, comments, manage, approval, targets), the project audit log, or another member's anything. Every project route answers a workspace mock exactly as it answers a mock that does not exist.
- A workspace mock belongs to its thread; the thread's creator is its owner. No other person can view or comment, whatever keys they hold. An admin key does not open another user's workspace mock.
- The six mock tools behave the same in a WORKSPACE thread as in a REPO or PROJECT thread: same inputs (no `project` argument), same limits, same validation, same replay rule, same redaction of mock HTML from stream lines and stored tool calls. A WORKSPACE thread is offered exactly 32 tools after this change, which is the protocol's limit.
- The mock tools are never offered through the MCP catalog, which has no thread.
- Not built for workspace mocks, because a workspace thread has no checkout: approval, target repositories, publishing to a repository, the flow checks. Their routes do not exist under `threads/`, and the viewer does not show their controls.
- Everything already built for project mocks behaves exactly as before: every existing API and web test passes unchanged except where a fixture gains a field.
- The frame, its sandbox, the content policy and the frame protocol files are not changed.
- Mock HTML never travels in a DTO list, an audit entry, a live event, a stream line or an approval request.
- This repository is public: no local paths, private links, deployment hostnames or real people's names in code, tests, fixtures or docs.
- API strings in `apps/api/src/i18n/{en,zh}`; web strings in `apps/web/i18n/locales/{en,zh}.json`. No emojis. No `console.log`. Never bare `bun test`. After a controller or DTO change run `bun run generate` and commit `openapi.json`.

## Decisions this plan makes beyond the spec

1. **A workspace mock keeps the home project's id in `Mock.projectId`.** The design said it would be null; threads are not stored that way, and a null would break the indexes and every query. Privacy comes from the scope rule and from filters on thread kind, not from a null.
2. **Four new keys, global scope, not approvable:** `mock.workspace.read`, `mock.workspace.create`, `mock.workspace.comment`, `mock.workspace.manage`. No `mock.workspace.approve`. The seeded global `member` role gains all four (it already holds the `thread.workspace.*.own` keys); `owner` and `admin` have `*`. Holding a key is necessary and never sufficient: every workspace route also requires owning the thread.
3. **Sending comments in a workspace thread uses the workspace message route's key and gate** (`thread.workspace.message.send`, global scope), exactly as the workspace thread's own send does.
4. **Audit entries for a workspace mock carry no project id** and use the workspace key, so they show in no project's log.
5. **Tool scope `thread`:** a third value beside `project` and `workspace`. A `thread` tool is offered to every thread kind, never takes a `project` argument, runs in the calling thread's home project, and is refused outside a thread. The six mock tools use it. Each tool picks its permission key from the thread's kind (`mock.create` or `mock.workspace.create`, and so on).
6. **Workspace routes:** `GET threads/:id/mocks`, `GET threads/:id/mocks/:mockId`, `GET threads/:id/mocks/:mockId/versions/:version/content`, the comment routes under `threads/:id/mocks/:mockId/comments` (list, create, edit, resolve, delete, send), and `PATCH`, `POST archive`, `POST restore`, `DELETE` under `threads/:id/mocks/:mockId`. The mock must belong to that thread, or the answer is 404.
7. **Web routes:** the workspace viewer is `/threads/:id/mocks/:mockId`. The workspace thread page shows mock cards in the transcript and a "Mocks" list.
8. **One viewer component.** The project viewer page's body moves into `MockViewer.vue`, which takes a `MockApi` object (how to build each API path, the event stream URL, the link back to the thread, and which features exist). The project page and the workspace page are thin wrappers.

## Review Focus

1. **Leak through a project door.** For a workspace mock, every project route that names a mock id or lists mocks: view, content, comments (each verb), send, manage (each verb), approval, targets, the project list with every filter, the thread list of the project, the ticket card query, the runner fetch route. Each must behave as for a missing mock. Tests in Task 1 and Task 3.
2. **Leak to another person.** A second user, also an admin, with every key, calling every workspace route with the first user's thread id and mock id. 404 on each, nothing written. Tests in Task 3.
3. **Cross-thread ids.** The owner's own thread A id with a mock id of their thread B; a workspace thread id with a project mock id; a project route with a workspace thread's id. Tests in Task 3.
4. **The tool scope change.** Every existing tool's behaviour in every thread kind and through MCP is unchanged; the mock tools work in WORKSPACE without a `project` argument and refuse one; MCP offers no mock tool; the 32-tool counts. Tests in Task 2.
5. **Regression in the project viewer.** The project viewer behaves exactly as before the extraction: the full existing page spec passes against the wrapper without edits to its assertions. Tests in Task 4.

---

### Task 1: Scope, keys, and the privacy filters

**Files:**
- Create: `apps/api/src/fleet/mocks/mock-scope.ts` and its spec, `apps/api/prisma/migrations/20270213090000_mock_workspace_keys/migration.sql`
- Modify: `apps/api/src/permissions/catalog.ts`, `system-roles.ts`, `apps/api/src/fleet/mocks/mock-read.service.ts`, `mock-owner.ts`, `mocks.service.ts`, `mock-manage.service.ts`, `mock-comments.service.ts`, `mock-comment-send.service.ts`, `prisma-mock.repository.ts` (the project list and the thread list), the runner fetch service if it needs the scope, their specs
- Test: unit specs; `apps/api/test/integration/fleet/mock-workspace-privacy.integration.spec.ts`; a migration spec under `test/integration/fleet/`

**Interfaces (produces):**
- `export type MockScope = { kind: 'project'; projectId: string } | { kind: 'workspace'; userId: string }`
- `mockKey(scope, action: 'read' | 'create' | 'comment' | 'manage'): string` (`mock.read` or `mock.workspace.read`, and so on) and `auditProjectId(scope, mock): string | null` (null for workspace).
- `MockReadService.requireVisible(scope: MockScope, mockId: string)`: loads the mock, then the thread through `threads.get` with the matching `ThreadScope` (`{ kind: 'project', projectId }` or `{ kind: 'workspace', userId }`); a miss on either is 404 `mocks.notFound`. For the project scope the mock's `projectId` must equal the scope's; for the workspace scope the thread must be a WORKSPACE thread created by that user.
- Every service method that took `projectId` to find or guard a mock takes the scope instead, or is given a mock that `requireVisible` already returned. The owner rule (`mock-owner.ts`) is true for the workspace scope (the scope is the owner by construction).
- The project list (`listByProject`) and the project's thread mock list exclude mocks whose thread is a WORKSPACE thread, in the query.
- Keys per Decision 2; `PENDING_SURFACE_KEYS` holds the four until Task 3 declares them; the migration grants them to the seeded `member` role with the guards earlier mock migrations use.

- [ ] **Step 1: Failing tests:** `mockKey` and `auditProjectId`; `requireVisible` for each scope against a project mock and a workspace mock (four combinations, two of them 404); the list queries exclude workspace mocks; the keys' catalog facts (global scope, not approvable, not ownable) and the role grant.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. Existing callers pass `{ kind: 'project', projectId }`; behaviour for project mocks is unchanged.
- [ ] **Step 4: Integration (Review Focus 1):** seed a workspace thread with a mock row directly (no tool exists yet); call every existing project mock route, the project list with each filter, the project's thread list and the runner fetch route for it: each answers as for a missing mock and writes nothing.
- [ ] **Step 5:** Run the unit suite, the new and existing mock integration specs, the permission contract specs. Expected: PASS, with no existing assertion changed.
- [ ] **Step 6:** Commit `feat(api): scope mocks by project or by workspace thread, and keep workspace mocks off project surfaces`

### Task 2: The `thread` tool scope and the mock tools in WORKSPACE threads

**Files:**
- Modify: `apps/api/src/fleet/assistant/assistant-tool.types.ts`, `assistant-tool.executor.ts`, `koda-tool-descriptors.ts`, `koda-mock-tool-descriptors.ts`, `apps/api/src/mcp/mcp-tool-catalog.ts`, `apps/api/src/fleet/assistant/tools/mock-tools.ts`, `mock-comment-tools.ts`, `apps/api/src/fleet/threads/thread-instructions.ts` (the mock block for a WORKSPACE thread), their specs, `apps/api/src/fleet/jobs/placement.service.project-code.spec.ts` if its count changes
- Test: unit specs; `apps/api/test/integration/fleet/mock-workspace-tools.integration.spec.ts`

**Interfaces:**
- `AssistantTool.scope?: 'project' | 'workspace' | 'thread'`. Executor rule for `thread`: outside a thread (MCP) refuse with the existing "not available" refusal; a `project` key in the input is `invalid_input`; otherwise run in the origin's home project for every thread kind. `ToolContext` gains `threadKind: 'REPO' | 'PROJECT' | 'WORKSPACE' | null`.
- `kodaToolDescriptorsFor('WORKSPACE')` appends the six mock descriptors WITHOUT the project argument (32 tools); REPO and PROJECT are unchanged (32). The MCP catalog filters the mock descriptors out by name set, with a test that names all six.
- The mock tools take their permission key from `ctx.threadKind` through `mockKey`, build the `MockScope` for the services (`workspace` with the context actor's id in a WORKSPACE thread), and pass the audit project id per Decision 4.
- The WORKSPACE thread instructions gain the mock block without the sentences about repository styles, the committed path and the `UI impact` line (a workspace thread has no repository): keep the tool sentences, the self-contained-file sentence, `data-mock-id`, the `mock-data` block, and the comment sentence.

- [ ] **Step 1: Failing tests** (Review Focus 4): the executor's `thread` rule in each origin; the descriptor counts and order for each kind (update the pinned numbers and the "no mock in WORKSPACE" assertion to "six mock tools, no project argument"); the MCP catalog has none; each mock tool with a WORKSPACE context uses the workspace key and scope; a `project` argument is refused.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4: Integration:** through the runner tool route for a WORKSPACE thread job: publish, edit, list, get, list comments and reply all work; the mock row has the home project's id and the thread's id; the audit entry has no project id; a caller without `mock.workspace.create` is refused.
- [ ] **Step 5:** Unit suite, the assistant, MCP and mock integration specs. Expected: PASS.
- [ ] **Step 6:** Commit `feat(api): offer the mock tools in workspace threads through a thread tool scope`

### Task 3: Workspace routes

**Files:**
- Create: `apps/api/src/fleet/mocks/workspace-mocks.controller.ts`, `workspace-mock-comments.controller.ts`, `workspace-mock-manage.controller.ts`, specs
- Modify: `mocks.module.ts`, `mock-comment-send.service.ts` and `apps/api/src/fleet/threads/send-thread-message.ts` (a workspace variant of the send), `catalog.ts` (the four keys leave `PENDING_SURFACE_KEYS`), `openapi.json`
- Test: `apps/api/test/integration/fleet/mock-workspace-routes.integration.spec.ts`

**Interfaces:**
- Routes per Decision 6, each with `RequiresGuard` and its `mock.workspace.*` key, no `ProjectMembershipGuard`, refusing non-user principals where the workspace thread routes do, and each starting with "the caller owns thread `:id`" (`WorkspaceThreadsService.requireOwnedThread`) and "the mock belongs to thread `:id`". The content route sets the same headers as the project content route.
- The send route takes the same optional `{ mine: true }` body and answers the same result shape; it delivers through the workspace message path (key `thread.workspace.message.send`, global approval scope) and marks comments exactly as the project send does.
- DTOs are the existing ones. `threadTurnOpen` is computed for the single-mock read.

- [ ] **Step 1: Failing tests:** each route's happy path for the owner; Review Focus 2 (a second user with every key and an admin: 404 on each route, nothing written) and Review Focus 3 (each cross-id case); the send in a workspace thread creates one message in that thread and marks the comments; `mine` behaves as in a project.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. Controllers stay thin: scope, ownership, then the same services the project controllers call.
- [ ] **Step 4:** `bun run generate`; unit suite, the new and existing mock integration specs, the permission contract specs. Expected: PASS.
- [ ] **Step 5:** Commit `feat(api): view, comment on and manage a workspace thread's mocks`

### Task 4: Web: one viewer, two doors

**Files:**
- Create: `apps/web/lib/mock-api.ts` and its spec, `apps/web/components/fleet/mocks/MockViewer.vue`, `apps/web/pages/threads/[id]/mocks/[mockId].vue` (moving `pages/threads/[id].vue` to `pages/threads/[id]/index.vue` if the router needs it)
- Modify: `apps/web/pages/[project]/mocks/[id].vue` (becomes a wrapper), `apps/web/composables/useMock.ts`, `useMockComments.ts`, `useMockReview.ts`, `useMockRights.ts`, `useMockManage.ts`, `useMockApproval.ts`, `useMockLiveEdit.ts`, `apps/web/layouts/default.vue` (breadcrumb for the workspace viewer), i18n
- Test: `tests/lib/mock-api.spec.ts`, a new `tests/pages/workspace-mock-viewer-page.spec.ts`; the existing `tests/pages/mock-viewer-page.spec.ts` and every mock composable spec must pass with no assertion changed

**Interfaces:**
- `MockApi`: `{ kind: 'project' | 'workspace'; mock(id): string; content(id, version): string; comments(id): string; comment(id, commentId): string; send(id): string; manage(id): string; archive(id): string; restore(id): string; approval(id): string | null; targets(id): string | null; events: string; threadLink: string; listLink: string | null; features: { approval: boolean; targets: boolean; publishHint: boolean } }`, built by `projectMockApi(slug, threadId)` and `workspaceMockApi(threadId)`. Every path the composables use today comes from it; no composable builds a mock path itself.
- Rights for the workspace door: the viewer may comment, send and manage when they hold the matching `mock.workspace.*` key (from the user's global permissions, read the way the workspace thread page reads them) and the thread is theirs (it is, or the mock read 404s).
- `MockViewer` hides the approval bar, the targets item and the publish hint when `features` says so. Everything else (frame, version switch, width, comments, pins, send, live edit, follow, scroll keeping, rename, archive, restore, delete) is shared.

- [ ] **Step 1: Failing tests:** `mock-api` paths for both doors; the workspace page: loads through `threads/:id/mocks/:mockId`, comments and sends through the workspace paths, subscribes to the workspace event URL, shows no approval, targets or publish controls, the back link goes to `/threads/:id`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement the extraction first with only the project door and run the existing page spec unchanged (Review Focus 5); then add the workspace door.
- [ ] **Step 4:** Web unit suite, type-check, lint. Expected: PASS.
- [ ] **Step 5:** Commit `feat(web): view a workspace thread's mock in the shared mock viewer`

### Task 5: Web: mocks on the workspace thread page

**Files:**
- Modify: `apps/web/pages/threads/[id]/index.vue` (or `[id].vue`), `apps/web/composables/useThreadMocks.ts` (take a `MockApi` or a list path and an event URL), `apps/web/components/fleet/threads/ThreadMockCard.vue`, `ThreadMocksList.vue`, `ThreadMessage.vue` (the card's link), i18n
- Test: specs for each; the existing project thread page specs unchanged

**Interfaces:**
- The workspace thread page reads `threads/:id/mocks`, passes the mocks to the timeline so a mock tool call renders its card, and shows a "Mocks" list (a collapsible block in the page's side area or under the header, following the page's existing layout; it has no spec panel to host a tab).
- Card and list links go to `/threads/:id/mocks/:mockId?v=<n>` in a workspace thread and stay `/<slug>/mocks/<id>?v=<n>` in a project thread. No "Approved" chip can show for a workspace mock (it has none).
- A refused read (no `mock.workspace.read`) leaves the list empty and silent, as the project page does.

- [ ] **Step 1: Failing tests:** the page requests the workspace list and re-reads on the thread's live events; a card links to the workspace viewer; the list renders and links; a 403 is silent; the project thread page's links are unchanged.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. Strings reuse `fleet.mocks.*`.
- [ ] **Step 4:** Web unit suite, type-check, lint. Expected: PASS.
- [ ] **Step 5:** Commit `feat(web): show a workspace thread's mocks on its page`

### Task 6: Journey, documents, gates

**Files:**
- Create: `apps/web/tests/e2e/workspace-thread-mock.spec.ts`, `.changeset/mock-workspace-threads.md`
- Modify: `docs/superpowers/specs/2026-12-23-mock-artifacts-design.md`

- [ ] **Step 1:** A separate, short journey (do not lengthen `thread-mock.spec.ts`): in a workspace thread, publish a mock through the runner tool route; the card appears; open the viewer; comment on an element; "Send to agent" produces one message in the workspace thread; rename and archive from the menu; then, signed in as a second user, the viewer URL and the API paths answer as not found; and as the first user the home project's Mocks page does not list the mock. Run it locally the way earlier features did (a throwaway database with `migrate deploy`, a temporary Playwright config, both removed afterwards).
- [ ] **Step 2:** Design document: a "Build amendments (mock-workspace-threads)" block with Decisions 1 to 8 in one line each, the privacy rule, and what the design's workspace lines said that was not built (a null project; approval).
- [ ] **Step 3:** Changeset: minor for api and web; the migration named.
- [ ] **Step 4: Gates,** each with its command and counts: `bun run lint`, `bun run type-check`, `bunx turbo test --concurrency=1` at the root; the mock, assistant and MCP integration specs through `bun run test:scoped`; the browser specs for the frame (71, unchanged); both journeys.
- [ ] **Step 5:** Commit `test(web): cover mocks in a workspace thread end to end`, `docs: record how workspace mocks were built` and `chore: changeset for mocks in workspace threads`
