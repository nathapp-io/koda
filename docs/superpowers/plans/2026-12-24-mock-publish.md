# mock-publish Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When a thread's worktree is published, the approved version of each of the thread's active mocks is written to `.nax/features/<feature>/mocks/<slug>.html` and committed with the spec; a newly approved version makes the worktree "unpublished" again.

**Architecture:** The API computes, per worktree, the *mock set* (the approved version of every ACTIVE mock of the thread) and its digest. A publish carries the set to the runner, on both publish paths. The runner fetches each file by id over a lease-fenced route, checks its hash, writes the directory to match the set, and lets the existing publish step commit it. It echoes the digest in the `published` line only when every file is in the commit; the API then records the digest on the worktree. "Unpublished" becomes: files written, or spec ahead, or the current digest differs from the recorded one. A runner capability flag keeps older runners working.

**Tech Stack:** `packages/fleet-protocol` (types and pure rules), NestJS 12 / Prisma / Vitest (api), Bun (runner), Nuxt 4 / Jest (web).

**Spec:** `docs/superpowers/specs/2026-12-23-mock-artifacts-design.md`, section 6.1. This is the first half of feature 5. Not in this plan (the second half, `mock-flow-checks`): `Mock.targetRepoIds` and the `UI impact` default, the `UI impact` line, the Start flow notice, the PRD review facts, the `mock-data` sentence. Not in any plan yet: stating mock paths to the REVIEW step, which runs `nax bot review <pr>` and takes no text input.

**Branch:** `feat/mock-publish`, cut from `main` after `mock-approval-manage` is merged.

## Global Constraints

- The committed file is the mock exactly as stored: the bytes of the approved version, without the policy or helper the web adds for display. Its sha256 is the stored `MockVersion.sha256`.
- Path: `.nax/features/<feature>/mocks/<slug>.html`. `<slug>` matches `^[a-z0-9]+(?:-[a-z0-9]+)*$`, 1..60 characters (the mock slug rule). The runner validates it again; it never builds a path from an unvalidated value.
- No mock HTML travels in a job payload, a command row, a stream line or an audit entry. The payload names each mock by `{ id, slug, version, sha256, bytes }`; the runner fetches the bytes by id.
- The fetch route is runner-authenticated and lease-fenced exactly like the thread image route, and serves a version only when it is the approved version of an ACTIVE mock of the job's own thread.
- A mock is untrusted, model-written HTML. The runner never executes, parses or rewrites it. It writes bytes, at most 524,288 per file.
- The worktree is agent-writable: before writing, the runner refuses (publishes without mocks) if `.nax`, `.nax/features`, `.nax/features/<feature>` or `.../mocks` exists and is not a real directory (a symlink or a file), and it removes only regular files named `<slug>.html` directly inside `.../mocks`.
- Which mocks: every ACTIVE mock of the thread with an approved version, for every worktree of the thread (target repositories come with the second half). A WORKSPACE thread or a thread without a worktree publishes no mocks.
- A flow that is already running keeps the files it started with: nothing here touches a flow's checkout.
- An older runner without the capability still publishes; mocks are skipped and the bar says so. Nothing a new API sends may make an older runner refuse a publish.
- `FLEET_PROTOCOL_VERSION` is not bumped: every addition is optional and capability-gated. The API imports from `@nathapp/fleet-protocol` with `import type` only.
- This repository is public: no local paths, private links, deployment hostnames or real people's names in code, tests, fixtures or docs.
- API strings in `apps/api/src/i18n/{en,zh}`; web strings in `apps/web/i18n/locales/{en,zh}.json`. No emojis. No `console.log`. Never bare `bun test`. Never edit generated files. After a controller or DTO change run `bun run generate` and commit `openapi.json`.

## Decisions this plan makes beyond the spec

1. **The worktree records a digest, not a list.** `ThreadWorktree.publishedMockSetSha256` is the digest of the set last committed. The digest of the empty set is a fixed constant, and a null column means "never published a set", which equals the empty set. Cost if wrong: the bar cannot say *which* mock changed, only that one did.
2. **Digest definition:** sha256 (hex) of the UTF-8 text made of one line per mock, `<slug>\t<sha256>\n`, sorted by slug. Version numbers and ids are left out, so re-approving identical bytes is not a change. The API computes it; the runner only echoes what it was sent.
3. **The runner echoes the digest only when every file of the set is present in the published commit** (`git cat-file -e <sha>:<path>` for each). A repository that ignores `.nax/` therefore never reports mocks as published.
4. **When mocks cannot be written, the publish still succeeds without them** and the `published` line carries `mockSkip: '<reason>'` instead of the digest. Reasons: `unsupported` (API-side: the runner lacks the capability, so no set was sent), `fetch_failed`, `checksum_mismatch`, `unsafe_path`, `not_committed`. The API stores the reason and the digest it was for on the worktree; the bar shows one line and stops asking for another publish for that same digest. Cost if wrong: a spec can go into development without its mock after a visible notice, instead of the publish failing.
5. **A mock-only change is publishable.** In read mode, "nothing to publish" no longer refuses when the mock set differs from the recorded digest.
6. **Slugs are unique per thread already, and the directory is per feature, so there is no collision inside one worktree.**
7. **Stale files are removed by the same step:** a `<slug>.html` in the directory that the set does not name is deleted (unapproved, archived, deleted or renamed-slug mocks), which the publish stages as a removal.
8. **One new runner permission key, `runner.mock.read`,** beside `runner.image.read`.
9. **Capability flag `threadMocks`** on the runner's capabilities, set unconditionally by this runner version.

## Review Focus

1. **A hostile worktree:** `.nax/features/<feature>/mocks` is a symlink to outside the worktree, or a file; a slug of `../x`; a set naming the same slug twice. Nothing is written outside the directory, and the publish goes on without mocks with `mockSkip: 'unsafe_path'`. Tests in Task 5.
2. **Approval changes between dispatch and commit:** the set in the payload is what was approved at dispatch. The fetch route refuses a version that is no longer the approved one; the publish then skips mocks (`fetch_failed`) and the worktree stays unpublished, so the next publish carries the new set. No half-written set is echoed. Tests in Task 3 and Task 5.
3. **An older runner or an older line:** a `published` line without the new fields leaves the mock columns untouched and marks nothing; a payload without `mocks` makes the runner leave the directory alone. Tests in Task 4 and Task 5.
4. **Removal:** the last approved mock is withdrawn, archived or deleted. The set is empty, the directory's files are removed and committed, and the digest recorded is the empty-set constant. Tests in Task 2 and Task 5.
5. **Limits:** 200 active approved mocks. The payload, the `published` line and the path list stay inside their limits, or the publish refuses before changing HEAD as it does today. Tests in Task 4 and Task 5.

---

### Task 1: Protocol types and pure rules

**Files:**
- Modify: `packages/fleet-protocol/src/threads.ts`, `src/thread-doc-paths.ts`, `src/index.ts` (capabilities), their specs
- Create: `packages/fleet-protocol/src/thread-mocks.ts` and its spec

**Interfaces (produces):**
- `export interface ThreadMockRef { id: string; slug: string; version: number; sha256: string; bytes: number }`
- `export interface ThreadMockSet { sha256: string; mocks: ThreadMockRef[] }`
- `export const THREAD_MOCK_LIMITS = { maxMocks: 200, maxFileBytes: 524_288, slugMaxChars: 60 } as const`
- `export function isThreadMockSlug(value: unknown): value is string` (the slug rule above)
- `export function threadMockPath(feature: string, slug: string): string` (`.nax/features/<feature>/mocks/<slug>.html`)
- `export function isThreadMockPath(path: string, feature: string): boolean` (exactly five segments, the slug rule, `.html`)
- `export function parseThreadMockSet(value: unknown): ThreadMockSet | null` (object with a 64-hex `sha256` and at most 200 refs; each ref: id 1..64 of `[A-Za-z0-9_-]`, valid slug, integer version 1..2147483647, 64-hex sha256, integer bytes 1..524288; duplicate slugs or ids give null; unknown keys ignored)
- `export type ThreadMockSkipReason = 'unsupported' | 'fetch_failed' | 'checksum_mismatch' | 'unsafe_path' | 'not_committed'`
- `ThreadAssign`'s thread block and `ThreadPublishPayload` gain optional `mocks?: ThreadMockSet`.
- The `published` line type gains optional `mockSetSha256?: string` and `mockSkip?: ThreadMockSkipReason` (never both).
- Runner capabilities gain `threadMocks?: true`.
- `isAllowedThreadDocPath` is NOT widened. Publish uses `isThreadMockPath` beside it (Task 5).

- [ ] **Step 1: Failing tests** for each function: valid and invalid slugs (`a`, `a-b`, `A`, `a--b`, `-a`, `a.`, 61 characters, `../x`); `isThreadMockPath` accepts `.nax/features/f/mocks/inbox-row.html` and refuses a sixth segment, another feature, `.htm`, `mocks/x.html` under `docs`; `parseThreadMockSet` on a good set, 201 refs, a duplicate slug, a bad hash, a non-integer version.
- [ ] **Step 2:** Run the package's tests. Expected: FAIL.
- [ ] **Step 3:** Implement. Pure, no I/O.
- [ ] **Step 4:** Run the package's tests and type-check. Expected: PASS.
- [ ] **Step 5:** Commit `feat(protocol): describe the mocks a thread publish carries`

### Task 2: The mock set and the "unpublished" rule in the API

**Files:**
- Modify: `apps/api/prisma/schema.prisma` (`ThreadWorktree`), `apps/api/src/fleet/mocks/mock.repository.ts`, `prisma-mock.repository.ts`, `mocks.service.ts`, `apps/api/src/fleet/threads/domain/thread-worktree.domain.ts` and the thread DTO and mapper that expose a worktree, the repository's `publish` guard (`prisma-chat-thread.repository.ts`, the `threads.nothingToPublish` refusal), `mocks.module.ts` / thread module wiring
- Create: `apps/api/prisma/migrations/20270206090000_worktree_mock_set/migration.sql`, `apps/api/src/fleet/mocks/mock-set.ts` and its spec
- Test: unit specs beside each; `apps/api/test/integration/fleet/mock-publish-set.integration.spec.ts`

**Interfaces:**
- Columns on `ThreadWorktree`: `publishedMockSetSha256 String?`, `mockSkipReason String?`, `mockSkipSetSha256 String?`.
- `mock-set.ts` (pure): `EMPTY_MOCK_SET_SHA256` (the digest of the empty text), `mockSetOf(mocks: readonly { id; slug; version; sha256; bytes }[]): ThreadMockSet` (sorted by slug, digest per Decision 2), `mocksAhead(current: string, worktree: { publishedMockSetSha256: string | null; mockSkipSetSha256: string | null }): boolean` (true when `current` differs from the published digest, null read as the empty constant, and also differs from `mockSkipSetSha256`).
- `MockRepository.listApproved(threadId: string): Promise<{ id; slug; version; sha256; bytes }[]>`: ACTIVE mocks with an approved version whose `MockVersion` row is not expired, joined in one query.
- `MocksService.publishSet(threadId: string): Promise<ThreadMockSet>`.
- Worktree DTO gains `mocksAhead: boolean` and `mockSkipReason: string | null` (null unless `mockSkipSetSha256` equals the current digest). `worktreeHasUnpublishedWork` takes the mock term into account, so `worktree.unpublished` and the archive refusal follow it.
- The read-mode guard: a publish with no written paths is allowed when `mocksAhead` is true for that worktree.

- [ ] **Step 1: Failing tests.** `mockSetOf`: order-independent, the empty constant, identical bytes under a new version give the same digest. `mocksAhead`: null published and empty current is false; null published and one mock is true; published equal is false; skipped equal is false; skipped for an older digest is true. Mapper: `mocksAhead` and `mockSkipReason` per the rule. Guard: read mode, no written paths, mocks ahead, publish is accepted; mocks not ahead, `threads.nothingToPublish`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. Reading a thread's detail must add one query for the thread, not one per worktree.
- [ ] **Step 4: Integration spec:** approve a version, the worktree reads `mocksAhead: true`; set the published column to the current digest, false; approve another version with different bytes, true again; withdraw, true (the set is now empty and the column holds a non-empty digest); archive the mock, same; a thread with two worktrees reports the same set for both.
- [ ] **Step 5:** `bun run generate`; run the unit suite and the integration spec. Expected: PASS.
- [ ] **Step 6:** Commit `feat(api): compute a thread's mock set and count it as unpublished work`

### Task 3: The runner's fetch route

**Files:**
- Create: `apps/api/src/fleet/mocks/runner-thread-mocks.controller.ts`, `runner-thread-mocks.service.ts`, specs
- Modify: `mocks.module.ts`, `apps/api/src/permissions/catalog.ts` (key `runner.mock.read`, entered exactly as `runner.image.read` is), `openapi.json`
- Test: `apps/api/test/integration/fleet/runner-thread-mocks.integration.spec.ts`

**Interfaces:**
- `GET fleet/runner/jobs/:jobId/thread-mocks/:mockId/versions/:version?leaseEpoch=`, decorated and guarded as `threads/images/runner-thread-images.controller.ts` is (`@RunnerRoute()`, `@RunnerRouteRefusesUsers()`, `RequiresGuard`, `@Requires('runner.mock.read')`), answering `application/octet-stream` with the stored bytes.
- `RunnerThreadMocksService.readForRunner(runnerId: string, jobId: string, leaseEpochRaw: string, mockId: string, versionRaw: string): Promise<Readable>` following `ThreadImagesService.readForRunner` step for step: lock the job, THREAD kind, the fence (`fence.holds`, else `fence.abandon`), ASSIGNED or RUNNING. Then: the mock belongs to the job's thread, is ACTIVE, and `version` equals its `approvedVersion`; otherwise 404 with the same key the image route uses for a foreign image.

- [ ] **Step 1: Failing unit tests:** each refusal (wrong runner, stale epoch abandons, terminal job, another thread's mock, an archived mock, a version that is not the approved one, a malformed version) and the happy path.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. The catalog's contract specs will name any further table the new key needs; add what they demand.
- [ ] **Step 4: Integration spec** over HTTP with a runner key: bytes equal the stored version and hash to `MockVersion.sha256`; a user JWT is refused; approving another version makes the old one 404.
- [ ] **Step 5:** `bun run generate`; run the specs and the permission contract specs. Expected: PASS.
- [ ] **Step 6:** Commit `feat(api): let a runner fetch a thread's approved mock`

### Task 4: Carry the set on both publish paths, and record the result

**Files:**
- Modify: `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` (`publish`: the live `THREAD_PUBLISH` command payload), `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts` (the ASSIGN `thread` block for a PUBLISH turn), `apps/api/src/fleet/threads/ingest/thread-line.ts` (parse the two new fields), `ingest/thread-write-fold.ts`, `ingest/prisma-thread-ingest.repository.ts` (`worktreePatchData`), the runner-capability read both paths already use
- Test: unit specs beside each; additions to the existing publish and ingest integration specs

**Interfaces:**
- Consumes: `MocksService.publishSet`, `ThreadMockSet`, the `threadMocks` capability.
- A publish for a worktree whose target runner has `threadMocks` carries `mocks: ThreadMockSet` (also when the set is empty, so removals happen). Without the capability no `mocks` key is sent, and the API records the skip itself when the `published` line arrives: `mockSkipReason: 'unsupported'`, `mockSkipSetSha256` = the digest computed at that moment.
- A parsed `published` line gains `mockSetSha256?: string` (64 hex) and `mockSkip?: ThreadMockSkipReason`; a line with both, or a malformed value, is treated as having neither (the rest of the line is still accepted).
- On a `published` line for a worktree: `mockSetSha256` sets `publishedMockSetSha256` and clears both skip columns; `mockSkip` sets `mockSkipReason` and sets `mockSkipSetSha256` to the digest that was SENT for that publish; neither field leaves all three columns unchanged, except the `unsupported` case above.
- The digest that was sent must be known at ingest: store it where the publish's own data already lives (the `FleetThreadTurn` row for the job path, the command row for the live path); do not recompute it at ingest, because approval may have changed since.

- [ ] **Step 1: Failing tests:** the ASSIGN block and the command payload with and without the capability, with an empty set, with 200 mocks (the payload stays under the command and assign size limits in place; if a limit is hit, the publish is refused with the existing oversize refusal before anything is sent); the line parser on each field combination; the fold and patch for the four outcomes; `unsupported` recorded.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4: Integration:** a publish, then a `published` line echoing the digest: the worktree reads `mocksAhead: false`; a line with `mockSkip: 'fetch_failed'`: `mockSkipReason` shows and `mocksAhead` is false for that digest and true again after another approval; an old-style line changes nothing.
- [ ] **Step 5:** Run the unit suite, the thread and mock integration specs. Expected: PASS.
- [ ] **Step 6:** Commit `feat(api): send the mock set with a publish and record what the runner committed`

### Task 5: The runner writes the mocks

**Files:**
- Create: `apps/runner/src/thread/mocks/thread-mock-sync.ts`, its spec
- Modify: `apps/runner/src/sync/http.ts` (`getThreadMock`), `apps/runner/src/daemon/daemon.ts` (wire the fetcher as the image fetcher is wired), `apps/runner/src/supervisor/assign-parser.ts` (read `thread.mocks` with `parseThreadMockSet`), `apps/runner/src/thread/thread-live-publish.ts` (`readPublishRequest` accepts `mocks`), `apps/runner/src/thread/thread-action-run.ts` and the live publish path (call the sync before `publishThreadDocs`), `apps/runner/src/thread/thread-publish.ts` (accept `isThreadMockPath` paths in every mode; report which mock paths are in the commit), `apps/runner/src/thread/thread-event-writer.ts` and `thread-published-line.ts` (the two new line fields, counted by `publishedLineFits`), `apps/runner/src/capabilities/nax-probe.ts` (`threadMocks: true`)
- Test: specs beside each; a runner integration case beside the existing thread publish one

**Interfaces:**
- `getThreadMock(input: { jobId: string; leaseEpoch: number; mockId: string; version: number; signal?: AbortSignal }): Promise<Uint8Array>`, shaped as `getThreadImage`, refusing a body over 524,288 bytes while reading.
- `syncThreadMocks(input: { worktree: string; feature: string; set: ThreadMockSet; fetch: (ref: ThreadMockRef) => Promise<Uint8Array>; signal?: AbortSignal }): Promise<{ ok: true; paths: string[] } | { ok: false; reason: Exclude<ThreadMockSkipReason, 'unsupported' | 'not_committed'> }>`.
  - Order: check the directory chain (Global Constraints); fetch every ref and check its sha256 and byte length BEFORE touching the directory, so a failure leaves the worktree as it was; create the directory; write each file through a temporary name in the same directory and rename; remove regular `<slug>.html` files the set does not name. An empty set with no directory does nothing.
  - On `ok: false` nothing in the worktree has changed.
- Publish: `publishThreadDocs` treats a dirty path that `isThreadMockPath` accepts like an allowed doc path (staged in read mode too, and a missing one staged as a removal). After the commit it checks each of the set's paths with `git cat-file -e <sha>:<path>`; all present (or an empty set) gives `mockSetSha256: set.sha256` on the result, otherwise `mockSkip: 'not_committed'`. A failed sync gives its reason as `mockSkip`. No set in the payload gives neither field.
- The publish's own outcomes (`repo_busy`, `branch_moved`, `git_error`) are unchanged. The sync runs under the same repository mutex as the publish.

- [ ] **Step 1: Failing tests** for `syncThreadMocks` with a temporary directory: writes exactly the set; rewrites a changed file; removes a stale `old.html` and leaves `notes.md` and a subdirectory alone; refuses when `mocks` is a symlink, when `.nax/features/<feature>` is a file, on a slug `../x` (cannot come out of `parseThreadMockSet`, tested directly), on a checksum mismatch, on a fetch that throws, on an over-long body; on each refusal the directory is byte-for-byte as before. Publish: a mock path is committed in read mode; a removal is committed; a repository whose `.gitignore` lists `.nax/` yields `mockSkip: 'not_committed'`; a publish without a set leaves an existing `mocks` directory alone. Parser tests for the assign block and the live request (a payload with `mocks` is accepted; a malformed set is `bad_payload`).
- [ ] **Step 2:** Run the runner's tests. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Runner integration: a publish job with a two-mock set against the fake API commits both files with the stored bytes and writes a `published` line carrying the digest; a second publish with an empty set commits their removal.
- [ ] **Step 5:** Run the runner unit and integration tests, type-check, lint. Expected: PASS.
- [ ] **Step 6:** Commit `feat(runner): write a thread's approved mocks into the worktree at publish`

### Task 6: Web: the bar and the viewer

**Files:**
- Modify: `apps/web/lib/thread-flow-bundle.ts` (`bundleBarState`), `apps/web/lib/thread-spec-panel.ts`, the web thread types, `apps/web/components/fleet/threads/ThreadSpecApprovalBar.vue`, `apps/web/components/fleet/mocks/MockApprovalBar.vue`, i18n
- Test: the specs of each

**Interfaces:**
- Consumes: `worktree.mocksAhead`, `worktree.mockSkipReason`.
- `bundleBarState` answers `'publish'` also when `mocksAhead` is true. The bar's reason line for that case: "An approved mock has changed since the last publish." For a skip: one line per reason under `fleet.threads.bar.mockSkip.<reason>` (for `unsupported`: "The runner that published cannot write mocks. Update the runner, then publish again."; for `not_committed`: "The repository ignores `.nax/`, so the mocks were not committed."), shown in place of the publish demand for that digest.
- `MockApprovalBar`: after an approve or a withdraw, one line "Publish the thread to commit this to the repository." with a link to the thread. No publish action in the viewer.

- [ ] **Step 1: Failing tests:** the state function for each combination of written paths, spec ahead, mocks ahead and skip; the bar's line per reason; the viewer hint appears only after a change made on this page.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Web unit suite, type-check, lint. Expected: PASS.
- [ ] **Step 5:** Commit `feat(web): ask for a publish when an approved mock has changed`

### Task 7: Instructions, documents, gates

**Files:**
- Modify: `apps/api/src/fleet/threads/thread-instructions.ts` (and its spec), `docs/superpowers/specs/2026-12-23-mock-artifacts-design.md`, `.nax/mono/apps/runner/context.md` if it lists the thread publish behaviour
- Create: `.changeset/mock-publish.md`

- [ ] **Step 1:** One sentence added to the mock block of the thread instructions, a fact: "An approved mock is committed at publish as `.nax/features/<feature>/mocks/<slug>.html`; when you write the spec, name that path in each story the mock covers." With its spec assertion, and a check that the instruction text stays inside the limit the builder enforces.
- [ ] **Step 2:** Design document: a "Build amendments (mock-publish)" block with Decisions 1 to 9 in one line each, the split of feature 5 into two plans, and the open point that the REVIEW step takes no text input.
- [ ] **Step 3:** Answer the design's "Builder: confirm" question for 6.1 with evidence, in the report and in that block: can a nax implementer session and the review job read `.nax/features/<feature>/mocks/*.html` (this repository's `.naxignore` lists `.nax/`; find out what that excludes: scans only, or explicit reads too). Read nax's documentation or source if it is available locally; do not run `nax run` or `nax plan`. If it cannot be settled by reading, say so plainly.
- [ ] **Step 4:** Changeset: minor for api, web and runner; the migration named; the capability flag named; "runners must be updated to write mocks; an older runner still publishes".
- [ ] **Step 5: Gates,** each with its command and counts: `bun run lint`, `bun run type-check`, `bunx turbo test --concurrency=1` at the root; the mock and thread integration specs; the runner integration tests; the browser specs for the frame (65 of 65, the frame is unchanged).
- [ ] **Step 6:** Commit `docs: record how approved mocks reach the repository` and `chore: changeset for mock publish`
