# mock-comments Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** People and agents comment on a mock, pinned to an element; comments have replies and a resolved state; a person hands the open comments to the thread's agent in one step.

**Architecture:** One new table (`MockComment`) and a comments service beside `MocksService`. People use HTTP routes; agents use three new `koda_*` tools. Inside the locked frame, koda's helper script gains a comment mode and draws numbered pins; it talks to the page only through `postMessage`, and the page never sends comment text into the frame. "Send to agent" composes one message on the server from the stored comments and sends it through the existing thread send path.

**Tech Stack:** NestJS 12 on Fastify, Prisma on PostgreSQL 16, Vitest (api); Bun (runner, untouched unless Task 6 finds a stream issue); Nuxt 4, Vue 3, Jest, Playwright (web).

**Spec:** `docs/superpowers/specs/2026-12-23-mock-artifacts-design.md`, section 5.5 and the `mock.comment` row of 5.8, plus the comment count on the card (5.3) and the pruning exemption (5.1). This is feature 2 of 6. Not in this plan: approval, the project Mocks page, the ticket card, rename/archive/delete, deleting other people's comments (`mock.manage`), live edit, workspace threads.

**Branch:** `feat/mock-comments`, cut from `main` after `mocks-core` is merged.

## Global Constraints

- Comment body 1..4000 characters. Replies are one level deep: a reply's parent is a top-level comment.
- An anchor is `{ mockElementId?: string, selector: string, text: string, x: number, y: number, frameWidth: number }`: `mockElementId` 1..64 of `[A-Za-z0-9_.:-]`; `selector` 1..500 characters; `text` 0..80 characters; `x`, `y` in 0..1; `frameWidth` an integer 1..10000. A comment about the whole mock has no anchor (null).
- At most 500 comments (replies included) per mock that are not deleted.
- The page never sends comment bodies, author names or any other koda data into the frame. It sends anchors and pin numbers only.
- The page accepts a frame message only when `event.source` is that frame's `contentWindow`, and treats every field as untrusted: unknown types are ignored, every field is type- and length-checked against the limits above before use.
- The frame's sandbox stays exactly `allow-scripts`, the content policy stays the first element, and `buildMockSrcdoc` still neither parses nor rewrites the mock.
- A comment body is rendered as text through the thread's existing Markdown renderer and sanitizer, never as raw HTML.
- Agent tool results that carry user-written text go through `ctx.data(...)`; a result must stay under the executor's result cap, so lists are paged.
- Comment tools are thread-only: never in `KODA_TOOL_DESCRIPTORS` (the MCP catalog), never offered to a WORKSPACE thread. None is `kind: 'write'`; `mock.comment` is a non-approvable key.
- Mock HTML still never travels in a stream line, an `AssistantToolCall.content` or an approval request. An anchor's `text` (at most 80 characters of visible mock text) may.
- This repository is public: no local paths, private links or deployment hostnames in code, tests or docs.
- API strings in `apps/api/src/i18n/{en,zh}`; web strings in `apps/web/i18n/locales/{en,zh}.json`. No emojis. No `console.log`. Never bare `bun test`.

## Decisions this plan makes beyond the spec

1. **A comment stores `version` (the number) and `mockId`, not a version row id.** Version rows can expire; the number stays meaningful.
2. **"Send to agent" is one API call** that composes the message text on the server from the stored comments, sends it through the same gate and service as `POST projects/:slug/threads/:id/messages`, and marks the comments sent only when the message was accepted. If the send is held for approval, nothing is marked.
3. **Resolve is allowed to anyone with `mock.comment`;** editing and deleting are for the author only in this feature.
4. **A version that carries an unresolved, undeleted top-level comment is not pruned** by the 50-version rule; the next oldest prunable version is taken instead. If none is prunable the publish still succeeds and nothing is pruned.
5. **Pins are drawn inside the frame by koda's helper,** as numbers in a fixed overlay; the page draws nothing over the frame.
6. **The selector** is a path of `tag:nth-of-type(n)` steps from `body` to the element, at most 30 steps (deeper elements anchor to their ancestor at depth 30).
7. **`koda_list_mock_comments` is paged at 20 top-level comments** with their replies; bodies longer than 500 characters are cut in the list with a marker.

## Review Focus

1. **A frame that lies:** a mock script posting a forged pick, a huge payload, wrong types, or a flood of messages. The page must ignore or bound all of it. Tests in Task 7 and Task 11.
2. **A comment whose element is gone in another version,** or whose `mockElementId` now names a different element: it must show under "From earlier versions" or on the new element, never vanish. Tests in Task 8 and Task 9.
3. **Send to agent twice at once, or while a turn is running,** or when the thread is archived or the send is refused: no comment marked sent without a message, no message without its comments marked. Tests in Task 5.
4. **Markdown and HTML in a comment body:** rendered through the sanitizer; a body of `<img src=x onerror=...>` shows as text. Test in Task 9.
5. **Deleting a comment that has replies,** resolving a reply, replying to a reply, replying to a deleted or resolved comment. Tests in Task 3.

---

### Task 1: Table and key

**Files:**
- Modify: `apps/api/prisma/schema.prisma` (after `MockVersion`), `apps/api/src/permissions/catalog.ts`, `apps/api/src/permissions/system-roles.ts`
- Create: `apps/api/prisma/migrations/<timestamp>_mock_comments/migration.sql` (timestamp after the latest existing migration)
- Test: the permission contract and role-matrix specs

**Interfaces:**
- Produces: model `MockComment`; key `mock.comment` (`'project'`, not ownable, in `NON_APPROVABLE_KEYS`).

- [ ] **Step 1: Add the model**

```prisma
model MockComment {
  id             String    @id @default(cuid())
  mockId         String
  version        Int
  parentId       String?
  authorType     String    // USER | AGENT
  authorId       String
  body           String    @db.Text
  anchor         Json?
  resolvedAt     DateTime?
  resolvedByType String?
  resolvedById   String?
  sentAt         DateTime?
  sentMessageId  String?
  createdAt      DateTime  @default(now())
  editedAt       DateTime?
  deletedAt      DateTime?

  mock   Mock          @relation(fields: [mockId], references: [id], onDelete: Cascade)
  parent MockComment?  @relation("MockCommentReplies", fields: [parentId], references: [id], onDelete: Cascade)
  replies MockComment[] @relation("MockCommentReplies")

  @@index([mockId, parentId, createdAt])
  @@index([mockId, resolvedAt])
}
```

Add `comments MockComment[]` to `Mock`.

- [ ] **Step 2: Key and roles.** `'mock.comment': 'project'` beside `mock.create`; into `NON_APPROVABLE_KEYS`; into `PENDING_SURFACE_KEYS` until Task 4 declares it. In `system-roles.ts` add `'mock.comment'` to every role list that names `'mock.create'` literally.
- [ ] **Step 3: Migration.** Table SQL from `prisma migrate diff`; one `UPDATE "Role"` per role of Step 2, in the shape of the `mocks_core` migration (append only when the role holds neither the key nor its `!` denial). Prove it with `migrate deploy` on a scratch schema of the test database.
- [ ] **Step 4: Run** `cd apps/api && bunx vitest run src/permissions` and the permission integration specs → PASS.
- [ ] **Step 5: Commit** `feat(api): add the mock comment table and permission key`

---

### Task 2: Pure comment rules

**Files:**
- Create: `apps/api/src/fleet/mocks/mock-comment-rules.ts`
- Test: `apps/api/src/fleet/mocks/mock-comment-rules.spec.ts`

**Interfaces:**
- Produces:
  - `MOCK_COMMENT_LIMITS = { bodyMax: 4000, perMock: 500, selectorMax: 500, textMax: 80, elementIdMax: 64, frameWidthMax: 10000, listPage: 20, listBodyMax: 500, sendMax: 50 } as const`
  - `type MockAnchor = { mockElementId?: string; selector: string; text: string; x: number; y: number; frameWidth: number }`
  - `parseAnchor(raw: unknown): { ok: true; anchor: MockAnchor | null } | { ok: false; field: string }` (`null` and `undefined` input give `anchor: null`)
  - `anchorLabel(anchor: MockAnchor | null): string` ("whole mock", or `<mockElementId or last selector step> "<text>"`)
  - `composeSendText(mock: { id: string; title: string }, comments: { id: string; version: number; anchor: MockAnchor | null; body: string }[]): string`

- [ ] **Step 1: Failing tests**

```ts
it('accepts a full anchor and drops unknown keys', () => {
  expect(parseAnchor({ mockElementId: 'row-avatar', selector: 'body > div:nth-of-type(1)', text: 'WK', x: 0.5, y: 0.25, frameWidth: 768, extra: 1 }))
    .toEqual({ ok: true, anchor: { mockElementId: 'row-avatar', selector: 'body > div:nth-of-type(1)', text: 'WK', x: 0.5, y: 0.25, frameWidth: 768 } });
});
it('treats null and undefined as "whole mock"', () => {
  expect(parseAnchor(null)).toEqual({ ok: true, anchor: null });
  expect(parseAnchor(undefined)).toEqual({ ok: true, anchor: null });
});
it.each([
  [{ selector: '', text: '', x: 0, y: 0, frameWidth: 1 }, 'selector'],
  [{ selector: 'a'.repeat(501), text: '', x: 0, y: 0, frameWidth: 1 }, 'selector'],
  [{ selector: 'a', text: 'x'.repeat(81), x: 0, y: 0, frameWidth: 1 }, 'text'],
  [{ selector: 'a', text: '', x: 1.01, y: 0, frameWidth: 1 }, 'x'],
  [{ selector: 'a', text: '', x: 0, y: NaN, frameWidth: 1 }, 'y'],
  [{ selector: 'a', text: '', x: 0, y: 0, frameWidth: 0 }, 'frameWidth'],
  [{ selector: 'a', text: '', x: 0, y: 0, frameWidth: 1.5 }, 'frameWidth'],
  [{ mockElementId: 'has space', selector: 'a', text: '', x: 0, y: 0, frameWidth: 1 }, 'mockElementId'],
  ['a string', 'anchor'],
  [[], 'anchor'],
])('refuses %j naming %s', (raw, field) => { expect(parseAnchor(raw)).toEqual({ ok: false, field }); });
it('labels anchors', () => {
  expect(anchorLabel(null)).toBe('whole mock');
  expect(anchorLabel({ mockElementId: 'row-avatar', selector: 'body > span:nth-of-type(2)', text: 'WK', x: 0, y: 0, frameWidth: 1 })).toBe('row-avatar "WK"');
  expect(anchorLabel({ selector: 'body > div:nth-of-type(1) > span:nth-of-type(2)', text: '', x: 0, y: 0, frameWidth: 1 })).toBe('span:nth-of-type(2)');
});
it('composes the message a send posts', () => {
  expect(composeSendText({ id: 'm1', title: 'Inbox row' }, [
    { id: 'c1', version: 3, anchor: null, body: 'Overall good.' },
    { id: 'c2', version: 3, anchor: { mockElementId: 'row-state', selector: 's', text: 'Needs you', x: 0, y: 0, frameWidth: 1 }, body: 'Use the primary colour.' },
  ])).toBe([
    '2 comments on the mock "Inbox row" (mock m1). Revise it with koda_edit_mock, reply to each with koda_reply_mock_comment, and resolve the ones your change answers with koda_resolve_mock_comment.',
    '',
    '1. [c1] v3, whole mock: Overall good.',
    '2. [c2] v3, row-state "Needs you": Use the primary colour.',
  ].join('\n'));
});
```

Also test: one comment says "1 comment"; a body's newlines are kept; the composed text for 50 comments of 4000 characters is cut per body so the whole stays at or under 30,000 bytes of UTF-8, each cut body ending with ` [cut; read it with koda_list_mock_comments]`.

- [ ] **Step 2: Run to see them fail.** `cd apps/api && bunx vitest run src/fleet/mocks/mock-comment-rules.spec.ts`
- [ ] **Step 3: Implement.** No regular expression built from input. The 30,000-byte budget is shared evenly: each body gets `floor((30000 - header and prefixes) / count)` bytes, cut at a code point.
- [ ] **Step 4: Run to see them pass.**
- [ ] **Step 5: Commit** `feat(api): add mock comment rules`

---

### Task 3: Comments repository and service

**Files:**
- Create: `apps/api/src/fleet/mocks/mock-comment.repository.ts`, `prisma-mock-comment.repository.ts`, `mock-comments.service.ts`
- Modify: `mocks.module.ts`, `mock.exception.ts` (new prefixes), `mocks.service.ts` (prune exemption), `apps/api/src/i18n/{en,zh}`
- Test: `mock-comments.service.spec.ts`, additions to `mocks.service.spec.ts`, `apps/api/test/integration/fleet/mock-comments.integration.spec.ts`

**Interfaces:**
- Consumes: Task 2; `MocksService.get(projectId, mockId)`; `AuditRecorder.audited`; `ThreadEventBus.publish`.
- Produces (`MockCommentsService`, exported by `MocksModule`):

```ts
type Actor = { type: 'USER' | 'AGENT'; id: string };
type CommentView = {
  id: string; mockId: string; version: number; parentId: string | null;
  author: Actor; body: string; anchor: MockAnchor | null;
  resolvedAt: Date | null; resolvedBy: Actor | null;
  sentAt: Date | null; createdAt: Date; editedAt: Date | null; deleted: boolean;
  replies: CommentView[];          // empty for a reply
};

list(projectId: string, mockId: string): Promise<CommentView[]>                    // top-level, oldest first, replies oldest first
counts(projectId: string, mockIds: string[]): Promise<Map<string, { open: number; unsent: number }>>
create(actor: Actor, projectId: string, mockId: string, input: { version: number; body: string; anchor?: unknown; parentId?: string }): Promise<CommentView>
edit(actor: Actor, projectId: string, commentId: string, body: string): Promise<CommentView>
remove(actor: Actor, projectId: string, commentId: string): Promise<void>
setResolved(actor: Actor, projectId: string, commentId: string, resolved: boolean): Promise<CommentView>
openUnsent(projectId: string, mockId: string, limit: number): Promise<CommentView[]>
markSent(commentIds: string[], messageId: string, at: Date): Promise<void>
```

- New `MockException` prefixes: `mocks.commentNotFound` (404), `mocks.commentInvalid` (400, `{ field }`), `mocks.commentNotYours` (403), `mocks.commentTooMany` (409), `mocks.commentVersion` (400).

- [ ] **Step 1: Failing unit tests**

```ts
it('creates a top-level comment on a version that exists, with a parsed anchor', ...)
it('refuses a version the mock never had with mocks.commentVersion', ...)
it('refuses an empty or 4001-character body with mocks.commentInvalid { field: "body" }', ...)
it('refuses a bad anchor with mocks.commentInvalid naming the field', ...)
it('creates a reply: same version as its parent, no anchor even if one is sent', ...)
it('refuses a reply to a reply, to a deleted comment, and to a comment of another mock with mocks.commentInvalid { field: "parentId" }', ...)
it('allows a reply to a resolved comment and leaves it resolved', ...)
it('refuses the 501st comment with mocks.commentTooMany', ...)
it('lets only the author edit; sets editedAt; refuses a deleted comment', ...)
it('soft-deletes: a deleted comment with replies stays in the list as deleted with an empty body; one without replies leaves the list', ...)
it('resolves and reopens a top-level comment, recording who; refuses a reply with mocks.commentInvalid { field: "commentId" }', ...)
it('counts open (unresolved, undeleted, top-level) and unsent per mock', ...)
it('answers mocks.notFound for a mock of another project and mocks.commentNotFound for a comment of another project', ...)
it('refuses create on an ARCHIVED mock with mocks.archived', ...)
it('publishes one thread event per change and writes an audit entry for create, resolve and delete', ...)
// mocks.service.spec additions
it('does not prune a version that carries an open comment and prunes the next oldest instead', ...)
it('prunes nothing when every older version carries an open comment', ...)
```

- [ ] **Step 2: Run to see them fail.**
- [ ] **Step 3: Implement.** `create` counts and inserts in one transaction that locks the `Mock` row. Events go to the mock's thread (`type: 'thread'`). Audit key `mock.comment`, resource type `mock-comment`, summaries carry ids and lengths, never the body.
- [ ] **Step 4: Run to see them pass.** Integration spec: two concurrent creates at 499 comments leave exactly 500; a delete cascades nothing (soft); deleting the mock row cascades the comments.
- [ ] **Step 5: Commit** `feat(api): add the mock comments service`

---

### Task 4: Comment routes

**Files:**
- Create: `apps/api/src/fleet/mocks/mock-comments.controller.ts`, `dto/mock-comment.dto.ts`
- Modify: `mocks.module.ts`, `mocks.controller.ts` and `dto/mock.dto.ts` (counts), `mock-read.service.ts`, `catalog.ts` (leave `PENDING_SURFACE_KEYS`), `openapi.json` by generation
- Test: `apps/api/test/integration/fleet/mock-comment-routes.integration.spec.ts`

**Interfaces:**
- Produces, all behind `ProjectMembershipGuard, RequiresGuard`, the mock's thread visible in the project scope (the check `MockReadService` already makes):
  - `GET projects/:slug/mocks/:mockId/comments` → `MockCommentDto[]` (`mock.read`)
  - `POST projects/:slug/mocks/:mockId/comments` body `{ version, body, anchor?, parentId? }` → 201 `MockCommentDto` (`mock.comment`)
  - `PATCH projects/:slug/mocks/:mockId/comments/:commentId` body `{ body }` (`mock.comment`)
  - `DELETE projects/:slug/mocks/:mockId/comments/:commentId` → 204 (`mock.comment`)
  - `PUT projects/:slug/mocks/:mockId/comments/:commentId/resolved` body `{ resolved: boolean }` (`mock.comment`)
- `MockCommentDto = { id, mockId, version, parentId, author: { type, id, name }, body, anchor, resolvedAt, resolvedBy: { type, id, name } | null, sentAt, createdAt, editedAt, deleted, replies }`; `name` is the user's or agent's display name, resolved in one batched read, `"Unknown"` when the principal no longer exists.
- `MockDto` gains `openComments: number` and `unsentComments: number`.

- [ ] **Step 1: Failing integration tests**

```ts
it('lists comments with replies and author names for a member holding mock.read', ...)
it('creates, edits, resolves, reopens and deletes through the routes', ...)
it('answers 403 for a member with mock.read but without mock.comment on every write route', ...)
it('answers 404 for a mock of another project, a mock whose thread is not visible, and a commentId of another mock', ...)
it('answers 403 mocks.commentNotYours when another member edits or deletes', ...)
it('answers 400 for a body that is not a string, a version that is not a positive integer, and a bad anchor', ...)
it('includes openComments and unsentComments in GET mocks/:mockId and in the thread mocks list', ...)
```

- [ ] **Step 2: Run to see them fail.**
- [ ] **Step 3: Implement.** The `:commentId` routes verify the comment belongs to `:mockId`. The actor is built from the principal (`isAgentPrincipal`).
- [ ] **Step 4: Run to see them pass,** then `bun run generate` from the repo root; commit `openapi.json`.
- [ ] **Step 5: Commit** `feat(api): add mock comment routes`

---

### Task 5: Send to agent

**Files:**
- Create: `apps/api/src/fleet/mocks/mock-comment-send.service.ts`
- Modify: `mock-comments.controller.ts`, `mocks.module.ts`, i18n
- Test: `mock-comment-send.service.spec.ts`, additions to the routes integration spec

**Interfaces:**
- Consumes: `MockCommentsService.openUnsent` / `markSent`; `composeSendText`; the thread send path used by `POST projects/:slug/threads/:id/messages` (`threads.controller.ts`, `sendMessage`: the route gate with key `thread.message.send` and `ThreadsService.sendMessage`).
- Produces: `POST projects/:slug/mocks/:mockId/comments/send` (requires `mock.comment` AND `thread.message.send`, checked like the message route checks its key) → `200 { sent: number, messageId: string }`, or the message route's own refusal passed through unchanged (403, 409 `threads.*`, an approval-pending answer).
- New prefixes: `mocks.nothingToSend` (409).

- [ ] **Step 1: Failing tests**

```ts
it('sends the oldest 50 open unsent top-level comments as one message and marks exactly those sent with the message id', ...)
it('uses a clientMessageId derived from the comment ids, so a repeated call is deduplicated by the thread and marks nothing twice', ...)
it('marks nothing when the thread refuses the message (archived thread, another principal\'s live session)', ...)
it('marks nothing and passes the pending answer through when the send is held for approval', ...)
it('answers 409 mocks.nothingToSend when no open unsent comment exists', ...)
it('two concurrent sends produce one message', ...)                                   // integration
it('answers 403 without thread.message.send even with mock.comment', ...)
```

- [ ] **Step 2: Run to see them fail.**
- [ ] **Step 3: Implement.** Lock the `Mock` row for the read of unsent comments, the send and the mark. The `clientMessageId` is `mock-send:` plus the first 32 hex characters of the SHA-256 of the sorted comment ids. Do not duplicate the message route's rules: call the same gate and service it calls; if they cannot be called from another module without exporting internals, extract the smallest shared function inside `threads/` and use it from both.
- [ ] **Step 4: Run to see them pass.**
- [ ] **Step 5: Commit** `feat(api): send a mock's open comments to the thread`

---

### Task 6: Agent tools for comments

**Files:**
- Modify: `apps/api/src/fleet/assistant/koda-mock-tool-descriptors.ts`, `tools/mock-tools.ts` (or a sibling `tools/mock-comment-tools.ts` if `mock-tools.ts` would pass 400 lines), `assistant.module.ts`, `apps/api/src/fleet/threads/thread-instructions.ts`
- Test: `tools/mock-comment-tools.spec.ts`, `koda-tool-descriptors.spec.ts`, `thread-instructions.spec.ts`

**Interfaces:**
- Produces descriptors, appended to `MOCK_TOOL_DESCRIPTORS` in this order: `KODA_LIST_MOCK_COMMENTS`, `KODA_REPLY_MOCK_COMMENT`, `KODA_RESOLVE_MOCK_COMMENT`.
  - `koda_list_mock_comments { mockId, open?: boolean, page?: integer >= 1 }` (key `mock.read`)
  - `koda_reply_mock_comment { commentId, body }` (key `mock.comment`; body 1..4000)
  - `koda_resolve_mock_comment { commentId }` (key `mock.comment`)
- List answer, exact shape: first line `mock <mockId>: <n> comments, page <p> of <q>`; then one fenced block (`ctx.data` over the joined text, each comment masked on its own line group before joining) with, per top-level comment, `[<id>] v<version> <open|resolved> by <author type>:<author id>, <anchorLabel>: <body>` and each reply indented two spaces as `[<id>] by <type>:<id>: <body>`; a body over 500 characters is cut and ends with ` [cut]`; a last line outside the fence `more: call koda_list_mock_comments with page <p+1>` only when more remain.
- Reply answers `reply <id> on comment <commentId>`; resolve answers `comment <commentId>: resolved`.
- `MOCK_TOOLS_LINE` gains, at the end: ` People comment on a mock; read them with koda_list_mock_comments, change what a comment asks with koda_edit_mock, reply with koda_reply_mock_comment, and resolve the ones your change answers with koda_resolve_mock_comment.`

- [ ] **Step 1: Failing tests:** offered to REPO and PROJECT, not WORKSPACE, not in the MCP catalog; none is `kind: 'write'`; each `parse` limit; the list shape for 0, 1, 20 and 21 top-level comments; a deleted comment with replies shows as `[deleted]`; a comment body shaped like `TOKEN="x` does not mask later comments' ids; `mocks.commentNotFound` maps to the executor's not-found answer; the tools refuse without a thread; a mock of another thread in the same project is readable and commentable (the keys are project-scoped) but the reply's actor is the caller.
- [ ] **Step 2: Run to see them fail.**
- [ ] **Step 3: Implement.** Check that the runner's stream redaction treats these three as ordinary tools: their names must not match the mock write or read rules (`koda_list_mock_comments` contains neither `koda_get_mock` nor a write name as a whole token). Add a runner unit test asserting that; change no runner code unless it fails.
- [ ] **Step 4: Run to see them pass,** plus `bunx vitest run src/fleet/assistant src/permissions`.
- [ ] **Step 5: Commit** `feat(api): add the koda mock comment tools`

---

### Task 7: Web protocol between page and frame

**Files:**
- Create: `apps/web/lib/mock-comment-types.ts`, `apps/web/lib/mock-frame-protocol.ts`
- Test: `apps/web/tests/lib/mock-frame-protocol.spec.ts`

**Interfaces:**
- Produces:
  - `MockCommentDto`, `MockAnchor` (mirroring Task 4 and Task 2)
  - Messages the page sends: `{ koda: 1, type: 'mode', commenting: boolean }`, `{ koda: 1, type: 'pins', pins: { n: number; mockElementId?: string; selector: string; x: number; y: number; hot: boolean }[] }`
  - Messages the frame sends: `{ koda: 1, type: 'ready' }`, `{ koda: 1, type: 'pick', anchor: MockAnchor }`, `{ koda: 1, type: 'pin', n: number }`, `{ koda: 1, type: 'placed', missing: number[] }`
  - `parseFrameMessage(data: unknown): FrameMessage | null` (null for anything that is not exactly one of the four, with every field inside the Global Constraints limits; `missing` at most 500 integers)
  - `pinsFor(comments: MockCommentDto[], hotId: string | null): { pins: PagePin[]; numberOf: Map<string, number> }` (open, undeleted, anchored top-level comments, numbered from 1 in list order)

- [ ] **Step 1: Failing tests:** each valid message parses; wrong `koda` value, unknown type, extra-long strings, `x` of 2, a 501-entry `missing`, a non-object, a string, `null` all give null; `pinsFor` skips resolved, deleted, unanchored and reply comments and never includes a body or an author in what it returns (assert the keys of every pin).
- [ ] **Step 2: Run to see them fail.** `cd apps/web && bunx jest tests/lib/mock-frame-protocol.spec.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run to see them pass.**
- [ ] **Step 5: Commit** `feat(web): add the mock frame message protocol`

---

### Task 8: The helper learns comment mode and pins

**Files:**
- Modify: `apps/web/lib/mock-frame.ts` (`MOCK_FRAME_HELPER`)
- Test: `apps/web/tests/lib/mock-frame.spec.ts`, `apps/web/tests/browser/mock-frame-comments.spec.ts` (new, real Chromium, same harness as the lock-down spec)

**Interfaces:**
- Consumes: the message shapes of Task 7 (the helper is a string of plain script; it re-implements the shapes, it cannot import).
- Behaviour, exact:
  - On load it posts `ready` to `parent`.
  - `mode` on: the cursor becomes a crosshair (a class on `documentElement`); the next click anywhere is cancelled (capture phase, before the mock's own handlers, `stopImmediatePropagation`), and a `pick` is posted with: the nearest ancestor-or-self `data-mock-id` value (if it fits the limits), the selector of the clicked element (Decision 6), its visible text cut to 80 characters with whitespace collapsed, the click position inside the element as fractions, and `window.innerWidth`. Mode turns itself off after one pick.
  - `pins`: removes its old overlay and draws one fixed-position numbered marker per pin whose element it finds (by `data-mock-id` first, then the selector), at the element's rectangle plus the fractions; repositions on scroll and resize; posts `placed` with the numbers it could not find. A click on a marker posts `pin`.
  - It ignores any message whose `source` is not `parent` or whose `koda` is not 1.
  - Link clicks are still cancelled as today.
  - It never throws out of a handler, never reads cookies, storage or the mock's form values, and contains no `</script`.

- [ ] **Step 1: Failing browser tests** (the page is served with the app's real header through `page.route`, the frame has the production attributes, as in the lock-down spec):

```ts
it('announces ready', ...)
it('in comment mode a click is not delivered to the mock and yields a pick with data-mock-id, selector, text and fractions', ...)   // the mock's own click counter stays 0
it('a click outside comment mode reaches the mock as usual', ...)
it('picks the nearest data-mock-id ancestor and the clicked element\'s own selector', ...)
it('draws one marker per pin, by data-mock-id first, then by selector', ...)
it('reports pins whose element is missing', ...)
it('a marker click posts its number', ...)
it('markers follow their element on scroll and resize', ...)
it('ignores a message from a child frame and a message without koda: 1', ...)
it('a mock that redefines document.querySelector or Element.prototype.closest cannot make the helper throw', ...)
it('the lock-down still holds with the larger helper: origin is null, fetch to the app rejects, location.href goes nowhere', ...)
```

- [ ] **Step 2: Run to see them fail.** `cd apps/web && bun run test:browser`
- [ ] **Step 3: Implement.** Capture the DOM functions it needs into local variables at start, before any mock script runs. The overlay is one element appended to `documentElement` with `pointer-events: none` except on markers, a very high `z-index`, and inline styles only.
- [ ] **Step 4: Run to see them pass,** then the Jest suite, type-check and lint.
- [ ] **Step 5: Commit** `feat(web): add comment mode and pins to the mock frame helper`

---

### Task 9: Comments in the viewer

**Files:**
- Create: `apps/web/composables/useMockComments.ts`, `apps/web/components/fleet/mocks/MockCommentList.vue`, `MockCommentItem.vue`, `MockCommentComposer.vue`
- Modify: `apps/web/components/fleet/mocks/MockFrame.vue`, `apps/web/pages/[project]/mocks/[id].vue`, `apps/web/i18n/locales/{en,zh}.json`
- Test: `apps/web/tests/composables/useMockComments.spec.ts`, `tests/components/mock-comment-list.spec.ts`, `tests/components/mock-frame.spec.ts`, `tests/pages/mock-viewer-page.spec.ts`

**Interfaces:**
- Consumes: Tasks 4, 5, 7, 8.
- `MockFrame` gains props `commenting: boolean`, `pins: PagePin[]` and emits `pick(anchor)`, `pin(n)`, `placed(missing)`, `ready()`. It owns the `message` listener and the `postMessage` calls; it validates with `parseFrameMessage` and compares `event.source` with its own iframe's `contentWindow`. It posts with target origin `'*'` (the frame's origin is opaque) and never includes anything but the Task 7 shapes.
- `useMockComments(slug, mockId)` → `{ comments, load(), create(input), reply(parentId, body), edit(id, body), remove(id), setResolved(id, resolved), send(), state }`; reloads on the mock thread's `thread` live event; a 403 on a write shows a message and changes nothing locally.
- Layout: the "2 Viewer" screen of `docs/ux/mocks/mocks-feature-reference.html`, now with its comment column, the Comment button and the Send button; still no Approve button and no menu.

- [ ] **Step 1: Failing tests**

```ts
it('Comment turns comment mode on; a pick opens the composer with the anchor label; saving posts { version, body, anchor } for the version on screen', ...)
it('"Comment on the whole mock" opens the composer with no anchor', ...)
it('lists open comments numbered as their pins, resolved ones under a Resolved tab', ...)
it('moves a comment whose pin the frame reports missing under "From earlier versions" with a link to its version', ...)
it('renders a body of "<img src=x onerror=alert(1)>" as text and a Markdown list as a list', ...)
it('a reply box under a comment posts parentId; a deleted comment with replies shows "deleted"', ...)
it('only the author sees Edit and Delete; everyone with the key sees Resolve', ...)
it('hides every write control without mock.comment', ...)
it('Send shows the unsent count, is disabled at zero, when the thread is archived, and without thread.message.send; after a send the comments show "sent"', ...)
it('a send held for approval says so and leaves the comments unsent', ...)
it('ignores a message event whose source is not the frame\'s window', ...)
it('never posts a comment body or an author to the frame', ...)                       // spy on postMessage, assert payload keys
it('shows "The mock did not start. Reload." when no ready message arrives within 3 seconds', ...)
```

- [ ] **Step 2: Run to see them fail.**
- [ ] **Step 3: Implement.** The body goes through the same Markdown function and sanitizer the thread transcript uses (`renderThreadMarkdown`). On a phone width the comment column becomes a sheet.
- [ ] **Step 4: Run to see them pass,** then `bun run lint && bun run type-check`.
- [ ] **Step 5: Commit** `feat(web): comment on a mock`

---

### Task 10: Counts in the thread

**Files:**
- Modify: `apps/web/lib/mock-types.ts`, `apps/web/components/fleet/threads/ThreadMockCard.vue`, `ThreadMocksList.vue`, i18n
- Test: `tests/components/thread-mock-card.spec.ts`, the mocks list spec

- [ ] **Step 1: Failing tests:** the card and the list row show "2 open" when `openComments` is 2 and nothing when it is 0; the card's `aria-describedby` text includes the count.
- [ ] **Step 2 to 4:** implement, run, lint, type-check.
- [ ] **Step 5: Commit** `feat(web): show open comment counts on mocks in the thread`

---

### Task 11: Whole-feature gates

- [ ] **Step 1:** From the repo root: `bun run lint && bun run type-check && bunx turbo test --concurrency=1`. Expected: all pass.
- [ ] **Step 2:** `cd apps/api && bun run test:scoped` on the three mock integration specs of this feature. Expected: PASS.
- [ ] **Step 3:** `cd apps/web && bun run test:browser`. Expected: PASS, with the two `KNOWN GAP` tests as before.
- [ ] **Step 4:** Extend the journey `apps/web/tests/e2e/thread-mock.spec.ts`: on version 2, turn on Comment, click an element in the frame, save a comment, see pin 1 in the frame and the comment in the list; press Send; the thread shows a message that starts with "1 comment on the mock"; the scripted agent replies and resolves through the tool route; the viewer shows the reply and the comment under Resolved. Commit `test(web): extend the thread mock journey with comments`.
- [ ] **Step 5:** Add `.changeset/mock-comments.md` (api and web, patch) describing the feature for a person upgrading. Commit.
- [ ] **Step 6:** Stop. Opening a PR, deploying and a live check are the owner's calls.
