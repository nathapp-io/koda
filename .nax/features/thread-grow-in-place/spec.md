# SPEC: Thread grows in place (0..n worktrees)

## Summary

A PROJECT thread is no longer read-only and no longer stuck without a checkout. It owns zero or more worktrees, at
most one per repository of its project, each a checkout of `feat/<feature>`, opened by its agent with the new runner
tool `koda_open_worktree(repo, feature, baseRef?)` when the conversation turns into repository work. Opening is free
and needs no approval. A PROJECT thread may use the `ask` and `full` modes under the existing `thread.mode.ask` /
`thread.mode.full` keys. A REPO thread keeps exactly one worktree (its creation repository, opened on the first turn
as today) and runs exactly as today on the runner; in the database both kinds now keep their worktree state in a new
`ThreadWorktree` table, so Plan, Run, Publish, Discard, live publish, the stale banner, the PR status and the flows'
published-spec reads all work per worktree, addressed by `repoId`. Existing REPO threads are migrated to one worktree
row each; their files on the runner do not move. The thread page shows a worktree strip: one row per worktree with
its repository, branch, written files, PR status, stale banner and its own Publish, Discard, Plan and Run, and a
PROJECT thread shows the mode switch.

This is feature 3 of the approved design `docs/superpowers/specs/2026-12-17-thread-grow-in-place-design.md`
(section 6.1 and the data-migration constraint of section 7), narrowed by the owner on 2026-12-17: only PROJECT
threads grow; a REPO thread stays a one-worktree thread. Section 6.8's cleanup policy is a separate later feature;
this one only keeps the daily prune working for the new layout.

## Motivation

On 2026-12-16 the owner asked a PROJECT thread to bundle tickets into one nax run. The agent knew the steps but could
not take them: a PROJECT thread is read-only (`thread-input.ts:79`, `threads.service.ts:188`), has no checkout, and
cannot write a spec; it told the owner to create the spec file on GitHub by hand. A REPO thread can write, but only in
the one repository and feature fixed at creation, so a conversation that starts at the project level has to be
abandoned and restarted in a new thread once the repository is known. The design's goal G1 is one thread from first
question to pull request; feature 4 (the spec panel and one-approval flow start) builds on the worktrees this feature
adds.

## Design

### Approach

**Data model.** A new table `ThreadWorktree` holds everything that today describes "the" checkout of a thread:
`id`, `threadId` (FK to `ChatThread`, on delete cascade), `repoId` (FK to `FleetRepo`, on delete cascade), `feature`,
`baseRef`, `specPath`, `writtenPaths String[]`, `publishedSha String?`, `specPublished Boolean`, `lastWrite Json?`,
`stale Boolean @default(false)`, `prUrl`, `prNumber Int?`, `prError`, `prRequestedById`, `prRequestedByType`,
`prReviewJobId`, `prReviewError`, `createdAt`, `updatedAt`; `@@unique([threadId, repoId])` and `@@index([repoId,
feature])`. Migration `20270120090000_thread_worktrees` creates it and inserts one row for every `ChatThread` with
`kind = 'REPO'`, a non-null `repoId` and a non-null `feature`, with id `'tw' || "id"`, copying `feature`, `baseRef`,
`specPath` and the eleven per-worktree columns, and `stale` true exactly when `session->>'stale' = 'true'`.
`ChatThread.repoId`, `baseRef`, `feature` and `specPath` stay as the REPO thread's creation inputs (the partial unique
index `ChatThread_active_repo_feature_key` stays). The eleven per-worktree `ChatThread` columns (`writtenPaths`,
`publishedSha`, `specPublished`, `lastWrite`, `prUrl`, `prNumber`, `prError`, `prRequestedById`, `prRequestedByType`,
`prReviewJobId`, `prReviewError`) are mirrored onto the worktree row by US-003, stop being read in US-004/US-005 (API) and US-014/US-015 (web), and stop
being written and are dropped by the terminal migration `20270121090000_drop_thread_worktree_columns` (US-016);
`ThreadSession.stale` likewise stops being written in US-016 and leaves the type in US-016.

Every thread read that maps to a `ChatThreadRecord` loads its worktrees in the same query through one shared Prisma
include constant, `THREAD_WITH_WORKTREES` (`{ worktrees: { include: { repo: { select: { owner, name } } }, orderBy:
[{ createdAt: 'asc' }, { id: 'asc' }] } }`), so `mapThread` stays synchronous and the thread list is not N+1 (`mapThread` maps `row.worktrees ?? []`, so a row read
without the include maps to no worktrees);
`ChatThreadRecord` gains `worktrees: ThreadWorktreeRecord[]`. The repository interface gains `listWorktrees(threadId)`,
`lockRepo(repoId)` (`SELECT ... FOR UPDATE` on `FleetRepo`), `findActiveWorktreeHolder(repoId, feature, exceptThreadId)`
and `insertWorktree(input)`; services never query Prisma directly.

**State move (US-003 to US-005, then US-016).** The move never leaves the branch half-moved. US-003 makes every API
writer of the eleven columns and `session.stale` also write the thread's only worktree row (a dual write; the thread
columns keep being written for REPO threads): the ingest fold, `ThreadJobEffects.onPublishAck`
(`thread-job-effects.ts:240`, which records a rejected live publish as `lastWrite`), `prRequestedById`/
`prRequestedByType` in `publish`, and `recordPrReview`. US-004 moves the thread-action readers to the worktree row:
the publish guard, `plan` and `ThreadsService.lockForFlow` (`specPublished`) and `prContext`. US-005 moves the flow
readers of `publishedSha` without changing what they read: `ThreadsService.lockForFlowTransition(projectId, threadId,
repoId)` and `lockForFlow(projectId, threadId)` answer a `FlowThreadRecord` (`ChatThreadRecord` plus `publishedSha:
string | null`) whose `publishedSha` is the worktree's on that repository (for `lockForFlow`, the REPO thread's own),
and `FleetFlowsService` start and `respec` and `FleetFlowAdvanceService.lockParent` pass the flow's `repoId`. US-006 adds addressing by `repoId`. US-016 stops the thread-column writes and drops the columns.

A REPO thread's create inserts its `ThreadWorktree` row in the same transaction as the thread, as a nested
`worktrees: { create }` so the create response already carries it, after `lockRepo` and the holder check below. A PROJECT thread
starts with none; a row is added by `koda_open_worktree` (US-009). WORKSPACE threads never have one.

**Feature uniqueness.** A feature branch belongs to one active thread per repository. Opening a worktree and creating
a REPO thread both lock the `FleetRepo` row (`lockRepo`) and refuse with `threads.featureTaken` (the
existing 409, `{ feature }`) when another thread whose `status` is `ACTIVE` already has a `ThreadWorktree` with the same
`repoId` and `feature`; the check (`findActiveWorktreeHolder`) runs inside the repository's transaction after
`lockRepo`, never in the service before it. The existing partial unique index still backs the REPO-to-REPO case.

**Addressing a worktree (US-006).** `repoThreadFields` (`chat-thread.domain.ts:31`) is replaced by
`resolveThreadWorktree(worktrees: ThreadWorktreeRecord[], repoId?: string): ThreadWorktreeRecord`: with a `repoId` it
answers that repository's row or throws `ConflictAppException({ repoId }, 'threads.noWorktree')`; without one it answers
the only row, throws `ValidationAppException({ reason: 'repoId' }, 'threads.worktreeRequired')` when there are two or
more, and `ConflictAppException({}, 'threads.noWorktree')` when there are none. Plan, Run, Publish and Discard take an
optional `repoId` in their bodies (`PlanThreadDto`, `RunThreadDto`, `PublishThreadDto`, new `DiscardThreadDto`) and
resolve their worktree this way, for PROJECT and REPO threads alike. Every other caller of `repoThreadFields` moves too:
`jobTargetFor`'s REPO branch (to the thread's creation columns, which every REPO thread has), `FleetFlowsService.lockThreadEntry` (`fleet-flows.service.ts:322`) and
`ThreadsService.lockForFlow` (`threads.service.ts:156`), which keeps refusing a PROJECT or WORKSPACE thread with
`threads.notRepoThread` by an explicit kind check because flows stay REPO-only in this feature (a PROJECT thread with a worktree may now plan,
run, publish and discard; with none it answers `threads.noWorktree`). The PUBLISH and DISCARD jobs are created on the
worktree's repository (`repoId` = the worktree's, `ref` = its `baseRef`), and `FleetThreadTurn` gains `repoId String?`,
set on PUBLISH and DISCARD turns to that repository. A live publish (`THREAD_PUBLISH` into a running session) of a PROJECT thread carries
the repository in its payload: `{ repoId }` or `{ repoId, openPr: true, prBody }`; a REPO thread's payload stays `{}`
or `{ openPr: true, prBody }`, because an older runner's `readPublishRequest` rejects any other key.
`ChatThreadRepository.handoff(threadId, repoId)` reads the latest PLAN and RUN job of that repository only, `run`
requires a completed PLAN on the same repository, and `ThreadWorktreeDto` carries its own `handoff`.

**Ingest.** The runner's write lines (`write_doc`, `published`, `publish_failed`, `discarded`, `discard_failed`) gain
an optional `repoId`. The fold writes the worktree row of `(threadId, repoId)`; a line without `repoId` (every line of
an older runner, and every REPO-thread line) folds into the thread's only worktree; a line without `repoId` on a thread
with two or more worktrees, or naming a `repoId` the thread has no worktree for, is skipped and logged as
`thread ingest: write line has no worktree`. `session_started` gains `staleRepoIds?: string[]`: each named worktree is
marked `stale` and every other worktree of the thread is set not stale; the legacy `stale: true` marks the thread's
only worktree (on a thread with two or more it is skipped and logged `thread ingest: stale without worktree`), and a
`session_started` with neither field sets every worktree of the thread not stale, as today's whole-session replace does.
A rejected `THREAD_PUBLISH` ack records `lastWrite` on the worktree its command payload's `repoId` names, else the
thread's only worktree. A `discarded` line clears its
worktree's `stale`. `ThreadSpecPublishedEvent` gains `repoId`, and the PR review path (`ThreadPrReviewListener`,
`prContext`, `recordPrReview`) reads and writes the worktree of that repository.

**Flows.** A flow has one `repoId` and an optional `threadId`. Everything a flow reads from its thread's published spec
(`FleetFlowsService` start at `fleet-flows.service.ts:318-329` and `respec` at `:186`, `FleetFlowAdvanceService`
`lockParent` and the head choice at `fleet-flow-advance.service.ts:788,852`) reads the thread's worktree for the
flow's `repoId`. Starting a flow from a thread stays REPO-only in this feature (the route still refuses a PROJECT
thread); feature 4 widens it.

**Assign, placement, credentials.** The protocol gains `ThreadWorktreeAssign { repoId; owner; name; defaultBranch;
cloneUrl; feature; baseRef }`, `ThreadAssign.worktrees?: ThreadWorktreeAssign[]` and `ThreadAssign.targetRepoId?:
string`, and the runner capability `threadWorktrees?: true`. Placement attaches `worktrees` (every row of the thread,
oldest first; `findThreadAssign` answers the rows' repository data and the attach step builds each `cloneUrl` with
`cloneUrlFor` and its VCS config) to a PROJECT SESSION, and `targetRepoId` (the turn's `repoId`) to every PUBLISH and DISCARD, only on a
runner advertising `threadWorktrees`. `threadCapabilityMisfit` answers the new misfit `thread_worktrees` (rank 2 in `THREAD_MISFIT_ORDER`, shared with `thread_modes`, which
is checked first; it is added to every `MisfitReason` list: `dashboard.types.ts:126`, the `fleet-job.dto.ts:170`
`@ApiProperty` enum, and the web `fleet` misfit strings in `en.json`/`zh.json`) when a runner
without `threadWorktrees` is offered a PROJECT SESSION whose mode is not `read` or whose thread has a worktree, or a
PROJECT PUBLISH or DISCARD. `PlacementThread` gains optional `worktreeCount?: number` (absent means 0):
`findThreadAssign` returns `worktrees` for every PROJECT SESSION, `placementThreadOf` sets the count from it, and the
attach step removes `worktrees` again for a runner without `threadWorktrees`; `threadServeMisfit` counts the thread's
rows on the `modesOnly` path (create and mode change); the send path keeps judging without a count, and placement's
misfit is the backstop there. Git credentials (`SyncService.grantTokens`): a token request naming a `repoId` for a THREAD
job is granted write-capable (the same mint as the job's own repository) when the job's thread has a `ThreadWorktree`
on that repository, whatever its kind and action; otherwise the existing PROJECT SESSION read-only rule applies
unchanged. A PROJECT thread's PUBLISH and DISCARD jobs get their own repository's default token (today every PROJECT
thread job is refused `repo_not_assigned`; the refusal now applies to PROJECT SESSION and WORKSPACE only). The PROJECT
session instructions (`buildProjectThreadInstructions`) list each open worktree as `owner/name on feat/<feature> at
worktrees/<owner>/<name>` and say that `koda_open_worktree` opens one.

**PROJECT modes.** `ThreadsController.create` (`threads.controller.ts:55-61`) runs
`assertModeAllowed`, the approval `alsoKeys` and `assertThreadServed` with the PROJECT mode as it does for REPO.
`validateCreateThread` accepts `ask` and `full` for PROJECT (WORKSPACE stays read-only), and the
normalised PROJECT shape now carries `mode`; `ThreadsService.create` runs `assertModeAllowed` for PROJECT too;
`changeMode` accepts any mode for PROJECT; `assertModeServed` no longer returns early for PROJECT, and PROJECT create
judges `normalized.mode` instead of a hard-coded `read`. The `modesOnly` path of `threadServeMisfit` also judges
`thread_worktrees` for a PROJECT thread, and `assertThreadServed` maps it to 409 `threads.worktreesUnavailable` (new
en/zh keys) instead of falling into its `unexpected thread misfit` default.

**Opening a worktree.** A new runner route `POST /fleet/runner/jobs/:jobId/thread-worktrees?leaseEpoch=<n>` (new
`RunnerThreadWorktreeController`, `@RunnerRoute()`, `@Requires('runner.tool.call')`) takes `{ repo: 'owner/name',
feature, baseRef? }` through `ServerClient.openThreadWorktree` on the runner and answers `{ ok: true, worktree: ThreadWorktreeAssign, created: boolean }` or `{ ok: false,
reason }`. It fences like `RunnerToolService.call` (threads disabled 409, stale lease 409, job not a RUNNING THREAD job 409, a
pending `THREAD_CLOSE` 409) and additionally answers 409 for a THREAD job whose turn action is not `SESSION`,
then, in one transaction under the `FleetRepo` row lock: refuses `thread_not_project` unless the job's thread is an
ACTIVE PROJECT thread; `repo_unknown` unless `repo` names a repository of the thread's project; `repo_not_fetchable`
unless `fetchableProjectRepos` keeps it; `feature_invalid` unless the feature passes the dispatch `FEATURE_RE`; `baseRef_invalid` unless a given `baseRef`
passes `GIT_REF_RE` and has no `..` (the rule `validateCreateThread` applies);
`forbidden` unless the job's requester holds `thread.create` in the project; answers the existing row with `created:
false` when the thread already has a worktree on that repository with the same feature; refuses `worktree_exists`
when it has one with another feature; refuses `feature_taken` under the uniqueness rule above; otherwise inserts the row
(`baseRef` defaulting to the repository's `defaultBranch`, `specPath` `.nax/features/<feature>/spec.md`) and answers
`created: true`. `cloneUrl` is built the way `withProjectRepos` builds it.

**Runner layout and tools (US-011 to US-013).** A REPO thread is unchanged on the runner: one worktree at `threads/<id>/wt`, session
working directory = that worktree. A PROJECT thread's session working directory becomes `threads/<id>/project/`
(`threadProjectDir(homeDir, threadId)`; today `threads/<id>/scratch`, which stays for the web and MCP inputs). It is a
subdirectory on purpose: `thread.json` and `transcript/` stay outside what an `ask` or `full` agent can write. Its
worktrees live at `threads/<id>/project/worktrees/<owner>/<name>/` (`threadProjectWorktreeDir(homeDir, threadId, owner,
name)`, both segments checked by `assertSegment`), so the agent sees them as `worktrees/<owner>/<name>`. A WORKSPACE
session keeps `threads/<id>/scratch`. The runner's assign parser (`apps/runner/src/supervisor/assign-parser.ts`) accepts
`worktrees` (each entry's seven fields must be strings, else the assign is rejected as malformed) and `targetRepoId`
(a string). Each worktree is prepared each prepared with the existing `prepareThreadWorktree` steps (shared clone `repoDirFor(workspaceRoot, owner,
name)`, tip `feat/<feature>` else `origin/<baseRef>`, `git worktree add --detach --lock`). At session start every entry
of `thread.worktrees` is prepared, each with the credential `acquireRepo(row, { repoId, cloneUrl })` returns; a
worktree that fails to prepare does not fail the session: `list_repos` reports it as `owner/name: worktree unavailable:
<reason>` and the other worktrees stay usable. `thread.json` keeps `repoDir` (REPO) and gains `worktrees: [{ repoId,
repoDir, dir }]` (PROJECT); `pruneArchivedThreads` withdraws every registered worktree of an archived thread (each with
`git worktree remove --force --force` in its own clone) before removing the thread directory, and skips (logging) an
entry whose `repoDir` is not under the workspace root or whose `dir` is not under `threads/<id>/project/worktrees`. The runner advertises
`threadWorktrees: true`.

`koda_open_worktree` is a runner-local tool (built beside `buildProjectThreadTools`, offered only to PROJECT sessions
on this runner): it calls the route above through the new `ServerClient.openThreadWorktree(args: { jobId, leaseEpoch, repo,
feature, baseRef? }): Promise<ThreadOpenWorktreeResponse>` (`apps/runner/src/sync/http.ts`), and on `ok` drops any token the session cached for that repository (`TokenCache.drop(jobId, leaseEpoch,
repoId)` through a new `RepoCredentialProvider.dropRepo(job, repoId)`, because a token minted before the worktree
existed is read-only) and acquires the credential, prepares the worktree, records it in
`thread.json` and replaces the session's worktree set with a new set that includes it (never mutated in place), and answers `Opened owner/name on feat/<feature> at
worktrees/<owner>/<name>.`; on a refusal or a failed preparation it answers an error result naming the reason (the row
stays; the next session start prepares it again). In a PROJECT session the code tools (`list_files`, `search_repo`,
`read_file`) read a repository that has a worktree from that worktree's files instead of its pinned mirror, and
`write_doc` is offered with a required `repo` argument, writing only to a worktree of that repository and only to the
paths `isAllowedThreadDocPath(path, <that worktree's feature>)` admits.

Publish, live publish and Discard on the runner address the worktree named by `targetRepoId` (a PUBLISH or DISCARD
job) or by the live-publish payload's `repoId`; with neither, the REPO thread's single worktree as today. Publishing
uses that repository's credential, mutex key and PR step. Every write line a PROJECT worktree produces carries its
`repoId`; `session_started` lists `staleRepoIds` for PROJECT worktrees whose preparation reported `stale`. A live
publish into a PROJECT session is no longer rejected `not_repo_thread`; it is rejected `no_worktree` when the payload
names no worktree of the session.

**Web.** `ThreadDto` gains `worktrees: ThreadWorktreeDto[]` (`repoId`, `repo` as `owner/name`, `feature`, `baseRef`,
`specPath`, `writtenPaths`, `publishedSha`, `specPublished`, `lastWrite`, `stale`, `prUrl`, `prNumber`, `prError`,
`prReviewJobId`, `prReviewError`). The thread page renders `ThreadWorktreeStrip.vue`: one `ThreadWorktreeRow.vue` per
worktree with its repository, `feat/<feature>`, written-file count, `ThreadPrStatus`, the stale banner and its own
Publish, Discard, Plan and Run, each posting `repoId` (the controller's `publish`, `discard`, `plan` and `run` take a
`repoId`). `handoffActionState` and `showStaleBanner` take the worktree. A PROJECT thread shows `ThreadModeControl`,
and the new-thread form offers the modes the viewer holds for PROJECT as for REPO. The flow-start, ticket next-step,
ticket page, timeline and move-warning reads (`fleet-flow-start.ts`, `ticket-next-step.ts`,
`pages/[project]/tickets/[ref].vue`, `thread-timeline.ts`, `thread-move.ts`) read the worktree instead of the thread
row.

### Integration

Read-only symbols (verified on main 8b54037a6):

- `resolveTip` and `placeWorktree` (`apps/runner/src/thread/thread-worktree.ts:101,147`, module-internal), reused by the
  changed `prepareThreadWorktree` below.
- `repoDirFor(workspaceRoot, owner, name)` (`apps/runner/src/paths/safe-segment.ts:43`); `threadDirFor`, `threadWorktreeDir`,
  `threadScratchDir`, `threadMetaPath` (`apps/runner/src/thread/thread-paths.ts`).
- `RepoCredentialProvider.acquireRepo(job, { repoId, cloneUrl }, options)` (`apps/runner/src/credentials/broker.ts:64`).
- `fetchableProjectRepos(repos)` and `withProjectRepos` with `cloneUrlFor` (`apps/api/src/fleet/jobs/project-repos-assign.ts:17,30`).
- `isAllowedThreadDocPath(path, feature)` (`packages/fleet-protocol/src/thread-doc-paths.ts`).
- `RunnerToolService.call` fencing (`apps/api/src/fleet/assistant/runner-tool.service.ts:39`) and `RunnerToolController`
  (`runner-tool.controller.ts`) as the route pattern.
- `FEATURE_RE` (`apps/api/src/fleet/jobs/dispatch-input.ts`), `isUniqueViolation(error, 'repo_feature')` at `threads.service.ts:108`.

Changed symbols. The baseline only locates the code; the target is what to build.

- `repoThreadFields` (`apps/api/src/fleet/threads/domain/chat-thread.domain.ts:31`). Baseline: answers the REPO thread's
  `{ repoId, baseRef, feature, specPath }` or throws `threads.notRepoThread`. Target: removed; callers use
  `resolveThreadWorktree(worktrees, repoId?)` in the same file.
- `validateCreateThread` (`apps/api/src/fleet/threads/thread-input.ts:79`). Target: PROJECT accepts `read`, `ask`,
  `full` and returns `mode`; WORKSPACE stays `read` only.
- `ThreadsService.changeMode` and `assertModeServed` (`threads.service.ts:182,72`). Target: PROJECT is checked like REPO.
- `ThreadsService.plan(projectId, threadId, userId, input: PlanThreadDto, ...)` and `run(...)` (`threads.service.ts:254,279`). Target: the
  worktree comes from `resolveThreadWorktree(worktrees, input.repoId)`.
- `PrismaChatThreadRepository.publish(projectId, threadId, userId, canOperate, openPr)` and `discard(...)`
  (`prisma-chat-thread.repository.ts:763,877`). Target: gain a `repoId?: string` parameter after `canOperate` and
  `openPr`/after `canOperate` respectively, resolve the worktree, and create the job on its repository.
- `createThreadJob` / `jobTargetFor` (`prisma-chat-thread.repository.ts:1618,1651`). Target: PUBLISH and DISCARD
  target the worktree's repository and `baseRef` and set `FleetThreadTurn.repoId`; PROJECT SESSION instructions list
  worktrees.
- `writeLinePatch` / `foldWriteLine` / `writePatchData` (`ingest/thread-write-fold.ts:46`, `prisma-thread-ingest.repository.ts:894,925`).
  Target: patch the worktree row addressed as the Approach states.
- `findThreadAssign` (`prisma-fleet-job.repository.ts:537`) and placement's attach step (`placement.service.ts:399`).
  Target: `targetRepoId` for PUBLISH/DISCARD and `worktrees` for a PROJECT SESSION on a `threadWorktrees` runner.
- `threadCapabilityMisfit` (`placement-rules.ts:225`). Target: gains `thread_worktrees`.
- `SyncService.grantTokens` (`apps/api/src/fleet/sync/sync.service.ts:219`). Target: the worktree grant above.
- `ThreadAssign`, `ThreadRunnerLine`, `ThreadPublishPayload`, `RunnerCapabilities` (`packages/fleet-protocol/src/threads.ts:164,298,160`, `index.ts`). Target: the fields above.
- `thread-job-run.ts` PROJECT session (`:640-700`) and `prepare` (`:793`), `ThreadLivePublish` (`thread-live-publish.ts:43`),
  `discardThreadChanges` (`thread-discard.ts:52`), `prepareThreadWorktree` (`thread-worktree.ts:193`, gains an optional target
  directory), `writeThreadMeta` (`:163`), `withdrawWorktree` and `pruneArchivedThreads` (`:225,243`). Target: the runner layout above.
- Web: `ThreadController.publish(openPr?)`, `discard()`, `plan(body)`, `run(body)` (`apps/web/lib/thread-controller.ts:105-108`).
  Target: each takes the worktree's `repoId` and sends it in the body. `handoffActionState(thread, messages, action)`
  (`lib/thread-handoff.ts:65`). Target: `handoffActionState(thread, worktree, messages, action)`.

### Failure Handling

| Case | Behaviour |
|:---|:---|
| Plan/Run/Publish/Discard without `repoId` on a thread with 2+ worktrees | 400 `threads.worktreeRequired` (US-006) |
| `repoId` names no worktree of the thread, or the thread has none | 409 `threads.noWorktree` (US-006) |
| Write line without `repoId` on a multi-worktree thread, or naming an unknown worktree | line skipped, logged `thread ingest: write line has no worktree` (US-006) |
| Legacy `session_started` `stale: true` on a thread with 2+ worktrees | skipped, logged `thread ingest: stale without worktree` (US-006) |
| Rejected `THREAD_PUBLISH` ack | `lastWrite` `publish_failed` on the payload's worktree, else the only worktree (US-003, US-006) |
| Open route: repository outside the project / not fetchable / bad feature / bad `baseRef` / no `thread.create` / another feature open there / feature used by another active thread | `{ ok: false, reason }` with `repo_unknown` / `repo_not_fetchable` / `feature_invalid` / `baseRef_invalid` / `forbidden` / `worktree_exists` / `feature_taken` (US-010); the tool answers an error result naming it (US-012) |
| Open route from a REPO, WORKSPACE or archived thread | `{ ok: false, reason: 'thread_not_project' }` (US-010) |
| Open route: threads disabled, stale lease, job not RUNNING, turn action not SESSION, pending `THREAD_CLOSE` | 409, like the koda tool route (US-009) |
| A worktree fails to prepare at session start | session continues; `list_repos` reports `owner/name: worktree unavailable: <reason>` (US-011) |
| A worktree fails to prepare after `koda_open_worktree` | the tool answers an error naming the reason; the row stays and the next session start retries it (US-012) |
| `thread.json` entry outside the workspace root or the project worktrees directory | prune skips it and logs (US-011) |
| Live publish naming no worktree of the session | rejected `no_worktree` (US-013) |
| A runner without `threadWorktrees` offered a PROJECT session with a worktree or a non-read mode, or a PROJECT PUBLISH/DISCARD | placement misfit `thread_worktrees` (US-007); PROJECT create and mode change in `ask`/`full` answer 409 `threads.worktreesUnavailable` before queueing (US-008) |

## Out of Scope

- REPO threads opening a second worktree: owner ruling 2026-12-17, a REPO thread keeps exactly one worktree, its runner layout (`threads/<id>/wt`) and its session working directory; `koda_open_worktree` is offered to PROJECT sessions only.
- Moving an existing REPO thread's files on disk or any `git worktree move`: REPO threads keep their layout, so the design's lazy on-disk migration is not needed.
- Starting a flow from a PROJECT thread, `koda_start_flow`, the spec panel, spec versions and the one-approval flow start: feature 4 of the design.
- The worktree cleanup policy of design section 6.8 (removal on merged or closed PR, idle 14-day removal, archive warning on unpublished work, `git gc`, disk usage on the runner page): a separate later feature; only today's archived-thread prune is kept working for the new layout.
- Closing a worktree from the thread (removing one worktree while the thread stays active): no route or tool removes a worktree in this feature; archive removes them all.
- Brainstorming and spec-writing skills attached to PROJECT threads by default: feature 4.
- WORKSPACE threads: they stay read-only with no worktree.
- Deleting remote `feat/<feature>` branches.
- A new permission key for opening a worktree: the route checks the existing `thread.create` of the job's requester.
- Moving a thread to another runner keeps today's behaviour: the new runner prepares every worktree again from its branch tip at the next session start and local unpublished changes stay on the old runner, as the move warning says.
- A limit on the number of worktrees per thread beyond one per repository of the project.
- US-009 only: rate limiting of the open route; it is a runner route fenced by the lease like the koda tool route, which has none either.
- US-007 only: narrowing the write-capable token a session gets for its worktree repositories (owner ruling: the same posture as a REPO session's token for its repository).
- US-007 only: counting worktrees in the send path's serve check (`serveNeedOf`, `waitingServeNeed`); placement's `thread_worktrees` misfit still refuses an incapable runner for that turn.


## Stories

Sixteen stories, one capability (a thread owns its worktrees). The owner chose one feature over a split on
2026-12-17. Stories are per workspace package and every story stays at or under 15 assertions. The API state move is
a dual write (US-003), then the readers (US-004, US-005), then the drop (US-016), so every story leaves the branch
consistent.

### US-001: Protocol types for worktrees

No dependencies. Workdir: `packages/fleet-protocol`.

**No-test:** type declarations only; the package has a `type-check` script and no tests.

Add `ThreadWorktreeAssign`, `ThreadAssign.worktrees` and `targetRepoId`, the optional `repoId` on the five write lines,
`session_started.staleRepoIds`, the `repoId` on both `ThreadPublishPayload` forms, the open-worktree request, response
and refusal types, and the `threadWorktrees` runner capability.

### US-002: Worktree table, migration and the thread DTO

Depends on US-001. Workdir: `apps/api`.

Add the `ThreadWorktree` model and `FleetThreadTurn.repoId` in one migration with the REPO backfill, the
`THREAD_WITH_WORKTREES` include and `ThreadWorktreeRecord`, the repository methods, the REPO create row, the
feature-uniqueness rule on REPO create, and `worktrees` on `ThreadDto` (regenerating `openapi.json` and the CLI
client). Nothing reads the new rows yet besides the DTO.

### US-003: Write state is mirrored onto the worktree row

Depends on US-002. Workdir: `apps/api`.

Every API writer of the per-worktree state also writes the thread's only worktree row: the ingest fold (including
`stale` from `session_started` and its clearing), `onPublishAck`, the PR requester in `publish`, and `recordPrReview`.
The thread columns keep being written, so every reader stays correct.

### US-004: Thread actions read the worktree row

Depends on US-003. Workdir: `apps/api`.

The publish guard, `plan`, `ThreadsService.lockForFlow` and `prContext` read the worktree row instead of the thread
columns; the tests that seed the thread columns for those paths seed the worktree row.

### US-005: Flows read the worktree row

Depends on US-004. Workdir: `apps/api`.

`ThreadsService.lockForFlowTransition` (gaining `repoId`) and `lockForFlow` answer a `FlowThreadRecord` whose
`publishedSha` comes from the worktree on the flow's repository; `FleetFlowsService` and `FleetFlowAdvanceService` pass
the flow's `repoId`. The flow tests that seed the thread column seed the worktree row.

### US-006: Address a worktree by repository

Depends on US-005. Workdir: `apps/api`.

Replace `repoThreadFields` with `resolveThreadWorktree` at every caller, accept `repoId` in the Plan, Run, Publish and
Discard bodies, create PUBLISH and DISCARD jobs on the worktree's repository with `FleetThreadTurn.repoId`, put `repoId`
in the live-publish payload, and fold write lines, stale markers and published events by `repoId`.

### US-007: Assign, placement and credentials carry worktrees

Depends on US-006. Workdir: `apps/api`.

Return worktrees from `findThreadAssign`, attach them and `targetRepoId` on a `threadWorktrees` runner, add the
`thread_worktrees` misfit everywhere misfits are listed, parse the capability, grant worktree-repository tokens and
PROJECT PUBLISH/DISCARD default tokens, and list worktrees in the PROJECT instructions.

### US-008: PROJECT threads may use ask and full

Depends on US-007. Workdir: `apps/api`.

`validateCreateThread`, `ThreadsService.create`, `changeMode`, `assertModeServed`, `threadServeMisfit` and
`assertThreadServed` treat PROJECT modes like REPO modes and refuse an incapable runner with
`threads.worktreesUnavailable`.

### US-009: The open-worktree runner route

Depends on US-007. Workdir: `apps/api`.

Add `RunnerThreadWorktreeController` and `RunnerThreadWorktreeService.open`: fences, the happy path, idempotent
reopen, `baseRef` handling and the serialised insert under the repository lock.

### US-010: The open-worktree route's refusals

Depends on US-009. Workdir: `apps/api`.

The seven validation refusals and `thread_not_project` for REPO, WORKSPACE and archived threads.

### US-011: PROJECT sessions prepare their worktrees

Depends on US-001. Workdir: `apps/runner`.

Parse `worktrees` and `targetRepoId` in the assign parser, open a PROJECT session on `threads/<id>/project`, prepare
every assigned worktree, report unavailable ones through `list_repos`, record them in `thread.json`, prune them on
archive with path checks, and advertise `threadWorktrees`.

### US-012: The koda_open_worktree tool and worktree-aware PROJECT tools

Depends on US-011. Workdir: `apps/runner`.

Add `ServerClient.openThreadWorktree` and the runner-local `koda_open_worktree`, make the PROJECT code tools read a
repository's worktree when it has one, and offer `write_doc` with a `repo` argument.

### US-013: Publish, live publish and Discard per worktree on the runner

Depends on US-012. Workdir: `apps/runner`.

Address the worktree by `targetRepoId` or the payload's `repoId`, publish with that repository's credential, mutex and
PR step, put `repoId` on PROJECT write lines and `staleRepoIds` on `session_started`, and accept live publish in a
PROJECT session.

### US-014: The worktree strip on the thread page

Depends on US-006. Workdir: `apps/web`.

Add `ThreadWorktreeDto` to the web types, the strip and row components, per-worktree Publish, Discard, Plan and Run
posting `repoId`, the per-worktree stale banner, PR status and publish dialog.

### US-015: PROJECT mode switch and worktree reads in the web

Depends on US-014. Workdir: `apps/web`.

Show `ThreadModeControl` and the new-thread mode choice for PROJECT threads, move the flow-start, ticket next-step,
ticket page, timeline and move-warning reads to the worktree, add the `thread_worktrees` misfit string, and drop the
per-worktree fields from the web `ThreadDto`.

### US-016: Drop the per-worktree thread columns

Depends on US-008, US-010, US-013, US-015. Workdir: `apps/api`.

**No-test:** deletion only (the mirrored writes, the columns and the fields); the removed columns and fields are verified by `bunx turbo type-check` and by `bun run generate` leaving no diff.

The thread-column writes US-003 kept stop, migration `20270121090000_drop_thread_worktree_columns` drops the eleven
`ChatThread` columns, and the fields leave
`ChatThreadRecord`, `ThreadDto`, the `ThreadSession` schema and type; `openapi.json` and the CLI client are
regenerated.

### Context Files

**US-001**
- `packages/fleet-protocol/src/threads.ts` — `ThreadAssign`, `ThreadRunnerLine`, `ThreadPublishPayload`, `ProjectRepoAssign`
- `packages/fleet-protocol/src/index.ts` — `RunnerCapabilities` and the re-exports

**US-002**
- `apps/api/prisma/schema.prisma` — `ChatThread` (1664-1730), `FleetRepo`, `FleetThreadTurn` (1837)
- `apps/api/src/fleet/threads/threads.service.ts` — `create` and the `repo_feature` unique handling
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `create`, `mapThread` and its nine call sites
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — `ChatThreadRecord`, `ChatThreadRepository`
- `apps/api/src/fleet/threads/dto/thread.dto.ts` — `ThreadDto`

**US-003**
- `apps/api/src/fleet/threads/ingest/thread-write-fold.ts` — `writeLinePatch`
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts` — `foldWriteLine`, `writePatchData`, `foldSessionLine`
- `apps/api/src/fleet/threads/thread-job-effects.ts` — `onPublishAck`
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `publish` (PR requester), `recordPrReview`

**US-004**
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `publish` guard, `prContext`, `lockForFlow`
- `apps/api/src/fleet/threads/threads.service.ts` — `plan`, `lockForFlow`
- `apps/api/src/fleet/threads/thread-pr-review.listener.ts` — reads `prContext`

**US-005**
- `apps/api/src/fleet/flows/fleet-flows.service.ts` — `lockThreadEntry` (310-332) and `respec` (178-190)
- `apps/api/src/fleet/flows/fleet-flow-advance.service.ts` — `lockParent` (852) and the head choice (647, 788)
- `apps/api/src/fleet/threads/threads.service.ts` — `lockForFlowTransition` (149), `lockForFlow` (153)

**US-006**
- `apps/api/src/fleet/threads/dto/thread-worktree.dto.ts` — created by US-002; `ThreadWorktreeDto` gains `handoff` here
- `apps/api/src/fleet/threads/thread-route.commands.ts` — the plan, run, publish and discard route commands
- `apps/api/src/fleet/threads/dto/thread-handoff.dto.ts` — `PlanThreadDto`, `RunThreadDto`
- `apps/api/src/fleet/threads/dto/publish-thread.dto.ts` — `PublishThreadDto`
- `apps/api/src/fleet/threads/ingest/thread-line.ts` — the write-line and `session_started` parsers
- `apps/api/src/fleet/threads/ingest/thread-spec-published.event.ts` — `ThreadSpecPublishedEvent`

**US-007**
- `apps/api/src/fleet/jobs/placement.service.ts` — `attachProjectRepos`, `withKodaTools`
- `apps/api/src/fleet/jobs/placement-rules.ts` — `threadCapabilityMisfit`, `placementThreadOf`, `THREAD_MISFIT_ORDER`
- `apps/api/src/fleet/sync/sync.service.ts` — `grantTokens`
- `apps/api/src/fleet/common/capabilities-core.ts` — capability parser
- `apps/api/src/fleet/threads/thread-instructions.ts` — `buildProjectThreadInstructions`

**US-008**
- `apps/api/src/fleet/threads/thread-input.ts` — `validateCreateThread`
- `apps/api/src/fleet/threads/threads.service.ts` — `create`, `changeMode`, `assertModeAllowed`, `assertModeServed`
- `apps/api/src/fleet/threads/thread-backend-served.ts` — `assertThreadServed`
- `apps/api/src/fleet/threads/thread-mode.ts` — `validateThreadMode`, `threadModeKey`

**US-009**
- `apps/api/src/fleet/assistant/runner-tool.controller.ts` — runner route pattern
- `apps/api/src/fleet/assistant/runner-tool.service.ts` — fencing to mirror (53-60)
- `apps/api/src/fleet/jobs/project-repos-assign.ts` — `fetchableProjectRepos`, `withProjectRepos`, `cloneUrlFor`
- `apps/api/src/fleet/threads/thread-input.ts` — `GIT_REF_RE` and the `baseRef` rule

**US-010**
- `apps/api/src/fleet/threads/runner-thread-worktree.service.ts` — created by US-009, refusals added here
- `apps/api/src/fleet/jobs/dispatch-input.ts` — `FEATURE_RE`
- `apps/api/src/permissions/system-roles.ts` — which built-in roles hold `thread.create`

**US-011**
- `apps/runner/src/thread/thread-job-run.ts` — PROJECT session setup (640-700), `prepare` (793)
- `apps/runner/src/thread/thread-worktree.ts` — `prepareThreadWorktree`, `writeThreadMeta`, `withdrawWorktree`, `pruneArchivedThreads`
- `apps/runner/src/thread/thread-paths.ts` — the thread directory helpers
- `apps/runner/src/supervisor/assign-parser.ts` — `kodaTools`/`projectRepos` parsing (455-465) to mirror
- `apps/runner/test/unit/thread-job-run-project.spec.ts` — the PROJECT session harness

**US-012**
- `apps/runner/src/sync/http.ts` — `ServerClient.callKodaTool` (145) to mirror
- `apps/runner/src/thread/project-code/code-tools.ts` — `list_files`, `search_repo`, `read_file` over mirrors
- `apps/runner/src/thread/tools/write-doc.ts` — `writeDocTool`
- `apps/runner/src/thread/tools/index.ts` — `buildProjectThreadTools`
- `apps/runner/src/thread/project-worktrees.ts` — created by US-011, the preparation reused by the tool

**US-013**
- `apps/runner/src/thread/thread-live-publish.ts` — `ThreadLivePublish.command`
- `apps/runner/src/thread/thread-publish.ts` — `publishThreadDocs`
- `apps/runner/src/thread/thread-discard.ts` — `discardThreadChanges`
- `apps/runner/src/thread/thread-action-run.ts` — `runThreadAction`
- `apps/runner/src/thread/thread-job-run.ts` — the `THREAD_PUBLISH` handler (1784) and the line writer

**US-014**
- `apps/web/pages/[project]/threads/[id].vue` — where the action bar, stale banner and PR status render
- `apps/web/components/fleet/threads/ThreadActionBar.vue` — the per-thread actions to move per worktree
- `apps/web/lib/thread-controller.ts` — `publish`, `discard`, `plan`, `run`
- `apps/web/lib/thread-handoff.ts` — `handoffActionState`, `showStaleBanner`
- `apps/web/lib/thread-types.ts` — `ThreadDto`

**US-015**
- `apps/web/components/fleet/threads/ProjectThreadForm.vue` — kind and mode selection
- `apps/web/lib/thread-create.ts` — the PROJECT create body
- `apps/web/lib/fleet-flow-start.ts` — `flowStartState`
- `apps/web/lib/ticket-next-step.ts` — the plan step
- `apps/web/lib/thread-move.ts` — `leavesChangesOnOldRunner`

**US-016**
- `apps/api/prisma/schema.prisma` — the columns to drop
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — `ChatThreadRecord`, `ThreadSession`

### Creates

**US-002**
- `apps/api/prisma/migrations/20270120090000_thread_worktrees/migration.sql` — the table, indexes, REPO backfill and `FleetThreadTurn.repoId`
- `apps/api/src/fleet/threads/domain/thread-worktree.domain.ts` — `ThreadWorktreeRecord`, `mapThreadWorktree`, `THREAD_WITH_WORKTREES`
- `apps/api/src/fleet/threads/dto/thread-worktree.dto.ts` — `ThreadWorktreeDto`
- `apps/api/test/integration/fleet/thread-worktrees.integration.spec.ts` — DB-backed backfill, create, DTO and repository tests

**US-003**
- `apps/api/test/integration/fleet/thread-worktree-mirror.integration.spec.ts` — DB-backed tests of the mirrored writes

**US-004**
- `apps/api/test/integration/fleet/thread-worktree-reads.integration.spec.ts` — DB-backed tests of the moved thread-action reads

**US-005**
- `apps/api/test/integration/fleet/flow-thread-worktree.integration.spec.ts` — DB-backed tests of the moved flow reads

**US-006**
- `apps/api/src/fleet/threads/dto/discard-thread.dto.ts` — `DiscardThreadDto { repoId? }`
- `apps/api/test/integration/fleet/thread-worktree-actions.integration.spec.ts` — DB-backed addressing by `repoId`

**US-007**
- `apps/api/test/integration/fleet/thread-worktree-tokens.integration.spec.ts` — DB-backed token grants and placement attach

**US-009**
- `apps/api/src/fleet/threads/runner-thread-worktree.controller.ts` — `RunnerThreadWorktreeController`
- `apps/api/src/fleet/threads/runner-thread-worktree.service.ts` — `RunnerThreadWorktreeService.open`
- `apps/api/test/integration/fleet/thread-open-worktree.integration.spec.ts` — DB-backed route tests

**US-010**
- `apps/api/test/integration/fleet/thread-open-worktree-refusals.integration.spec.ts` — DB-backed refusal tests

**US-011**
- `apps/runner/src/thread/project-worktrees.ts` — `prepareProjectWorktrees`
- `apps/runner/test/unit/thread-project-worktrees.spec.ts` — preparation, meta and prune tests over a temp git repo

**US-012**
- `apps/runner/src/thread/tools/open-worktree.ts` — `openWorktreeTool`
- `apps/runner/test/unit/thread-open-worktree-tool.spec.ts` — tool tests with a stub HTTP server and a temp repo

**US-013**
- `apps/runner/test/unit/thread-worktree-publish.spec.ts` — per-worktree publish, live publish and discard tests

**US-014**
- `apps/web/components/fleet/threads/ThreadWorktreeStrip.vue` — the strip
- `apps/web/components/fleet/threads/ThreadWorktreeRow.vue` — one worktree's row and actions
- `apps/web/tests/components/thread-worktree-strip.spec.ts` — mount tests

**US-015**
- `apps/web/tests/lib/thread-worktree-reads.spec.ts` — flow-start, next-step, timeline and move-warning reads

**US-016**
- `apps/api/prisma/migrations/20270121090000_drop_thread_worktree_columns/migration.sql` — drops the eleven columns

### Modifies

**US-001**
- `packages/fleet-protocol/src/threads.ts` — adds `ThreadWorktreeAssign`, `ThreadAssign.worktrees?` and `targetRepoId?`, optional `repoId` on the five write lines, `session_started.staleRepoIds?`, optional `repoId` on both `ThreadPublishPayload` forms, `ThreadOpenWorktreeRequest`, `ThreadOpenWorktreeResponse` and `ThreadOpenWorktreeRefusal`.
- `packages/fleet-protocol/src/index.ts` — `RunnerCapabilities` gains `threadWorktrees?: true` and the new types are re-exported.

**US-002**
- `apps/api/prisma/schema.prisma` — new model `ThreadWorktree` with back-relation lists on `ChatThread` and `FleetRepo`; `FleetThreadTurn` gains `repoId String?` (same migration).
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — every thread read that feeds `mapThread` uses `THREAD_WITH_WORKTREES`; `mapThread` maps `row.worktrees ?? []`; REPO `create` locks the repository, refuses `threads.featureTaken` on a worktree holder and nests the worktree create; implements `listWorktrees`, `lockRepo`, `findActiveWorktreeHolder`, `insertWorktree`.
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — `ChatThreadRecord` gains `worktrees`; `ChatThreadRepository` gains the four worktree methods.
- `apps/api/src/fleet/threads/dto/thread.dto.ts` — `ThreadDto` gains `worktrees: ThreadWorktreeDto[]`.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.spec.ts` — expected thread records gain `worktrees: []`; the REPO `create` cases (558, 561) that expect `chatThread.create` with exactly `{ data, include: ticketInclude }` expect the include merged with `THREAD_WITH_WORKTREES` and, for REPO, `data.worktrees.create`, with a double that also answers the `lockRepo` query and `threadWorktree.findFirst` (`null`); other expectations are unchanged.
- `apps/api/src/fleet/threads/thread-estimate-map.spec.ts` — its thread fixture gains `worktrees: []`; expectations are unchanged.
- `openapi.json` — regenerated by `bun run generate` for `ThreadDto.worktrees` and `ThreadWorktreeDto`.
- `apps/cli/src/generated/` — regenerated by `bun run generate`; never hand-edited.

**US-003**
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts` — `foldWriteLine` and `foldSessionLine` also write the thread's only worktree row (the write patch without its `session` key; `stale` from `session_started`, false on `discarded`); the thread-column writes are unchanged.
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.spec.ts` — its Prisma double gains `threadWorktree.updateMany` answering `{ count: 1 }`; every expectation on the thread writes is unchanged.
- `apps/api/src/fleet/threads/thread-job-effects.ts` — `onPublishAck` also writes `lastWrite` on the thread's only worktree.
- `apps/api/src/fleet/threads/thread-job-effects.spec.ts` — its Prisma double gains `threadWorktree.updateMany`; the `chatThread.update` expectation with `lastWrite` (179-188) is unchanged.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `publish` also writes `prRequestedById`/`prRequestedByType` on the worktree, and `recordPrReview` also writes the worktree.
- `apps/api/src/fleet/threads/prisma-chat-thread.publish.spec.ts` — its Prisma double gains `threadWorktree.updateMany`; expectations are unchanged.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.spec.ts` — Prisma doubles used by `recordPrReview` and `publish` gain `threadWorktree.updateMany`; expectations are unchanged.

- `apps/api/test/helpers/thread-fixtures.ts` — `seedThreadJobFor` also inserts the REPO thread's `ThreadWorktree` row (repository, feature, `baseRef` and `specPath` of the seeded thread), so every spec seeding through it has the row the later stories read.
**US-004**
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — the `publish` guard reads the worktree's `writtenPaths`; `prContext` reads the worktree's PR requester.
- `apps/api/src/fleet/threads/threads.service.ts` — `plan` and `lockForFlow` read `specPublished` from the worktree.
- `apps/api/test/integration/fleet/thread-publish.integration.spec.ts` — seeds of `writtenPaths` move to the worktree row; assertions are unchanged.
- `apps/api/test/integration/fleet/gated-thread-handoff-routes.integration.spec.ts` — seeds of `specPublished` (33, 82) move to the thread's worktree row; assertions are unchanged.
- `apps/api/test/integration/fleet/gated-thread-publish-discard-routes.integration.spec.ts` — seeds of `writtenPaths` move to the worktree row; assertions are unchanged.
- `apps/api/test/integration/thread-ticket-handoff.integration.spec.ts` — the `specPublished` seed (40) moves to the worktree row.
- `apps/api/test/integration/fleet/permissions-project-threads.integration.spec.ts` — `specPublished`/`writtenPaths` seeds (350, 365, 405) move to the worktree row; permission assertions are unchanged.
- `apps/api/test/integration/audit/audit-fleet-threads-commands.integration.spec.ts` — the seed at 118 moves to the worktree row; audit assertions are unchanged.
- `apps/api/test/integration/audit/audit-fleet-threads-send.integration.spec.ts` — the seeds at 118 and 128 move to the worktree row; audit assertions are unchanged.
- `apps/api/test/integration/fleet/assistant-runner-tool-route.integration.spec.ts` — the seed at 348 moves to the worktree row; assertions are unchanged.
- `apps/api/test/integration/fleet/thread-message-discard.integration.spec.ts` — the seed at 243 moves to the worktree row; assertions are unchanged.
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — the thread seeds of `specPublished`/`writtenPaths` (4962-5012) move to the worktree row; responses are unchanged.
- `apps/api/src/fleet/threads/prisma-chat-thread.publish.spec.ts` — the thread rows seeding `writtenPaths` (around 85) carry them on `worktrees[0]`; expectations are unchanged.
- `apps/api/test/integration/fleet/thread-pr-follow-ups.integration.spec.ts` — seeds of `prRequestedById`/`prRequestedByType` on the thread row also set them on its worktree row; assertions are unchanged.

- `apps/api/src/fleet/threads/threads.service.spec.ts` — the plan fixtures seeding `specPublished: true` (272, 292, 320, 501, 880, 897) carry it on `worktrees[0]` instead; expectations are unchanged.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.spec.ts` — the `prContext` cases (1433, 1444) feed `prRequestedById`/`prRequestedByType` on the row's worktree (`threadWorktree.findFirst` double) instead of the thread row; expectations are unchanged.
- `apps/api/test/integration/fleet/thread-pr-review.integration.spec.ts` — the `chatThread.update` seeds of `prRequestedById` (96, 146) also set them on the thread's worktree row; assertions are unchanged.
- `apps/api/test/integration/fleet/thread-pr-review-skip.integration.spec.ts` — the `prRequestedById` seed (59) also sets it on the worktree row; assertions are unchanged.
**US-005**
- `apps/api/src/fleet/threads/threads.service.ts` — `lockForFlowTransition(projectId, threadId, repoId)` and `lockForFlow` answer a `FlowThreadRecord` with `publishedSha` from the worktree.
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — adds `FlowThreadRecord`.
- `apps/api/src/fleet/flows/fleet-flows.service.ts` — `respec` passes the flow's `repoId` to `lockForFlowTransition`.
- `apps/api/src/fleet/flows/fleet-flow-advance.service.ts` — `lockParent` passes the flow's `repoId` to `lockForFlowTransition`.
- `apps/api/src/fleet/flows/fleet-flow-advance.service.spec.ts` — the expectation `lockForFlowTransition` toHaveBeenCalledWith `('p1', 'thread-1')` (300) gains the flow's `repoId` as a third argument; other expectations are unchanged.
- `apps/api/src/fleet/flows/fleet-flow-read-stop.spec.ts` — the expectation `lockForFlowTransition` toHaveBeenCalledWith `('project', 'thread')` (117) gains the flow's `repoId` as a third argument.
- `apps/api/test/integration/fleet-flow-create.integration.spec.ts` — the thread `publishedSha` seed moves to the worktree row.
- `apps/api/test/integration/fleet-flow-respec.integration.spec.ts` — the `publishedSha` seeds (60, 102, 143) move to the worktree row.
- `apps/api/test/integration/fleet/fleet-flow-advance.integration.spec.ts` — the `publishedSha` seed moves to the worktree row.
- `apps/api/test/integration/fleet/fleet-flow-failure-stop.integration.spec.ts` — the `publishedSha` seed moves to the worktree row.
- `apps/api/test/integration/fleet-flow-read-stop.integration.spec.ts` — the seed at 188 moves to the worktree row.
- `apps/api/test/integration/fleet-flow-schema.integration.spec.ts` — the raw SQL writing `ChatThread.publishedSha` (75-85) writes the worktree row's `publishedSha`.
- `apps/api/test/integration/thread-flow-entry.integration.spec.ts` — the published-spec seed moves to the worktree row; AC-4 still expects `threads.notRepoThread.409` for a PROJECT thread.
- `apps/api/test/integration/thread-flow-preapproval.integration.spec.ts` — the published-spec seed moves to the worktree row; the `lockForFlow` refusals for a PROJECT thread still answer `threads.notRepoThread`.

**US-006**
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — `repoThreadFields` is replaced by `resolveThreadWorktree(worktrees, repoId?)`.
- `apps/api/src/fleet/threads/domain/chat-thread.domain.spec.ts` — the `repoThreadFields` cases (each null field, PROJECT and WORKSPACE answering `threads.notRepoThread`) are replaced by `resolveThreadWorktree` cases.
- `apps/api/src/fleet/threads/threads.service.ts` — `plan` and `run` resolve the worktree from `input.repoId` and `run` requires a completed PLAN on that repository; `publish` and `discard` pass `repoId` through; `lockForFlow` refuses non-REPO threads with `threads.notRepoThread` by a kind check.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `publish` and `discard` take `repoId`, resolve the worktree, create the job on its repository with `FleetThreadTurn.repoId`, and put `repoId` in a PROJECT thread's `THREAD_PUBLISH` payload; `handoff` filters by repository; `mapThread` gives each worktree its `handoff`.
- `apps/api/src/fleet/flows/fleet-flows.service.ts` — `lockThreadEntry` takes repository and feature from the REPO thread's worktree; `respec` ignores an event whose `repoId` is not the flow's.
- `apps/api/src/fleet/threads/thread-job-effects.ts` — `onPublishAck` addresses the worktree named by the command payload's `repoId`, else the only one.
- `apps/api/src/fleet/threads/ingest/thread-line.ts` — the five write-line parsers accept an optional string `repoId`; `session_started` accepts `staleRepoIds` when it is a string list.
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts` — write lines and stale markers address the worktree by `repoId`, with the skips the Design states.
- `apps/api/src/fleet/threads/ingest/thread-spec-published.event.ts` — `ThreadSpecPublishedEvent` gains `repoId`.
- `apps/api/src/fleet/threads/thread-pr-review.listener.ts` — passes the event's `repoId` to `prContext` and `recordPrReview`.
- `apps/api/src/fleet/threads/thread-route.commands.ts` — the plan, run, publish and discard commands pass the body's `repoId`.
- `apps/api/src/fleet/threads/threads.controller.ts` — the discard route reads a `DiscardThreadDto` body.
- `apps/api/src/fleet/threads/dto/thread-handoff.dto.ts` — `PlanThreadDto` and `RunThreadDto` gain optional `repoId`.
- `apps/api/src/fleet/threads/dto/publish-thread.dto.ts` — `PublishThreadDto` gains optional `repoId`.
- `apps/api/src/i18n/en/threads.json` — adds `worktreeRequired` (400) and `noWorktree` (409).
- `apps/api/src/i18n/zh/threads.json` — adds the same two keys.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.spec.ts` — the expected `THREAD_PUBLISH` payloads gain `repoId`; the `threads.notRepoThread` expectations for a PROJECT publish or discard become `threads.noWorktree`.
- `apps/api/src/fleet/threads/prisma-chat-thread.discard.spec.ts` — the thread row (around 26) carries `worktrees` with one entry; expectations are unchanged.
- `apps/api/src/fleet/threads/threads.service.spec.ts` — `plan`/`run` fixtures carry a worktree; PROJECT refusal expectations become `threads.noWorktree`.
- `apps/api/test/integration/fleet/fleet-thread-kind.integration.spec.ts` — AC-11 to AC-14 (plan, run, publish, discard on a PROJECT thread) expect 409 `threads.noWorktree` instead of `threads.notRepoThread`.
- `apps/api/test/integration/fleet/thread-publish.integration.spec.ts` — the expected `THREAD_PUBLISH` payloads gain `repoId` of the thread's repository.
- `apps/api/test/integration/fleet/gated-thread-publish-discard-routes.integration.spec.ts` — the discard route is posted with a JSON body `{}` where it posted none; assertions are unchanged.
- `apps/api/test/integration/fleet/thread-pr-review.integration.spec.ts` — published event fixtures carry `repoId`.
- `apps/api/test/integration/fleet/thread-pr-review-skip.integration.spec.ts` — published event fixtures carry `repoId`.
- `apps/api/test/integration/fleet-flow-respec.integration.spec.ts` — published event fixtures carry the flow's `repoId`.
- `apps/api/src/fleet/flows/fleet-flow-publish.listener.spec.ts` — published events carry the flow's `repoId`.
- `openapi.json` — regenerated by `bun run generate` for the four request bodies.
- `apps/cli/src/generated/` — regenerated by `bun run generate`; never hand-edited.

- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — `ChatThreadRepository.handoff(threadId, repoId)`.
- `apps/api/test/integration/fleet/thread-discard.integration.spec.ts` — the REPO thread seeded with `chatThread.create` (44-50) also gets its `ThreadWorktree` row before the discard request; assertions are unchanged.
- `apps/api/test/integration/fleet/thread-scope.integration.spec.ts` — REPO threads seeded with `chatThread.create` that reach plan, run, publish or discard also get their `ThreadWorktree` row; assertions are unchanged.
**US-007**
- `apps/api/src/fleet/jobs/placement-rules.ts` — `MisfitReason` (line 13) and `ThreadCapabilityMisfit` (197) gain `thread_worktrees` (rank 2 in `THREAD_MISFIT_ORDER`); `PlacementThread` gains optional `worktreeCount`; `placementThreadOf` sets it; `threadCapabilityMisfit` checks it after the mode rule.
- `apps/api/src/fleet/jobs/placement.service.ts` — attaches `worktrees` and `targetRepoId` only on a `threadWorktrees` runner.
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts` — `findThreadAssign` answers `targetRepoId` from the turn and the worktree rows' repository data for a PROJECT SESSION (placement builds `cloneUrl`); `findThreadTokenScope` also answers the thread id.
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.find-thread-assign.spec.ts` — the client double answers `threadWorktree.findMany` (`[]` by default); existing assign expectations are unchanged.
- `apps/api/src/fleet/common/capabilities-core.ts` — parses `threadWorktrees` strictly as `true`.
- `apps/api/src/fleet/sync/sync.service.ts` — the worktree grant and the narrowed PROJECT refusal.
- `apps/api/src/fleet/sync/sync-token-fence.spec.ts` — the cases expecting `repo_not_assigned` for a PROJECT thread job without a `repoId` (104-133) are limited to SESSION; a PROJECT PUBLISH case expects a minted token.
- `apps/api/test/integration/fleet/fleet-project-code-token-fence.integration.spec.ts` — the case at 190 (a request for the thread's own job repository answering `repo_not_assigned`) expects a write-capable token when the thread has a worktree on that repository; the foreign-project, GitLab and no-installation cases are unchanged.
- `apps/api/src/fleet/threads/thread-instructions.ts` — `buildProjectThreadInstructions` takes `worktrees` and lists them with the `koda_open_worktree` line.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `jobTargetFor` passes the PROJECT thread's worktrees (read with `listWorktrees`) to `buildProjectThreadInstructions`.
- `apps/api/src/fleet/dashboard/dashboard.types.ts` — `MisfitReason` gains `thread_worktrees`.
- `apps/api/src/fleet/jobs/dto/fleet-job.dto.ts` — the misfit `@ApiProperty` enum gains `thread_worktrees`.
- `openapi.json` — regenerated by `bun run generate` for the misfit enum.
- `apps/cli/src/generated/` — regenerated by `bun run generate`; never hand-edited.

**US-008**
- `apps/api/src/fleet/threads/thread-input.ts` — PROJECT accepts and returns `mode`.
- `apps/api/src/fleet/threads/thread-input.spec.ts` — the normalised PROJECT shape (around 31) gains `mode: 'read'`.
- `apps/api/src/fleet/threads/thread-modes-input.spec.ts` — "PROJECT and WORKSPACE omit read but reject elevated or invalid mode" splits: PROJECT returns `mode` for `read`, `ask` and `full` and rejects `bogus`, `false` and `''`; WORKSPACE keeps its expectations.
- `apps/api/src/fleet/threads/threads.service.ts` — `create` runs `assertModeAllowed` and judges `normalized.mode` for PROJECT; `changeMode` and `assertModeServed` treat PROJECT like REPO.
- `apps/api/src/fleet/threads/thread-mode-change.spec.ts` — `it.each(['PROJECT', 'WORKSPACE'])('refuses non-read on %s ...')` keeps only WORKSPACE; a PROJECT case expects the change to succeed.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — PROJECT `create` stores the normalised `mode`; `threadServeMisfit`'s `modesOnly` path also judges `thread_worktrees` for a PROJECT thread.
- `apps/api/src/fleet/threads/thread-backend-served.ts` — `assertThreadServed` maps `thread_worktrees` to 409 `threads.worktreesUnavailable`.
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — `ThreadServeNeed` carries the PROJECT kind and worktree count the check needs.
- `apps/api/src/i18n/en/threads.json` — adds `worktreesUnavailable` (409).
- `apps/api/src/i18n/zh/threads.json` — adds `worktreesUnavailable`.
- `apps/api/test/integration/fleet/thread-modes.integration.spec.ts` — the `it.each(['PROJECT','WORKSPACE'])` cases at 114 and 121 split: the PROJECT half expects 201 for a principal holding the key and 403 for one without it; the WORKSPACE half keeps expecting 400; REPO cases are unchanged.

- `apps/api/src/fleet/threads/threads.controller.ts` — `create` runs `assertModeAllowed`, the `alsoKeys` and `assertThreadServed` with a PROJECT thread's mode as for REPO; the `changeMode` `@ApiResponse` text no longer says ask and full require a REPO thread.
**US-009**
- `apps/api/src/fleet/threads/threads.module.ts` — registers `RunnerThreadWorktreeController` and `RunnerThreadWorktreeService`.
- `openapi.json` — regenerated by `bun run generate` for the new runner route.
- `apps/cli/src/generated/` — regenerated by `bun run generate`; never hand-edited.

**US-010**
None. US-010 adds refusals to `runner-thread-worktree.service.ts`, which US-009 creates; no existing file's assertion breaks.

**US-011**
- `apps/runner/src/supervisor/assign-parser.ts` — accepts `worktrees` (rejecting an entry with a non-string field) and `targetRepoId`.
- `apps/runner/src/supervisor/assign-parser.spec.ts` — closed-world expectations of a parsed thread block allow the absent `worktrees`/`targetRepoId` keys; existing cases are unchanged.
- `apps/runner/src/thread/thread-job-run.ts` — the PROJECT session opens on `threadProjectDir`, prepares the assigned worktrees and passes the unavailable ones to `list_repos`.
- `apps/runner/src/thread/thread-paths.ts` — adds `threadProjectDir` and `threadProjectWorktreeDir`.
- `apps/runner/src/thread/thread-worktree.ts` — `prepareThreadWorktree` takes an optional target directory; `writeThreadMeta` keeps `repoDir` and gains `worktrees`; `pruneArchivedThreads` withdraws every registered worktree with the path checks.
- `apps/runner/src/thread/project-code/code-tools.ts` — `list_repos` lists unavailable worktrees.
- `apps/runner/src/capabilities/nax-probe.ts` — advertises `threadWorktrees: true`.
- `apps/runner/src/capabilities/nax-probe.spec.ts` — the advertised capability object gains `threadWorktrees: true`.
- `apps/runner/test/unit/thread-job-run-project.spec.ts` — US-008 AC-8 ("the session opens on the scratch directory") expects `threadProjectDir(homeDir, threadId)`; AC-12 (scratch exists before open) is unchanged.
- `apps/runner/test/unit/thread-job-run-project-code.spec.ts` — where it pins the session's `worktree` to the scratch directory, it expects `threadProjectDir`.
- `apps/runner/test/unit/thread-prune.spec.ts` — fixtures whose thread meta file carries `worktrees` expect each worktree withdrawn; legacy fixtures are unchanged.
- `apps/runner/test/unit/thread-worktree.spec.ts` — `writeThreadMeta` expectations allow the added `worktrees` key.

**US-012**
- `apps/runner/src/sync/http.ts` — adds `ServerClient.openThreadWorktree`.
- `apps/runner/src/thread/thread-job-run.ts` — builds the PROJECT tools with the session's worktree set and the client.
- `apps/runner/src/thread/tools/index.ts` — `buildProjectThreadTools` adds `koda_open_worktree` and the `repo`-taking `write_doc` when its context carries a worktree set.
- `apps/runner/test/unit/thread-project-kit.spec.ts` — US-008 AC-7 ("returns only the two skill tools") keeps that expectation for a context without a worktree set; a new case pins the four tools with one.
- `apps/runner/src/thread/project-code/code-tools.ts` — reads a repository with a worktree from the worktree.
- `apps/runner/src/thread/tools/write-doc.ts` — accepts an optional `repo` argument and resolves it against the worktree set.

- `apps/runner/src/credentials/broker.ts` — `RepoCredentialProvider` gains `dropRepo(job, repoId)`, which calls `TokenCache.drop(jobId, leaseEpoch, repoId)`.
**US-013**
- `apps/runner/src/thread/thread-live-publish.ts` — `command` reads the payload's `repoId` and publishes that worktree.
- `apps/runner/src/thread/thread-job-run.ts` — the `THREAD_PUBLISH` handler no longer rejects PROJECT with `not_repo_thread`; PUBLISH and DISCARD jobs address `targetRepoId`; write lines of PROJECT worktrees carry `repoId`; `session_started` carries `staleRepoIds`.
- `apps/runner/src/thread/thread-action-run.ts` — `runThreadAction` resolves the worktree from `targetRepoId`.
- `apps/runner/test/unit/thread-job-run-project.spec.ts` — the expectation that `THREAD_PUBLISH` on a PROJECT run is rejected `not_repo_thread` becomes `no_worktree` for a payload naming no worktree of the session.

**US-014**
- `apps/web/lib/thread-types.ts` — adds `ThreadWorktreeDto` and `ThreadDto.worktrees`.
- `apps/web/lib/thread-controller.ts` — `publish(repoId, openPr?)`, `discard(repoId)`, `plan(repoId, body)`, `run(repoId, body)` send `repoId` in the body.
- `apps/web/tests/lib/thread-controller-handoff.spec.ts` — calls `publish()`/`publish(true)` (64-120) become `publish('r1')`/`publish('r1', true)`, and the expected bodies gain `repoId: 'r1'`.
- `apps/web/lib/thread-handoff.ts` — `handoffActionState(thread, worktree, messages, action)` and `showStaleBanner(worktree)`.
- `apps/web/tests/lib/thread-handoff.spec.ts` — calls pass a worktree built from the old thread fixture fields; expected states are unchanged.
- `apps/web/pages/[project]/threads/[id].vue` — renders `ThreadWorktreeStrip` in place of the single action bar, stale banner and PR status.
- `apps/web/components/fleet/threads/ThreadActionBar.vue` — takes a `worktree` prop (paths from `worktree.writtenPaths`) and emits with its `repoId`.
- `apps/web/tests/components/thread-action-bar.spec.ts` — mounts pass a `worktree` prop built from the old thread fixture fields; emitted payloads gain `repoId`.
- `apps/web/components/fleet/threads/ThreadStaleBanner.vue` — takes a `worktree` prop.
- `apps/web/tests/components/thread-stale-banner.spec.ts` — mounts pass a `worktree` prop with `stale`; expectations are unchanged.
- `apps/web/components/fleet/threads/ThreadPublishDialog.vue` — reads `prUrl` from a `worktree` prop instead of `thread.prUrl`.
- `apps/web/tests/components/thread-publish-dialog.spec.ts` — mounts pass the `worktree` prop carrying `prUrl`; expectations are unchanged.
- `apps/web/tests/pages/threads-detail-page.spec.ts` — fixtures gain `worktrees` (one row for a REPO thread built from its old fields, none for PROJECT) and the action assertions find the buttons inside the strip; posted bodies gain `repoId`.
- `apps/web/i18n/locales/en.json` — adds `fleet.threads.worktrees.*` strings.
- `apps/web/i18n/locales/zh.json` — adds the same `fleet.threads.worktrees.*` keys.

- `apps/web/lib/thread-handoff.ts` — `showActionBar` answers true for a PROJECT thread (the strip only renders rows for its worktrees).
- `apps/web/tests/lib/thread-handoff.spec.ts` — the case pinning `showActionBar` false for PROJECT (204-214) expects true for a creator; `handoffActionState` reads `worktree.handoff`.
- `apps/web/tests/pages/threads-detail-actions-page.spec.ts` — the stubbed action bar is found inside the strip and its `publish` emit is asserted as `publish('<repo id>', true)` instead of `publish(true)` (310-317).
**US-015**
- `apps/web/pages/[project]/threads/[id].vue` — `showModeControl` is true for PROJECT as for REPO.
- `apps/web/tests/pages/threads-detail-page.spec.ts` — AC-5 (around 784, a PROJECT thread renders no `ThreadModeControl`) expects the control when the viewer holds a mode key.
- `apps/web/components/fleet/threads/ProjectThreadForm.vue` — shows the mode choice for PROJECT.
- `apps/web/tests/pages/threads-new-page.spec.ts` — AC-8 (463-475, the PROJECT scope shows no mode select) expects the select for a viewer holding a mode key.
- `apps/web/lib/thread-create.ts` — the PROJECT body carries `mode`.
- `apps/web/tests/lib/thread-create-agents.spec.ts` — "AC-11 support: a PROJECT body carries an acp backend and never a mode" expects `mode: 'ask'` in the PROJECT body.
- `apps/web/tests/lib/thread-create-project.spec.ts` — the PROJECT body `toEqual` expectations (119-130, 158) gain `mode: 'read'`.
- `apps/web/lib/fleet-flow-start.ts` — reads the REPO thread's worktree.
- `apps/web/tests/lib/fleet-flow-start.spec.ts` — thread fixtures carry the published state on `worktrees[0]`; expected states are unchanged.
- `apps/web/lib/ticket-next-step.ts` — reads `specPublished` from the thread's worktree.
- `apps/web/tests/lib/ticket-next-step.spec.ts` — same move of `specPublished` into `worktrees[0]`.
- `apps/web/pages/[project]/tickets/[ref].vue` — the "published" label reads the worktree.
- `apps/web/lib/thread-timeline.ts` — one `write` entry per worktree `lastWrite`.
- `apps/web/lib/thread-move.ts` — `leavesChangesOnOldRunner` is true for a PROJECT thread with a worktree in `ask` or `full`.
- `apps/web/lib/thread-types.ts` — drops `writtenPaths`, `publishedSha`, `specPublished`, `lastWrite`, `prUrl`, `prNumber`, `prError`, `prReviewJobId`, `prReviewError` from `ThreadDto` and `stale` from the session type.
- `apps/web/i18n/locales/en.json` — adds the `thread_worktrees` misfit string beside the other misfit reasons.
- `apps/web/i18n/locales/zh.json` — adds the `thread_worktrees` misfit string.

- `apps/web/tests/i18n/fleet-locale-parity.spec.ts` — the `ENUMS['fleet.misfit']` list (23) gains `thread_worktrees`.
- `apps/web/tests/lib/thread-timeline.spec.ts` — fixtures seeding `thread.lastWrite` (127-259) seed `worktrees[0].lastWrite`; expected entries are unchanged.
- `apps/web/tests/components/thread-timeline.spec.ts` — the `lastWrite` fixture (566) moves to `worktrees[0]`; expectations are unchanged.
- `apps/web/tests/components/thread-start-flow.spec.ts` — fixtures seeding `specPublished`/`publishedSha` (13, 56) seed `worktrees[0]`; expectations are unchanged.
- `apps/web/tests/lib/fleet-flow-start-defaults.spec.ts` — the `specPublished` fixture (10) moves to `worktrees[0]`.
- `apps/web/tests/composables/use-ticket-next-step.spec.ts` — the `specPublished` fixture (37) moves to `worktrees[0]`.
- `apps/web/tests/pages/ticket-next-step-page.spec.ts` — the `specPublished` fixture (115) moves to `worktrees[0]`.
- `apps/web/tests/components/thread-start-flow-dialog.spec.ts` — thread fixtures seeding `specPublished`/`publishedSha` seed `worktrees[0]`; expectations are unchanged.
- `apps/web/tests/components/thread-start-flow-dialog-submit.spec.ts` — thread fixtures seeding `specPublished`/`publishedSha` seed `worktrees[0]`; expectations are unchanged.
- `apps/web/tests/components/thread-start-flow-submit.spec.ts` — thread fixtures seeding `specPublished`/`publishedSha` seed `worktrees[0]`; expectations are unchanged.
**US-016**
- `apps/api/prisma/schema.prisma` — drops the eleven `ChatThread` columns.
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — the fields leave `ChatThreadRecord`; `stale` leaves `ThreadSession`.
- `apps/api/src/fleet/threads/dto/thread.dto.ts` — the fields leave `ThreadDto`, and `stale` leaves the `ThreadSession` schema (around 89).
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `mapThread` stops reading the dropped columns, and `publish` and `recordPrReview` stop writing them.
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts` — stops writing the thread columns and `session.stale`.
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.spec.ts` — expectations of thread-column writes become expectations of the worktree writes.
- `apps/api/src/fleet/threads/ingest/thread-write-fold.ts` — `writeLinePatch` answers a worktree patch (no `session` key; `stale: false` on `discarded`).
- `apps/api/src/fleet/threads/ingest/thread-write-fold.spec.ts` — expected patches lose the `session` key; the `discarded` case expects `stale: false`.
- `apps/api/src/fleet/threads/thread-job-effects.ts` — `onPublishAck` stops writing the thread's `lastWrite`.
- `apps/api/src/fleet/threads/thread-job-effects.spec.ts` — the `chatThread.update` expectation (179-188) becomes the worktree update expectation.
- `apps/api/test/integration/fleet/thread-ingest-stream.integration.spec.ts` — assertions on `ChatThread.writtenPaths`, `publishedSha`, `specPublished` and `session.stale` read the thread's worktree row.
- `apps/api/test/integration/fleet/thread-ingest-bootstrap.integration.spec.ts` — same move of the write-state assertions to the worktree row.
- `apps/api/test/integration/fleet/thread-publish-pr-state.integration.spec.ts` — PR state assertions read the worktree row.
- `apps/api/test/integration/fleet/thread-pr-review.integration.spec.ts` — `prReviewJobId`/`prReviewError` assertions read the worktree row.
- `apps/api/test/integration/fleet/thread-pr-review-skip.integration.spec.ts` — the PR review assertions read the worktree row.
- `apps/api/test/integration/fleet/thread-pr-follow-ups.integration.spec.ts` — PR fields are seeded and asserted only on the worktree row.
- `apps/api/test/integration/fleet/thread-discard.integration.spec.ts` — `writtenPaths` and stale assertions after `discarded` read the worktree row.
- `apps/api/test/integration/fleet/fleet-chat-threads-schema.integration.spec.ts` — the column-default and `lastWrite` round-trip cases (53-58) are removed with the columns.
- `apps/api/test/integration/fleet/thread-facts.integration.spec.ts` — the GET expectation of `writtenPaths`, `publishedSha`, `specPublished`, `lastWrite` (156-161) reads them from `worktrees[0]`.
- `apps/api/src/fleet/threads/thread-estimate-map.spec.ts` — fixture fields for the dropped columns (17-18) are removed.
- `openapi.json` — regenerated by `bun run generate`.
- `apps/cli/src/generated/` — regenerated by `bun run generate`; never hand-edited.

### Seams

- US-001 -> every runner and API story: the protocol types are the contract both sides compile against.
- US-002 -> US-003 to US-010: `ThreadWorktreeRecord`, `THREAD_WITH_WORKTREES` and the repository methods; each consumer's integration test seeds real `ThreadWorktree` rows.
- US-006 -> US-013 (live publish payload): US-006 AC-9 pins the `THREAD_PUBLISH` payload `{ repoId }`; US-013 AC-3 drives `ThreadLivePublish.command` with exactly that shape.
- US-007 -> US-011 (assign): US-007 AC-6 pins the `worktrees` entry shape on a placed assign; US-011 AC-1 and AC-2 parse that shape with the real assign parser.
- US-009 -> US-012 (open route): US-009 AC-1 pins the request body and `{ ok, worktree, created }` response; US-012 AC-1 drives the tool through the real `ServerClient.openThreadWorktree` against a stub HTTP server answering that shape.
- US-013 -> US-006 (write lines): US-013 AC-6 pins `repoId` on a PROJECT `published` line; US-006 AC-10 folds a line of that shape.
- US-006 -> US-014 (web): the web posts `repoId` in the four bodies US-006 accepts and reads `worktrees` from the DTO US-002 exposes.

## Acceptance Criteria

### US-001

1. [review] `packages/fleet-protocol/src/threads.ts` defines `ThreadWorktreeAssign` with string fields `repoId`, `owner`, `name`, `defaultBranch`, `cloneUrl`, `feature` and `baseRef`.
2. [review] `packages/fleet-protocol/src/threads.ts` gives `ThreadAssign` an optional `worktrees: ThreadWorktreeAssign[]` and an optional string `targetRepoId`.
3. [review] `packages/fleet-protocol/src/threads.ts` gives each of the `write_doc`, `published`, `publish_failed`, `discarded` and `discard_failed` members of `ThreadRunnerLine` an optional string `repoId`, and the `session_started` member an optional `staleRepoIds: string[]`.
4. [review] `packages/fleet-protocol/src/threads.ts` defines `ThreadPublishPayload` as `{ repoId?: string } | { repoId?: string; openPr: true; prBody: string }`.
5. [review] `packages/fleet-protocol/src/threads.ts` defines `ThreadOpenWorktreeRequest` (`repo`, `feature`, optional `baseRef`), `ThreadOpenWorktreeRefusal` as the literal union `thread_not_project`, `repo_unknown`, `repo_not_fetchable`, `feature_invalid`, `baseRef_invalid`, `forbidden`, `worktree_exists`, `feature_taken`, and `ThreadOpenWorktreeResponse` as `{ ok: true; worktree: ThreadWorktreeAssign; created: boolean } | { ok: false; reason: ThreadOpenWorktreeRefusal }`.
6. [review] `packages/fleet-protocol/src/index.ts` gives `RunnerCapabilities` an optional `threadWorktrees: true` and re-exports the new types.

### US-002

1. [integration] Running the backfill of migration `20270120090000_thread_worktrees` over a REPO thread with `repoId` `r1`, `feature` `f`, `baseRef` `main`, `writtenPaths` `['a.md']`, `publishedSha` `s1`, `specPublished` true, `prNumber` 7 and `session` `{ "stale": true }` inserts one `ThreadWorktree` with id `tw` followed by the thread id, those values, and `stale` true.
2. [integration] The same backfill inserts no `ThreadWorktree` for a PROJECT thread.
3. [integration] The same backfill inserts no `ThreadWorktree` for a REPO thread whose `feature` is null.
4. [integration] `POST /api/projects/:slug/threads` creating a REPO thread on repository `acme/app` with feature `f` answers, in its own response body, `worktrees` with one entry whose `repo` is `acme/app`, `feature` is `f`, `writtenPaths` is `[]`, `specPublished` is false and `stale` is false.
5. [integration] `POST /api/projects/:slug/threads` creating a PROJECT thread, followed by `GET` of it, answers `worktrees: []`.
6. [integration] `GET /api/projects/:slug/threads` for a project with three REPO threads answers each thread with its one `worktrees` entry.
7. [integration] Creating a REPO thread with feature `f` on repository `r1` while an ACTIVE PROJECT thread holds a `ThreadWorktree` on `r1` with feature `f` answers 409 `threads.featureTaken` with `{ feature: 'f' }` and creates no thread.
8. [integration] The same create answers 201 when that PROJECT thread is ARCHIVED.
9. [integration] Inserting a second `ThreadWorktree` with the same `threadId` and `repoId` fails with a unique-constraint violation.
10. [integration] Deleting a thread deletes its `ThreadWorktree` rows.
11. [integration] `findActiveWorktreeHolder(r1, 'f', t1)` answers the id of another ACTIVE thread holding `r1`/`f`, and `null` when only `t1` holds it.
12. [integration] A `FleetThreadTurn` row can be written with `repoId` set to a repository id and read back with it.

### US-003

1. [integration] Ingesting a `write_doc` line for a REPO thread appends its path to that thread's worktree's `writtenPaths`, and the thread row's `writtenPaths` gains it too.
2. [integration] Ingesting a `published` line with sha `s1` and `specPresent` true for a REPO thread sets its worktree's `publishedSha` to `s1`, `specPublished` to true and `writtenPaths` to `[]`.
3. [integration] Ingesting a `published` line with `pr` `{ url, number: 7, created: true }` sets the worktree's `prUrl` to that url, `prNumber` to 7 and `prError` to null.
4. [integration] Ingesting `session_started` with `stale: true` for a REPO thread sets its worktree's `stale` to true.
5. [integration] Ingesting a later `session_started` without `stale` for the same REPO thread sets its worktree's `stale` to false.
6. [integration] Ingesting a `discarded` line sets the worktree's `stale` to false and its `writtenPaths` to `[]`.
7. [integration] Ingesting a `publish_failed` line sets the worktree's `lastWrite` to kind `publish_failed` with the line's reason.
8. [integration] `ThreadJobEffects.onPublishAck` for a rejected `THREAD_PUBLISH` with detail `branch_moved` sets the thread's worktree's `lastWrite` to kind `publish_failed` with reason `branch_moved`.
9. [integration] `POST /api/projects/:slug/threads/:id/publish` with `openPr: true` on a `full`-mode REPO thread whose SESSION is RUNNING sets `prRequestedById` to the caller on its worktree.
10. [integration] `recordPrReview` with a job id sets that id on the thread's worktree's `prReviewJobId` and clears its `prReviewError`.

### US-004

1. [integration] `POST /api/projects/:slug/threads/:id/publish` on a `read`-mode REPO thread whose worktree has `writtenPaths` `[]` while the thread row has `['x.md']` answers 409 `threads.nothingToPublish`.
2. [integration] The same publish where the worktree has `['x.md']` and the thread row has `[]` creates the PUBLISH job.
3. [integration] `POST .../plan` on a REPO thread whose worktree has `specPublished` false while the thread row has true answers 409 `threads.notPublished`.
4. [integration] `ThreadsService.lockForFlow` for a REPO thread whose worktree has `specPublished` false while the thread row has true throws `threads.notPublished`.
5. [integration] `prContext(threadId)` answers `requestedBy` from the worktree's `prRequestedById` and `prRequestedByType`, not the thread row's.

### US-005

1. [integration] `POST /api/projects/:slug/threads/:id/flows` on a REPO thread whose worktree has `publishedSha` `s1` while the thread row has `s0` creates a flow with `specSha` `s1`.
2. [integration] The same route on a REPO thread whose worktree has `publishedSha` null while the thread row has `s0` answers 409 `threads.notPublished`.
3. [integration] A `ThreadSpecPublishedEvent` whose `sha` equals the thread worktree's new `publishedSha` (different from the flow's `specSha`) makes `respec` record that `specSha` on the flow, while the thread row still holds the old sha.
4. [unit] `FleetFlowAdvanceService` choosing the head for a flow with a non-null `threadId` calls `threads.lockForFlowTransition` with the flow's `projectId`, `threadId` and `repoId`, and uses the `publishedSha` it answers.
5. [integration] `ThreadsService.lockForFlowTransition(projectId, threadId, r2)` for a thread whose `r2` worktree has `publishedSha` `s2` answers `publishedSha` `s2`.

### US-006

1. [unit] `resolveThreadWorktree([])` throws a `ConflictAppException` with prefix `threads.noWorktree`.
2. [unit] `resolveThreadWorktree([a], 'other')` throws a `ConflictAppException` with prefix `threads.noWorktree` and args `{ repoId: 'other' }`.
3. [integration] `POST /api/projects/:slug/threads/:id/publish` with `{ repoId: r1 }` on a `read`-mode PROJECT thread with no active job, whose runner is online with `threadWrite` and `threadWorktrees` and whose `r1` worktree has one written path, creates a THREAD job with `repoId` `r1` and `ref` equal to that worktree's `baseRef`, and a `FleetThreadTurn` with action `PUBLISH` and `repoId` `r1`.
4. [integration] `POST .../publish` with no `repoId` on a thread with worktrees on `r1` and `r2` answers 400 `threads.worktreeRequired` and creates no job.
5. [integration] `POST .../discard` with `{ repoId: r2 }` on a thread with no active job creates a THREAD job with `repoId` `r2` and a `FleetThreadTurn` with action `DISCARD` and `repoId` `r2`.
6. [integration] `POST .../plan` with `{ repoId: r1 }` on a PROJECT thread whose `r1` worktree has feature `f`, `specPath` `.nax/features/f/spec.md` and `specPublished` true dispatches a PLAN job on `r1` with `ref` `feat/f` and `planFrom` `.nax/features/f/spec.md`.
7. [integration] `POST .../publish` on a REPO thread whose SESSION is RUNNING creates a `THREAD_PUBLISH` command whose payload is `{}`, with no `repoId` key.
8. [integration] `POST .../run` with `{ repoId: r2 }` on a thread whose only COMPLETED PLAN job is on `r1` answers the refusal `run` gives today for a thread with no completed plan.
9. [integration] `POST .../publish` with `{ repoId: r1 }` on a PROJECT thread whose SESSION is RUNNING creates a `THREAD_PUBLISH` command whose payload is `{ repoId: r1 }`.
10. [integration] Ingesting a `published` line with `repoId` `r1` for a thread with worktrees on `r1` and `r2` sets the `r1` worktree's `publishedSha` and leaves the `r2` worktree unchanged.
11. [integration] Ingesting a `write_doc` line with no `repoId`, or with a `repoId` naming no worktree, for a thread with two worktrees changes neither worktree and logs `thread ingest: write line has no worktree`; ingesting a legacy `session_started` with `stale: true` on such a thread changes neither worktree's `stale` and logs `thread ingest: stale without worktree`.
12. [integration] Ingesting `session_started` with `staleRepoIds` `[r2]` sets the `r2` worktree's `stale` to true and the `r1` worktree's `stale` to false.
13. [integration] Ingesting a `published` line with `repoId` `r1` emits one `ThreadSpecPublishedEvent` whose `repoId` is `r1`.
14. [integration] A `ThreadSpecPublishedEvent` whose `repoId` is not the flow's repository leaves the flow's `specSha` unchanged.
15. [integration] `POST /api/projects/:slug/threads/:id/flows` on a PROJECT thread still answers 409 `threads.notRepoThread`.

### US-007

1. [unit] `threadCapabilityMisfit` for a PROJECT SESSION in mode `ask` with `worktreeCount` 0 on a runner with `threadModes` and without `threadWorktrees` returns `'thread_worktrees'`.
2. [unit] `threadCapabilityMisfit` for a PROJECT SESSION in mode `read` with `worktreeCount` 1 on a runner without `threadWorktrees` returns `'thread_worktrees'`.
3. [unit] `threadCapabilityMisfit` for a PROJECT PUBLISH on a runner with `threadWrite` and without `threadWorktrees` returns `'thread_worktrees'`.
4. [unit] `threadCapabilityMisfit` for a PROJECT SESSION in mode `ask` on a runner with neither `threadModes` nor `threadWorktrees` returns `'thread_modes'`.
5. [unit] `threadCapabilityMisfit` for a PROJECT SESSION in mode `read` with no `worktreeCount` on a runner without `threadWorktrees` returns what it returned before this feature for the same capabilities.
6. [integration] Placing a PROJECT SESSION job of a thread with worktrees on `acme/app` (created first) and `acme/lib` on a runner advertising `threadWorktrees` produces an assign whose `thread.worktrees` lists `acme/app` then `acme/lib`, each with `repoId`, `owner`, `name`, `defaultBranch`, `cloneUrl`, `feature` and `baseRef`.
7. [integration] Placing a PUBLISH job whose turn has `repoId` `r1` on a runner advertising `threadWorktrees` produces an assign with `thread.targetRepoId` `r1`.
8. [integration] Placing a REPO thread's PUBLISH job on a runner without `threadWorktrees` produces an assign with neither `targetRepoId` nor `worktrees` keys.
9. [unit] Parsing capabilities `{ threadWorktrees: true }` yields `threadWorktrees: true`, and `{ threadWorktrees: 'yes' }` yields no `threadWorktrees` key.
10. [integration] A runner sync token request naming `repoId` `r2` for a running PROJECT SESSION job whose thread has a worktree on `r2` answers a git token for `r2` that is not marked `readOnly`.
11. [integration] A token request naming a fetchable project repository on which the thread has no worktree answers a `readOnly` token, as before.
12. [integration] A default token request (no `repoId`) for a PROJECT thread's PUBLISH job answers a token for the job's repository.
13. [integration] A default token request (no `repoId`) for a PROJECT thread's SESSION job answers `repo_not_assigned`, as before.
14. [unit] `buildProjectThreadInstructions` with worktrees `[{ owner: 'acme', name: 'app', feature: 'f' }]` returns text containing `acme/app on feat/f at worktrees/acme/app` and `koda_open_worktree`.

### US-008

1. [unit] `validateCreateThread({ kind: 'PROJECT', mode: 'ask', ... })` returns a PROJECT shape with `mode: 'ask'`.
2. [unit] `validateCreateThread` for a PROJECT thread with no `mode` returns `mode: 'read'`.
3. [unit] `validateCreateThread` for a PROJECT thread with mode `bogus` throws `threads.input` with `{ reason: 'mode' }`.
4. [unit] `validateCreateWorkspaceThread` with mode `ask` still throws `threads.input` with `{ reason: 'mode' }`.
5. [integration] `POST /api/projects/:slug/threads` creating a PROJECT thread in mode `ask` as a Developer, with an online runner advertising `threadModes` and `threadWorktrees`, answers 201 with `mode` `ask`.
6. [integration] `POST /api/projects/:slug/threads` creating a PROJECT thread in mode `full` as a principal without `thread.mode.full` answers the same 403 a REPO create in mode `full` answers for that principal.
7. [integration] `POST /api/projects/:slug/threads` creating a PROJECT thread in mode `ask` when the only online runner lacks `threadWorktrees` answers 409 `threads.worktreesUnavailable` and creates no thread.
8. [integration] `PATCH /api/projects/:slug/threads/:id/mode` with `{ mode: 'ask' }` on a PROJECT thread whose runner advertises `threadModes` and `threadWorktrees` answers 200 and the thread's `mode` is `ask`.
9. [integration] The same `PATCH` on a PROJECT thread whose runner lacks `threadWorktrees` answers 409 `threads.worktreesUnavailable` and the mode stays `read`.
10. [unit] `assertThreadServed` given a judgement of `thread_worktrees` throws `ConflictAppException` with prefix `threads.worktreesUnavailable`.
11. [unit] `ThreadsService.changeMode` with mode `ask` for a WORKSPACE thread still throws `threads.input` with `{ reason: 'mode' }`.

### US-009

1. [integration] `POST /api/fleet/runner/jobs/:jobId/thread-worktrees?leaseEpoch=<n>` from the runner holding a RUNNING PROJECT SESSION job, with `{ repo: 'acme/app', feature: 'f' }`, answers `{ ok: true, created: true, worktree }`, and the `worktree` has `owner` `acme`, `name` `app` and `feature` `f`.
2. [integration] In that answer the `worktree` carries the repository's `repoId`, `defaultBranch` and `cloneUrl`, and `baseRef` equal to the default branch.
3. [integration] After that request a `ThreadWorktree` row exists for the thread with `specPath` `.nax/features/f/spec.md`.
4. [integration] Repeating the same request answers `{ ok: true, created: false }` with the same `worktree`, and the thread still has one `ThreadWorktree`.
5. [integration] A request with `baseRef` `develop` stores and answers `baseRef` `develop`.
6. [integration] A request with a stale `leaseEpoch` answers 409 and writes no row.
7. [integration] A request for a THREAD job that is ASSIGNED, not RUNNING, answers 409 and writes no row.
8. [integration] A request for a THREAD job whose turn action is `PUBLISH` answers 409 and writes no row.
9. [integration] A request for a PLAN job answers 409 and writes no row.
10. [integration] A request while the job has a pending `THREAD_CLOSE` command answers 409 and writes no row.
11. [integration] Two concurrent requests from two PROJECT threads' running jobs for `acme/app` feature `f` end with exactly one `created: true` and one `{ ok: false, reason: 'feature_taken' }`.
12. [integration] A request while threads are disabled in the API config answers 409 and writes no row.

### US-010

1. [integration] A request for `acme/app` with feature `g` on a thread that already has `acme/app` on feature `f` answers `{ ok: false, reason: 'worktree_exists' }`.
2. [integration] A request whose repository and feature are held by another ACTIVE thread's worktree answers `{ ok: false, reason: 'feature_taken' }`.
3. [integration] A request for a repository of another project answers `{ ok: false, reason: 'repo_unknown' }`.
4. [integration] A request for a GitHub repository of the project with no installation answers `{ ok: false, reason: 'repo_not_fetchable' }`.
5. [integration] A request with feature `Bad Feature` answers `{ ok: false, reason: 'feature_invalid' }`.
6. [integration] A request with `baseRef` `main..evil` answers `{ ok: false, reason: 'baseRef_invalid' }`.
7. [integration] A request whose job was requested by a principal without `thread.create` in the project answers `{ ok: false, reason: 'forbidden' }`.
8. [integration] A request from a REPO thread's SESSION job answers `{ ok: false, reason: 'thread_not_project' }`.
9. [integration] A request from an ARCHIVED PROJECT thread's job answers `{ ok: false, reason: 'thread_not_project' }`.
10. [integration] A request from a WORKSPACE thread's SESSION job answers `{ ok: false, reason: 'thread_not_project' }`.
11. [integration] No refusal writes a `ThreadWorktree` row.

### US-011

1. [unit] The assign parser keeps `thread.worktrees` from a raw assign whose entries carry the seven string fields, and `thread.targetRepoId` when it is a string.
2. [unit] The assign parser rejects a raw assign whose `thread.worktrees` entry has a numeric `repoId`.
3. [unit] A PROJECT SESSION opens its session on `threadProjectDir(homeDir, threadId)`, and a WORKSPACE SESSION still opens on `threadScratchDir(homeDir, threadId)`.
4. [unit] A PROJECT SESSION whose assign carries `worktrees` `[{ owner: 'acme', name: 'app', feature: 'f', baseRef: 'main', ... }]` over a temporary origin repository leaves a registered git worktree at `threads/<id>/project/worktrees/acme/app` whose `HEAD` is the origin's `main` tip.
5. [unit] When the clone has a local branch `feat/f`, the prepared worktree's `HEAD` is that branch's tip.
6. [unit] Preparing the worktrees calls `acquireRepo` once per worktree with that worktree's `repoId` and `cloneUrl`.
7. [unit] When one worktree's fetch fails, the session still opens and `list_repos` reports `acme/broken: worktree unavailable:` followed by the reason.
8. [unit] After preparation, the thread's `thread.json` holds `worktrees` with one `{ repoId, repoDir, dir }` entry per prepared worktree.
9. [unit] `pruneArchivedThreads` for an archived thread whose `thread.json` lists two worktrees removes both from their clones' `git worktree list` and deletes the thread directory.
10. [unit] `pruneArchivedThreads` for an archived REPO thread whose `thread.json` holds only `repoDir` withdraws its `wt` worktree as before.
11. [unit] `pruneArchivedThreads` skips, without running git, a `thread.json` entry whose `dir` is outside `threads/<id>/project/worktrees`.
12. [unit] `threadProjectWorktreeDir(homeDir, threadId, '..', 'app')` throws.
13. [unit] The runner's advertised capabilities include `threadWorktrees: true`.

### US-012

1. [unit] `koda_open_worktree` with `{ repo: 'acme/app', feature: 'f' }`, against a stub HTTP server answering `{ ok: true, created: true, worktree }`, sends `POST /fleet/runner/jobs/<jobId>/thread-worktrees?leaseEpoch=<n>` with body `{ repo: 'acme/app', feature: 'f' }` through `ServerClient.openThreadWorktree`, leaves a git worktree at `threads/<id>/project/worktrees/acme/app`, and answers `Opened acme/app on feat/f at worktrees/acme/app.`
2. [unit] When the route answers `{ ok: false, reason: 'feature_taken' }`, `koda_open_worktree` answers an error result containing `feature_taken` and creates no directory.
3. [unit] When preparing the worktree fails, `koda_open_worktree` answers an error result containing the failure reason and calls the route only once.
4. [unit] After a successful open, the thread's `thread.json` lists the new worktree.
5. [unit] When the route answers `created: false` for a worktree already prepared in this session, `koda_open_worktree` answers `Opened ...` without adding a second git worktree.
6. [unit] After `acme/app` is opened, `list_files` with `repo` `acme/app` lists a file that exists only in the worktree, not in the pinned mirror.
7. [unit] `read_file` for `acme/app` answers the worktree's edited content of a file whose mirror content differs.
8. [unit] `search_repo` for `acme/app` finds text present only in the worktree.
9. [unit] `list_files` for a repository without a worktree reads the pinned mirror as before.
10. [unit] `write_doc` with `{ repo: 'acme/app', path: '.nax/features/f/spec.md', content }` writes that file in the `acme/app` worktree and reports the write with the `repoId` of `acme/app`.
11. [unit] `write_doc` with a `repo` that has no worktree answers an error result containing `no worktree for acme/other`.
12. [unit] `write_doc` with a path `isAllowedThreadDocPath` refuses for the worktree's feature answers the same refusal as before this feature.
13. [unit] `buildProjectThreadTools` given a context with a worktree set returns tool names including `koda_open_worktree` and `write_doc`; given none it returns `['load_skill', 'read_skill_file']`.
14. [unit] After a successful open of `acme/app`, `koda_open_worktree` calls `dropRepo` for that repository's `repoId` before `acquireRepo`, so a read-only token cached earlier in the session is not reused.

### US-013

1. [unit] A PUBLISH job whose assign has `targetRepoId` `r2` commits the `r2` worktree's changes and pushes `feat/<f2>` to the `r2` origin, using the credential acquired for `r2`.
2. [unit] A DISCARD job whose assign has `targetRepoId` `r2` resets the `r2` worktree and leaves an uncommitted file in the `r1` worktree in place.
3. [unit] `THREAD_PUBLISH` with payload `{ repoId: r1 }` on a running PROJECT session is accepted and publishes the `r1` worktree.
4. [unit] `THREAD_PUBLISH` with a payload whose `repoId` names no worktree of the PROJECT session is rejected with detail `no_worktree`.
5. [unit] `THREAD_PUBLISH` on a running WORKSPACE session is still rejected with detail `not_repo_thread`.
6. [unit] The `published` line written for a PROJECT worktree publish carries that worktree's `repoId`.
7. [unit] The `write_doc` line written for a PROJECT worktree write carries that worktree's `repoId`.
8. [unit] The `discarded` line written for a PROJECT worktree discard carries that worktree's `repoId`.
9. [unit] `session_started` for a PROJECT session where the `r2` worktree's preparation reported stale carries `staleRepoIds: [r2]`.
10. [unit] A REPO thread's PUBLISH job with no `targetRepoId` publishes `threads/<id>/wt` and writes a `published` line, as before this feature.
11. [unit] `THREAD_PUBLISH` with `{ repoId: r1, openPr: true, prBody }` runs the PR step for `r1`'s owner and name.

### US-014

1. [unit] `ThreadWorktreeStrip` with two worktrees renders two `ThreadWorktreeRow`s showing `acme/app` with `feat/f` and `acme/lib` with `feat/g`.
2. [unit] `ThreadWorktreeRow` shows the worktree's written-file count.
3. [unit] Clicking Publish in the `acme/lib` row posts `POST .../publish` with body `{ repoId: <acme/lib id> }`.
4. [unit] Clicking Discard in the stale `acme/lib` row posts `POST .../discard` with body `{ repoId: <acme/lib id> }`.
5. [unit] Submitting Plan in the `acme/app` row posts `POST .../plan` with the handoff body plus `repoId` of `acme/app`.
6. [unit] Submitting Run in the `acme/app` row posts `POST .../run` with the handoff body plus `repoId` of `acme/app`.
7. [unit] The stale banner renders in the row whose worktree has `stale` true and not in the other row.
8. [unit] Each row's PR status shows that worktree's `prUrl` and `prNumber`.
9. [unit] `handoffActionState(thread, worktree, messages, 'publish')` for a `read`-mode thread whose worktree has `writtenPaths` `[]` reports the `nothingToPublish` block.
10. [unit] The publish dialog opened from a row whose worktree has a `prUrl` shows that PR link.
11. [unit] The thread page renders no worktree row for a PROJECT thread with `worktrees: []`.
12. [unit] The thread page renders one worktree row for a REPO thread with one worktree.
13. [unit] The thread page shows Publish in the row of a PROJECT thread's worktree for its creator.
14. [unit] Every `fleet.threads.worktrees.*` key in `en.json` also exists in `zh.json`.

### US-015

1. [unit] The thread page renders `ThreadModeControl` for a PROJECT thread when the viewer holds a mode key.
2. [unit] The thread page renders no `ThreadModeControl` for a WORKSPACE thread.
3. [unit] `toCreateThreadBody` for PROJECT values with mode `ask` returns a body with `mode: 'ask'`.
4. [unit] `ProjectThreadForm` with kind PROJECT shows the mode choices the viewer is allowed.
5. [unit] `flowStartState` for a REPO thread whose `worktrees[0]` has `specPublished` true and `publishedSha` `s1` answers `enabled: true`.
6. [unit] `flowStartState` for a REPO thread whose `worktrees[0]` has `specPublished` false answers reason `notPublished`.
7. [unit] The ticket next step for a thread whose `worktrees[0].specPublished` is true is the plan step.
8. [unit] The timeline of a thread with two worktrees that each have a `lastWrite` contains two `write` entries.
9. [unit] `leavesChangesOnOldRunner` for a PROJECT thread in mode `ask` with one worktree answers true.
10. [unit] `leavesChangesOnOldRunner` for a PROJECT thread in mode `read` with no worktree answers false.
11. [unit] The ticket page shows the published label for a linked thread whose `worktrees[0].specPublished` is true.
12. [unit] The placement misfit string for `thread_worktrees` exists in both `en.json` and `zh.json`.

### US-016

1. [review] `apps/api/prisma/schema.prisma` model `ChatThread` has none of `writtenPaths`, `publishedSha`, `specPublished`, `lastWrite`, `prUrl`, `prNumber`, `prError`, `prRequestedById`, `prRequestedByType`, `prReviewJobId`, `prReviewError`.
2. [review] `apps/api/prisma/migrations/20270121090000_drop_thread_worktree_columns/migration.sql` drops those eleven `ChatThread` columns.
3. [review] `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` `ChatThreadRecord` has none of those fields and `ThreadSession` has no `stale`.
4. [review] `openapi.json` schema `ThreadDto` has none of those eleven properties and its `ThreadSession` schema has no `stale`.
