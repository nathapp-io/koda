# SPEC: Thread worktree cleanup

## Summary

PROJECT thread worktrees stop living forever. The runner removes a worktree when its feature is done (its PR is
merged or closed and no flow on that thread and repository is live) and when it has been idle and safe for 14 days.
It never removes a worktree that holds work existing nowhere else: uncommitted changes, or a `HEAD` commit that
neither an `origin` remote-tracking ref nor the PR's own head holds. After removals it runs `git worktree prune`, it
runs `git gc --auto` on each idle shared clone once per prune pass, and it reports what it removed and how much disk
its threads and clones use. The API refreshes the state of each worktree's PR, tells the runner which worktrees are
done, records removals, refuses to archive a thread with unpublished work unless asked to archive anyway, and keeps at
most 50 spec versions per worktree plus the published one. The web app warns before archive, shows a "draft not
published" banner on a worktree row, shows removed worktrees as removed, and shows disk usage on the runners page.

This implements section 6.8 of `docs/superpowers/specs/2026-12-17-thread-grow-in-place-design.md` (owner approved
2026-12-17) and finding A-L4 of the v0.5.14 pre-release review (spec-version retention), tracked in #689.

## Motivation

Today the runner prunes only archived threads, once a day (`pruneArchivedThreads`,
`apps/runner/src/thread/thread-worktree.ts:392`, `pruneIntervalMs` 86_400_000). A thread that is never archived keeps
every worktree it ever opened, even after its PR merged. Nothing runs `git worktree prune` or `git gc` on the shared
clones under the workspace root (only `cleanWorkspace` and the project-code mirror prune do). A thread PR's state is
never refreshed: `prNumber`/`prUrl` are written once from the runner's `published` line
(`fleet/threads/ingest/thread-write-fold.ts:67`), and the PR refresher (`fleet/tickets/fleet-pr-state.refresher.ts`)
reads only ticket links, which a thread PR never is. Archive (`ThreadsService.archive`, `threads.service.ts:254`)
does not look at worktrees, so unpublished drafts are archived and pruned without a warning. Spec versions
(`ThreadSpecVersion`) have no retention, and their list route returns every version (review finding A-L4). The
runners page has no idea how much disk a runner's threads use.

## Design

### Approach

**Safe, the one safety rule.** A worktree is *safe to remove* when `git status --porcelain=v1 -z
--untracked-files=all` in it prints nothing AND its `HEAD` commit is held elsewhere: either at least one
`refs/remotes/origin/*` ref of the shared clone contains it (`git for-each-ref --contains HEAD refs/remotes/origin`),
or, for a done worktree only, `HEAD` equals the PR head commit the API reports (`DoneWorktree.headSha`). The second
arm exists because a squash or rebase merge leaves the worktree's commit out of `origin/<base>`, and a
`fetch --prune` (`executor/workspace.ts:136`) drops `origin/feat/<feature>` once the forge deletes the merged branch.
A thread publish commits in the worktree without pushing; only opening a PR pushes `feat/<feature>`. So a published
but unpushed worktree is not safe and is kept, however long it is idle (design rule 4). A worktree that was opened
and never written is safe: its `HEAD` is the base tip, which `origin/<base>` contains. Any git command failing counts
as not safe. The check is `worktreeIsSafe(git: Git, dir: string, headSha?: string): Promise<boolean>` in
`thread/thread-worktree-cleanup.ts`; `headSha` is passed only for a done worktree.

**Which worktrees are in scope.** PROJECT thread worktrees: the entries of `thread.json` `worktrees`
(`threads/<id>/project/worktrees/<owner>/<repo>`). A REPO thread's single worktree (`threads/<id>/wt`) keeps today's
behaviour: it is removed only when the thread is archived.

**Feature done (rule 1), server side.** Migration `20270123090000_thread_worktree_cleanup` adds
`ThreadWorktree.prState String?`, `ThreadWorktree.prHeadSha String?`, `ThreadWorktree.removedAt DateTime?`,
`ThreadWorktree.removedReason String?` and `Runner.diskUsage Json?`. The PR refresher gains a second phase in the same
pass that, with the same per-repository reader (`readerFor`), refreshes `prState` (one of `open`, `draft`, `merged`,
`closed`, exactly as the existing `mapPrState` maps a `VcsPrStatus`) and `prHeadSha` (`VcsPrStatus.headSha`, null when
absent) for worktrees whose `prNumber` is set, whose `removedAt` is null and whose `prState` is not `merged` or
`closed`. The worktree phase emits no events. When the runner's `published` line sets a `prNumber` that differs from the row's (`thread-write-fold.ts:65-67`, persisted at `prisma-thread-ingest.repository.ts:945`), the same write resets `prState` and `prHeadSha` to null, so a new PR on a worktree is never judged by the previous PR's state. The sync response gains `doneWorktrees`: for the syncing runner, every
PROJECT thread worktree on an ACTIVE thread pinned to that runner (`ChatThread.runnerId`) whose `prState` is `merged`
or `closed`, whose `removedAt` is null, and on whose `(threadId, repoId)` no `FleetFlow` is in a live state
(`isLiveFlowState`, `fleet/flows/flow-states.ts`). Each entry carries `headSha` when `prHeadSha` is set. It is sent
only when the runner's stored capabilities include `worktreeCleanup: true`, alongside `archivedThreadIds`
(`sync.service.ts:211`). The API's capability parser (`fleet/common/capabilities-core.ts`) accepts and stores the new
flag with the same strict `=== true` rule as `projectThreads`.

**Removal pass, runner side.** `pruneThreads` (`thread/thread-prune.ts`) runs a new phase, `pruneThreadWorktrees`
(`thread/thread-worktree-prune.ts`), after the archived-thread prune and before the skill-cache prune:

```ts
export interface PruneThreadWorktreesInput {
  readonly git: Git;
  readonly homeDir: string;
  readonly workspaceRoot: string;
  readonly mutex: Pick<RepoMutex, 'acquire' | 'isLocked'>;
  readonly doneWorktrees: readonly DoneWorktree[];
  readonly archivedThreadIds: readonly string[];
  /** Read again under each clone's key, so a session assigned during the pass is never touched. */
  readonly currentActiveThreadIds: () => ReadonlySet<string>;
  readonly idleTtlMs: number;
  readonly nowMs: number;
  readonly log: Pick<Logger, 'warn'>;
}
export interface PruneThreadWorktreesResult {
  readonly removed: readonly RemovedWorktree[];
  /** Clone directories a worktree was removed from in this pass. */
  readonly clones: readonly string[];
}
export function pruneThreadWorktrees(input: PruneThreadWorktreesInput): Promise<PruneThreadWorktreesResult>;
```

It reads the `thread.json` of every thread directory under `<home>/threads` that is not archived. For each worktree
entry, when the clone's key `<owner>/<name>` (the key publish uses) is locked it skips the entry for this pass;
otherwise it acquires that key, skips the entry if the thread is in `currentActiveThreadIds()`, and then:

1. If `(threadId, repoId)` is in `doneWorktrees` and the worktree is safe: withdraw it (`--force --force`, worktrees
   are locked), delete the clone's `refs/heads/feat/<feature>` only when that ref's commit equals the worktree's
   `HEAD` or an `origin` ref contains it (`git update-ref -d <ref> <old-sha>`), drop the entry from `thread.json`, and
   record a removal with reason `pr_done`. This rule does not look at `lastUsedAt`.
2. Else if the entry has a `lastUsedAt`, `nowMs - lastUsedAt > idleTtlMs` (14 days) and the worktree is safe by the
   `origin` rule: withdraw it, drop the entry, and record a removal with reason `idle`. The local branch is kept.
3. Else if the entry has no `lastUsedAt` (written by an older runner): stamp it with `nowMs` and keep it.
4. Otherwise keep it.

An entry whose directory no longer exists, or is no longer registered with its clone (`git worktree list`), is
dropped from `thread.json` and recorded as a removal with reason `idle`; nothing is withdrawn.

The key is released after each entry. A failure on one entry is logged as a warning and the pass continues.

`ThreadMetaWorktree` gains `lastUsedAt?: number` (epoch ms). `metaWorktree()` (`thread-worktree.ts:348`) keeps a
numeric `lastUsedAt`, and every writer merges it onto the existing entry instead of rebuilding the entry without it.
It is stamped when the worktree is registered (`project-worktrees.ts`, the open path) and at the end of every session
turn of the thread, for every worktree of that turn's assignment (`thread-job-run.ts`).

After the removal phase, `pruneThreads` runs `git worktree prune` on every clone in `result.clones`, then
`git gc --auto --quiet` on every clone directory under the workspace root (`<workspaceRoot>/<owner>/<repo>` with a
`.git` inside; the design's `workspace/<owner>/<repo>.git` is this path) whose key is not locked and that no journal
active job holds (`jobHoldsRepo(owner/name)`), each under its key (`thread/clone-gc.ts`).

**Reporting.** `measureDiskUsage(homeDir, workspaceRoot)` (`thread/runner-disk-usage.ts`) sums the sizes of regular
files under `<home>/threads` and under the workspace root with an asynchronous `lstat` walk that does not follow
symbolic links, skips entries it cannot read, and yields between directories. The daemon runs it once per prune pass.
It keeps one pending `housekeeping` report (removals recorded since the last delivered report, and the latest disk
measurement) in `daemon/housekeeping-report.ts`. Each sync request carries at most 256 pending removals plus the
latest measurement; when the sync answers 2xx the delivered removals are dropped from the pending list, and when it
answers 400 or 413 the pending removals are dropped too (an API that refuses the report would refuse it again).
`housekeeping` is part of the request head that `buildSyncRequest` (`sync/batch.ts:71`) subtracts from
`MAX_BODY_BYTES` before it fills jobs, so the report never pushes a body over the budget. Capability probe requests
(`isolateCapabilities`) never carry `housekeeping` and never settle it. The API
ignores unknown sync fields (`sync-request.parser.ts`), so a newer runner may send it to an older API, which drops it.

**Recording removals.** The parser accepts `housekeeping` with at most 256 `removedWorktrees` (new
`SYNC_LIMITS.removedWorktrees`), each `threadId` and `repoId` a string of 1 to 64 characters and `reason` `pr_done`
or `idle`, and non-negative integer byte counts; anything else is a 400 like other malformed sync fields. For each
entry on a thread pinned to the syncing runner, the API sets `removedAt` (now), `removedReason` and empties
`writtenPaths`; an entry naming a thread not pinned to that runner, a worktree already removed, or a `pr_done` entry whose row's
`prState` is not `merged` or `closed`, is ignored.
`housekeeping.diskUsage` is stored on `Runner.diskUsage`.

**Removed rows.** `listWorktrees` and the thread detail read (`THREAD_WITH_WORKTREES`) keep returning removed rows.
A removed row is left out of: a job's assignment (`findThreadAssign`, `prisma-fleet-job.repository.ts:584`), the
session instructions (`jobTargetFor`, `prisma-chat-thread.repository.ts:1780`), the runner's spec-version upload
lookup (`pickWorktree`, `runner-thread-spec-version.service.ts:133`, so an upload answers `no_worktree`),
publish and discard resolution (`resolveThreadWorktree`, `domain/chat-thread.domain.ts:25`, so a route call answers
409 `threads.noWorktree`) the feature-holder check (`findActiveWorktreeHolder`) and the `koda_start_flow` tool's worktree cover
(`fleet/assistant/tools/start-flow-tool.ts:203-218`). Opening a worktree on a
repository whose row is removed deletes that row (its spec versions cascade) and inserts a fresh one, in the same
transaction as today's insert: "opening the worktree again starts fresh".

**Archive warning (rule 2).** A worktree has *unpublished work* when its `removedAt` is null and
`writtenPaths.length > 0` or (`latestSpecSha256` is not null and differs from `publishedSpecSha256`).
`worktreeHasUnpublishedWork(row)` in `fleet/threads/domain/thread-worktree.domain.ts` is that rule.
`POST /projects/:slug/threads/:id/archive` takes an optional body `ArchiveThreadDto { force?: boolean }`. The route
input carries `force` as a boolean next to `slug`, `projectId` and `id`, so a held request keeps it until it executes.
The repository `archive` checks the thread's worktrees inside its existing transaction, after the permission check and
before the status change: without `force: true`, any worktree with unpublished work makes the archive throw 409
`threads.archiveUnpublished` (a message only, en and zh) and the thread stays ACTIVE. The web app does not need
details in the error: it already has every worktree's `unpublished` and `writtenPaths` in the thread detail.

**Draft banner (rule 4) and removed rows in the web.** `ThreadWorktreeDto` gains `unpublished: boolean` (the helper
above), `removedAt: string | null` and `removedReason: 'pr_done' | 'idle' | null`. A worktree row whose
`unpublished` is true and whose thread has no active job shows a "Draft not published" banner beside its existing
Publish and Discard. A removed row shows "Removed: feature done" or "Removed: idle 14 days" and no actions. The
archive dialog lists the thread's unpublished worktrees from the thread detail and labels its confirm "Archive
anyway", which sends `{ force: true }`; on a 409 `threads.archiveUnpublished` the page reloads the thread and opens
the dialog again.

**Disk visibility (rule 6).** The admin `RunnerDto` (`fleet/runners/dto/runner.dto.ts`, answered by
`GET /api/fleet/runners`) gains `diskUsage: { threadsBytes: number; workspaceBytes: number; measuredAt: string } |
null`; the member-facing `RunnerSummaryDto` is unchanged. The runners page (`pages/admin/fleet/runners.vue`) adds a
Disk column: the sum in GiB with one decimal, or a dash when null, styled as a warning when the sum is at least
`RUNNER_DISK_WARN_BYTES` (20 GiB, `apps/web/lib/runner-disk.ts`).

**Spec-version retention (A-L4).** After the upload service stores a new version, it deletes the worktree's versions
older than the newest 50 (`SPEC_VERSION_KEEP = 50`), except the version whose `sha256` equals the worktree's
`publishedSpecSha256`. The list route is unchanged and so returns at most 51 rows.

### Integration

Symbols this feature only reads:

- `pruneArchivedThreads(input: PruneArchivedThreadsInput): Promise<void>` — `apps/runner/src/thread/thread-worktree.ts:392`
- `withdrawThreadWorktree(git: Git, repoDir: string, dir: string): Promise<boolean>` — `thread-worktree.ts:341`
- `updateThreadWorktrees(homeDir, threadId, mutate)` — `thread-worktree.ts:237`, the serialized `thread.json` writer
- `RepoMutex.acquire(key: string): Promise<() => void>` and `isLocked` — `apps/runner/src/supervisor/repo-mutex.ts`
- `pruneProjectCode(input)` — `apps/runner/src/thread/project-code/mirror-prune.ts:26`, the TTL, `currentActiveJobIds` and gc pattern to mirror
- `repoDirFor(workspaceRoot, owner, name)` — `apps/runner/src/paths/safe-segment.ts:43`
- `isLiveFlowState(state)` — `apps/api/src/fleet/flows/flow-states.ts`
- `VcsPrStatus` (`headSha?: string`) — `apps/api/src/vcs/types.ts:39`

Symbols this feature changes. The baseline only locates the code; implement the target.

- `ThreadMetaWorktree` (`thread-worktree.ts`). Baseline: `{ repoId: string; repoDir: string; dir: string }`.
  Target: `{ repoId: string; repoDir: string; dir: string; lastUsedAt?: number }`.
- `pruneThreads(input: PruneThreadsInput)` (`thread/thread-prune.ts:30`). Target: `PruneThreadsInput` gains `mutex`,
  `doneWorktrees`, `currentActiveThreadIds`, `idleTtlMs`, `jobHoldsRepo: (repoKey: string) => boolean`; it returns
  `Promise<{ removed: readonly RemovedWorktree[] }>` and runs the archived prune, the worktree phase, worktree prune
  and gc, then the skill-cache prune.
- `SyncRequest` (`packages/fleet-protocol/src/index.ts:279`). Target adds `housekeeping?: RunnerHousekeepingReport`.
- `SyncResponse` (`index.ts:441`). Target adds `doneWorktrees?: DoneWorktree[]`.
- `RunnerCapabilities` (`index.ts:68`). Target adds `worktreeCleanup?: true`.
- `Tuning` and `TUNING` (`apps/runner/src/daemon/tuning.ts`). Target adds `threadWorktreeIdleTtlMs: number` (1_209_600_000).
- `FleetPrStateRefresher.pass()` (`fleet-pr-state.refresher.ts:74`). Target: after the ticket-link phase, a
  worktree-PR phase with the same `readerFor(repo)` per repository; `RefreshSummary` counts both.
- `ChatThreadRepository.archive(scope, threadId, userId, canArchive)` (`prisma-chat-thread.repository.ts:857`) and
  `ThreadsService.archive(projectId, threadId, userId, canArchive)` (`threads.service.ts:254`). Target: both take a
  trailing `force: boolean`.
- `ThreadWorktreeDto` (`fleet/threads/dto/thread-worktree.dto.ts`). Target adds `unpublished`, `removedAt`, `removedReason`.
- `RunnerDto` (`fleet/runners/dto/runner.dto.ts`). Target adds `diskUsage`.

New protocol types (`packages/fleet-protocol/src/index.ts`):

```ts
export type WorktreeRemovalReason = 'pr_done' | 'idle';
export interface RemovedWorktree { threadId: string; repoId: string; reason: WorktreeRemovalReason }
export interface RunnerDiskUsage { threadsBytes: number; workspaceBytes: number; measuredAt: string }
export interface RunnerHousekeepingReport { removedWorktrees: RemovedWorktree[]; diskUsage?: RunnerDiskUsage }
export interface DoneWorktree { threadId: string; repoId: string; feature: string; headSha?: string }
```

### Failure Handling

| Case | Behaviour |
|:---|:---|
| A git command fails while checking a worktree | The worktree counts as not safe and is kept; the pass continues with the next entry. |
| Withdrawing a worktree fails | The entry stays in `thread.json`, no removal is recorded, a warning is logged, the pass continues. |
| The clone's key is locked when the pass reaches an entry | The entry is skipped for this pass. |
| `git gc --auto` fails on a clone | A warning is logged; the other clones still run. |
| The disk walk cannot read an entry | The entry is skipped; the measurement still completes. |
| A sync carrying `housekeeping` fails without an answer, or answers 5xx | The report stays pending and is sent again on the next sync. |
| A sync carrying `housekeeping` answers 400 | The pending removals are dropped. |
| `housekeeping.removedWorktrees` names a thread not pinned to the syncing runner | The entry is ignored. |
| The PR reader for a repository cannot be built | The worktree phase skips that repository and counts it in `failedRepos`, as the ticket phase does. |
| Archive without `force` on a thread with unpublished work | 409 `threads.archiveUnpublished`; the thread stays ACTIVE. |

## Out of Scope

- A REPO thread's single worktree (`threads/<id>/wt`): it keeps today's lifecycle, removed only by the archive prune.
- Deleting remote `feat/<feature>` branches: the repository's "delete branch on merge" setting covers it (design 6.8).
- Removing a worktree that is not safe, for any reason other than archive or an owner's Discard: unpublished work, including a published but unpushed worktree, is never removed automatically (design rule 4).
- Files ignored by `.gitignore` inside a worktree: they do not make it unsafe, and a removal deletes them.
- Persisting the pending housekeeping report across a runner restart, or across an older API that ignores it: those removals are not recorded and the worktree rows stay listed until they are reopened.
- Git token grants (`hasThreadWorktree`, `prisma-fleet-job.repository.ts:578`) and write-line folding (`prisma-thread-ingest.repository.ts:908`) for a removed row: the runner no longer has that worktree, so it neither asks for a token nor writes on it; the rows stay matchable.
- An `idle` removal report that arrives after the same repository was reopened on that thread: it marks the fresh row removed, and the next open replaces it again.
- Emitting knowledge or index events when a thread worktree's PR is merged: only ticket links emit them.
- Making the 14-day idle TTL, the 50-version retention or the 20 GiB disk warning configurable per project or per runner.
- Changing the WORKSPACE thread archive route: WORKSPACE threads have no worktrees.
- A cap or paging parameter on the spec-version list route: retention bounds it at 51 rows.
- Showing per-clone or per-thread disk usage: the runner reports two totals.
- US-002 only: refreshing the PR state of a worktree whose repository reader cannot be built — it is counted in `failedRepos` and retried next pass, as ticket links are.
- US-003 only: rate limiting of the housekeeping report — it rides the runner-key authenticated sync and is bounded by `SYNC_LIMITS.removedWorktrees`.
- US-006 only: removing worktrees of a thread that is active (a session job is live or its worktree owner is registered) — the pass skips such threads, as the archive prune does.

## Stories

Nine stories, one capability (worktree lifecycle cleanup on runner, API and web); the owner approved design 6.8 as
one feature on 2026-12-17. Each story is one workspace package.

### US-001: Protocol types for worktree cleanup

No dependencies. Workdir: `packages/fleet-protocol`.

**No-test:** type declarations only; the package has a `type-check` script and no tests.

Add `WorktreeRemovalReason`, `RemovedWorktree`, `RunnerDiskUsage`, `RunnerHousekeepingReport` and `DoneWorktree`; the
optional `housekeeping` on `SyncRequest`, `doneWorktrees` on `SyncResponse`, and the `worktreeCleanup` capability.

### US-002: Worktree PR state and removal columns

Depends on US-001. Workdir: `apps/api`.

The migration adds `ThreadWorktree.prState`, `prHeadSha`, `removedAt`, `removedReason` and `Runner.diskUsage`. The PR
refresher's worktree phase refreshes `prState` and `prHeadSha`.

### US-003: Sync carries done worktrees and the housekeeping report

Depends on US-002. Workdir: `apps/api`.

The capability parser keeps `worktreeCleanup`; the sync response lists `doneWorktrees` for capable runners; the sync
request's bounded `housekeeping` records removals and stores disk usage.

### US-004: Removed worktrees leave assignments; reopening starts fresh; DTO fields

Depends on US-003. Workdir: `apps/api`.

Removed rows are left out of the assignment, the instructions, the spec upload lookup, publish and discard resolution
and the feature-holder check; opening a removed repository replaces the row; `ThreadWorktreeDto` and `RunnerDto`
expose the new fields.

### US-005: Archive refuses unpublished work; spec-version retention

Depends on US-004. Workdir: `apps/api`.

`worktreeHasUnpublishedWork`, the archive `force` body carried through the route gate, the in-transaction 409, and the
50-plus-published retention after upload.

### US-006: Runner worktree metadata and safety check

Depends on US-001. Workdir: `apps/runner`.

`lastUsedAt` in `thread.json` (kept by every writer, stamped at registration and at turn end) and `worktreeIsSafe`.

### US-007: Runner removal pass

Depends on US-006. Workdir: `apps/runner`.

`pruneThreadWorktrees`: done and idle removals, locked-key skips, missing entries, branch deletion.

### US-008: Runner housekeeping wiring

Depends on US-007. Workdir: `apps/runner`.

`pruneThreads` runs the worktree phase, worktree prune and gc; the daemon keeps the latest `doneWorktrees`, measures
disk, sends the pending report inside the sync budget and advertises `worktreeCleanup`.

### US-009: Web archive warning, draft banner, removed rows, runner disk

Depends on US-005. Workdir: `apps/web`.

The archive dialog lists unpublished worktrees and archives with `force` on "Archive anyway"; the worktree row shows
the draft banner and the removed state; the runners page shows disk usage; en and zh strings.

### Context Files

**US-001**
- `packages/fleet-protocol/src/index.ts` — `RunnerCapabilities` (line 68), `SyncRequest` (line 279), `SyncResponse` (line 441)

**US-002**
- `apps/api/prisma/schema.prisma` — `ThreadWorktree` (line 1731), `Runner` (line 1028)
- `apps/api/src/fleet/tickets/fleet-pr-state.refresher.ts` — `pass`, `refreshRepo`, `readerFor`, `mapPrState`
- `apps/api/src/fleet/tickets/prisma-fleet-tickets.repository.ts` — `findRefreshableFleetLinks` (line 234), the batch query to mirror
- `apps/api/test/integration/fleet/fleet-pr-refresher.integration.spec.ts` — refresher integration tests

**US-003**
- `apps/api/src/fleet/common/capabilities-core.ts` — the strict flag parser (lines 262-342)
- `apps/api/src/fleet/sync/sync.service.ts` — response build (line 112), `archivedThreadIds` (line 211)
- `apps/api/src/fleet/sync/sync-request.parser.ts` — `SYNC_LIMITS` (line 5), `parseSyncRequest` (line 87)
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `archivedThreadIds` (line 568)
- `apps/api/test/integration/fleet/runner-sync.integration.spec.ts` — sync integration tests

**US-004**
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts` — `findThreadAssign` (line 584)
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `jobTargetFor` (line 1780), `listWorktrees` (line 337), `findActiveWorktreeHolder` (line 377)
- `apps/api/src/fleet/threads/runner-thread-worktree.service.ts` — the open path (lines 120-142)
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — `resolveThreadWorktree` (line 25)
- `apps/api/src/fleet/runners/prisma-runner.repository.ts` — the runner row mapping

**US-005**
- `apps/api/src/fleet/threads/threads.service.ts` — `archive` (line 254)
- `apps/api/src/fleet/threads/thread-route.commands.ts` — the `thread.archive` handler (lines 115-121)
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `archive` (line 857)
- `apps/api/src/fleet/threads/runner-thread-spec-version.service.ts` — `store`
- `apps/api/src/fleet/threads/prisma-thread-spec-version.repository.ts` — `insert`, `listVersions` (line 117)

**US-006**
- `apps/runner/src/thread/thread-worktree.ts` — `ThreadMetaWorktree`, `metaWorktree` (line 348), `updateThreadWorktrees`
- `apps/runner/src/thread/project-worktrees.ts` — the registration write (lines 264-282) and `leftoverRegistration`
- `apps/runner/src/thread/thread-job-run.ts` — the turn end
- `apps/runner/test/unit/thread-worktree.spec.ts` — real-git worktree test fixtures

**US-007**
- `apps/runner/src/thread/thread-worktree-cleanup.ts` — `worktreeIsSafe`, created by US-006, called here
- `apps/runner/src/thread/thread-worktree.ts` — `withdrawThreadWorktree` (line 341), `worktreeRegistered`
- `apps/runner/src/thread/thread-paths.ts` — `threadProjectWorktreeDir` (line 35), `threadMetaPath` (line 43)
- `apps/runner/src/thread/project-code/mirror-prune.ts` — the pattern to mirror
- `apps/runner/src/supervisor/repo-mutex.ts` — `RepoMutex`

**US-008**
- `apps/runner/src/thread/thread-prune.ts` — `pruneThreads` (line 30)
- `apps/runner/src/daemon/daemon.ts` — `pruneThreadAssets` (line 355), `onArchivedThreads` (line 502)
- `apps/runner/src/sync/sync-loop.ts` — `syncOnce` (line 171)
- `apps/runner/src/sync/batch.ts` — `buildSyncRequest` (line 71), `MAX_BODY_BYTES`
- `apps/runner/src/capabilities/nax-probe.ts` — the capability object (lines 273-290)

**US-009**
- `apps/web/components/fleet/threads/ThreadControls.vue` — the archive confirm dialog
- `apps/web/components/fleet/threads/ThreadWorktreeRow.vue` — the worktree row
- `apps/web/pages/[project]/threads/[id].vue` — `onArchive` (line 221)
- `apps/web/lib/thread-controller.ts` — `archive` (line 646)
- `apps/web/pages/admin/fleet/runners.vue` — the runners table

### Creates

**US-002**
- `apps/api/prisma/migrations/20270123090000_thread_worktree_cleanup/migration.sql` — the five columns

**US-005**
- `apps/api/src/fleet/threads/dto/archive-thread.dto.ts` — `ArchiveThreadDto`

**US-006**
- `apps/runner/src/thread/thread-worktree-cleanup.ts` — `worktreeIsSafe`
- `apps/runner/test/unit/thread-worktree-safety.spec.ts` — safety check and metadata tests

**US-007**
- `apps/runner/src/thread/thread-worktree-prune.ts` — `pruneThreadWorktrees`, `PruneThreadWorktreesInput`, `PruneThreadWorktreesResult`
- `apps/runner/test/unit/thread-worktree-prune.spec.ts` — removal pass tests

**US-008**
- `apps/runner/src/thread/clone-gc.ts` — `pruneAndGcClones`
- `apps/runner/src/thread/runner-disk-usage.ts` — `measureDiskUsage`
- `apps/runner/src/daemon/housekeeping-report.ts` — `HousekeepingReport`, the pending report

**US-009**
- `apps/web/lib/runner-disk.ts` — `RUNNER_DISK_WARN_BYTES`, `formatRunnerDisk`, `isRunnerDiskWarning`
- `apps/web/tests/lib/runner-disk.spec.ts` — disk formatting tests

### Modifies

**US-001**
- `packages/fleet-protocol/src/index.ts` — adds the five types, `SyncRequest.housekeeping`, `SyncResponse.doneWorktrees` and `RunnerCapabilities.worktreeCleanup`.

**US-002**
- `apps/api/prisma/schema.prisma` — `ThreadWorktree` gains `prState`, `prHeadSha`, `removedAt`, `removedReason`; `Runner` gains `diskUsage`.
- `apps/api/src/fleet/tickets/fleet-pr-state.refresher.ts` — `pass` gains the worktree-PR phase; `RefreshSummary` counts it.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — adds `findRefreshableWorktreePrs(limit)` and `setWorktreePrState(id, prState, prHeadSha)`.
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — the `ChatThreadRepository` interface gains those two methods.
- `apps/api/src/fleet/threads/ingest/thread-write-fold.ts` — a `published` line with a different `prNumber` resets `prState` and `prHeadSha`.
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts` — persists that reset with the new `prNumber`.
- `apps/api/src/fleet/tickets/fleet-pr-state.refresher.spec.ts` — a test that pins the number of reader calls or the summary counts per pass may change, because the pass now also reads worktree PRs; the invariant is that ticket links are refreshed exactly as before.

**US-003**
- `apps/api/src/fleet/common/capabilities-core.ts` — destructures, strictly validates and spreads `worktreeCleanup`.
- `apps/api/src/fleet/common/capabilities-thread.spec.ts` — a test that pins the full parsed capability object may change, because `worktreeCleanup` is now kept; the invariant is that every existing flag parses as before.
- `apps/api/src/fleet/sync/sync.service.ts` — builds `doneWorktrees` and applies `housekeeping`.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — adds `doneWorktreesFor(runnerId)` and `markWorktreesRemoved(runnerId, entries)`.
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — the `ChatThreadRepository` interface gains those two methods.
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts` — `recordRunnerSync` (line 492) stores `diskUsage` when given.
- `apps/api/src/fleet/jobs/domain/fleet-job.domain.ts` — the `recordRunnerSync` input (line 512) gains optional `diskUsage`.
- `apps/api/src/fleet/sync/sync-request.parser.ts` — parses `housekeeping` and adds `SYNC_LIMITS.removedWorktrees`.
- `apps/api/test/integration/fleet/runner-sync.integration.spec.ts` — an assertion that pins the exact sync response keys may change, because a capable runner now also receives `doneWorktrees`; the invariant is that every existing key keeps its value.

**US-004**
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts` — `findThreadAssign` excludes removed worktrees.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `jobTargetFor` and `findActiveWorktreeHolder` exclude removed rows; a method replaces a removed row.
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — `resolveThreadWorktree` treats a removed row as absent.
- `apps/api/src/fleet/threads/runner-thread-spec-version.service.ts` — `pickWorktree` treats a removed row as absent.
- `apps/api/src/fleet/threads/runner-thread-worktree.service.ts` — the open path replaces a removed row.
- `apps/api/src/fleet/assistant/tools/start-flow-tool.ts` — the worktree cover leaves removed rows out.
- `apps/api/src/fleet/threads/dto/thread-worktree.dto.ts` — adds `unpublished`, `removedAt`, `removedReason`.
- `apps/api/src/fleet/threads/domain/thread-worktree.domain.ts` — the worktree record carries `removedAt`, `removedReason`, `prState`.
- `apps/api/src/fleet/runners/dto/runner.dto.ts` — adds `diskUsage`.
- `apps/api/src/fleet/runners/domain/runner.domain.ts` — the runner record carries `diskUsage`.
- `apps/api/src/fleet/runners/prisma-runner.repository.ts` — maps `diskUsage`.
- `apps/api/src/fleet/runners/dto/runner.dto.spec.ts` — a test that pins the full mapped `RunnerDto` may change, because it gains `diskUsage`; the invariant is that every existing field maps as before.
- `apps/api/src/fleet/threads/domain/thread-worktree.domain.spec.ts` — a test that pins the full mapped worktree may change, because it gains the new fields; the invariant is that every existing field maps as before.
- `apps/api/src/fleet/fleet-openapi.contract.spec.ts` — a schema snapshot of `ThreadWorktreeDto` and `RunnerDto` may change, because both gain fields; the invariant is that every existing property keeps its type.
- `openapi.json` — regenerated with `bun run api:export-spec` for the new DTO fields.

**US-005**
- `apps/api/src/fleet/threads/threads.service.ts` — `archive` takes `force`.
- `apps/api/src/fleet/threads/threads.controller.ts` — the archive route reads `ArchiveThreadDto` and passes `force` in the route input.
- `apps/api/src/fleet/threads/thread-route.commands.ts` — the `thread.archive` handler reads the boolean `force` and passes it on.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `archive` checks unpublished work in its transaction.
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — the repository `archive` signature gains `force`.
- `apps/api/src/fleet/threads/domain/thread-worktree.domain.ts` — adds `worktreeHasUnpublishedWork`.
- `apps/api/src/fleet/threads/threads.service.spec.ts` — the archive tests assert `archive` was called with exactly the old arguments; they change to the new trailing `force` argument, and the invariant is that the permission and job-cancel behaviour is unchanged.
- `apps/api/src/fleet/threads/thread-route.commands.spec.ts` — the assertion at line 278 that `threads.archive` was called with `('p1', 't1', 'a1', true)` changes to include `force`; the invariant is that the other arguments are unchanged.
- `apps/api/src/fleet/threads/runner-thread-spec-version.service.ts` — prunes versions after a store.
- `apps/api/src/fleet/threads/prisma-thread-spec-version.repository.ts` — adds the retention delete.
- `apps/api/src/i18n/en/threads.json` — adds `archiveUnpublished`.
- `apps/api/src/i18n/zh/threads.json` — adds `archiveUnpublished`.
- `openapi.json` — regenerated for the archive request body.

**US-006**
- `apps/runner/src/thread/thread-worktree.ts` — `ThreadMetaWorktree` gains `lastUsedAt`; `metaWorktree` keeps it.
- `apps/runner/src/thread/project-worktrees.ts` — the registration write stamps `lastUsedAt` and merges onto an existing entry.
- `apps/runner/src/thread/thread-job-run.ts` — stamps `lastUsedAt` at turn end.

**US-008**
- `apps/runner/src/thread/thread-prune.ts` — `pruneThreads` runs the worktree phase, prune and gc and returns the removals.
- `apps/runner/test/unit/thread-prune.spec.ts` — tests that call `pruneThreads` with the old input or expect `void` change to the new input and result; the invariant is that archived threads and the skill cache are pruned as before.
- `apps/runner/src/daemon/daemon.ts` — passes the new inputs, keeps `doneWorktrees`, measures disk and feeds the report.
- `apps/runner/src/daemon/tuning.ts` — adds `threadWorktreeIdleTtlMs`.
- `apps/runner/src/daemon/tuning.spec.ts` — an assertion that pins the full tuning object may change, because it gains `threadWorktreeIdleTtlMs`; the invariant is that every existing field keeps its value.
- `apps/runner/src/sync/sync-loop.ts` — adds `housekeeping` to the request and settles the pending report by the answer; probes carry none.
- `apps/runner/src/sync/batch.ts` — `buildSyncRequest` takes `housekeeping` into the request head inside the body budget.
- `apps/runner/src/capabilities/nax-probe.ts` — adds `worktreeCleanup: true` to the capability object.
- `apps/runner/src/capabilities/nax-probe.spec.ts` — the assertions at lines 385-395 and 685-700 that pin the full capabilities object change to include `worktreeCleanup: true`; the invariant is that every other capability is unchanged.

**US-009**
- `apps/web/components/fleet/threads/ThreadControls.vue` — the dialog lists unpublished worktrees.
- `apps/web/components/fleet/threads/ThreadWorktreeRow.vue` — draft banner and removed state.
- `apps/web/pages/[project]/threads/[id].vue` — `onArchive` passes `force` and handles the 409.
- `apps/web/lib/thread-controller.ts` — `archive(force: boolean)`.
- `apps/web/lib/thread-types.ts` — `ThreadWorktreeDto` gains `unpublished`, `removedAt`, `removedReason`.
- `apps/web/lib/fleet-types.ts` — `FleetRunner` gains `diskUsage`.
- `apps/web/pages/admin/fleet/runners.vue` — the Disk column.
- `apps/web/i18n/locales/en.json` — new strings.
- `apps/web/i18n/locales/zh.json` — new strings.

### Seams

- US-002 -> US-003: `prState`, `prHeadSha` and `removedAt` written by US-002 are what US-003's `doneWorktrees` reads.
- US-001 -> US-008: `SyncResponse.doneWorktrees` is what the daemon stores; `SyncRequest.housekeeping` is what it sends.
- US-006 -> US-007: `pruneThreadWorktrees` calls `worktreeIsSafe` and reads `lastUsedAt` from `thread.json`.
- US-007 -> US-008: `pruneThreads` (entry point: the daemon's prune pass) calls `pruneThreadWorktrees` with the latest `doneWorktrees`.
- US-004 -> US-009: `ThreadWorktreeDto.unpublished`, `removedAt`, `removedReason` and `RunnerDto.diskUsage` feed the web.
- US-005 -> US-009: the archive body `{ force: true }` is what "Archive anyway" sends.

## Acceptance Criteria

### US-001

1. [review] `packages/fleet-protocol/src/index.ts` defines `WorktreeRemovalReason` as the literal union `pr_done`, `idle`, and `RemovedWorktree` as `{ threadId: string; repoId: string; reason: WorktreeRemovalReason }`.
2. [review] `packages/fleet-protocol/src/index.ts` defines `RunnerDiskUsage` as `{ threadsBytes: number; workspaceBytes: number; measuredAt: string }` and `RunnerHousekeepingReport` as `{ removedWorktrees: RemovedWorktree[]; diskUsage?: RunnerDiskUsage }`.
3. [review] `packages/fleet-protocol/src/index.ts` defines `DoneWorktree` as `{ threadId: string; repoId: string; feature: string; headSha?: string }`.
4. [review] `SyncRequest` gains optional `housekeeping: RunnerHousekeepingReport`, `SyncResponse` gains optional `doneWorktrees: DoneWorktree[]`, and `RunnerCapabilities` gains optional `worktreeCleanup: true`.

### US-002

1. [integration] After the migration, a new `ThreadWorktree` row has `prState`, `prHeadSha`, `removedAt` and `removedReason` all null, and a new `Runner` row has `diskUsage` null.
2. [integration] One `FleetPrStateRefresher.refresh()` pass with a PR reader that answers PR 7 of repository `r1` as merged with `headSha` `abc` sets `prState` to `merged` and `prHeadSha` to `abc` on the worktree on `r1` whose `prNumber` is 7.
3. [integration] A pass with the reader answering PR 7 as closed and not merged sets that worktree's `prState` to `closed`.
4. [integration] A pass with the reader answering PR 7 as an open draft sets that worktree's `prState` to `draft`, and the next pass reads PR 7 again.
5. [integration] A worktree whose `prNumber` is null is not read: the reader is never called for it.
6. [integration] A worktree whose `prState` is already `merged` is not read again on the next pass.
7. [integration] A worktree whose `removedAt` is set is not read.
8. [integration] In the same pass a ticket link on PR 9 is refreshed to `merged` exactly as before this change.
9. [integration] When the reader for repository `r1` cannot be built, the pass's `failedRepos` counts `r1` and the worktree on `r1` keeps its `prState`.
10. [integration] Ingesting a `published` line with `prNumber` 9 for a worktree whose `prNumber` is 7 and `prState` `merged` leaves `prNumber` 9, `prState` null and `prHeadSha` null.

### US-003

1. [unit] The API capability parser keeps `worktreeCleanup: true` in the parsed capabilities, drops an absent flag, and refuses `worktreeCleanup: 'yes'` like other malformed flags.
2. [integration] A sync from a runner whose stored capabilities include `worktreeCleanup: true` answers `doneWorktrees` containing `{ threadId, repoId, feature, headSha: 'abc' }` for an ACTIVE PROJECT thread pinned to it whose worktree has `prState` `merged`, `prHeadSha` `abc` and `removedAt` null.
3. [integration] The same worktree with `prState` `closed` and `prHeadSha` null is listed without `headSha`.
4. [integration] A worktree with `prState` `open` is not listed.
5. [integration] A merged worktree on a thread pinned to another runner is not listed.
6. [integration] A merged worktree on whose `(threadId, repoId)` a `FleetFlow` is in a live state is not listed; once that flow is `COMPLETED` it is listed on the next sync.
7. [integration] A merged worktree whose `removedAt` is set is not listed.
8. [integration] A sync from a runner without `worktreeCleanup` in its capabilities answers no `doneWorktrees` field.
9. [integration] A sync whose body carries `housekeeping.removedWorktrees` `[{ threadId: T, repoId: 'r1', reason: 'idle' }]` for thread T pinned to the syncing runner sets that worktree's `removedAt` to a time, `removedReason` to `idle` and `writtenPaths` to an empty list.
10. [integration] The same entry for a thread pinned to another runner leaves that worktree unchanged and the sync answers 200.
11. [integration] A sync whose `housekeeping.diskUsage` is `{ threadsBytes: 100, workspaceBytes: 200, measuredAt: '2026-12-19T00:00:00.000Z' }` stores that object on the runner's `diskUsage`.
12. [integration] A sync whose `housekeeping.removedWorktrees` entry has reason `deleted` is refused with 400.
13. [integration] A sync whose `housekeeping.removedWorktrees` has 257 entries is refused with 400.
14. [integration] A sync whose `housekeeping.removedWorktrees` entry has a 65-character `threadId` is refused with 400.
15. [integration] A `pr_done` entry for a worktree whose `prState` is `open` leaves that worktree's `removedAt` null.

### US-004

1. [integration] `findThreadAssign` for a session job of a PROJECT thread with worktrees on `r1` and `r2`, where `r2`'s row has `removedAt` set, returns `worktrees` naming only `r1`.
2. [integration] The session instructions built by `jobTargetFor` for that thread name the `r1` worktree and not the `r2` one.
3. [integration] A runner spec-version upload naming `repoId: 'r2'` on that thread answers `{ ok: false, reason: 'no_worktree' }`.
4. [integration] `POST /api/projects/:slug/threads/:id/publish` with body `{ repoId: 'r2' }` answers 409 with message key `threads.noWorktree`.
5. [integration] `findActiveWorktreeHolder('r2', <removed feature>, null)` returns null when the only row holding that feature is removed.
6. [integration] A runner open-worktree request on `r2` with feature `other` answers `{ ok: true, created: true }`, and afterwards the thread has one row on `r2` with feature `other`, `removedAt` null and no spec versions.
7. [integration] A runner open-worktree request on `r2` with the removed row's own feature also answers `{ ok: true, created: true }` with a fresh row.
8. [integration] `GET /api/projects/:slug/threads/:id` answers every worktree, removed ones included, each with `removedAt` (an ISO string or null) and `removedReason` (`pr_done`, `idle` or null).
9. [integration] The same read answers `unpublished: true` for a worktree whose `writtenPaths` is `['docs/a.md']`.
10. [integration] The same read answers `unpublished: false` for a worktree with no written paths and equal `latestSpecSha256` and `publishedSpecSha256`.
11. [integration] `GET /api/fleet/runners` answers `diskUsage` as the stored object for a runner that reported one, and null for a runner that has not.
12. [integration] `koda_start_flow` on that thread, with `r2`'s removed row holding a `publishedSha`, covers only `r1`.

### US-005

1. [unit] `worktreeHasUnpublishedWork` returns true for a row with `writtenPaths` `['docs/a.md']` and `removedAt` null.
2. [unit] It returns true for a row with no written paths whose `latestSpecSha256` is `a` and `publishedSpecSha256` is `b`.
3. [unit] It returns false for a row with no written paths and `latestSpecSha256` null.
4. [unit] It returns false for a row with written paths whose `removedAt` is set.
5. [integration] `POST /api/projects/:slug/threads/:id/archive` with no body on a thread whose worktree has `writtenPaths` `['docs/a.md']` answers 409 with message key `threads.archiveUnpublished`, and the thread stays `ACTIVE`.
6. [integration] The same call with body `{ force: true }` answers 200 and the thread is `ARCHIVED`.
7. [integration] The same call with no body on a thread whose worktrees have no unpublished work answers 200 and the thread is `ARCHIVED`.
8. [integration] When the archive route is held for approval with body `{ force: true }`, executing the approved request on a thread with unpublished work archives it.
9. [integration] When the held request has no `force`, executing it on a thread with unpublished work fails with `threads.archiveUnpublished` and the thread stays `ACTIVE`.
10. [integration] The 409 `threads.archiveUnpublished` (archive with no body on a thread with written paths) requested with `Accept-Language: zh` answers a Chinese message, and with `en` an English one.
11. [integration] After the 52nd distinct spec upload on one worktree whose `publishedSpecSha256` is version 1's hash, the worktree holds versions 1 and 3 through 52 (51 rows).
12. [integration] After the 51st distinct upload on a worktree with `publishedSpecSha256` null, it holds versions 2 through 51 (50 rows).
13. [integration] After that, `GET .../worktrees/:repoId/spec-versions` answers those rows newest first.

### US-006

1. [unit] `worktreeIsSafe(git, dir)` returns true for a worktree checked out at a commit that `refs/remotes/origin/main` contains, with no changes.
2. [unit] It returns false when the worktree has an untracked file.
3. [unit] It returns false when the worktree has a commit that no `refs/remotes/origin/*` ref contains and no other changes.
4. [unit] It returns true for that same worktree when called with `headSha` equal to the worktree's `HEAD`.
5. [unit] It returns false when `git status` fails in the directory.
6. [unit] Registering a PROJECT worktree writes its `thread.json` entry with `lastUsedAt` equal to the registration time.
7. [unit] A later `updateThreadWorktrees` call whose mutate function returns the entries it was given keeps each entry's `lastUsedAt`.
8. [unit] The end of a session turn stamps `lastUsedAt` on the `thread.json` entry of every worktree in that turn's assignment.

### US-007

1. [unit] `pruneThreadWorktrees` with `doneWorktrees` naming `(T, r1, feat1)`, a safe `r1` worktree of inactive thread T, and a clone whose `refs/heads/feat/feat1` points at the worktree's `HEAD`, withdraws the worktree, deletes that branch, drops `r1` from T's `thread.json`, and returns `removed` `[{ threadId: T, repoId: 'r1', reason: 'pr_done' }]` and `clones` naming the `r1` clone.
2. [unit] The same call when `refs/heads/feat/feat1` points at a commit that is not the worktree's `HEAD` and that no `origin` ref contains withdraws the worktree but keeps that branch.
3. [unit] The same call when the `r1` worktree has an untracked file keeps the worktree, the branch and the entry, and returns no removal.
4. [unit] A done worktree with an unpushed commit equal to the entry's `headSha` is removed with reason `pr_done`.
5. [unit] A safe worktree not named in `doneWorktrees` whose `lastUsedAt` is 15 days before `nowMs`, with `idleTtlMs` 14 days, is withdrawn and returned with reason `idle`, and its clone's `refs/heads/feat/<feature>` is kept.
6. [unit] A safe worktree whose `lastUsedAt` is 13 days before `nowMs` is kept.
7. [unit] An entry with no `lastUsedAt` that is not done is kept, and afterwards its `thread.json` entry has `lastUsedAt` equal to `nowMs`.
8. [unit] A thread that `currentActiveThreadIds()` names is not touched, even when named in `doneWorktrees`.
9. [unit] An entry whose clone key is locked when the pass reaches it is kept, and the pass does not wait for the key.
10. [unit] When withdrawing one worktree fails, the other threads' eligible worktrees are still removed and returned, and the failing entry stays in `thread.json`.
11. [unit] An entry whose directory does not exist is dropped from `thread.json` and returned with reason `idle`.
12. [unit] A thread whose id is in `archivedThreadIds` is not examined.

### US-008

1. [unit] `pruneThreads` with a done, safe worktree of an inactive thread returns `removed` naming it, and afterwards `git worktree list` on its clone no longer names the removed directory.
2. [unit] After a removal, `pruneThreads` runs `git worktree prune` on that clone: a worktree directory deleted by hand from the same clone beforehand is no longer listed by `git worktree list`.
3. [unit] `pruneThreads` runs `git gc --auto --quiet` on each clone under the workspace root whose key is unlocked and for which `jobHoldsRepo` is false, and not on a clone for which `jobHoldsRepo` is true.
4. [unit] A failing `git gc` on one clone is logged as a warning and the next clone still runs.
5. [unit] `pruneThreads` still removes an archived thread's directory and prunes the skill cache when the worktree phase throws.
6. [unit] `TUNING.threadWorktreeIdleTtlMs` is 1_209_600_000.
7. [unit] `measureDiskUsage` over a fixture with a 100-byte file under `threads` and a 300-byte file under the workspace root returns `threadsBytes` 100 and `workspaceBytes` 300.
8. [unit] `measureDiskUsage` does not count the target of a symbolic link and skips an unreadable directory without failing.
9. [unit] `HousekeepingReport` after recording one removal and a disk measurement yields a request part carrying both; after `settle(2xx)` it yields nothing until something new is recorded.
10. [unit] After `settle` with no answer or a 5xx, the next request part carries the same removals again.
11. [unit] After `settle(400)` or `settle(413)`, the pending removals are dropped.
12. [unit] With 300 pending removals, a request part carries the first 256, and after `settle(2xx)` the next carries the remaining 44.
13. [unit] `buildSyncRequest` given `housekeeping` and jobs whose events would fill `MAX_BODY_BYTES` returns a request whose serialized body is at most `MAX_BODY_BYTES` and still carries the `housekeeping`.
14. [unit] A `syncOnce` whose response carries `doneWorktrees` replaces the list the daemon passes to the next `pruneThreads`; a response without the field keeps the previous list.
15. [unit] The runner's capability object includes `worktreeCleanup: true`.

### US-009

1. [unit] `formatRunnerDisk({ threadsBytes: 1073741824, workspaceBytes: 536870912, measuredAt })` returns `1.5 GiB`, and `formatRunnerDisk(null)` returns a dash.
2. [unit] `isRunnerDiskWarning` returns true at a sum of `RUNNER_DISK_WARN_BYTES` (21474836480) and false one byte below.
3. [unit] The runners page renders a Disk cell with the formatted sum and a warning style for a runner whose sum is 25 GiB.
4. [unit] `ThreadControls` opened for archive on a thread whose worktree `owner/r1` has `unpublished: true` and two written paths lists `owner/r1` with `2 files not published` and labels the confirm button "Archive anyway".
5. [unit] Confirming that dialog emits `archive` with `{ force: true }`.
6. [unit] The dialog on a thread with no unpublished worktree shows the existing confirm text and emits `archive` with `{ force: false }`.
7. [unit] The controller's `archive(true)` posts body `{ force: true }` to `/projects/:slug/threads/:id/archive`.
8. [unit] When the archive call answers 409 `threads.archiveUnpublished`, the page reloads the thread and opens the archive dialog again.
9. [unit] `ThreadWorktreeRow` for a worktree with `unpublished: true` on a thread with no active job shows the "Draft not published" banner and its Publish and Discard actions.
10. [unit] The same row on a thread with an active job shows no banner.
11. [unit] A row whose `removedReason` is `pr_done` shows "Removed: feature done" and no Publish, Discard, Plan or Run action.
12. [unit] A row whose `removedReason` is `idle` shows "Removed: idle 14 days".
13. [unit] Every new string exists in both `en.json` and `zh.json` under the same key.
