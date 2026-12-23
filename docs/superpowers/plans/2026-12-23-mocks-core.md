# mocks-core Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A thread agent publishes and edits versioned HTML mocks through koda tools, and a person views any version in a locked frame from the thread.

**Architecture:** A new API module `fleet/mocks` owns two tables (`Mock`, `MockVersion`), the bytes in the existing `ArtifactStore`, and three read routes. Four server-side `koda_*` tools call that module; they are offered to REPO and PROJECT threads only. The web app fetches a version's bytes as data and renders them through `srcdoc` in a sandboxed frame behind a content policy it prepends.

**Tech Stack:** NestJS 12 on Fastify, Prisma on PostgreSQL 16, Vitest (api); Nuxt 4, Vue 3, Tailwind, Jest (web).

**Spec:** `docs/superpowers/specs/2026-12-23-mock-artifacts-design.md`, sections 5.1 to 5.4 and the `mock.read` / `mock.create` rows of 5.8. This is feature 1 of 6 in its section 7. Comments, approval, management pages, live edit and the flow hand-off are later features: build none of them here.

**Branch:** `feat/mocks-core`, cut from `main`. No worktree.

## Global Constraints

- One mock version is at most **524,288 bytes** (512 KiB) of UTF-8.
- Title 1..120 chars. Note 0..500 chars. At most **50** stored versions per mock; at most **200** ACTIVE mocks per thread.
- Storage key: `mocks/<mockId>/<version>`.
- The content route answers `application/octet-stream`, `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`. It never answers `text/html`.
- The frame is `<iframe sandbox="allow-scripts">` with no other sandbox token, fed by `srcdoc`.
- The content policy, verbatim: `default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; form-action 'none'; base-uri 'none'`.
- Mock HTML never travels in a `FleetCommand` row, a stream line, an `AssistantToolCall.content` or an approval request.
- The mock tools are thread-only: never in `KODA_TOOL_DESCRIPTORS` (that list is also what MCP projects), never offered to a WORKSPACE thread.
- Every user-written string a tool returns goes through `ctx.data(...)`.
- API strings in `apps/api/src/i18n/{en,zh}`; web strings in `apps/web/i18n/locales/{en,zh}.json`. No emojis. No `console.log`.
- Do not edit `apps/cli/src/generated/`; run `bun run generate` after the API contract changes.
- Tests: unit `src/**/*.spec.ts`, integration `test/integration/**/*.integration.spec.ts`. Never bare `bun test`.

## Decisions this plan makes beyond the spec

1. **WORKSPACE threads are out of this feature** (spec amended, feature 6). The tool executor's scope is binary: a project tool in a WORKSPACE thread must name a project, and a workspace tool is refused elsewhere (`assistant-tool.executor.ts`, `run`). A project-less mock fits neither.
2. **Publish and edit run directly, not through the approval gate.** They are registered without `kind: 'write'`, so the executor checks the key and calls `execute`. A gated write would store the HTML in an approval request and stop every revision for a click. `mock.create` joins `NON_APPROVABLE_KEYS`.
3. **`ToolContext` gains `toolCallId`.** `MockVersion` stores (`jobId`, `toolCallId`) so a transcript tool entry (`ToolSummaryEntry.callId`) finds its version.
4. **Pruning is inline:** when a publish makes a 51st version, the oldest unexpired version's bytes are deleted and its `expiredAt` set. Later features add exemptions.
5. **"Parses as an HTML document"** means: after an optional BOM and whitespace, the text starts with `<!doctype html` (case-insensitive).

## Review Focus

1. **A mock that fights the policy** (its own CSP meta, a leading comment, BOM, odd doctype casing): the koda policy must still be the first element. Test in Task 7.
2. **An edit whose `oldText` matches zero or several times, or a later edit that depends on an earlier one:** nothing is stored and the answer names the failing edit. Test in Task 2 and Task 3.
3. **The same tool call delivered twice:** one version, the same answer. Test in Task 4.
4. **Two publishes of one mock at once:** two distinct version numbers, no lost write. Test in Task 3 (integration).
5. **A pruned version, or a mock of another project or thread, asked for by id:** 410 for pruned, 404 for foreign, and the viewer says the version existed. Tests in Task 5 and Task 8.

---

### Task 1: Tables and permission keys

**Files:**
- Modify: `apps/api/prisma/schema.prisma` (after `ChatImage`)
- Create: `apps/api/prisma/migrations/<timestamp>_mocks_core/migration.sql`
- Modify: `apps/api/src/permissions/catalog.ts`, `apps/api/src/permissions/system-roles.ts`
- Test: the existing catalog and system-role contract specs under `apps/api/src/permissions/`

**Interfaces:**
- Produces: Prisma models `Mock`, `MockVersion`; catalog keys `mock.read`, `mock.create` (both `'project'`).

- [ ] **Step 1: Add the models**

```prisma
model Mock {
  id            String   @id @default(cuid())
  projectId     String
  threadId      String
  ticketId      String?
  title         String
  slug          String
  createdByType String   // USER | AGENT
  createdById   String
  status        String   @default("ACTIVE") // ACTIVE | ARCHIVED
  latestVersion Int      @default(0)
  createdAt     DateTime @default(now())
  updatedAt     DateTime @updatedAt

  thread   ChatThread    @relation(fields: [threadId], references: [id], onDelete: Cascade)
  versions MockVersion[]

  @@unique([threadId, slug])
  @@index([projectId, status, updatedAt])
  @@index([ticketId])
}

model MockVersion {
  id            String    @id @default(cuid())
  mockId        String
  version       Int
  storageKey    String
  bytes         Int
  sha256        String
  note          String    @default("")
  jobId         String?
  toolCallId    String?
  createdByType String
  createdById   String
  createdAt     DateTime  @default(now())
  expiredAt     DateTime?

  mock Mock @relation(fields: [mockId], references: [id], onDelete: Cascade)

  @@unique([mockId, version])
  @@unique([jobId, toolCallId])
}
```

Add `mocks Mock[]` to `ChatThread`. Approval, target and comment columns belong to later features.

- [ ] **Step 2: Add the keys to the catalog.** `'mock.read': 'project'`, `'mock.create': 'project'` beside `thread.image.upload`; `mock.create` into `NON_APPROVABLE_KEYS`. Neither is ownable.

- [ ] **Step 3: Seed the roles.** In `system-roles.ts`, add `'mock.read'` to every role list that names `'thread.read'` literally, and `'mock.create'` to every role list that names `'thread.image.upload'` literally. Roles holding `*` need nothing.

- [ ] **Step 4: Write the migration.** `prisma migrate dev --name mocks_core --create-only`, then append one `UPDATE "Role"` per (role key, permission) pair from Step 3, in the exact shape of `20261222091000_thread_image_upload_keys/migration.sql` (append only when the role holds neither the key nor its `!` denial).

- [ ] **Step 5: Run the permission contract specs**

Run: `cd apps/api && bunx vitest run src/permissions`
Expected: PASS. If a spec lists keys with no declared surface, add both keys to `PENDING_SURFACE_KEYS`; Task 4 (`mock.create`) and Task 5 (`mock.read`) remove them.

- [ ] **Step 6: Commit** `feat(api): add mock tables and permission keys`

---

### Task 2: Pure mock rules

**Files:**
- Create: `apps/api/src/fleet/mocks/mock-rules.ts`
- Test: `apps/api/src/fleet/mocks/mock-rules.spec.ts`

**Interfaces:**
- Produces:
  - `MOCK_LIMITS = { maxBytes: 524_288, titleMax: 120, noteMax: 500, versionsKept: 50, activePerThread: 200, maxEdits: 50, editTextMax: 100_000 } as const`
  - `mockSlug(title: string): string`
  - `checkMockHtml(html: string): { ok: true; bytes: number; outsideRefs: number } | { ok: false; reason: 'too_large' | 'not_text' | 'not_html' }`
  - `applyMockEdits(html: string, edits: readonly { oldText: string; newText: string }[]): { ok: true; html: string } | { ok: false; index: number; reason: 'not_found' | 'not_unique' | 'empty' }`

- [ ] **Step 1: Write the failing tests**

```ts
it('slugs a title', () => {
  expect(mockSlug('Inbox row')).toBe('inbox-row');
  expect(mockSlug('  Dispatch form, guided!  ')).toBe('dispatch-form-guided');
  expect(mockSlug('收件箱')).toBe('mock');
  expect(mockSlug('a'.repeat(200))).toHaveLength(60);
});
it('accepts a document and counts outside references', () => {
  const r = checkMockHtml('\uFEFF  <!DOCTYPE HTML><html><img src="https://x.test/a.png"><link href=\'http://x.test/a.css\'><style>@import url(https://x.test/b.css)</style></html>');
  expect(r).toEqual({ ok: true, bytes: expect.any(Number), outsideRefs: 3 });
});
it('refuses what is not a document', () => {
  expect(checkMockHtml('<div>hi</div>')).toEqual({ ok: false, reason: 'not_html' });
  expect(checkMockHtml('<!doctype html>' + 'x'.repeat(524_288))).toEqual({ ok: false, reason: 'too_large' });
  expect(checkMockHtml('<!doctype html>\uD800')).toEqual({ ok: false, reason: 'not_text' });
});
it('applies edits in order, each against the result of the one before', () => {
  expect(applyMockEdits('<p>a</p><p>b</p>', [{ oldText: 'a', newText: 'c' }, { oldText: '<p>c</p>', newText: '' }]))
    .toEqual({ ok: true, html: '<p>b</p>' });
});
it('stores nothing when an edit does not apply', () => {
  expect(applyMockEdits('<p>a</p><p>a</p>', [{ oldText: '<p>a</p>', newText: 'x' }])).toEqual({ ok: false, index: 0, reason: 'not_unique' });
  expect(applyMockEdits('<p>a</p>', [{ oldText: 'a', newText: 'b' }, { oldText: 'zzz', newText: '' }])).toEqual({ ok: false, index: 1, reason: 'not_found' });
  expect(applyMockEdits('<p>a</p>', [{ oldText: '', newText: 'b' }])).toEqual({ ok: false, index: 0, reason: 'empty' });
});
```

- [ ] **Step 2: Run to see them fail.** `cd apps/api && bunx vitest run src/fleet/mocks/mock-rules.spec.ts` → FAIL, module not found.

- [ ] **Step 3: Implement.** `mockSlug`: lowercase, runs of non `[a-z0-9]` become `-`, trim `-`, cut to 60, empty becomes `mock`. `checkMockHtml`: `not_text` when `!html.isWellFormed()`; size by `Buffer.byteLength`; `not_html` unless `/^\uFEFF?\s*<!doctype html/i`; `outsideRefs` counts matches of `/(?:src|href)\s*=\s*["']?https?:\/\/|url\(\s*["']?https?:\/\/|@import\s+["']https?:\/\//gi`. `applyMockEdits` checks occurrence count with `indexOf` twice; it never uses a regex built from input.

- [ ] **Step 4: Run to see them pass.** Same command → PASS.

- [ ] **Step 5: Commit** `feat(api): add mock slug, document and edit rules`

---

### Task 3: Repository and service

**Files:**
- Create: `apps/api/src/fleet/mocks/mock.repository.ts` (contract + `MOCK_REPOSITORY` token), `prisma-mock.repository.ts`, `mocks.service.ts`, `mock.exception.ts`, `mocks.module.ts`
- Modify: the fleet module that imports `ThreadsModule` (import `MocksModule` beside it)
- Test: `apps/api/src/fleet/mocks/mocks.service.spec.ts`, `apps/api/test/integration/fleet/mocks.integration.spec.ts`

**Interfaces:**
- Consumes: Task 2; `ARTIFACT_STORE` / `ArtifactStore` (`fleet/artifacts/artifact-store.ts`); `AuditRecorder.audited`; `ThreadEventBus.publish`.
- Produces (`MocksService`, exported by `MocksModule`):

```ts
type Actor = { type: 'USER' | 'AGENT'; id: string };
type CallRef = { threadId: string; projectId: string; jobId: string; toolCallId: string };
type Published = { mockId: string; slug: string; version: number; bytes: number; outsideRefs: number; replayed: boolean };
type MockSummary = { id: string; title: string; slug: string; status: string; latestVersion: number; threadId: string; ticketId: string | null; updatedAt: Date };
type VersionSummary = { version: number; bytes: number; note: string; jobId: string | null; toolCallId: string | null; createdAt: Date; expired: boolean };

publish(actor: Actor, call: CallRef, input: { title: string; html: string; mockId?: string; note?: string }): Promise<Published>
edit(actor: Actor, call: CallRef, input: { mockId: string; edits: { oldText: string; newText: string }[]; note?: string }): Promise<Published>
listForThread(projectId: string, threadId: string): Promise<(MockSummary & { versions: VersionSummary[] })[]>
get(projectId: string, mockId: string): Promise<MockSummary & { versions: VersionSummary[] }>
readHtml(projectId: string, mockId: string, version?: number): Promise<{ version: number; html: string }>
readContent(projectId: string, mockId: string, version: number): Promise<{ bytes: number; body: Readable }>
```

- `MockException(status, prefix, data?)` with prefixes `mocks.notFound` (404), `mocks.versionExpired` (410), `mocks.invalidHtml` (400, `{ reason }`), `mocks.editFailed` (400, `{ index, reason }`), `mocks.notThisThread` (409), `mocks.archived` (409), `mocks.tooMany` (409).

- [ ] **Step 1: Write the failing unit tests** (in-memory repository and store fakes):

```ts
it('publishes version 1 of a new mock with the thread ticket copied', ...)        // slug 'inbox-row', latestVersion 1, storage key mocks/<id>/1
it('gives a second mock of the same title the slug inbox-row-2', ...)
it('publishes the next version when mockId names a mock of this thread', ...)
it('refuses a mockId of another thread with mocks.notThisThread', ...)
it('refuses an ARCHIVED mock with mocks.archived', ...)
it('refuses the 201st ACTIVE mock of a thread with mocks.tooMany', ...)
it('refuses a non-document with mocks.invalidHtml and stores no bytes', ...)
it('edit stores the patched document as the next version', ...)
it('edit that does not apply throws mocks.editFailed { index, reason } and stores nothing', ...)
it('edit of a mock whose latest version expired throws mocks.versionExpired', ...)
it('answers the stored version again for the same (jobId, toolCallId), replayed: true', ...)
it('deletes the bytes it stored when the row insert fails', ...)
it('expires the oldest version when the 51st is stored', ...)                      // store.delete called once, expiredAt set
it('readContent throws mocks.versionExpired for an expired version and mocks.notFound for another project', ...)
it('publishes one thread event per stored version', ...)
```

- [ ] **Step 2: Run to see them fail.** `cd apps/api && bunx vitest run src/fleet/mocks/mocks.service.spec.ts`

- [ ] **Step 3: Implement.** Order inside `publish`, load-bearing: replay lookup by (`jobId`, `toolCallId`); `checkMockHtml`; thread and mock checks; allocate the version number in a transaction that locks the `Mock` row (`SELECT ... FOR UPDATE`) and writes `MockVersion` plus `latestVersion`; `store.put` under the key before the row commit, deleted again if the commit fails; prune; `audit.audited` with `key: 'mock.create'`, `resourceType: 'mock'`, `summary: 'published <slug> v<n>, <bytes> bytes'`; `threadEvents.publish({ id: randomUUID(), threadId, type: 'thread', at })`. `edit` reads the latest version through `store.get`, applies `applyMockEdits`, then follows the same path. `ticketId` is read from the thread row at create.

- [ ] **Step 4: Run to see them pass.**

- [ ] **Step 5: Integration test for the race**

```ts
it('two concurrent publishes of one mock get versions 2 and 3', async () => {
  const [a, b] = await Promise.all([svc.publish(actor, call('t1'), { title: 'x', html, mockId }), svc.publish(actor, call('t2'), { title: 'x', html, mockId })]);
  expect([a.version, b.version].sort()).toEqual([2, 3]);
});
```

Run: `cd apps/api && bun run test:scoped test/integration/fleet/mocks.integration.spec.ts` → PASS.

- [ ] **Step 6: Commit** `feat(api): add the mocks service and repository`

---

### Task 4: The four tools

**Files:**
- Modify: `apps/api/src/fleet/assistant/assistant-tool.types.ts` (`ToolContext.toolCallId: string | null`), `assistant-tool.executor.ts` (`execTool` sets it from `call.toolCallId`), `koda-tool-descriptors.ts`, `assistant.module.ts`
- Create: `apps/api/src/fleet/assistant/tools/mock-tools.ts`
- Test: `apps/api/src/fleet/assistant/tools/mock-tools.spec.ts`, additions to `koda-tool-descriptors.spec.ts`

**Interfaces:**
- Consumes: `MocksService` (Task 3).
- Produces: descriptors `KODA_PUBLISH_MOCK`, `KODA_EDIT_MOCK`, `KODA_LIST_MOCKS`, `KODA_GET_MOCK`; `MOCK_TOOL_DESCRIPTORS` (that order); `kodaToolDescriptorsFor` returns `[...KODA_TOOL_DESCRIPTORS, KODA_START_FLOW, ...MOCK_TOOL_DESCRIPTORS]` for REPO and PROJECT and is unchanged for WORKSPACE.

Input schemas (all `additionalProperties: false`):
- `koda_publish_mock`: required `title` (1..120), `html` (1..524288 chars); optional `mockId` (1..64), `note` (0..500).
- `koda_edit_mock`: required `mockId`, `edits` (1..50 items of required `oldText` 1..100000, `newText` 0..100000); optional `note`.
- `koda_list_mocks`: no properties.
- `koda_get_mock`: required `mockId`; optional `version` (integer >= 1).

Keys: publish and edit `mock.create`; list and get `mock.read`. None has `kind: 'write'`.

- [ ] **Step 1: Write the failing tests**

```ts
it('offers the mock tools to REPO and PROJECT threads and not to WORKSPACE or the MCP catalog', () => {
  expect(kodaToolDescriptorsFor('REPO').map(d => d.name)).toEqual(expect.arrayContaining(['koda_publish_mock', 'koda_edit_mock', 'koda_list_mocks', 'koda_get_mock']));
  expect(kodaToolDescriptorsFor('WORKSPACE').some(d => d.name.includes('mock'))).toBe(false);
  expect(KODA_TOOL_DESCRIPTORS.some(d => d.name.includes('mock'))).toBe(false);
});
it('publish answers "mock <id> v1: <slug> (<bytes> bytes)" and passes actor, thread, job and toolCallId on', ...)
it('publish adds "note: 3 references to outside resources will not load" when outsideRefs is 3', ...)
it('a replayed publish answers the same line', ...)
it('edit that fails answers ToolActionError "edit 1 not applied: not_found; nothing was stored"', ...)   // index is shown 1-based
it('maps mocks.invalidHtml to ToolInputError("html", reason) and mocks.notThisThread to ToolInputError("mockId")', ...)
it('refuses with ToolActionError("mock tools need a thread") when ctx.threadId is null', ...)
it('list answers one fenced line per mock: id, title, latest version', ...)
it('get answers the fenced HTML of the latest version, or of the version asked for', ...)
it('no mock tool is kind write', ...)
```

- [ ] **Step 2: Run to see them fail.** `cd apps/api && bunx vitest run src/fleet/assistant/tools/mock-tools.spec.ts src/fleet/assistant/koda-tool-descriptors.spec.ts`

- [ ] **Step 3: Implement** `MockTools implements OnModuleInit` in the shape of `tools/pr-ruling-tools.ts`, registered in `AssistantModule` (which imports `MocksModule`). `koda_get_mock` returns `ctx.data(html)`; the executor's result cap applies, so the description says a large mock comes back cut and `koda_edit_mock` works without reading it. Descriptions state the single-file rule and that `koda_edit_mock` is preferred for a change.

- [ ] **Step 4: Run to see them pass,** then `bunx vitest run src/fleet/assistant src/permissions` → PASS (remove `mock.create` from `PENDING_SURFACE_KEYS` if Task 1 added it).

- [ ] **Step 5: Body size check.** Add to `test/integration/fleet/mocks.integration.spec.ts`: a `POST /fleet/runner/jobs/:jobId/tools/koda_publish_mock` whose `html` is 524,288 bytes answers 200 with a version. If the route refuses the body, raise that route's body limit to 1,572,864 bytes and no other route's.

- [ ] **Step 6: Commit** `feat(api): add the koda mock tools`

---

### Task 5: Read routes

**Files:**
- Create: `apps/api/src/fleet/mocks/mocks.controller.ts`, `mock-content.controller.ts`, `dto/mock.dto.ts`
- Modify: `mocks.module.ts`, `apps/api/src/i18n/{en,zh}` (the `mocks.*` prefixes of Task 3), `openapi.json` and the CLI client by generation
- Test: `apps/api/test/integration/fleet/mock-routes.integration.spec.ts`

**Interfaces:**
- Produces, all behind `ProjectMembershipGuard, RequiresGuard` and `@Requires('mock.read')`:
  - `GET projects/:slug/threads/:threadId/mocks` → `MockDto[]`
  - `GET projects/:slug/mocks/:mockId` → `MockDto`
  - `GET projects/:slug/mocks/:mockId/versions/:version/content` → raw bytes
- `MockDto = { id, title, slug, status, latestVersion, threadId, ticketId, updatedAt, versions: { version, bytes, note, toolCallId, createdAt, expired }[] }`, versions newest first.

- [ ] **Step 1: Write the failing integration tests**

```ts
it('lists a thread\'s mocks with their versions for a member holding mock.read', ...)
it('answers 403 without mock.read and 404 for a mock of another project', ...)
it('serves content as application/octet-stream, attachment, nosniff, private cache', async () => {
  expect(res.headers['content-type']).toBe('application/octet-stream');
  expect(res.headers['content-disposition']).toBe('attachment; filename="inbox-row-v1.html"');
  expect(res.headers['x-content-type-options']).toBe('nosniff');
  expect(res.headers['cache-control']).toBe('private, max-age=86400');
});
it('answers 410 mocks.versionExpired for a pruned version and 404 for a version that never existed', ...)
it('answers 404 for a mock whose thread the caller cannot see', ...)
```

- [ ] **Step 2: Run to see them fail.** `cd apps/api && bun run test:scoped test/integration/fleet/mock-routes.integration.spec.ts`

- [ ] **Step 3: Implement.** The content controller follows `threads/images/thread-image-read.controller.ts` (raw reply, no JSON envelope). Thread visibility is checked through `CHAT_THREAD_REPOSITORY` with `{ kind: 'project', projectId }`, as the image read does. A stored version is immutable, which is why the cache header is safe.

- [ ] **Step 4: Run to see them pass.** Then `bun run generate` from the repo root and commit the regenerated `openapi.json` and CLI client.

- [ ] **Step 5: Commit** `feat(api): add mock read routes`

---

### Task 6: Tell the agent

**Files:**
- Modify: `apps/api/src/fleet/threads/thread-instructions.ts`
- Test: `apps/api/src/fleet/threads/thread-instructions.spec.ts`

**Interfaces:**
- Produces: exported `MOCK_TOOLS_LINE`, present in `buildThreadInstructions` and `buildProjectThreadInstructions` output for every mode, right after `KODA_TOOLS_LINE`.

- [ ] **Step 1: Failing test:** both builders' output contains `MOCK_TOOLS_LINE` in read, ask and full mode.

- [ ] **Step 2: Add the line, verbatim:**

```
Mocks: when the request changes what a person sees, show it before the spec: publish an HTML mock with koda_publish_mock and revise it with koda_edit_mock (preferred for a change; koda_publish_mock with mockId replaces the whole file). A mock is one self-contained HTML file starting with <!doctype html>: inline CSS and scripts, images as data: URIs, no outside requests (they are blocked). Read this repository's real styles and components first, so the mock shows something the codebase can build. Put data-mock-id="<short-name>" on the elements a person would point at, and say in the mock where its data is invented.
```

- [ ] **Step 3: Run** `cd apps/api && bunx vitest run src/fleet/threads/thread-instructions.spec.ts` → PASS.

- [ ] **Step 4: Commit** `feat(api): describe the mock tools in thread instructions`

---

### Task 7: Web rules for the frame

**Files:**
- Create: `apps/web/lib/mock-types.ts`, `apps/web/lib/mock-frame.ts`
- Test: `apps/web/tests/lib/mock-frame.spec.ts`

**Interfaces:**
- Produces:
  - `MockDto`, `MockVersionDto` (the shapes of Task 5)
  - `MOCK_FRAME_POLICY: string` (the Global Constraints value), `MOCK_FRAME_SANDBOX = 'allow-scripts'`
  - `buildMockSrcdoc(html: string): string`
  - `MOCK_WIDTHS = [390, 768, 1280] as const`
  - `mockForCall(mocks: MockDto[], callId: string): { mock: MockDto; version: MockVersionDto } | null`
  - `isMockToolName(name: string): boolean` (true when the name is, or ends with `__` plus, `koda_publish_mock` or `koda_edit_mock`; ACP backends prefix tool names)

- [ ] **Step 1: Write the failing tests**

```ts
const META = `<meta http-equiv="Content-Security-Policy" content="${MOCK_FRAME_POLICY}">`;
it('puts the doctype then the policy first', () => {
  expect(buildMockSrcdoc('<!doctype html><html><body>x</body></html>')).toBe(`<!DOCTYPE html>${META}<html><body>x</body></html>`);
});
it.each([
  ['\uFEFF \n<!DOCTYPE HTML>\n<html>x</html>'],
  ['<!doctype html SYSTEM "about:legacy-compat"><html>x</html>'],
])('strips the mock\'s own doctype, whatever its form: %j', (input) => {
  const out = buildMockSrcdoc(input);
  expect(out.startsWith(`<!DOCTYPE html>${META}`)).toBe(true);
  expect(out.toLowerCase().match(/<!doctype/g)).toHaveLength(1);
});
it('keeps the policy first when the mock carries its own policy or a leading comment', () => {
  const out = buildMockSrcdoc('<!doctype html><!-- hi --><meta http-equiv="Content-Security-Policy" content="default-src *"><p>x</p>');
  expect(out.indexOf(META)).toBeLessThan(out.indexOf('default-src *'));
});
it('finds the version a tool call made, and none for an unknown call', ...)
it('recognises plain and prefixed mock tool names', () => {
  expect(isMockToolName('koda_edit_mock')).toBe(true);
  expect(isMockToolName('mcp__koda__koda_publish_mock')).toBe(true);
  expect(isMockToolName('koda_list_mocks')).toBe(false);
});
```

- [ ] **Step 2: Run to see them fail.** `cd apps/web && bunx jest tests/lib/mock-frame.spec.ts`

- [ ] **Step 3: Implement.** `buildMockSrcdoc` removes `/^\uFEFF?\s*<!doctype[^>]*>/i` and prepends `<!DOCTYPE html>` plus the meta. It does not parse or rewrite anything else.

- [ ] **Step 4: Run to see them pass.**

- [ ] **Step 5: Commit** `feat(web): add mock frame rules`

---

### Task 8: The viewer

**Files:**
- Create: `apps/web/composables/useMock.ts`, `apps/web/components/fleet/mocks/MockFrame.vue`, `apps/web/pages/[project]/mocks/[id].vue`
- Modify: `apps/web/i18n/locales/{en,zh}.json` (namespace `fleet.mocks`)
- Test: `apps/web/tests/components/mock-frame.spec.ts`, `apps/web/tests/pages/mock-viewer-page.spec.ts`

**Interfaces:**
- Consumes: Task 7; the three routes of Task 5 through `useApi` and `apiPath`.
- Produces:
  - `useMock(slug: string, mockId: string)` → `{ mock, version, html, state, selectVersion(n), refresh() }`, `state` one of `'loading' | 'ready' | 'expired' | 'notFound' | 'error'`. The version comes from the `?v=` query, else the latest.
  - `MockFrame` props `{ html: string; width: number | 'fit'; title: string }`.
  - Route `/<project>/mocks/<id>`.

- [ ] **Step 1: Write the failing tests**

```ts
// component
it('renders an iframe with sandbox exactly "allow-scripts" and the built srcdoc', () => {
  const frame = wrapper.get('iframe');
  expect(frame.attributes('sandbox')).toBe('allow-scripts');
  expect(frame.attributes('srcdoc')).toBe(buildMockSrcdoc(html));
  expect(frame.attributes('src')).toBeUndefined();
  expect(frame.attributes('referrerpolicy')).toBe('no-referrer');
});
it('never renders the mock with v-html', ...)                 // the wrapper's own DOM holds no element of the mock
it('applies the chosen width and labels the frame', ...)
// page
it('shows title, version select newest first, and the latest version by default', ...)
it('loads the version named by ?v=2 and writes ?v= when another is chosen', ...)
it('shows "This version was removed to save space" for an expired version, with the others still selectable', ...)
it('shows a not-found state for 404 and never an empty frame', ...)
it('links back to the thread the mock was made in', ...)
it('refetches when a live event of the mock\'s thread arrives and offers "v4 is ready" instead of switching by itself', ...)
```

- [ ] **Step 2: Run to see them fail.** `cd apps/web && bunx jest tests/components/mock-frame.spec.ts tests/pages/mock-viewer-page.spec.ts`

- [ ] **Step 3: Implement.** The content request reads the body as text (`responseType: 'text'`). Layout follows the "2 Viewer" screen of the reference mock (`docs/ux/mocks/mocks-feature-reference.html`) without its comment column, Comment, Approve and Send buttons: title, version select, width presets (`MOCK_WIDTHS` and Fit), the frame with its "Locked frame: no network, no koda access" label. Use existing tokens and shadcn components; the mobile layout stacks. Live events come from the composable the thread page already uses for its thread stream, pointed at `mock.threadId`.

- [ ] **Step 4: Run to see them pass,** then `cd apps/web && bun run lint && bun run type-check`.

- [ ] **Step 5: Commit** `feat(web): add the mock viewer`

---

### Task 9: Mocks in the thread

**Files:**
- Create: `apps/web/components/fleet/threads/ThreadMockCard.vue`, `apps/web/components/fleet/threads/ThreadMocksList.vue`, `apps/web/composables/useThreadMocks.ts`
- Modify: `apps/web/components/fleet/threads/ThreadMessage.vue`, `ThreadSpecPanel.vue`, `apps/web/pages/[project]/threads/[id].vue`, `apps/web/i18n/locales/{en,zh}.json`
- Test: `apps/web/tests/components/thread-mock-card.spec.ts`, additions to `tests/components/thread-message-images.spec.ts`'s sibling for messages and to `tests/pages/threads-detail-page.spec.ts`

**Interfaces:**
- Consumes: `mockForCall`, `isMockToolName` (Task 7); `GET projects/:slug/threads/:threadId/mocks`.
- Produces: `useThreadMocks(slug, threadId)` → `{ mocks, load() }`, loaded once by the thread page, reloaded on a thread live event, and passed down as a prop `mocks: MockDto[]` to `ThreadMessage` and `ThreadSpecPanel`.

- [ ] **Step 1: Write the failing tests**

```ts
it('shows a mock card outside the folded activity for a successful koda_publish_mock entry', ...)   // title, "v1", the note, link to /<project>/mocks/<id>?v=1
it('shows the card for koda_edit_mock with that call\'s version, not the latest', ...)
it('keeps the plain tool chip when the entry is an error or no version matches its callId', ...)
it('shows no card in a workspace thread', ...)
it('adds a Mocks tab to the spec panel with a count, listing title, latest version and last change', ...)
it('shows "No mocks yet. Ask the agent to show you." when the thread has none', ...)
it('reloads the list on a thread live event', ...)
```

- [ ] **Step 2: Run to see them fail.** `cd apps/web && bunx jest tests/components/thread-mock-card.spec.ts tests/pages/threads-detail-page.spec.ts`

- [ ] **Step 3: Implement.** The card follows the "1 Thread" screen of the reference mock, without the comment count and approved chip. The tool entry stays in the folded activity list as well, so nothing disappears from the audit view.

- [ ] **Step 4: Run to see them pass,** then `cd apps/web && bun run lint && bun run type-check`.

- [ ] **Step 5: Commit** `feat(web): show mocks in the thread`

---

### Task 10: Whole-feature gates

- [ ] **Step 1:** From the repo root: `bun run lint && bun run type-check && bun run test`. Expected: all pass.
- [ ] **Step 2:** `cd apps/api && bun run test:scoped test/integration/fleet/mocks.integration.spec.ts test/integration/fleet/mock-routes.integration.spec.ts`. Expected: PASS.
- [ ] **Step 3:** Add one Playwright journey `apps/web/tests/e2e/thread-mock.spec.ts` on the scripted runner (`tests/e2e/fixtures/scripted-runner.ts`): the scripted agent calls `koda_publish_mock`, then `koda_edit_mock`; the thread shows two cards; opening the second shows v2 in the frame; switching to v1 shows the first document; `page.frames()` of the mock frame has an opaque origin (`await frame.evaluate(() => origin)` is `'null'`) and `fetch('/api/auth/me')` inside it rejects.
- [ ] **Step 4:** Commit `test(web): add the thread mock journey`.
- [ ] **Step 5:** Stop. Opening a PR, deploying and a live check are the owner's calls.
