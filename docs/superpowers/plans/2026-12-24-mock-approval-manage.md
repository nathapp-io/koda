# mock-approval-manage Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A person or agent with the right approves one version of a mock, or withdraws that; mocks can be renamed, archived, restored and deleted; a project page and a ticket card list them.

**Architecture:** Four columns on `Mock` hold the approved version and who approved it. Approve and withdraw are approval-gated routes (`mock.approve`, like the thread routes), so who may approve without a second person is policy, not code. Rename, archive, restore and delete are plain routes under `mock.manage`. Both keys are ownable: the owner of a mock is the creator of its thread. A new project list route feeds the project page and the ticket card. No agent tool is added: the protocol's 32-tool limit is reached.

**Tech Stack:** NestJS 12 on Fastify, Prisma on PostgreSQL 16, Vitest (api); Nuxt 4, Vue 3, Jest, Playwright (web). The runner and the CLI are not changed.

**Spec:** `docs/superpowers/specs/2026-12-23-mock-artifacts-design.md`, sections 5.6, 5.7 and the `mock.approve` and `mock.manage` rows of 5.8. This is feature 4 of 6. Not in this plan: writing an approved mock into a repository, the start notice, the PRD check (feature 5); live edit (feature 3); workspace threads (feature 6).

**Branch:** `feat/mock-approval-manage`, cut from `main` after `mock-comments` is merged.

## Global Constraints

- A mock has at most one approved version. Approving another version replaces it. The mark can be withdrawn.
- Open comments do not block approval. The viewer shows their count on the confirm.
- Approval is a permission, never a principal type: no code path asks whether the caller is a user or an agent to decide if it may approve. Every approve and withdraw records actor type and id on the row and writes an audit entry.
- The approved version is never pruned by the 50-version rule, and a version with an open comment still is not either.
- An archived mock is read-only: no new version, no comment, no approve, no withdraw, no rename. It can be restored or deleted.
- Delete removes the rows and the stored bytes of every version and cannot be undone. The web asks for confirmation.
- The owner of a mock, for the `.own` form of a key, is the creator of the mock's thread (`ChatThreadRecord.createdById` with `createdByType`): both the id and the type must match the caller.
- Mock HTML never travels in an approval request, an audit entry, a live event or a list answer. A list answer carries titles, numbers and ids only.
- The frame, its sandbox, the content policy and the three frame protocol files are not changed by this feature.
- Titles are untrusted text: shown through interpolation only, never `v-html`. A title is 1..120 characters after the same cleaning a comment body gets (`cleanCommentBody`'s invisible-character filter), single line.
- This repository is public: no local paths, private links, deployment hostnames or real people's names in code, tests, fixtures or docs.
- API strings in `apps/api/src/i18n/{en,zh}`; web strings in `apps/web/i18n/locales/{en,zh}.json`. No emojis. No `console.log`. Never bare `bun test`. Never edit generated files.
- After any controller or DTO change run `bun run generate` at the repository root and commit `openapi.json`.

## Decisions this plan makes beyond the spec

1. **`mock.approve` is approvable and ownable; `mock.manage` is ownable and not approvable.** Approve and withdraw go through `ApprovalRouteGate`, so an admin's policy can require a second approver for an agent's or anyone's approval (as built: the policy holds an agent's approval only; a signed-in person's own call satisfies every mode, because these routes do not set `askEvenForHumans`). Rename, archive and restore are reversible, and delete is confirmed in the web; gating four more routes was judged not worth it. Cost if wrong: four route commands to add later.
2. **Seeded roles:** every seeded role that holds `thread.publish.own` (directly or through `thread.*.own`) gains `mock.approve.own` and `mock.manage.own`. Roles holding `*` already have both. The seeded Agent role gains nothing; an admin binds a role to an agent as elsewhere.
3. **No agent tool and no CLI command.** REPO and PROJECT threads already offer 32 tools. An agent that holds the key approves over the HTTP route with its API key. `koda_list_mocks` gains the approved version in its existing line.
4. **Approval survives archive.** Archiving the approved mock keeps the mark; it cannot be changed until the mock is restored.
5. **Deleting an approved mock is allowed in this feature.** The refusal for "approved mock of a published, unmerged feature" needs feature 5's record and arrives with it.
6. **Rename changes the title only.** The slug stays, because the content route's file name and (later) the committed path use it.
7. **Delete order:** rows first in one audited transaction under the mock's row lock, then the bytes after the commit, best-effort, with each failed key logged. A crash in between leaves bytes without rows, never rows without bytes.
8. **Restore counts against the 200 active mocks per thread** and is refused with `mocks.tooMany` at the limit.
9. **Project list is paged at 50**, newest change first, and never returns versions.
10. **`mock.manage` also deletes another author's comment** (design 5.8). The row is soft-deleted exactly as the author's own delete does.

## Review Focus

1. **Approve races with a publish that prunes, or with expiry:** the approved version must never lose its bytes; approving an expired or missing version is refused and marks nothing. Tests in Task 2 and Task 3.
2. **A held approval that runs later:** the mock was archived, deleted or the version expired in between. The command refuses cleanly, marks nothing, and the web shows the refusal. Tests in Task 4.
3. **An own-row holder on someone else's thread:** `mock.approve.own` or `mock.manage.own` on a mock whose thread another principal created is 403, on the direct call and on the replay of a held one. Tests in Task 3, 4 and 5.
4. **Delete while a publish, a comment or a send is in flight,** and delete of a mock with expired versions: no row left pointing at a deleted mock, no error from an already-missing object. Tests in Task 5.
5. **Hostile or odd titles on rename:** empty, 121 characters, only invisible characters, a newline, `<img onerror>`, direction controls. Refused or cleaned in the API; shown as text in the web. Tests in Task 5 and Task 8.

---

### Task 1: Columns, keys, roles

**Files:**
- Modify: `apps/api/prisma/schema.prisma` (`Mock`), `apps/api/src/permissions/catalog.ts`, `apps/api/src/permissions/system-roles.ts`
- Create: `apps/api/prisma/migrations/20270205090000_mock_approval/migration.sql`
- Test: the permission contract and role-matrix specs; `apps/api/test/integration/permissions/mock-approval-migration.integration.spec.ts` (shape of `mock-comments-migration.integration.spec.ts`)

**Interfaces:**
- Produces: `Mock.approvedVersion Int?`, `approvedAt DateTime?`, `approvedByType String?` (USER | AGENT), `approvedById String?`; index `@@index([projectId, approvedVersion])` is NOT added (the list filters on the existing project index). Keys `mock.approve` and `mock.manage`, both `'project'`, both in `OWNABLE_KEYS`; `mock.manage` in `NON_APPROVABLE_KEYS`; both in `PENDING_SURFACE_KEYS` until Tasks 4 and 5 declare them.

- [ ] **Step 1:** Add the four columns to `Mock`.
- [ ] **Step 2:** Add the keys as above, each with a one-line comment naming this feature. In `system-roles.ts` add `'mock.approve.own'` and `'mock.manage.own'` to every role list that holds `thread.publish.own` directly or through `thread.*.own` (check each list; do not rely on a wildcard reaching them, `mock.*` is not `thread.*`).
- [ ] **Step 3:** Migration: column SQL from `prisma migrate diff`; one `UPDATE "Role"` per role of Step 2 in the shape of the `mock_comments` migration (append only when the role holds neither the key, its `.own` form, nor a `!` denial of either). Prove it with `migrate deploy` on a scratch schema of the test database.
- [ ] **Step 4:** Write the migration integration spec: a role seeded before the migration gains both keys; a role with `!mock.approve` gains nothing; running the SQL twice changes nothing.
- [ ] **Step 5:** Run `cd apps/api && bunx vitest run src/permissions` and the new integration spec. Expected: PASS.
- [ ] **Step 6:** Commit `feat(api): add mock approval columns and the approve and manage keys`

### Task 2: Repository and rules

**Files:**
- Modify: `apps/api/src/fleet/mocks/mock.repository.ts`, `prisma-mock.repository.ts`, `mock-rules.ts`, `mocks.service.ts` (prune only)
- Test: `mock-rules.spec.ts`, `prisma-mock.repository` integration spec beside the existing one, `mocks.service.spec.ts`

**Interfaces:**
- Produces, on `MockRecord`: `approvedVersion: number | null; approvedAt: Date | null; approvedByType: string | null; approvedById: string | null`.
- Produces, on `MockRepository`:
  - `setApproval(mockId: string, approval: { version: number; byType: string; byId: string; at: Date } | null): Promise<void>`
  - `setTitle(mockId: string, title: string): Promise<void>`
  - `setStatus(mockId: string, status: 'ACTIVE' | 'ARCHIVED'): Promise<void>`
  - `findStorageKeys(mockId: string): Promise<string[]>` (versions whose `expiredAt` is null)
  - `delete(mockId: string): Promise<void>` (versions and comments go by cascade)
  - `listByProject(projectId: string, filter: MockListFilter, skip: number, take: number): Promise<{ rows: MockListRow[]; total: number }>` where `MockListFilter = { status: 'ACTIVE' | 'ARCHIVED' | 'ALL'; approved?: boolean; openComments?: boolean; ticketId?: string; threadId?: string }` and `MockListRow = MockRecord & { threadTitle: string; ticketRef: string | null }`. Order `updatedAt desc, id desc`. `openComments: true` keeps mocks with at least one top-level comment that is neither resolved nor deleted (one `EXISTS`, no N+1).
- Produces, in `mock-rules.ts`: `cleanMockTitle(raw: string): { ok: true; title: string } | { ok: false }` (trim, strip with the same invisible-character filter as `cleanCommentBody`, refuse a line break, 1..120 characters), and `prunableVersions` takes the approved version in its protected set.

- [ ] **Step 1: Failing tests.** `cleanMockTitle`: `'  Checkout  '` gives `'Checkout'`; `''`, 121 `a`, `'a\nb'`, `'\u200b\u202e'` are refused; `'<img src=x onerror=1>'` is accepted unchanged (it is text). `prunableVersions`: with 51 unexpired versions and version 1 approved, version 2 is the one returned; with version 1 approved and version 2 carrying an open comment, version 3.
- [ ] **Step 2:** Run them. Expected: FAIL (function missing, version 1 returned).
- [ ] **Step 3:** Implement the rules and the repository methods. `pruneLocked` in `mocks.service.ts` adds the locked mock's `approvedVersion` to the protected set (it already reads the row under the lock; use that row).
- [ ] **Step 4:** Integration spec for the repository: `listByProject` with each filter alone and two combined, the paging total, a mock of another project never returned, `ticketRef` null for a thread without a ticket and for a soft-deleted ticket; `delete` removes versions and comments; `findStorageKeys` leaves expired versions out.
- [ ] **Step 5:** Run the unit and integration specs. Expected: PASS.
- [ ] **Step 6:** Commit `feat(api): store mock approval and list a project's mocks`

### Task 3: Approve and withdraw in the service

**Files:**
- Modify: `apps/api/src/fleet/mocks/mocks.service.ts`, `mock-read.service.ts`, `dto/mock.dto.ts`, `apps/api/src/i18n/{en,zh}` (mock messages)
- Test: `mocks.service.spec.ts`, `mock-read.service.spec.ts`, one integration spec `apps/api/test/integration/fleet/mock-approval.integration.spec.ts`

**Interfaces:**
- Consumes: Task 2's repository methods; `Actor` from `mocks.service.ts`.
- Produces on `MocksService`:
  - `approve(actor: Actor, projectId: string, mockId: string, version: number, canAny: boolean): Promise<void>`
  - `withdrawApproval(actor: Actor, projectId: string, mockId: string, canAny: boolean): Promise<void>`
  - `canAny` is whether the caller holds the any-row key. When false the service loads the mock's thread and refuses with `ForbiddenAppException({}, 'permissions')` unless the thread's `createdById` and `createdByType` equal the actor's id and type (`ThreadsService.plan` is the model; it compares the id only, this compares both).
- Produces on `MockSummary` and `MockDto`: `approvedVersion: number | null`, `approvedAt: Date | null`, `approvedBy: { type: 'USER' | 'AGENT'; id: string; name: string } | null` (the name resolved in `MockReadService` with the same lookup the comments use).
- Errors: mock missing or of another project, 404 `mocks.notFound`; archived, 409 `mocks.archived`; version not found, 404 `mocks.versionNotFound` (new); version expired, 410 `mocks.versionExpired`; withdraw with nothing approved, 409 `mocks.notApproved` (new).

Behaviour: both run in one `audit.audited` transaction that takes `lockById` first, so an approve and a prune cannot interleave. Approving the version that is already approved changes nothing, writes no audit entry and publishes no event. Audit entry: `key: 'mock.approve'`, `resourceType: 'mock'`, `resourceId`, `projectId`, `summary` = `approved <slug> v<n>` or `withdrew approval of <slug> v<n>`. After the commit publish the content-free thread event exactly as `write` does.

- [ ] **Step 1: Failing unit tests:** approve sets the four fields and audits once; approving another version replaces it; the same version again is a no-op with no audit and no event; archived, missing, expired and other-project refusals mark nothing; withdraw clears all four and audits; withdraw with nothing approved is `mocks.notApproved`; `canAny: false` with another creator's thread is forbidden and with the caller's own thread succeeds; `pruneLocked` after an approve keeps the approved version.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement, with the two new messages in both languages.
- [ ] **Step 4: Integration spec** against the database: approve version 1, publish until 51 versions exist, version 1 still has bytes and version 2 is expired; two approvals of different versions started together end with exactly one approved version and two audit entries at most; approve then delete-thread cascade leaves no row.
- [ ] **Step 5:** Run unit and integration. Expected: PASS.
- [ ] **Step 6:** Commit `feat(api): approve a mock version and withdraw the approval`

### Task 4: Approval routes, gated

**Files:**
- Create: `apps/api/src/fleet/mocks/mock-route.commands.ts`, `mock-approval.controller.ts`, `dto/mock-approval.dto.ts`
- Modify: `mocks.module.ts`, `apps/api/src/permissions/catalog.ts` (take `mock.approve` out of `PENDING_SURFACE_KEYS`), `openapi.json`
- Test: `mock-route.commands.spec.ts`, `mock-approval.controller.spec.ts`, `apps/api/test/integration/fleet/mock-approval-routes.integration.spec.ts`

**Interfaces:**
- Consumes: Task 3's service methods; `ApprovalRouteGate`, `ApprovalCommandRegistry`, `routeCommand`, `parseRouteInput`, `ActorPrincipalLoader`, `PermissionService` exactly as `apps/api/src/fleet/threads/thread-route.commands.ts` and `threads.controller.ts` use them (the `thread.archive` command and route are the model).
- Produces:
  - `MOCK_ROUTE_VARIANTS = { approve: 'rest:mocks.approve', withdraw: 'rest:mocks.withdraw' } as const`
  - `PUT projects/:slug/mocks/:mockId/approval` body `ApproveMockDto { version: number }` (integer 1..2147483647), 200 with the `MockDto`
  - `DELETE projects/:slug/mocks/:mockId/approval`, 200 with the `MockDto`
  - Both: `@UseGuards(ProjectMembershipGuard, RequiresGuard)`, `@Requires('mock.approve')`, `@ApprovalGated()`, and before the gate `MockReadService.requireVisibleMock` so a hidden thread answers 404. A held request answers as the thread routes do (`throw new ApprovalPending(outcome.request)`).
  - The frozen input is `{ slug, projectId, mockId, version }` (no version for withdraw). The command's `run` rebuilds the principal, reads `permissions.can(principal, 'mock.approve', { projectId })` for `canAny`, and calls the service; so a replay re-checks the row owner, the archive state and the version.

- [ ] **Step 1: Failing tests.** Commands: `parse` refuses a missing or non-integer version; `run` passes `canAny` from the permission read; a replay for a caller who lost the key is refused. Controller: 404 for a mock of a hidden thread before any gate call; `pending` becomes `ApprovalPending`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement and register `MockRouteCommands` in the module (import what the thread module imports for the gate).
- [ ] **Step 4: Integration spec** over HTTP: a project admin approves and withdraws; a developer approves on a thread they created and gets 403 on another's; a viewer gets 403; an agent principal with a role holding the key approves and the row says `approvedByType: 'AGENT'`; with an approval policy that holds `mock.approve`, the call answers pending, nothing is marked, deciding it marks the version, and archiving the mock before the decision makes the decided request fail without a mark (Review Focus 2).
- [ ] **Step 5:** `bun run generate` at the root; run the permission contract spec (it must now accept `mock.approve` as declared), the unit specs and the integration spec. Expected: PASS.
- [ ] **Step 6:** Commit `feat(api): approval-gated routes to approve a mock version`

### Task 5: Rename, archive, restore, delete

**Files:**
- Create: `apps/api/src/fleet/mocks/mock-manage.controller.ts`, `dto/mock-manage.dto.ts`
- Modify: `mocks.service.ts` (if it passes 400 lines, move approve, withdraw and the four manage methods to a new `mock-manage.service.ts` that takes the same repository and collaborators), `mock-comments.service.ts` and `mock-comments.controller.ts` (manager delete), `mocks.module.ts`, `catalog.ts` (`mock.manage` out of `PENDING_SURFACE_KEYS`), i18n, `openapi.json`
- Test: unit specs beside each file; `apps/api/test/integration/fleet/mock-manage-routes.integration.spec.ts`

**Interfaces:**
- Produces on the service (each takes `canAny` and applies the Task 3 owner rule):
  - `rename(actor: Actor, projectId: string, mockId: string, rawTitle: string, canAny: boolean): Promise<void>` (400 `mocks.titleInvalid` (new); 409 `mocks.archived`)
  - `archive(actor, projectId, mockId, canAny): Promise<void>` and `restore(actor, projectId, mockId, canAny): Promise<void>` (both idempotent: the state already reached is a no-op without audit; restore at the limit is 409 `mocks.tooMany`)
  - `remove(actor, projectId, mockId, canAny): Promise<void>` (Decision 7)
  - Audit `key: 'mock.manage'`, summaries `renamed <slug>`, `archived <slug>`, `restored <slug>`, `deleted <slug> (<n> versions)`. The audit summary carries the slug, never a title.
- Produces routes, all `@Requires('mock.manage')`, not gated, all after `requireVisibleMock`:
  - `PATCH projects/:slug/mocks/:mockId` body `RenameMockDto { title: string }`, 200 `MockDto`
  - `POST projects/:slug/mocks/:mockId/archive`, `POST .../restore`, 200 `MockDto`
  - `DELETE projects/:slug/mocks/:mockId`, 204
- Changes `MockCommentsService.remove(actor, projectId, commentId, manage?: { canAny: boolean })`: the author deletes as today; a non-author deletes when `manage` is given and the owner rule passes. `DELETE .../comments/:commentId` becomes `@Requires(['mock.comment', 'mock.manage'], { mode: 'any' })`; the controller reads both keys for the caller (`PermissionService.can`) and the service decides: the author needs `mock.comment`, a non-author needs `mock.manage` (any-row, or own-row on a thread they created).

- [ ] **Step 1: Failing unit tests:** each method's happy path and audit; the idempotent no-ops; rename refused on an archived mock and for each bad title of Review Focus 5; restore at 200 active; `remove` deletes rows in the transaction and each key after it, a failing object delete is logged and does not fail the call, expired versions are skipped; the owner rule for each; a manager deletes another author's comment and a plain commenter still cannot.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. `remove` publishes the thread event after the commit.
- [ ] **Step 4: Integration spec** over HTTP: the four routes for an admin; the developer own-row rule; delete while a publish for the same mock is running in another promise ends with either a 404 for the publish or a deleted mock, never a version row without its mock; after delete the content route answers 404 and the store holds no object under `mocks/<id>/`; a deleted mock's comments are gone.
- [ ] **Step 5:** `bun run generate`; run the specs and the permission contract spec. Expected: PASS.
- [ ] **Step 6:** Commit `feat(api): rename, archive, restore and delete a mock`

### Task 6: Project list route and the agent's list line

**Files:**
- Modify: `mocks.controller.ts`, `mock-read.service.ts`, `dto/mock.dto.ts` (new `MockListItemDto`, `MockListDto`), `apps/api/src/fleet/assistant/tools/mock-tools.ts` (`koda_list_mocks` output only), `openapi.json`
- Test: unit specs beside each; `apps/api/test/integration/fleet/mock-list-route.integration.spec.ts`

**Interfaces:**
- Produces `GET projects/:slug/mocks` with query `status` (`active` default, `archived`, `all`), `approved` (`true` | `false`), `openComments` (`true`), `ticketId`, `page` (1-based, default 1), `limit` (1..50, default 50); `@Requires('mock.read')`; an unknown value is 400 `mocks.input`.
- Answers `MockListDto { items: MockListItemDto[]; total: number; page: number; limit: number }` with `MockListItemDto { id, title, slug, status, latestVersion, approvedVersion, threadId, threadTitle, ticketId, ticketRef, openComments, updatedAt }`. No versions, no HTML.
- `koda_list_mocks`: each line gains ` approved v<n>` when a version is approved. The descriptor text is not changed and no tool is added (a test asserts the descriptor list still has 32 entries for a REPO thread).

- [ ] **Step 1: Failing tests:** query parsing (each bad value); the service maps rows and comment counts in one counts read for the page; the tool line with and without an approved version.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. Register the new `@Get('mocks')` before `@Get('mocks/:mockId')`.
- [ ] **Step 4: Integration spec:** 60 mocks give two pages with `total: 60`; each filter; `ticketId` of another project's ticket gives an empty list; a member without `mock.read` gets 403.
- [ ] **Step 5:** `bun run generate`; run the specs. Expected: PASS.
- [ ] **Step 6:** Commit `feat(api): list a project's mocks with filters`

### Task 7: Web: approve and withdraw in the viewer

**Files:**
- Modify: `apps/web/lib/mock-types.ts`, `apps/web/composables/useMockRights.ts`, `apps/web/pages/[project]/mocks/[id].vue`, `apps/web/components/fleet/threads/ThreadMockCard.vue`, `ThreadMocksList.vue`, `apps/web/tests/helpers/mock-fixtures.ts`, i18n
- Create: `apps/web/composables/useMockApproval.ts`, `apps/web/components/fleet/mocks/MockApprovalBar.vue`
- Test: `tests/composables/useMockApproval.spec.ts`, `tests/components/mock-approval-bar.spec.ts`, additions to `mock-viewer-page.spec.ts`, `thread-mock-card.spec.ts`

**Interfaces:**
- Consumes: Task 4's two routes and the new `MockDto` fields.
- Produces: `useMockRights` also returns `canApprove` and `canManage`, each true for the any-row key or for the `.own` key on a thread the viewer created (the same pattern as `canSend`; one thread read serves all three).
- Produces `useMockApproval(slug, mockId, reload)`: `{ busy, heldRequestId, error, approve(version), withdraw() }`. A held answer (the shape `useMockReview`'s send already recognises) sets `heldRequestId`; success calls `reload`.
- `MockApprovalBar` props `{ slug, mock, version, canApprove, openCount }`: shows "Approved: v<n> by <name>" when a version is approved; an Approve button for the version on screen when it is not the approved one and is not expired; Withdraw when it is; a confirm dialog that states the open comment count ("2 comments are still open") and which version replaces which; the held notice with the inbox link (`inboxHref`); nothing clickable when the mock is archived or `canApprove` is false.
- The version switch marks the approved version (`v3 - approved`). `ThreadMockCard` and `ThreadMocksList` show an "Approved v<n>" chip.

- [ ] **Step 1: Failing tests:** rights for any-row, own-row on own thread, own-row on another's thread; the bar's five states (none approved, this version approved, another approved, archived, no right); the confirm names the open count; a held answer shows the link and marks nothing; an API refusal shows its message; the chip on the card.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. Strings under `fleet.mocks.approval.*` in both languages.
- [ ] **Step 4:** Run the web unit suite, `bun run type-check`, `bun run lint` in `apps/web`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(web): approve a mock version from the viewer`

### Task 8: Web: rename, archive, restore, delete, and a manager's comment delete

**Files:**
- Create: `apps/web/components/fleet/mocks/MockManageMenu.vue`, `apps/web/composables/useMockManage.ts`
- Modify: the viewer page, `MockCommentList.vue` (delete control for a manager on another author's comment), `useMockComments.ts` if the manager route differs (Task 5's report says which), i18n
- Test: `tests/components/mock-manage-menu.spec.ts`, `tests/composables/useMockManage.spec.ts`, additions to `mock-comment-list.spec.ts` and `mock-viewer-page.spec.ts`

**Interfaces:**
- Consumes: Task 5's routes; `canManage` from Task 7.
- Produces `useMockManage(slug, mockId, reload)`: `{ busy, error, rename(title), archive(), restore(), remove() }`; `remove` resolves true on success so the page can leave.
- `MockManageMenu` props `{ mock, canManage }`: Rename (a dialog with one text field, limit 120, the API's refusal shown under it), Archive or Restore by status, Delete (a confirm that names the title, the number of versions and comments, and says it cannot be undone). After delete the page goes to `/<slug>/mocks`.
- An archived mock shows an "Archived" banner in the viewer; comment, send and approve controls are off (most already are; check each).

- [ ] **Step 1: Failing tests:** the menu is absent without `canManage`; each action calls its route and reloads; the rename dialog shows `mocks.titleInvalid`; a title of `<img src=x onerror=1>` renders as text in the header and the dialog; delete navigates; a manager sees Delete on another author's comment and not Edit; a non-manager does not.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. Strings under `fleet.mocks.manage.*`.
- [ ] **Step 4:** Run the web unit suite, type-check, lint. Expected: PASS.
- [ ] **Step 5:** Commit `feat(web): rename, archive and delete a mock from the viewer`

### Task 9: Web: the project Mocks page, its nav link, the ticket card

**Files:**
- Create: `apps/web/pages/[project]/mocks/index.vue`, `apps/web/composables/useProjectMocks.ts`, `apps/web/components/fleet/mocks/MockListTable.vue`, `apps/web/components/TicketMocks.vue`
- Modify: `apps/web/layouts/default.vue` (link and breadcrumb), `apps/web/lib/nav-groups.ts`, `apps/web/pages/[project]/tickets/[ref].vue`, i18n
- Test: `tests/pages/project-mocks-page.spec.ts`, `tests/composables/useProjectMocks.spec.ts`, `tests/components/ticket-mocks.spec.ts`, the nav-groups spec

**Interfaces:**
- Consumes: Task 6's list route.
- Produces `useProjectMocks(slug, filter: Ref<{ status: 'active' | 'archived' | 'all'; approved: 'any' | 'yes' | 'no'; openComments: boolean; ticketId?: string }>)`: `{ items, total, page, state: 'loading' | 'ready' | 'refused' | 'error', load, setPage }`. A 403 is `refused` and reads nothing again, as `useThreadMocks` does.
- Page: a table (title linking to the viewer at the latest version, thread link, ticket ref, latest version, approved version or a dash, open comments, last change) with the three filters kept in the query string, paging, an empty state, and a card layout under the `sm` breakpoint. No actions on the page itself; they live in the viewer.
- Nav: a "Mocks" link in the project's `tools` group after Agents; `projectNavGroup` returns `'tools'` for `mocks`; breadcrumb `Koda / <project> / Mocks` and, in the viewer, `... / Mocks / <title>`.
- `TicketMocks` props `{ slug, ticketId }`: lists the ticket's active mocks (title, latest and approved version, open comments) through the list route with `ticketId`; renders nothing when there are none or the read is refused. Placed on the ticket page below the linked threads.

- [ ] **Step 1: Failing tests:** filters map to the query and survive a reload; page 2 requests `page=2`; refused shows the no-access state and stops reading; the nav group opens on `/p/mocks` and `/p/mocks/x`; the ticket card renders rows and nothing for an empty list.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. Strings under `fleet.mocks.list.*` and `nav.mocks`.
- [ ] **Step 4:** Run the web unit suite, type-check, lint. Expected: PASS.
- [ ] **Step 5:** Commit `feat(web): a project Mocks page and a ticket card for mocks`

### Task 10: Journey, changeset, gates

**Files:**
- Modify: `apps/web/tests/e2e/thread-mock.spec.ts`, `docs/superpowers/specs/2026-12-23-mock-artifacts-design.md` (a "Build amendments (mock-approval-manage)" block listing Decisions 1 to 10 in one line each)
- Create: `.changeset/mock-approval-manage.md`

- [ ] **Step 1:** Extend the journey after its comment steps: approve the version on screen through the confirm; the bar says approved; open the project Mocks page from the nav and find the mock with its approved version; filter "approved: no" hides it; back in the viewer rename it and see the new title; archive it and see the banner and no Approve button. Every `toPass` has a timeout.
- [ ] **Step 2:** Changeset: minor for api and web, one paragraph, one migration named.
- [ ] **Step 3: Gates,** each run and its count reported: `bun run lint`, `bun run type-check`, `bunx turbo test --concurrency=1` at the root; the mock integration specs; the browser specs for the frame (they must still be 65 of 65, nothing in the frame changed); the journey on a throwaway database with `migrate deploy` (never `migrate reset`).
- [ ] **Step 4:** Commit `test(web): cover mock approval and management in the journey` and `chore: changeset for mock approval and management`
