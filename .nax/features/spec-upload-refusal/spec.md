# SPEC: Show a refused spec upload on the worktree and in the spec panel

Closes: #697

## Summary

When a thread worktree's spec file cannot be stored as a draft, say so on the worktree row and in the spec panel. The
runner reports its own refusals (the file is over 256 KiB, is not storable text, or cannot be read safely) to the
existing job-scoped spec-version route as a small refusal report. The API also records its own `too_large` and
`hash_mismatch` refusals of a content upload. `ThreadWorktree` keeps the last refusal (reason, bytes, time) and
clears it on the next accepted upload. `ThreadWorktreeDto` carries it as `specRefusal`. The web app shows one line on
the worktree row and one note in the spec panel, for example "The spec file is too large to show (293 KiB, limit 256
KiB)."

## Motivation

Today a refused upload is only a runner log line (`thread spec is too large to upload`, `thread spec upload
refused`) or the route's `{ ok: false, reason }` answer, which the runner logs. The spec panel keeps showing the last
stored draft, or nothing at all when the first draft was refused, and the person cannot tell why the panel is behind
the file on disk. #697 is the second half of finding A-L5 of the v0.5.14 review; the first half shipped in
`review-deferred-lows`.

The owner ruled on 2026-12-19: the runner reports through the existing upload route (not a new transcript line); the
shown causes are `too_large` (with size and limit), `not_text`, `unreadable` and the API's `hash_mismatch`; the next
accepted upload clears the note.

## Design

### Approach

One stored refusal per worktree, written in the same transaction and under the same worktree row lock as a stored
draft:

```
runner pass (per worktree)                         API route POST fleet/runner/jobs/:jobId/thread-spec-versions
  open refused: too-large  ──report too_large+bytes──▶  body { repoId?, refused: { reason, bytes? } }
  open refused: symlink | not-file | refused-path ──report unreadable──▶   fences (unchanged) → resolve live worktree
  not storable text  ──report not_text+bytes──▶          → lockLatest → setRefusal(worktreeId, refusal) → { ok: true }
  readable + storable  ──content upload──▶            body { repoId?, sha256, content }
                                                        see "Content upload order" below
                                                        accepted (created true or false): setRefusal(worktreeId, null)
```

### Content upload order

`RunnerThreadSpecVersionService.store` judges a content upload in this order:

1. The fences, unchanged (job lock, lease, THREAD job, RUNNING, SESSION turn).
2. Size, then digest, computed but not yet answered: the first that fails is the pending refusal (`too_large` before
   `hash_mismatch`, as today).
3. `pickWorktree` over the thread's live rows.
4. With a pending refusal: when a worktree resolved and `lockLatest` answers a row, `setRefusal` records the refusal;
   in every case the answer is the pending refusal (`too_large` or `hash_mismatch`), never `no_worktree`, and nothing
   else is written.
5. Without one: today's path (`no_worktree` when unresolved or unlocked; otherwise store or answer `created: false`),
   and every `ok: true` answer also calls `setRefusal(worktreeId, null)` under the same lock.

A report takes steps 1, 3 and then `lockLatest` and `setRefusal`, answering `{ ok: true }`, or `no_worktree` when the
worktree does not resolve or lock.

### Audit scope

Every `setRefusal` call, including the clearing `setRefusal(worktreeId, null)` on an accepted upload, runs inside
`bookkeeping('thread.spec-version', …)` like `insert` and `setLatest` do today: a write outside an audit scope throws
`UnauditedWriteError` outside production (`audit-coverage.ts`). The `thread.spec-version` reason text in
`audit-coverage.reasons.ts` is widened to name the refusal columns; no new reason key is added.

### Runner report memory

The uploader keeps one slot per worktree key (`repoId`, or `''` for a REPO session): the last refusal `report`
answered `{ ok: true }`, as `{ reason, bytes }`. A pass reports a refusal unless the slot holds the same reason and
bytes. A report answered `{ ok: false }` leaves the slot unchanged, so the next pass reports again. Any answered content
upload (`ok: true` or `ok: false`) empties the slot, because the API has then replaced or cleared the stored refusal. A report answered `ok: true`
also deletes the worktree's entry from the acknowledged-hash map, so a spec later restored to an already acknowledged
text is uploaded again and its accepted upload clears the API's refusal. A rejected report call leaves the slot
unchanged, so the next pass tries again. The forced final pass of `close()` bypasses only the acknowledged-hash map,
not the slot.

Refusal reasons and who decides them:

| Stored `specRefusalReason` | Decided by | `bytes` |
|:---|:---|:---|
| `too_large` | runner (file over 262144 bytes, never read) or API (content over 262144 UTF-8 bytes) | the file size / content bytes |
| `not_text` | runner (`isStorableRecordText` false: a NUL or an unpaired surrogate) | the file size |
| `unreadable` | runner (the open answered `symlink`, `not-file` or `refused-path`) | null |
| `hash_mismatch` | API (`sha256` is not the content's digest) | the content's UTF-8 bytes |

The runner never reports `missing` (no spec yet is the ordinary state), `changed` (the next pass reads it again) or
`error` (an I/O failure, logged as today).

### Integration

Symbols this feature only reads:

- `ThreadSpecVersionRepository.lockLatest(worktreeId)` — `apps/api/src/fleet/threads/domain/thread-spec-version.domain.ts:73`
- `pickWorktree(worktrees, repoId)` — `apps/api/src/fleet/threads/runner-thread-spec-version.service.ts`, the live-row rule
- `isStorableRecordText(content)` — runner `apps/runner/src/thread/thread-spec-upload.ts` (imported there already)
- `THREAD_WITH_WORKTREES` — `apps/api/src/fleet/threads/domain/thread-worktree.domain.ts:155`; includes every scalar column, so the new columns reach `mapThreadWorktree` without a select change
- `worktreeRemoved(worktree)` — the web helper `ThreadWorktreeRow.vue` already uses for the removed notice

Symbols this feature changes. The baseline only locates the code; implement the target.

- `ThreadSpecVersionRepository` (`thread-spec-version.domain.ts:64`). Target adds
  `setRefusal(worktreeId: string, refusal: { reason: ThreadSpecRefusalReason; bytes: number | null } | null): Promise<void>`
  — writes `specRefusalReason`, `specRefusalBytes` and `specRefusedAt` (`new Date()` taken by the repository; all three null
  when `refusal` is null). The caller holds `lockLatest`'s lock.
- `RunnerThreadSpecVersionService.upload(runnerId, jobId, leaseEpoch, body)` (`runner-thread-spec-version.service.ts:63`).
  Baseline answers `Promise<ThreadSpecVersionUploadResponse>`. Target answers
  `Promise<ThreadSpecVersionUploadResponse | ThreadSpecRefusalReportResponse>`: a body with `refused` is a report.
- `parseUpload(leaseEpochRaw, body)` (same file). Target also accepts `{ repoId?, refused: { reason, bytes? } }`.
- `ThreadWorktreeRow` (`thread-worktree.domain.ts:73`). Target adds optional `specRefusalReason?: string | null`,
  `specRefusalBytes?: number | null`, `specRefusedAt?: Date | null`.
- `ThreadWorktreeRecord` (`thread-worktree.domain.ts:15`). Target adds
  `specRefusal: { reason: ThreadSpecRefusalReason; bytes: number | null; at: string } | null`, built by
  `mapThreadWorktree` and replacing the three raw columns (they are not spread onto the record).
- `ThreadWorktreeDto` (`apps/api/src/fleet/threads/dto/thread-worktree.dto.ts`). Target adds `specRefusal` (nullable
  object `{ reason, bytes, at }`).
- `ServerClient` (`apps/runner/src/sync/http.ts:185`). Target adds
  `reportThreadSpecRefusal(args: { jobId; leaseEpoch; repoId?; reason: ThreadSpecRefusedReason; bytes?; signal? }): Promise<ThreadSpecRefusalReportResponse>`.
- `ThreadHostDeps` (`apps/runner/src/thread/thread-job-run.ts:125`). Target adds optional
  `reportThreadSpecRefusal?: ReportThreadSpecRefusalFn`.
- `ThreadSpecUploaderOptions` (`thread-spec-upload.ts:48`). Target adds optional `report?: ReportThreadSpecRefusalFn`,
  where `ReportThreadSpecRefusalFn = (call: { jobId: string; leaseEpoch: number; repoId?: string; reason: ThreadSpecRefusedReason; bytes?: number }) => Promise<ThreadSpecRefusalReportResponse>`
  (new export of `thread-spec-upload.ts`, the shape of `ServerClient.reportThreadSpecRefusal`'s arguments without `signal`).
- `specRefusalNotice(worktree)` (new export of `apps/web/lib/thread-spec-panel.ts`). Target answers
  `{ key: string; params?: { size: number } } | null`, the i18n key and its parameters.
- `ThreadWorktreeDto` in the web (`apps/web/lib/thread-types.ts:220`). Target adds optional
  `specRefusal?: { reason: ThreadSpecRefusalReason; bytes: number | null; at: string } | null`.

### Protocol

In `packages/fleet-protocol/src/threads.ts`, next to `ThreadSpecVersionUpload`:

```ts
/** #697: why the runner did not upload a worktree's spec file. */
export type ThreadSpecRefusedReason = 'too_large' | 'not_text' | 'unreadable';
/** #697: a refusal as the API stores and answers it: the runner's reasons plus the route's own digest refusal. */
export type ThreadSpecRefusalReason = ThreadSpecRefusedReason | 'hash_mismatch';
/** #697: the runner's refusal report, sent to the spec-version upload route instead of a draft. */
export interface ThreadSpecRefusalReport {
  repoId?: string;
  refused: { reason: ThreadSpecRefusedReason; bytes?: number };
}
export type ThreadSpecRefusalReportResponse = { ok: true } | { ok: false; reason: 'no_worktree' };
```

All four are exported from `packages/fleet-protocol/src/index.ts`.

### Report body rules

A body that carries the key `refused` is a report. It is valid when `refused` is an object whose `reason` is one of
`too_large`, `not_text`, `unreadable`, whose `bytes` (when present) is an integer from 0 to 2147483647 (the `Int` column's range), and the body
carries neither `sha256` nor `content`; `repoId` follows the content upload's rule. Any other report shape is the
route's 400 `threads.input` with `reason: 'refused'`. The fences (threads enabled, lease, RUNNING THREAD job, SESSION
turn) apply to a report exactly as to a content upload.

### Web text

| Reason | en | zh |
|:---|:---|:---|
| `too_large` | `The spec file is too large to show ({size} KiB, limit 256 KiB).` | `规格文件太大，无法显示（{size} KiB，上限 256 KiB）。` |
| `not_text` | `The spec file is not plain text, so it cannot be shown.` | `规格文件不是纯文本，无法显示。` |
| `unreadable` | `The spec file cannot be read (a symlink or not a regular file).` | `无法读取规格文件（符号链接或非普通文件）。` |
| `hash_mismatch` | `The last spec upload was damaged in transit; it is retried at the next turn.` | `上次规格上传在传输中损坏，将在下一轮重试。` |
| `too_large`, `bytes` null (key `tooLargeNoSize`) | `The spec file is too large to show (limit 256 KiB).` | `规格文件太大，无法显示（上限 256 KiB）。` |

`{size}` is `Math.ceil(bytes / 1024)`. The keys live under `fleet.threads.specRefusal`: `tooLarge`, `tooLargeNoSize`,
`notText`, `unreadable`, `hashMismatch`.

### Failure Handling

| Case | Behaviour |
|:---|:---|
| A report names a repository with no live worktree on the thread, or the thread has none or two-plus without `repoId` | `{ ok: false, reason: 'no_worktree' }`; nothing is written. |
| The worktree row is gone when it is locked | `{ ok: false, reason: 'no_worktree' }`; nothing is written. |
| A content upload is `too_large` or `hash_mismatch` and its worktree does not resolve, or its row is gone when locked | The answer is the size or digest refusal, as today; nothing is written. |
| The API's `too_large` for content the runner decoded | `bytes` is the decoded content's UTF-8 length, which can exceed the file size when invalid UTF-8 became U+FFFD; the note shows that number. |
| A report answered `{ ok: false, reason: 'no_worktree' }` | The runner keeps no memory of it and reports again at the next pass. |
| The report call rejects (transport, fence, an older API answering 400) | The runner logs `thread spec refusal report failed` and tries again at the next pass. |
| A host with no `reportThreadSpecRefusal` wired | The uploader keeps today's warnings and reports nothing. |

## Out of Scope

- A live event for a recorded refusal: the web app sees it on its next thread read, as it sees a new draft today.
- Clearing a stored refusal when the spec file is deleted (`missing`): the refusal stays until the next accepted upload.
- Reporting the runner's `changed` and `error` read outcomes: they are transient and stay log lines.
- Showing the refusal in the approval bar or blocking Publish, Plan or Run on it.
- Keeping a history of refusals: only the last one is stored.
- Raising the 256 KiB draft limit or making it configurable.
- Backfilling refusals for uploads refused before the migration.
- A new runner capability flag: an older API answers a report with 400, which the runner logs.
- US-004 only: rate limiting reports beyond the one-slot memory per worktree.
- US-006 only: an e2e (Playwright) journey; component tests cover the row and the panel.

## Stories

Six stories, one workspace package each (the runner work is two stories, uploader then wiring, to stay under the AC cap).

### US-001: Protocol types for a refused spec upload

No dependencies. Workdir: `packages/fleet-protocol`.

**No-test:** four exported types; the package has a `type-check` script and no tests.

Adds `ThreadSpecRefusedReason`, `ThreadSpecRefusalReason`, `ThreadSpecRefusalReport` and
`ThreadSpecRefusalReportResponse`, exported from the package index.

### US-002: Store and clear the refusal in the upload route

Depends on US-001. Workdir: `apps/api`.

The migration adds `ThreadWorktree.specRefusalReason`, `specRefusalBytes` and `specRefusedAt`. The repository gains
`setRefusal`. The upload route accepts a refusal report, records the API's own `too_large` and `hash_mismatch`
refusals on a resolved worktree, and clears the refusal on every accepted upload.

### US-003: Answer the refusal on the worktree

Depends on US-002. Workdir: `apps/api`.

`mapThreadWorktree` builds `specRefusal` from the three columns, and `ThreadWorktreeDto` documents it.

### US-004: The uploader reports its refusals

Depends on US-001. Workdir: `apps/runner`.

`ThreadSpecUploader` gains an optional `report` option (type `ReportThreadSpecRefusalFn`) and reports `too_large`,
`not_text` and `unreadable` through it, under the one-slot memory described in Design § Runner report memory.

### US-005: Wire the report route into the session

Depends on US-004. Workdir: `apps/runner`.

`ServerClient.reportThreadSpecRefusal` posts a report to the upload route. The daemon wires it into the thread host as
`ThreadHostDeps.reportThreadSpecRefusal`, and `specUploaderFor` passes it to the uploader as `report`.

### US-006: The worktree row and the spec panel show the refusal

Depends on US-003. Workdir: `apps/web`.

The web worktree type gains `specRefusal`. `ThreadWorktreeRow` shows one line and `ThreadSpecPanel` shows one note
for the selected worktree, both from one helper in `lib/thread-spec-panel.ts`.

### Context Files

**US-001**
- `packages/fleet-protocol/src/threads.ts` — `ThreadSpecVersionUpload` and `ThreadSpecVersionRefusal` (line 155)
- `packages/fleet-protocol/src/index.ts` — the threads type exports (line 16)

**US-002**
- `apps/api/src/fleet/threads/runner-thread-spec-version.service.ts` — `upload`, `store`, `pickWorktree`, `parseUpload`
- `apps/api/src/fleet/threads/prisma-thread-spec-version.repository.ts` — `lockLatest`, `setLatest` (line 101)
- `apps/api/src/fleet/threads/domain/thread-spec-version.domain.ts` — `ThreadSpecVersionRepository`
- `apps/api/test/integration/fleet/thread-spec-versions.integration.spec.ts` — the route's integration harness

**US-003**
- `apps/api/src/fleet/threads/domain/thread-worktree.domain.ts` — `ThreadWorktreeRecord`, `ThreadWorktreeRow`, `mapThreadWorktree`
- `apps/api/src/fleet/threads/dto/thread-worktree.dto.ts` — `ThreadWorktreeDto`
- `apps/api/test/integration/fleet/thread-worktrees.integration.spec.ts` — the thread-read harness for worktree fields

**US-004**
- `apps/runner/src/thread/thread-spec-upload.ts` — `ThreadSpecUploader.uploadTarget`, `logRefusal`, `warnOnce`, the `acknowledged` map
- `apps/runner/src/thread/thread-spec-upload.spec.ts` — the uploader's doubles and fake opens

**US-005**
- `apps/runner/src/sync/http.ts` — `uploadThreadSpecVersion` (line 185)
- `apps/runner/src/thread/thread-job-run.ts` — `ThreadHostDeps` (line 125), `specUploaderFor` (line 708)
- `apps/runner/src/daemon/daemon.ts` — the thread host wiring (line 496)
- `apps/runner/test/unit/daemon-thread-wiring.spec.ts` — the upload wiring test to mirror (line 317)

**US-006**
- `apps/web/components/fleet/threads/ThreadWorktreeRow.vue` — the removed notice (line 55)
- `apps/web/components/fleet/threads/ThreadSpecPanel.vue` — the `spec-draft-ahead` note (line 99)
- `apps/web/lib/thread-spec-panel.ts` — `panelWorktrees`, `draftAhead`
- `apps/web/lib/thread-types.ts` — `ThreadWorktreeDto` (line 220)

### Creates

**US-002**
- `apps/api/prisma/migrations/20270126090000_thread_worktree_spec_refusal/migration.sql` — adds the three nullable `ThreadWorktree` columns.

### Modifies

**US-001**
- `packages/fleet-protocol/src/threads.ts` — adds the four refusal types after `ThreadSpecVersionUploadResponse`.
- `packages/fleet-protocol/src/index.ts` — exports the four new types beside `ThreadSpecVersionUpload`.

**US-002**
- `apps/api/prisma/schema.prisma` — `ThreadWorktree` gains `specRefusalReason String?`, `specRefusalBytes Int?` and `specRefusedAt DateTime?`.
- `apps/api/src/fleet/threads/domain/thread-spec-version.domain.ts` — `ThreadSpecVersionRepository` gains `setRefusal`.
- `apps/api/src/fleet/threads/prisma-thread-spec-version.repository.ts` — implements `setRefusal`.
- `apps/api/src/fleet/threads/runner-thread-spec-version.service.ts` — `parseUpload` accepts a report; `store` records and clears refusals; `upload` answers the report response.
- `apps/api/src/fleet/threads/runner-thread-spec-version.service.spec.ts` — the repository double gains a `setRefusal` mock; the test "answers too_large for 262145 UTF-8 bytes, before it looks at the digest or a worktree" (line 216) now expects the worktree to be resolved after the size refusal and keeps its `too_large` answer and its no-insert assertion; the test "answers hash_mismatch for a digest that is not the content's, writing nothing" (line 226) likewise now expects `listWorktrees` to be called and keeps its `hash_mismatch` answer and its no-insert assertion; the `WORKTREE` fixture (line 14) gains `specRefusal: null` if type-check needs it.
- `apps/api/src/action-context/audit-coverage.reasons.ts` — the `thread.spec-version` reason text also names the worktree's spec-refusal columns; the key is unchanged.
- `apps/api/src/fleet/threads/runner-thread-spec-version.controller.ts` — the 200 `@ApiResponse` description also names a report's answers `{ ok: true }` and `{ ok: false, reason: 'no_worktree' }`.

**US-003**
- `apps/api/src/fleet/threads/domain/thread-worktree.domain.ts` — the record gains `specRefusal`, the row gains the three optional columns, `mapThreadWorktree` builds `specRefusal` and leaves the raw columns off the record.
- `apps/api/src/fleet/threads/dto/thread-worktree.dto.ts` — `ThreadWorktreeDto` gains `specRefusal`.
- `openapi.json` — regenerated with `bun run api:export-spec` for the new `ThreadWorktreeDto.specRefusal` field.
- `apps/api/src/fleet/assistant/tools/start-flow-tool.spec.ts` — the `worktree()` fixture builder gains `specRefusal: null` so it still satisfies `ThreadWorktreeRecord`; every assertion keeps its value.
- `apps/api/src/fleet/threads/domain/chat-thread.domain.spec.ts` — the `ThreadWorktreeRecord` fixture `a` gains `specRefusal: null`; every assertion keeps its value.
- `apps/api/src/fleet/threads/domain/thread-worktree.domain.spec.ts` — the three full-record `toEqual` assertions over `mapThreadWorktree` (lines 23, 45, 107) gain `specRefusal: null`; every other field keeps its value.
- `apps/api/src/fleet/threads/threads.service.spec.ts` — the inline `ChatThreadRecord` fixture's worktree (line 43) gains `specRefusal: null`; every assertion keeps its value.
- `apps/api/src/fleet/threads/runner-thread-worktree.service.spec.ts` — the `WORKTREE` fixture (line 19) gains `specRefusal: null` if type-check needs it; every assertion keeps its value.

**US-004**
- `apps/runner/src/thread/thread-spec-upload.ts` — adds `ReportThreadSpecRefusalFn`, the `report` option and the one-slot memory; the uploader reports refusals.

**US-005**
- `apps/runner/src/sync/http.ts` — adds `reportThreadSpecRefusal`.
- `apps/runner/test/unit/thread-job-run-spec-upload.spec.ts` — the `repoSetup` harness gains an option that sets a `reportThreadSpecRefusal` host entry; every existing assertion keeps its value.
- `apps/runner/src/thread/thread-job-run.ts` — `ThreadHostDeps.reportThreadSpecRefusal`; `specUploaderFor` passes it as `report`.
- `apps/runner/src/daemon/daemon.ts` — wires `reportThreadSpecRefusal` to `client.reportThreadSpecRefusal`.

**US-006**
- `apps/web/lib/thread-types.ts` — `ThreadWorktreeDto` gains `specRefusal`.
- `apps/web/lib/thread-spec-panel.ts` — adds `specRefusalNotice`.
- `apps/web/components/fleet/threads/ThreadWorktreeRow.vue` — renders `thread-worktree-spec-refused`.
- `apps/web/components/fleet/threads/ThreadSpecPanel.vue` — renders `spec-upload-refused`.
- `apps/web/i18n/locales/en.json` — adds `fleet.threads.specRefusal.{tooLarge,tooLargeNoSize,notText,unreadable,hashMismatch}`.
- `apps/web/i18n/locales/zh.json` — adds the same five keys in Chinese.

### Seams

- US-001 -> US-002, US-004, US-005: the refusal types are the route's body and answer.
- US-002 -> US-003: the three columns `setRefusal` writes are what `mapThreadWorktree` reads.
- US-003 -> US-006: `ThreadWorktreeDto.specRefusal` is what the web renders.
- US-004 -> US-005: the uploader's `report` option (new) is what `specUploaderFor` fills from the host.
- US-005: `ServerClient.reportThreadSpecRefusal` (new) is reached from the daemon's thread host; `ThreadHostDeps.reportThreadSpecRefusal` (new) reaches the uploader's `report` option.
- US-006: `specRefusalNotice` (new export of `lib/thread-spec-panel.ts`) is called by `ThreadWorktreeRow` and `ThreadSpecPanel`.

## Acceptance Criteria

### US-001

1. [review] `packages/fleet-protocol/src/threads.ts` declares `ThreadSpecRefusedReason` as the union `'too_large' | 'not_text' | 'unreadable'` and `ThreadSpecRefusalReason` as that union plus `'hash_mismatch'`.
2. [review] `packages/fleet-protocol/src/threads.ts` declares `ThreadSpecRefusalReport` with optional `repoId: string` and `refused: { reason: ThreadSpecRefusedReason; bytes?: number }`, and `ThreadSpecRefusalReportResponse` as `{ ok: true } | { ok: false; reason: 'no_worktree' }`.
3. [review] `packages/fleet-protocol/src/index.ts` exports `ThreadSpecRefusedReason`, `ThreadSpecRefusalReason`, `ThreadSpecRefusalReport` and `ThreadSpecRefusalReportResponse`.

### US-002

1. [integration] Through the route `POST fleet/runner/jobs/:jobId/thread-spec-versions`, a report `{ refused: { reason: 'too_large', bytes: 300000 } }` on a thread with one live worktree answers 200 with `{ ok: true }` (the write runs inside the `thread.spec-version` bookkeeping scope, so no `UnauditedWriteError`) and the worktree row holds `specRefusalReason` `too_large` and `specRefusalBytes` 300000.
2. [integration] In the database integration harness (`thread-spec-versions.integration.spec.ts`), `PrismaThreadSpecVersionRepository.setRefusal('w1', { reason: 'too_large', bytes: 300000 })` stores `specRefusalReason` `too_large`, `specRefusalBytes` 300000 and a non-null `specRefusedAt` on worktree `w1`.
3. [unit] A content upload of 262145 UTF-8 bytes whose worktree resolves but whose `lockLatest` answers null answers `{ ok: false, reason: 'too_large' }` and never calls `setRefusal`.
4. [unit] `RunnerThreadSpecVersionService.upload` with the body `{ repoId: 'R1', refused: { reason: 'too_large', bytes: 300000 } }` on a RUNNING SESSION job whose thread has a live worktree `w1` on `R1` answers `{ ok: true }`, calls `lockLatest('w1')`, and calls `setRefusal('w1', { reason: 'too_large', bytes: 300000 })`.
5. [unit] `upload` with the body `{ refused: { reason: 'unreadable' } }` on a thread whose only live worktree is `w1` calls `setRefusal('w1', { reason: 'unreadable', bytes: null })`.
6. [unit] `upload` with a report naming a repository with no live worktree on the thread answers `{ ok: false, reason: 'no_worktree' }` and never calls `setRefusal`.
7. [unit] `upload` with a report whose `refused.reason` is `hash_mismatch` throws a `ValidationAppException` with `reason: 'refused'`.
8. [unit] `upload` with a report whose `refused.bytes` is `-1`, and one whose `refused.bytes` is `2147483648`, each throw a `ValidationAppException` with `reason: 'refused'`.
9. [unit] `upload` with a body carrying both `refused` and `content` throws a `ValidationAppException` with `reason: 'refused'`.
10. [unit] A content upload that stores a new draft (answer `created: true`) calls `setRefusal` with the worktree id and null.
11. [unit] A content upload whose digest equals the stored latest digest (answer `created: false`) calls `setRefusal` with the worktree id and null.
12. [unit] A content upload whose `sha256` is not the content's digest, on a thread whose only live worktree is `w1`, answers `{ ok: false, reason: 'hash_mismatch' }` and calls `setRefusal('w1', { reason: 'hash_mismatch', bytes: <the content's UTF-8 byte count> })`.
13. [unit] A content upload of 262145 UTF-8 bytes on a thread whose only live worktree is `w1` answers `{ ok: false, reason: 'too_large' }`, calls `setRefusal('w1', { reason: 'too_large', bytes: 262145 })` and never calls `insert`.
14. [unit] Regression guard: a content upload of 262145 UTF-8 bytes naming a repository with no live worktree answers `{ ok: false, reason: 'too_large' }` and never calls `setRefusal`.
15. [integration] Through the route `POST fleet/runner/jobs/:jobId/thread-spec-versions`, a report `{ refused: { reason: 'not_text', bytes: 12 } }` followed by an accepted content upload leaves the worktree's three refusal columns null.

### US-003

1. [unit] `mapThreadWorktree` for a row with `specRefusalReason` `too_large`, `specRefusalBytes` 300000 and `specRefusedAt` `2026-12-19T08:00:00.000Z` answers `specRefusal` `{ reason: 'too_large', bytes: 300000, at: '2026-12-19T08:00:00.000Z' }`.
2. [unit] `mapThreadWorktree` for a row whose three refusal columns are null answers `specRefusal: null`.
3. [unit] `mapThreadWorktree` for a row whose three refusal columns are absent answers `specRefusal: null`.
4. [unit] `mapThreadWorktree` for a row whose `specRefusalReason` is `bogus` answers `specRefusal: null`.
5. [unit] The record `mapThreadWorktree` answers has no `specRefusalReason`, `specRefusalBytes` or `specRefusedAt` key.
6. [integration] `GET /api/projects/:slug/threads/:id` for a thread whose worktree stores a `not_text` refusal of 12 bytes answers that worktree with `specRefusal` `{ reason: 'not_text', bytes: 12, at: <the stored instant as ISO> }`.

### US-004

1. [unit] A `ThreadSpecUploader` pass whose open answers `too-large` with `bytes: 300000` for the worktree of `R1` calls `report` with the uploader's `jobId` and `leaseEpoch`, `repoId: 'R1'`, `reason: 'too_large'` and `bytes: 300000`, and never calls `upload`.
2. [unit] A pass whose open answers `symlink` calls `report` with `reason: 'unreadable'` and no `bytes`.
3. [unit] A pass whose open answers `not-file` calls `report` with `reason: 'unreadable'`.
4. [unit] A pass whose open answers `refused-path` calls `report` with `reason: 'unreadable'`.
5. [unit] A pass reading a spec whose text holds a NUL calls `report` with `reason: 'not_text'` and `bytes` equal to the file's byte count, and never calls `upload`.
6. [unit] A pass whose open answers `missing`, `changed` or `error` never calls `report`.
7. [unit] A second pass with the same `too-large` refusal and the same `bytes`, after `report` answered `{ ok: true }`, does not call `report` again.
8. [unit] Passes refused `too-large` at 300000, then 400000, then 300000 bytes call `report` three times.
9. [unit] A pass refused `too-large` at 300000 bytes (reported), then a pass whose upload answers `ok: true`, then a pass refused `too-large` at 300000 bytes again calls `report` twice in all.
10. [unit] After `report` rejects, the next pass with the same refusal calls `report` again, and the rejection is logged as `thread spec refusal report failed`.
11. [unit] A spec acknowledged by `upload`, then refused as `too-large` (reported, answered `{ ok: true }`), then restored to the acknowledged content, is uploaded again on the next pass.
12. [unit] `close()` after a reported `too-large` refusal with unchanged `bytes` does not call `report` again.
13. [unit] A pass refused `not_text` at 12 bytes (reported), then a pass whose content upload answers `{ ok: false, reason: 'too_large' }`, then a pass refused `not_text` at 12 bytes again calls `report` twice in all.
14. [unit] A refusal whose `report` answered `{ ok: false, reason: 'no_worktree' }` is reported again on the next pass.
15. [unit] An uploader built without a `report` option, on a `too-large` refusal, logs `thread spec is too large to upload` and calls nothing.

### US-005

1. [unit] `ServerClient.reportThreadSpecRefusal({ jobId: 'j1', leaseEpoch: 3, repoId: 'R1', reason: 'too_large', bytes: 300000 })` sends `POST /fleet/runner/jobs/j1/thread-spec-versions?leaseEpoch=3` with the JSON body `{"repoId":"R1","refused":{"reason":"too_large","bytes":300000}}` and answers the parsed `{ ok: true }`.
2. [unit] `reportThreadSpecRefusal` without `repoId` and `bytes` sends the body `{"refused":{"reason":"unreadable"}}`.
3. [unit] The daemon's thread host `reportThreadSpecRefusal`, called with a report's arguments, reaches `ServerClient.reportThreadSpecRefusal` with the same arguments.
4. [unit] A thread session run whose host has `reportThreadSpecRefusal` and a worktree whose spec file is 300000 bytes, over one turn and the session's close, calls that host function exactly once, with `reason: 'too_large'`, `bytes: 300000` and the job's `jobId` and `leaseEpoch`.

### US-006

1. [unit] `specRefusalNotice` for a live worktree with `specRefusal` `{ reason: 'too_large', bytes: 300000, at }` answers the key `fleet.threads.specRefusal.tooLarge` with `{ size: 293 }`.
2. [unit] `specRefusalNotice` for `{ reason: 'too_large', bytes: null }` answers the key `fleet.threads.specRefusal.tooLargeNoSize`.
3. [unit] `specRefusalNotice` answers `fleet.threads.specRefusal.notText`, `fleet.threads.specRefusal.unreadable` and `fleet.threads.specRefusal.hashMismatch` for the reasons `not_text`, `unreadable` and `hash_mismatch`.
4. [unit] `specRefusalNotice` answers null for a worktree whose `specRefusal` is null or absent.
5. [unit] `specRefusalNotice` answers null for a worktree with a refusal and a non-null `removedAt`.
6. [unit] `ThreadWorktreeRow` for a worktree with a `too_large` refusal of 300000 bytes renders `thread-worktree-spec-refused` with the text `The spec file is too large to show (293 KiB, limit 256 KiB).`
7. [unit] `ThreadWorktreeRow` for a worktree with no refusal renders no `thread-worktree-spec-refused`.
8. [unit] `ThreadSpecPanel` whose selected worktree has an `unreadable` refusal renders `spec-upload-refused` with the text `The spec file cannot be read (a symlink or not a regular file).`
9. [unit] `ThreadSpecPanel` whose selected worktree has no refusal renders no `spec-upload-refused`.
10. [unit] The `zh` locale holds the five `fleet.threads.specRefusal` keys, and the `tooLarge` text interpolates `{size}`.
