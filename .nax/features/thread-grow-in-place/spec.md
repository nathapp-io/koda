<!-- spec-writing: completed-through-phase-5 -->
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
not take them: a PROJECT thread is read-only (`thread-input.ts:79`, `threads.service.ts:186`), has no checkout, and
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
`prReviewJobId`, `prReviewError`) stop being read or written once every reader has moved (US-003 to US-006, US-012,
US-013) and are dropped by the terminal migration `20270121090000_drop_thread_worktree_columns` (US-014);
`ThreadSession.stale` likewise stops being written in US-004 and leaves the type in US-014.

A REPO thread's create inserts its `ThreadWorktree` row in the same transaction as the thread. A PROJECT thread
starts with none; a row is added by `koda_open_worktree` (US-008). WORKSPACE threads never have one.

**Feature uniqueness.** A feature branch belongs to one active thread per repository. Opening a worktree and creating
a REPO thread both lock the `FleetRepo` row (`SELECT ... FOR UPDATE`) and refuse with `threads.featureTaken` (the
existing 409, `{ feature }`) when another thread whose `status` is `ACTIVE` already has a `ThreadWorktree` with the same
`repoId` and `feature`. The existing partial unique index still backs the REPO-to-REPO case.

**Addressing a worktree.** `repoThreadFields` (`chat-thread.domain.ts:31`) is replaced by
`resolveThreadWorktree(worktrees: ThreadWorktreeRecord[], repoId?: string): ThreadWorktreeRecord`: with a `repoId` it
answers that repository's row or throws `ConflictAppException({ repoId }, 'threads.noWorktree')`; without one it answers
the only row, throws `ValidationAppException({ reason: 'repoId' }, 'threads.worktreeRequired')` when there are two or
more, and `ConflictAppException({}, 'threads.noWorktree')` when there are none. Plan, Run, Publish and Discard take an
optional `repoId` in their bodies (`PlanThreadDto`, `RunThreadDto`, `PublishThreadDto`, new `DiscardThreadDto`) and
resolve their worktree this way, for PROJECT and REPO threads alike (a PROJECT thread with a worktree may now plan,
run, publish and discard; with none it answers `threads.noWorktree`). The PUBLISH and DISCARD jobs are created on the
worktree's repository (`repoId` = the worktree's, `ref` = its `baseRef`), and `FleetThreadTurn` gains `repoId String?`,
set on PUBLISH and DISCARD turns to that repository. A live publish (`THREAD_PUBLISH` into a running session) carries
the repository in its payload: `{ repoId }` or `{ repoId, openPr: true, prBody }`.

**Ingest.** The runner's write lines (`write_doc`, `published`, `publish_failed`, `discarded`, `discard_failed`) gain
an optional `repoId`. The fold writes the worktree row of `(threadId, repoId)`; a line without `repoId` (every line of
an older runner, and every REPO-thread line) folds into the thread's only worktree; a line without `repoId` on a thread
with two or more worktrees, or naming a `repoId` the thread has no worktree for, is skipped and logged as
`thread ingest: write line has no worktree`. `session_started` gains `staleRepoIds?: string[]`: each named worktree is
marked `stale`, and the legacy `stale: true` marks the thread's only worktree. A `discarded` line clears its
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
oldest first) to a PROJECT SESSION, and `targetRepoId` (the turn's `repoId`) to every PUBLISH and DISCARD, only on a
runner advertising `threadWorktrees`. `threadCapabilityMisfit` answers the new misfit `thread_worktrees` when a runner
without `threadWorktrees` is offered a PROJECT SESSION whose mode is not `read` or whose thread has a worktree, or a
PROJECT PUBLISH or DISCARD. Git credentials (`SyncService.grantTokens`): a token request naming a `repoId` for a THREAD
job is granted write-capable (the same mint as the job's own repository) when the job's thread has a `ThreadWorktree`
on that repository, whatever its kind and action; otherwise the existing PROJECT SESSION read-only rule applies
unchanged. A PROJECT thread's PUBLISH and DISCARD jobs get their own repository's default token (today every PROJECT
thread job is refused `repo_not_assigned`; the refusal now applies to PROJECT SESSION and WORKSPACE only). The PROJECT
session instructions (`buildProjectThreadInstructions`) list each open worktree as `owner/name on feat/<feature> at
worktrees/<owner>/<name>` and say that `koda_open_worktree` opens one.

**PROJECT modes.** `validateCreateThread` accepts `ask` and `full` for PROJECT (WORKSPACE stays read-only), and the
normalised PROJECT shape now carries `mode`; `ThreadsService.create` runs `assertModeAllowed` for PROJECT too;
`changeMode` accepts any mode for PROJECT; `assertModeServed` checks a PROJECT thread's runner like a REPO one's, with
`thread_worktrees` added to the capabilities it needs, and answers the same 409 it answers for a REPO thread whose
runner cannot serve the mode.

**Opening a worktree.** A new runner route `POST /fleet/runner/jobs/:jobId/thread-worktrees?leaseEpoch=<n>` (new
`RunnerThreadWorktreeController`, `@RunnerRoute()`, `@Requires('runner.tool.call')`) takes `{ repo: 'owner/name',
feature, baseRef? }` and answers `{ ok: true, worktree: ThreadWorktreeAssign, created: boolean }` or `{ ok: false,
reason }`. It fences the lease like `RunnerToolService.call` (stale lease 409, job not a RUNNING THREAD SESSION 409),
then, in one transaction under the `FleetRepo` row lock: refuses `thread_not_project` unless the job's thread is an
ACTIVE PROJECT thread; `repo_unknown` unless `repo` names a repository of the thread's project; `repo_not_fetchable`
unless `fetchableProjectRepos` keeps it; `feature_invalid` unless the feature passes the dispatch `FEATURE_RE`;
`forbidden` unless the job's requester holds `thread.create` in the project; answers the existing row with `created:
false` when the thread already has a worktree on that repository with the same feature; refuses `worktree_exists`
when it has one with another feature; refuses `feature_taken` under the uniqueness rule above; otherwise inserts the row
(`baseRef` defaulting to the repository's `defaultBranch`, `specPath` `.nax/features/<feature>/spec.md`) and answers
`created: true`. `cloneUrl` is built the way `withProjectRepos` builds it.

**Runner layout and tools.** A REPO thread is unchanged on the runner: one worktree at `threads/<id>/wt`, session
working directory = that worktree. A PROJECT thread's session working directory becomes the thread directory
`threads/<id>/` (today `threads/<id>/scratch`, which stays as a subdirectory for the web and MCP inputs), and its
worktrees live at `threads/<id>/worktrees/<owner>/<name>/` (`threadProjectWorktreeDir(homeDir, threadId, owner,
name)`), each prepared with the existing `prepareThreadWorktree` steps (shared clone `repoDirFor(workspaceRoot, owner,
name)`, tip `feat/<feature>` else `origin/<baseRef>`, `git worktree add --detach --lock`). At session start every entry
of `thread.worktrees` is prepared, each with the credential `acquireRepo(row, { repoId, cloneUrl })` returns; a
worktree that fails to prepare does not fail the session: `list_repos` reports it as `owner/name: worktree unavailable:
<reason>` and the other worktrees stay usable. `thread.json` keeps `repoDir` (REPO) and gains `worktrees: [{ repoId,
repoDir, dir }]` (PROJECT); `pruneArchivedThreads` withdraws every registered worktree of an archived thread (each with
`git worktree remove --force --force` in its own clone) before removing the thread directory. The runner advertises
`threadWorktrees: true`.

`koda_open_worktree` is a runner-local tool (built beside `buildProjectThreadTools`, offered only to PROJECT sessions
on this runner): it calls the route above, and on `ok` acquires the credential, prepares the worktree, records it in
`thread.json` and the session's worktree set, and answers `Opened owner/name on feat/<feature> at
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

- `prepareThreadWorktree(input: PrepareThreadWorktreeInput): Promise<ThreadWorktreeResult>` and `resolveTip`,
  `placeWorktree`, `withdrawWorktree(git, homeDir, threadId)`, `pruneArchivedThreads` (`apps/runner/src/thread/thread-worktree.ts:193,101,147,225,243`).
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
  `discardThreadChanges` (`thread-discard.ts:52`), `writeThreadMeta` (`thread-worktree.ts:163`). Target: the runner layout above.
- Web: `ThreadController.publish(openPr?)`, `discard()`, `plan(body)`, `run(body)` (`apps/web/lib/thread-controller.ts:105-108`).
  Target: each takes the worktree's `repoId` and sends it in the body. `handoffActionState(thread, messages, action)`
  (`lib/thread-handoff.ts:65`). Target: `handoffActionState(thread, worktree, messages, action)`.

### Failure Handling

| Case | Behaviour |
|:---|:---|
| Plan/Run/Publish/Discard without `repoId` on a thread with 2+ worktrees | 400 `threads.worktreeRequired` (US-003) |
| `repoId` names no worktree of the thread, or the thread has none | 409 `threads.noWorktree` (US-003) |
| Write line without `repoId` on a multi-worktree thread, or naming an unknown worktree | line skipped, logged `thread ingest: write line has no worktree` (US-004) |
| `koda_open_worktree` for a repository outside the project / not fetchable / bad feature / no `thread.create` / another feature already open there / feature used by another active thread | route answers `{ ok: false, reason }` with `repo_unknown` / `repo_not_fetchable` / `feature_invalid` / `forbidden` / `worktree_exists` / `feature_taken`; the tool answers an error result naming it (US-008, US-010) |
| `koda_open_worktree` called from a REPO, WORKSPACE or archived thread | `{ ok: false, reason: 'thread_not_project' }` (US-008) |
| Stale lease or job not a RUNNING THREAD SESSION on the open route | 409, like the koda tool route (US-008) |
| A worktree fails to prepare at session start | session continues; `list_repos` reports `owner/name: worktree unavailable: <reason>` (US-009) |
| A worktree fails to prepare after `koda_open_worktree` | the tool answers an error naming the reason; the row stays and the next session start retries it (US-010) |
| Live publish naming no worktree of the session | rejected `no_worktree` (US-011) |
| A runner without `threadWorktrees` offered a PROJECT session with a worktree or a non-read mode, or a PROJECT PUBLISH/DISCARD | placement misfit `thread_worktrees`; create and mode change answer the existing 409 before queueing (US-006, US-007) |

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
- US-008 only: rate limiting of the open route; it is a runner route fenced by the lease like the koda tool route, which has none either.
- US-006 only: narrowing the write-capable token a session gets for its worktree repositories (owner ruling: the same posture as a REPO session's token for its repository).

## Stories

Fourteen stories, one capability (a thread owns its worktrees). The owner chose one feature over a split on
2026-12-17. Stories are per workspace package; every story stays at or under 15 assertions.

### US-001: Protocol types for worktrees

No dependencies. Workdir: `packages/fleet-protocol`.

**No-test:** type declarations only; the package has a `type-check` script and no tests.

Add `ThreadWorktreeAssign`, `ThreadAssign.worktrees` and `targetRepoId`, the optional `repoId` on the five write lines,
`session_started.staleRepoIds`, the `repoId` on both `ThreadPublishPayload` forms, the open-worktree request, response
and refusal types, and the `threadWorktrees` runner capability.

### US-002: Worktree table, migration and the thread DTO

Depends on US-001. Workdir: `apps/api`.

Add the `ThreadWorktree` model and migration with the REPO backfill, `ThreadWorktreeRecord` and repository reads,
insert the row on REPO thread create, apply the feature-uniqueness rule across worktrees on REPO create, and expose
`worktrees` on `ThreadDto` (regenerating `openapi.json` and the CLI client).

### US-003: Plan, Run, Publish and Discard address a worktree

Depends on US-002. Workdir: `apps/api`.

Replace `repoThreadFields` with `resolveThreadWorktree`, accept `repoId` in the four bodies, read and write the
worktree row in Plan, Run, Publish and Discard, create PUBLISH and DISCARD jobs on the worktree's repository with
`FleetThreadTurn.repoId`, and send `repoId` in the live-publish payload.

### US-004: Ingest and PR review write the worktree row

Depends on US-003. Workdir: `apps/api`.

Fold write lines and stale markers into the addressed worktree, add `repoId` to `ThreadSpecPublishedEvent`, and move
the PR review path (`prContext`, `recordPrReview`, `ThreadPrReviewListener`) to the worktree.

### US-005: Flows read the worktree of their repository

Depends on US-004. Workdir: `apps/api`.

`FleetFlowsService` start and `respec`, and `FleetFlowAdvanceService` `lockParent` and its head choice, read the
thread's worktree for the flow's `repoId`.

### US-006: Assign, placement and credentials carry worktrees

Depends on US-003. Workdir: `apps/api`.

Attach `worktrees` and `targetRepoId` on a `threadWorktrees` runner, add the `thread_worktrees` misfit, parse the
capability, grant worktree-repository tokens and PROJECT PUBLISH/DISCARD default tokens, and list worktrees in the
PROJECT instructions.

### US-007: PROJECT threads may use ask and full

Depends on US-006. Workdir: `apps/api`.

`validateCreateThread`, `ThreadsService.create`, `changeMode` and `assertModeServed` treat PROJECT modes like REPO
modes.

### US-008: The open-worktree runner route

Depends on US-006. Workdir: `apps/api`.

Add `RunnerThreadWorktreeController` and its service: fence, validate and insert the worktree row under the
repository lock, and answer the worktree assign.

### US-009: PROJECT sessions prepare their worktrees

Depends on US-001. Workdir: `apps/runner`.

Open a PROJECT session on the thread directory, prepare every assigned worktree under `worktrees/<owner>/<name>`,
report unavailable ones through `list_repos`, record them in `thread.json`, prune them on archive, and advertise
`threadWorktrees`.

### US-010: The koda_open_worktree tool and worktree-aware PROJECT tools

Depends on US-009. Workdir: `apps/runner`.

Add the runner-local `koda_open_worktree`, make the PROJECT code tools read a repository's worktree when it has one,
and offer `write_doc` with a `repo` argument.

### US-011: Publish, live publish and Discard per worktree on the runner

Depends on US-010. Workdir: `apps/runner`.

Address the worktree by `targetRepoId` or the payload's `repoId`, publish with that repository's credential, mutex and
PR step, put `repoId` on PROJECT write lines and `staleRepoIds` on `session_started`, and accept live publish in a
PROJECT session.

### US-012: The worktree strip on the thread page

Depends on US-002, US-003. Workdir: `apps/web`.

Add `ThreadWorktreeDto` to the web types, the strip and row components, per-worktree Publish, Discard, Plan and Run
posting `repoId`, and the per-worktree stale banner and PR status.

### US-013: PROJECT mode switch and worktree reads in the web

Depends on US-012. Workdir: `apps/web`.

Show `ThreadModeControl` and the new-thread mode choice for PROJECT threads, move the flow-start, ticket next-step,
ticket page, timeline and move-warning reads to the worktree, and drop the per-worktree fields from the web
`ThreadDto`.

### US-014: Drop the per-worktree thread columns

Depends on US-004, US-005, US-006, US-007, US-008, US-013. Workdir: `apps/api`.

**No-test:** deletion only; the removed columns and fields are verified by `bunx turbo type-check` and by `bun run generate` leaving no diff.

Deletion only: migration `20270121090000_drop_thread_worktree_columns` drops the eleven `ChatThread` columns, and the
fields leave `ChatThreadRecord`, `ThreadDto` and `ThreadSession.stale`; `openapi.json` and the CLI client are
regenerated. Verified by the build/static gate: `bunx turbo type-check` and `bun run generate` with no diff left.

### Context Files

**US-001**
- `packages/fleet-protocol/src/threads.ts` — `ThreadAssign`, `ThreadRunnerLine`, `ThreadPublishPayload`, `ProjectRepoAssign`
- `packages/fleet-protocol/src/index.ts` — `RunnerCapabilities` and the re-exports

**US-002**
- `apps/api/prisma/schema.prisma` — `ChatThread` (1664-1730), `FleetRepo`
- `apps/api/src/fleet/threads/threads.service.ts` — `create` and the `repo_feature` unique handling
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `create`, `mapThread`
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — `ChatThreadRecord`
- `apps/api/src/fleet/threads/dto/thread.dto.ts` — `ThreadDto`

**US-003**
- `apps/api/src/fleet/threads/threads.service.ts` — `plan`, `run`, `publish`, `discard`
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `publish`, `discard`, `createThreadJob`, `jobTargetFor`
- `apps/api/src/fleet/threads/thread-route.commands.ts` — the publish and discard route commands
- `apps/api/src/fleet/threads/dto/thread-handoff.dto.ts` — `PlanThreadDto`, `RunThreadDto`
- `apps/api/src/fleet/threads/dto/publish-thread.dto.ts` — `PublishThreadDto`

**US-004**
- `apps/api/src/fleet/threads/ingest/thread-write-fold.ts` — `writeLinePatch`
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts` — `foldWriteLine`, `writePatchData`, `foldSessionLine`
- `apps/api/src/fleet/threads/ingest/thread-line.ts` — the write-line parsers
- `apps/api/src/fleet/threads/ingest/thread-spec-published.event.ts` — `ThreadSpecPublishedEvent`
- `apps/api/src/fleet/threads/thread-pr-review.listener.ts` — the PR review listener

**US-005**
- `apps/api/src/fleet/flows/fleet-flows.service.ts` — start (318-329) and `respec` (178-190)
- `apps/api/src/fleet/flows/fleet-flow-advance.service.ts` — `lockParent` and the head choice (788, 852)
- `apps/api/src/fleet/flows/fleet-flow-publish.listener.ts` — `onThreadSpecPublished`

**US-006**
- `apps/api/src/fleet/jobs/placement.service.ts` — `attachProjectRepos`, `withKodaTools`
- `apps/api/src/fleet/jobs/placement-rules.ts` — `threadCapabilityMisfit`, `placementThreadOf`
- `apps/api/src/fleet/sync/sync.service.ts` — `grantTokens`
- `apps/api/src/fleet/common/capabilities-core.ts` — capability parser
- `apps/api/src/fleet/threads/thread-instructions.ts` — `buildProjectThreadInstructions`

**US-007**
- `apps/api/src/fleet/threads/thread-input.ts` — `validateCreateThread`
- `apps/api/src/fleet/threads/threads.service.ts` — `create`, `changeMode`, `assertModeAllowed`, `assertModeServed`
- `apps/api/src/fleet/threads/thread-mode.ts` — `validateThreadMode`, `threadModeKey`

**US-008**
- `apps/api/src/fleet/assistant/runner-tool.controller.ts` — runner route pattern
- `apps/api/src/fleet/assistant/runner-tool.service.ts` — lease fencing to mirror
- `apps/api/src/fleet/jobs/project-repos-assign.ts` — `fetchableProjectRepos`, `withProjectRepos`, `cloneUrlFor`
- `apps/api/src/fleet/jobs/dispatch-input.ts` — `FEATURE_RE`

**US-009**
- `apps/runner/src/thread/thread-job-run.ts` — PROJECT session setup (640-700), `prepare` (793)
- `apps/runner/src/thread/thread-worktree.ts` — `prepareThreadWorktree`, `writeThreadMeta`, `withdrawWorktree`, `pruneArchivedThreads`
- `apps/runner/src/thread/thread-paths.ts` — the thread directory helpers
- `apps/runner/src/capabilities/nax-probe.ts` — advertised capabilities
- `apps/runner/test/unit/thread-job-run-project.spec.ts` — the PROJECT session harness

**US-010**
- `apps/runner/src/thread/project-code/code-tools.ts` — `list_files`, `search_repo`, `read_file` over mirrors
- `apps/runner/src/thread/tools/write-doc.ts` — `writeDocTool`
- `apps/runner/src/thread/tools/index.ts` — `buildProjectThreadTools`
- `apps/runner/src/thread/tools/koda-proxies.ts` — how session tools call the API

**US-011**
- `apps/runner/src/thread/thread-live-publish.ts` — `ThreadLivePublish.command`
- `apps/runner/src/thread/thread-publish.ts` — `publishThreadDocs`
- `apps/runner/src/thread/thread-discard.ts` — `discardThreadChanges`
- `apps/runner/src/thread/thread-action-run.ts` — `runThreadAction`
- `apps/runner/src/thread/thread-job-run.ts` — the `THREAD_PUBLISH` command handler (1784) and the line writer

**US-012**
- `apps/web/pages/[project]/threads/[id].vue` — where the action bar, stale banner and PR status render
- `apps/web/components/fleet/threads/ThreadActionBar.vue` — the per-thread actions to move per worktree
- `apps/web/lib/thread-controller.ts` — `publish`, `discard`, `plan`, `run`
- `apps/web/lib/thread-handoff.ts` — `handoffActionState`, `showStaleBanner`
- `apps/web/lib/thread-types.ts` — `ThreadDto`

**US-013**
- `apps/web/components/fleet/threads/ProjectThreadForm.vue` — kind and mode selection
- `apps/web/lib/thread-create.ts` — the PROJECT create body
- `apps/web/lib/fleet-flow-start.ts` — `flowStartState`
- `apps/web/lib/ticket-next-step.ts` — the plan step
- `apps/web/lib/thread-move.ts` — `leavesChangesOnOldRunner`

**US-014**
- `apps/api/prisma/schema.prisma` — the columns to drop
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — `ChatThreadRecord`, `ThreadSession`

### Creates

**US-002**
- `apps/api/prisma/migrations/20270120090000_thread_worktrees/migration.sql` — the table, indexes, REPO backfill and `FleetThreadTurn.repoId`
- `apps/api/src/fleet/threads/domain/thread-worktree.domain.ts` — `ThreadWorktreeRecord` and `mapThreadWorktree`
- `apps/api/src/fleet/threads/dto/thread-worktree.dto.ts` — `ThreadWorktreeDto`
- `apps/api/test/integration/fleet/thread-worktrees.integration.spec.ts` — DB-backed backfill, create and DTO tests

**US-003**
- `apps/api/src/fleet/threads/dto/discard-thread.dto.ts` — `DiscardThreadDto { repoId? }`
- `apps/api/test/integration/fleet/thread-worktree-actions.integration.spec.ts` — DB-backed Plan/Run/Publish/Discard per worktree

**US-004**
- `apps/api/test/integration/fleet/thread-worktree-ingest.integration.spec.ts` — DB-backed fold and PR review tests

**US-005**
- `apps/api/test/integration/fleet/flow-thread-worktree.integration.spec.ts` — DB-backed flow reads of the worktree

**US-006**
- `apps/api/test/integration/fleet/thread-worktree-tokens.integration.spec.ts` — DB-backed token grants

**US-008**
- `apps/api/src/fleet/threads/runner-thread-worktree.controller.ts` — `RunnerThreadWorktreeController`
- `apps/api/src/fleet/threads/runner-thread-worktree.service.ts` — `RunnerThreadWorktreeService.open`
- `apps/api/src/fleet/threads/runner-thread-worktree.service.spec.ts` — unit tests with fakes
- `apps/api/test/integration/fleet/thread-open-worktree.integration.spec.ts` — DB-backed route tests

**US-009**
- `apps/runner/src/thread/thread-project-worktrees.ts` — `prepareProjectWorktrees` and `threadProjectWorktreeDir`
- `apps/runner/test/unit/thread-project-worktrees.spec.ts` — preparation, meta and prune tests over a temp git repo

**US-010**
- `apps/runner/src/thread/tools/open-worktree.ts` — `openWorktreeTool`
- `apps/runner/test/unit/thread-open-worktree-tool.spec.ts` — tool tests with a fake client and temp repo

**US-011**
- `apps/runner/test/unit/thread-worktree-publish.spec.ts` — per-worktree publish, live publish and discard tests

**US-012**
- `apps/web/components/fleet/threads/ThreadWorktreeStrip.vue` — the strip
- `apps/web/components/fleet/threads/ThreadWorktreeRow.vue` — one worktree's row and actions
- `apps/web/tests/components/thread-worktree-strip.spec.ts` — mount tests

**US-013**
- `apps/web/tests/lib/thread-worktree-reads.spec.ts` — flow-start, next-step, timeline and move-warning reads

**US-014**
- `apps/api/prisma/migrations/20270121090000_drop_thread_worktree_columns/migration.sql` — drops the eleven columns

### Modifies

**US-001**
- `packages/fleet-protocol/src/threads.ts` — adds `ThreadWorktreeAssign`, `ThreadAssign.worktrees?` and `targetRepoId?`, optional `repoId` on the five write lines, `session_started.staleRepoIds?`, optional `repoId` on both `ThreadPublishPayload` forms, `ThreadOpenWorktreeRequest`, `ThreadOpenWorktreeResponse` and `ThreadOpenWorktreeRefusal`.
- `packages/fleet-protocol/src/index.ts` — `RunnerCapabilities` gains `threadWorktrees?: true` and the new types are re-exported.

**US-002**
- `apps/api/prisma/schema.prisma` — new model `ThreadWorktree` with back-relation lists on `ChatThread` and `FleetRepo`; `FleetThreadTurn` gains `repoId String?` (same migration).
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — REPO `create` inserts the `ThreadWorktree` row in its transaction under the `FleetRepo` row lock; `mapThread` reads the thread's rows into `worktrees`.
- `apps/api/src/fleet/threads/threads.service.ts` — REPO `create` refuses `threads.featureTaken` when an ACTIVE thread already holds a worktree with the same repository and feature.
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — `ChatThreadRecord` gains `worktrees: ThreadWorktreeRecord[]`.
- `apps/api/src/fleet/threads/dto/thread.dto.ts` — `ThreadDto` gains `worktrees: ThreadWorktreeDto[]`.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.spec.ts` — every Prisma client double that answers a `chatThread` row for `mapThread` also answers `threadWorktree.findMany` (`[]` by default), and expected thread records gain `worktrees: []`; other expectations are unchanged.
- `openapi.json` — regenerated by `bun run generate` for `ThreadDto.worktrees` and `ThreadWorktreeDto`.
- `apps/cli/src/generated/` — regenerated by `bun run generate`; never hand-edited.

**US-003**
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — `repoThreadFields` is replaced by `resolveThreadWorktree(worktrees, repoId?)`.
- `apps/api/src/fleet/threads/domain/chat-thread.domain.spec.ts` — the `repoThreadFields` cases (each null field, PROJECT and WORKSPACE answering `threads.notRepoThread`) are replaced by `resolveThreadWorktree` cases: the named row, the only row, `threads.worktreeRequired` for two rows without `repoId`, `threads.noWorktree` for none.
- `apps/api/src/fleet/threads/threads.service.ts` — `plan` and `run` resolve the worktree from `input.repoId` and read its `specPublished`, `feature` and `specPath`; `publish` and `discard` pass `repoId` through.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `publish` and `discard` resolve the worktree, guard on its `writtenPaths`, write `prRequestedById`/`prRequestedByType` on it, create the job on its repository with `FleetThreadTurn.repoId`, and put `repoId` in the `THREAD_PUBLISH` payload.
- `apps/api/src/fleet/threads/thread-route.commands.ts` — the plan, run, publish and discard commands pass the body's `repoId`.
- `apps/api/src/fleet/threads/threads.controller.ts` — the discard route reads a `DiscardThreadDto` body.
- `apps/api/src/fleet/threads/dto/thread-handoff.dto.ts` — `PlanThreadDto` and `RunThreadDto` gain optional `repoId`.
- `apps/api/src/fleet/threads/dto/publish-thread.dto.ts` — `PublishThreadDto` gains optional `repoId`.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.spec.ts` — publish and discard doubles answer the thread's `threadWorktree` rows; the expected `THREAD_PUBLISH` payloads gain `repoId`; the `threads.notRepoThread` expectations for a PROJECT thread become `threads.noWorktree`.
- `apps/api/src/fleet/threads/threads.service.spec.ts` — `plan`/`run` fixtures carry a worktree row; the PROJECT refusal expectations become `threads.noWorktree`.
- `apps/api/test/integration/fleet/fleet-thread-kind.integration.spec.ts` — AC-11 to AC-14 (plan, run, publish, discard on a PROJECT thread) expect 409 `threads.noWorktree` instead of `threads.notRepoThread`, because a PROJECT thread with no worktree now answers that.
- `apps/api/test/integration/fleet/assistant-action-send-delivery.integration.spec.ts` — its use of `repoThreadFields` (around line 78) calls `resolveThreadWorktree` with the thread's worktree rows; its delivery assertions are unchanged.
- `apps/api/test/integration/fleet/thread-publish.integration.spec.ts` — the expected `THREAD_PUBLISH` payloads gain `repoId` of the thread's repository; other assertions are unchanged.
- `apps/api/test/integration/fleet/gated-thread-publish-discard-routes.integration.spec.ts` — the discard route is posted with a JSON body `{}` where it posted none; assertions are unchanged.

**US-004**
- `apps/api/src/fleet/threads/ingest/thread-line.ts` — the five write-line parsers keep an optional string `repoId`; `session_started` keeps `staleRepoIds` when it is a string list.
- `apps/api/src/fleet/threads/ingest/thread-write-fold.ts` — `writeLinePatch` takes the worktree's state and answers a worktree patch (no `session` key).
- `apps/api/src/fleet/threads/ingest/thread-write-fold.spec.ts` — inputs become worktree states and the expected patches lose the `session` key; the `discarded` case expects `stale: false` instead of a session without `stale`.
- `apps/api/src/fleet/threads/ingest/prisma-thread-ingest.repository.ts` — `foldWriteLine` and `writePatchData` address the worktree row; `foldSessionLine` marks worktree `stale` and stops writing `session.stale`.
- `apps/api/src/fleet/threads/ingest/thread-spec-published.event.ts` — `ThreadSpecPublishedEvent` gains `repoId`.
- `apps/api/src/fleet/threads/thread-pr-review.listener.ts` — passes the event's `repoId` to `prContext` and `recordPrReview`.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `prContext(threadId, repoId)` and `recordPrReview(threadId, repoId, update)` read and write the worktree row.
- `apps/api/test/integration/fleet/thread-ingest-stream.integration.spec.ts` — assertions on `ChatThread.writtenPaths`, `publishedSha`, `specPublished` and `session.stale` read the thread's worktree row instead.
- `apps/api/test/integration/fleet/thread-ingest-bootstrap.integration.spec.ts` — same move of the write-state assertions to the worktree row.
- `apps/api/test/integration/fleet/thread-publish-pr-state.integration.spec.ts` — PR state assertions read the worktree row.
- `apps/api/test/integration/fleet/thread-pr-review.integration.spec.ts` — `prReviewJobId`/`prReviewError` assertions read the worktree row; the published event fixtures carry `repoId`.
- `apps/api/test/integration/fleet/thread-pr-review-skip.integration.spec.ts` — same: the event fixtures carry `repoId` and the assertions read the worktree row.
- `apps/api/test/integration/fleet/thread-pr-follow-ups.integration.spec.ts` — PR fields are seeded and asserted on the worktree row.
- `apps/api/test/integration/fleet/thread-discard.integration.spec.ts` — `writtenPaths` and stale assertions after `discarded` read the worktree row.

**US-005**
- `apps/api/src/fleet/flows/fleet-flows.service.ts` — start and `respec` read the thread's worktree for the flow's repository.
- `apps/api/src/fleet/flows/fleet-flow-advance.service.ts` — the head choice reads `publishedSha` from the locked parent's worktree on the flow's `repoId`.
- `apps/api/src/fleet/flows/fleet-flow-advance.service.spec.ts` — doubles of `threads.lockForFlowTransition` (or `lockForFlow`) that answer `{ publishedSha: X }` answer `{ worktrees: [{ repoId: <the flow's repoId>, publishedSha: X }] }` instead; every expectation is unchanged.
- `apps/api/src/fleet/flows/fleet-flow-advance-active-feature.spec.ts` — doubles of `threads.lockForFlowTransition` (or `lockForFlow`) that answer `{ publishedSha: X }` answer `{ worktrees: [{ repoId: <the flow's repoId>, publishedSha: X }] }` instead; every expectation is unchanged.
- `apps/api/src/fleet/flows/fleet-flow-advance-answers.spec.ts` — doubles of `threads.lockForFlowTransition` (or `lockForFlow`) that answer `{ publishedSha: X }` answer `{ worktrees: [{ repoId: <the flow's repoId>, publishedSha: X }] }` instead; every expectation is unchanged.
- `apps/api/src/fleet/flows/fleet-flow-advance-calls.spec.ts` — doubles of `threads.lockForFlowTransition` (or `lockForFlow`) that answer `{ publishedSha: X }` answer `{ worktrees: [{ repoId: <the flow's repoId>, publishedSha: X }] }` instead; every expectation is unchanged.
- `apps/api/src/fleet/flows/fleet-flow-advance-prd-edits.spec.ts` — doubles of `threads.lockForFlowTransition` (or `lockForFlow`) that answer `{ publishedSha: X }` answer `{ worktrees: [{ repoId: <the flow's repoId>, publishedSha: X }] }` instead; every expectation is unchanged.
- `apps/api/src/fleet/flows/fleet-flow-advance-rulings.spec.ts` — doubles of `threads.lockForFlowTransition` (or `lockForFlow`) that answer `{ publishedSha: X }` answer `{ worktrees: [{ repoId: <the flow's repoId>, publishedSha: X }] }` instead; every expectation is unchanged.
- `apps/api/src/fleet/flows/fleet-flow-advance-set-calls.spec.ts` — doubles of `threads.lockForFlowTransition` (or `lockForFlow`) that answer `{ publishedSha: X }` answer `{ worktrees: [{ repoId: <the flow's repoId>, publishedSha: X }] }` instead; every expectation is unchanged.
- `apps/api/src/fleet/flows/fleet-flow-feature-start.spec.ts` — doubles of `threads.lockForFlowTransition` (or `lockForFlow`) that answer `{ publishedSha: X }` answer `{ worktrees: [{ repoId: <the flow's repoId>, publishedSha: X }] }` instead; every expectation is unchanged.
- `apps/api/src/fleet/flows/fleet-flow-merge-watch.spec.ts` — doubles of `threads.lockForFlowTransition` (or `lockForFlow`) that answer `{ publishedSha: X }` answer `{ worktrees: [{ repoId: <the flow's repoId>, publishedSha: X }] }` instead; every expectation is unchanged.
- `apps/api/src/fleet/flows/fleet-flow-publish.listener.spec.ts` — the thread double answers `worktrees: [{ repoId: <the flow's repoId>, publishedSha: NEW }]` instead of `publishedSha: NEW`, and the published events carry that `repoId`; expectations are unchanged.
- `apps/api/test/integration/thread-flow-entry.integration.spec.ts` — the published-spec seed moves to the worktree row; AC-4 (PROJECT thread with null repo fields) still expects `threads.notRepoThread.409` from the flow route, which keeps refusing PROJECT threads in this feature.
- `apps/api/test/integration/thread-flow-preapproval.integration.spec.ts` — the published-spec seed moves to the worktree row; the `lockForFlow` refusal for a PROJECT thread still answers `threads.notRepoThread`.

**US-006**
- `apps/api/src/fleet/jobs/placement-rules.ts` — `ThreadCapabilityMisfit` gains `thread_worktrees`; `PlacementThread` gains `worktreeCount` and `threadCapabilityMisfit` checks it.
- `apps/api/src/fleet/jobs/placement-rules.spec.ts` — `PlacementThread` fixtures gain `worktreeCount: 0`; existing misfit expectations are unchanged.
- `apps/api/src/fleet/jobs/placement.service.ts` — attaches `worktrees` and `targetRepoId` on a `threadWorktrees` runner.
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts` — `findThreadAssign` answers `targetRepoId` from the turn and the thread's worktree rows for the attach step.
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.find-thread-assign.spec.ts` — the client double answers `threadWorktree.findMany` (`[]` by default); existing assign expectations are unchanged.
- `apps/api/src/fleet/common/capabilities-core.ts` — parses `threadWorktrees` strictly as `true`.
- `apps/api/src/fleet/sync/sync.service.ts` — the worktree grant and the narrowed PROJECT refusal.
- `apps/api/src/fleet/sync/sync-token-fence.spec.ts` — the case expecting `repo_not_assigned` for a PROJECT thread job without a `repoId` (around line 104-133) is limited to SESSION; a PROJECT PUBLISH case now expects a minted token.
- `apps/api/test/integration/fleet/fleet-project-code-token-fence.integration.spec.ts` — the case at line 190 (a REPO-kind or PUBLISH request for the thread's own repository answering `repo_not_assigned`) expects a write-capable token when the thread has a worktree on that repository; the foreign-project, GitLab and no-installation cases are unchanged.
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts` — `findThreadTokenScope` also answers the thread id so the grant can read its worktrees.
- `apps/api/src/fleet/threads/thread-instructions.ts` — `buildProjectThreadInstructions` takes `worktrees` and lists them with the `koda_open_worktree` line.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `jobTargetFor` passes the PROJECT thread's worktrees to `buildProjectThreadInstructions`.

**US-007**
- `apps/api/src/fleet/threads/thread-input.ts` — PROJECT accepts and returns `mode`.
- `apps/api/src/fleet/threads/thread-input.spec.ts` — the normalised PROJECT shape (around line 31) gains `mode: 'read'`.
- `apps/api/src/fleet/threads/thread-modes-input.spec.ts` — "PROJECT and WORKSPACE omit read but reject elevated or invalid mode" splits: PROJECT returns `mode` for `read`, `ask` and `full` and rejects `bogus`, `false` and `''`; WORKSPACE keeps its expectations.
- `apps/api/src/fleet/threads/threads.service.ts` — `create` runs `assertModeAllowed` for PROJECT; `changeMode` and `assertModeServed` treat PROJECT like REPO.
- `apps/api/src/fleet/threads/thread-mode-change.spec.ts` — `it.each(['PROJECT', 'WORKSPACE'])('refuses non-read on %s ...')` keeps only WORKSPACE; a PROJECT case expects the change to succeed.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — PROJECT `create` stores the normalised `mode`.

**US-008**
- `apps/api/src/fleet/threads/threads.module.ts` — registers `RunnerThreadWorktreeController` and `RunnerThreadWorktreeService`.
- `openapi.json` — regenerated by `bun run generate` for the new runner route.
- `apps/cli/src/generated/` — regenerated by `bun run generate`; never hand-edited.

**US-009**
- `apps/runner/src/thread/thread-job-run.ts` — the PROJECT session opens on `threadDirFor`, prepares the assigned worktrees and adds the unavailable notice.
- `apps/runner/src/thread/thread-paths.ts` — adds `threadProjectWorktreeDir`.
- `apps/runner/src/thread/thread-worktree.ts` — `prepareThreadWorktree` takes an optional target directory; `writeThreadMeta` keeps `repoDir` and gains `worktrees`; `pruneArchivedThreads` withdraws every registered worktree.
- `apps/runner/src/capabilities/nax-probe.ts` — advertises `threadWorktrees: true`.
- `apps/runner/test/unit/thread-job-run-project.spec.ts` — US-006 AC-8 ("the session opens on the scratch directory") expects `threadDirFor(homeDir, threadId)`; AC-12 (scratch exists before open) is unchanged.
- `apps/runner/test/unit/thread-job-run-project-code.spec.ts` — where it pins the session's `worktree` to the scratch directory, it expects the thread directory.
- `apps/runner/test/unit/thread-job-run-workspace.spec.ts` — unchanged expectations for WORKSPACE (still the scratch directory); only shared harness types change.
- `apps/runner/test/unit/thread-prune.spec.ts` — fixtures whose thread meta file carries `worktrees` expect each worktree withdrawn; legacy fixtures are unchanged.
- `apps/runner/test/unit/thread-worktree.spec.ts` — `writeThreadMeta` expectations allow the added `worktrees` key.
- `apps/runner/src/capabilities/nax-probe.spec.ts` — the advertised capability object gains `threadWorktrees: true`.

**US-010**
- `apps/runner/src/thread/tools/index.ts` — `buildProjectThreadTools` adds `koda_open_worktree` and the `repo`-taking `write_doc` when its context carries the worktree set.
- `apps/runner/test/unit/thread-project-kit.spec.ts` — US-006 AC-7 ("returns only the two skill tools") keeps that expectation for a context without a worktree set; a new case pins the four tools with one.
- `apps/runner/src/thread/project-code/code-tools.ts` — reads a repository with a worktree from the worktree.
- `apps/runner/src/thread/tools/write-doc.ts` — accepts an optional `repo` argument and resolves it against the worktree set.

**US-011**
- `apps/runner/src/thread/thread-live-publish.ts` — `command` reads the payload's `repoId` and publishes that worktree.
- `apps/runner/src/thread/thread-job-run.ts` — the `THREAD_PUBLISH` handler no longer rejects PROJECT with `not_repo_thread`; PUBLISH and DISCARD jobs address `targetRepoId`; write lines of PROJECT worktrees carry `repoId`; `session_started` carries `staleRepoIds`.
- `apps/runner/src/thread/thread-action-run.ts` — `runThreadAction` resolves the worktree from `targetRepoId`.
- `apps/runner/test/unit/thread-job-run-project.spec.ts` — the expectation that `THREAD_PUBLISH` on a PROJECT run is rejected `not_repo_thread` becomes `no_worktree` for a payload naming no worktree of the session.
- `apps/runner/test/unit/thread-job-run-workspace.spec.ts` — the WORKSPACE `THREAD_PUBLISH` rejection stays `not_repo_thread`.

**US-012**
- `apps/web/lib/thread-types.ts` — adds `ThreadWorktreeDto` and `ThreadDto.worktrees`.
- `apps/web/lib/thread-controller.ts` — `publish(repoId, openPr?)`, `discard(repoId)`, `plan(repoId, body)`, `run(repoId, body)` send `repoId` in the body.
- `apps/web/lib/thread-handoff.ts` — `handoffActionState(thread, worktree, messages, action)` and `showStaleBanner(worktree)`.
- `apps/web/tests/lib/thread-handoff.spec.ts` — calls pass a worktree built from the old thread fixture fields; expected states are unchanged.
- `apps/web/pages/[project]/threads/[id].vue` — renders `ThreadWorktreeStrip` in place of the single action bar, stale banner and PR status.
- `apps/web/components/fleet/threads/ThreadActionBar.vue` — takes a `worktree` prop and emits with its `repoId`.
- `apps/web/components/fleet/threads/ThreadStaleBanner.vue` — takes a `worktree` prop.
- `apps/web/tests/pages/threads-detail-page.spec.ts` — fixtures gain `worktrees` (one row for a REPO thread built from its old fields, none for PROJECT) and the action assertions find the buttons inside the strip; posted bodies gain `repoId`.
- `apps/web/i18n/locales/en.json` — adds `fleet.threads.worktrees.*` strings.
- `apps/web/i18n/locales/zh.json` — adds the same `fleet.threads.worktrees.*` keys.

**US-013**
- `apps/web/pages/[project]/threads/[id].vue` — `showModeControl` is true for PROJECT as for REPO.
- `apps/web/components/fleet/threads/ProjectThreadForm.vue` — shows the mode choice for PROJECT.
- `apps/web/lib/thread-create.ts` — the PROJECT body carries `mode`.
- `apps/web/tests/lib/thread-create-agents.spec.ts` — "AC-11 support: a PROJECT body carries an acp backend and never a mode" expects `mode: 'ask'` in the PROJECT body.
- `apps/web/lib/fleet-flow-start.ts` — reads the REPO thread's worktree.
- `apps/web/lib/ticket-next-step.ts` — reads `specPublished` from the thread's worktree.
- `apps/web/pages/[project]/tickets/[ref].vue` — the "published" label reads the worktree.
- `apps/web/lib/thread-timeline.ts` — one `write` entry per worktree `lastWrite`.
- `apps/web/lib/thread-move.ts` — `leavesChangesOnOldRunner` is true for a PROJECT thread with a worktree in `ask` or `full`.
- `apps/web/tests/pages/thread-move-actions.spec.ts` — AC-7 (a PROJECT `read` thread with no worktree shows no unpublished-changes warning) is unchanged; fixtures elsewhere gain `worktrees`.
- `apps/web/lib/thread-types.ts` — drops `writtenPaths`, `publishedSha`, `specPublished`, `lastWrite`, `prUrl`, `prNumber`, `prError`, `prReviewJobId`, `prReviewError` from `ThreadDto` and `stale` from the session type.
- `apps/web/tests/lib/fleet-flow-start.spec.ts` — thread fixtures carry the published state on `worktrees[0]`; expected states are unchanged.
- `apps/web/tests/lib/ticket-next-step.spec.ts` — same move of `specPublished` into `worktrees[0]`.

**US-014**
- `apps/api/prisma/schema.prisma` — drops the eleven `ChatThread` columns.
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — the fields leave `ChatThreadRecord`; `stale` leaves `ThreadSession`.
- `apps/api/src/fleet/threads/dto/thread.dto.ts` — the fields leave `ThreadDto`.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `mapThread` stops reading the dropped columns.
- `openapi.json` — regenerated by `bun run generate`.
- `apps/cli/src/generated/` — regenerated by `bun run generate`; never hand-edited.

### Seams

- US-001 -> every runner and API story: the protocol types are the contract both sides compile against.
- US-002 -> US-003, US-004, US-005, US-006, US-008: `ThreadWorktreeRecord` and the repository reads; each consumer's integration test seeds a real `ThreadWorktree` row.
- US-003 -> US-011 (live publish payload): US-003 AC-9 pins the `THREAD_PUBLISH` payload `{ repoId }`; US-011 AC-3 drives `ThreadLivePublish.command` with exactly that shape.
- US-006 -> US-009 (assign): US-006 AC-2 pins the `worktrees` array shape; US-009 AC-2 feeds that shape into the PROJECT session.
- US-008 -> US-010 (open route): US-008 AC-1 pins the route's request and `{ ok, worktree, created }` response; US-010 AC-1 calls the route through the runner client with that shape.
- US-011 -> US-004 (write lines): US-011 AC-6 pins `repoId` on a PROJECT `published` line; US-004 AC-2 folds a line of that shape.
- US-002/US-003 -> US-012 (web): the web posts `repoId` in the four bodies US-003 accepts and reads `worktrees` from the DTO US-002 exposes.

## Acceptance Criteria

### US-001

1. [review] `packages/fleet-protocol/src/threads.ts` defines `ThreadWorktreeAssign` with string fields `repoId`, `owner`, `name`, `defaultBranch`, `cloneUrl`, `feature` and `baseRef`.
2. [review] `packages/fleet-protocol/src/threads.ts` gives `ThreadAssign` an optional `worktrees: ThreadWorktreeAssign[]` and an optional string `targetRepoId`.
3. [review] `packages/fleet-protocol/src/threads.ts` gives each of the `write_doc`, `published`, `publish_failed`, `discarded` and `discard_failed` members of `ThreadRunnerLine` an optional string `repoId`, and the `session_started` member an optional `staleRepoIds: string[]`.
4. [review] `packages/fleet-protocol/src/threads.ts` defines `ThreadPublishPayload` as `{ repoId?: string } | { repoId?: string; openPr: true; prBody: string }`.
5. [review] `packages/fleet-protocol/src/threads.ts` defines `ThreadOpenWorktreeRequest` (`repo`, `feature`, optional `baseRef`), `ThreadOpenWorktreeRefusal` as the literal union `thread_not_project`, `repo_unknown`, `repo_not_fetchable`, `feature_invalid`, `forbidden`, `worktree_exists`, `feature_taken`, and `ThreadOpenWorktreeResponse` as `{ ok: true; worktree: ThreadWorktreeAssign; created: boolean } | { ok: false; reason: ThreadOpenWorktreeRefusal }`.
6. [review] `packages/fleet-protocol/src/index.ts` gives `RunnerCapabilities` an optional `threadWorktrees: true` and re-exports the new types.

### US-002

1. [integration] Running the backfill of migration `20270120090000_thread_worktrees` over a REPO thread with `repoId` `r1`, `feature` `f`, `baseRef` `main`, `writtenPaths` `['a.md']`, `publishedSha` `s1`, `specPublished` true, `prNumber` 7 and `session` `{ "stale": true }` inserts one `ThreadWorktree` with id `tw` followed by the thread id, those values, and `stale` true.
2. [integration] The same backfill inserts no `ThreadWorktree` for a PROJECT thread.
3. [integration] The same backfill inserts no `ThreadWorktree` for a REPO thread whose `feature` is null.
4. [integration] `POST /api/projects/:slug/threads` creating a REPO thread on repository `acme/app` with feature `f`, followed by `GET /api/projects/:slug/threads/:id`, answers `worktrees` with one entry whose `repoId` is that repository, `repo` is `acme/app`, `feature` is `f`, `writtenPaths` is `[]`, `specPublished` is false and `stale` is false.
5. [integration] `POST /api/projects/:slug/threads` creating a PROJECT thread, followed by `GET` of it, answers `worktrees: []`.
6. [integration] Creating a REPO thread with feature `f` on repository `r1` while an ACTIVE PROJECT thread holds a `ThreadWorktree` on `r1` with feature `f` answers 409 `threads.featureTaken` with `{ feature: 'f' }` and creates no thread.
7. [integration] The same create answers 201 when that PROJECT thread is ARCHIVED.
8. [integration] Inserting a second `ThreadWorktree` with the same `threadId` and `repoId` fails with a unique-constraint violation.
9. [integration] Deleting a thread deletes its `ThreadWorktree` rows.
10. [integration] A `FleetThreadTurn` row can be written with `repoId` set to a repository id and read back with it.

### US-003

1. [unit] `resolveThreadWorktree([a])` returns `a`.
2. [unit] `resolveThreadWorktree([a, b], b.repoId)` returns `b`.
3. [unit] `resolveThreadWorktree([a, b])` throws a `ValidationAppException` with prefix `threads.worktreeRequired` and args `{ reason: 'repoId' }`.
4. [unit] `resolveThreadWorktree([])` throws a `ConflictAppException` with prefix `threads.noWorktree`.
5. [unit] `resolveThreadWorktree([a], 'other')` throws a `ConflictAppException` with prefix `threads.noWorktree` and args `{ repoId: 'other' }`.
6. [integration] `POST /api/projects/:slug/threads/:id/publish` with `{ repoId: r1 }` on a PROJECT thread in `read` mode with no active job, whose runner is online with `threadWrite` and `threadWorktrees`, and whose worktree on `r1` has `writtenPaths` `['.nax/features/f/spec.md']`, creates a THREAD job with `repoId` `r1` and `ref` equal to that worktree's `baseRef`, and a `FleetThreadTurn` with action `PUBLISH` and `repoId` `r1`.
7. [integration] `POST .../publish` with no `repoId` on a thread with worktrees on `r1` and `r2` answers 400 `threads.worktreeRequired` and creates no job.
8. [integration] `POST .../publish` with `{ repoId: r2 }` in `read` mode, where the `r2` worktree has `writtenPaths` `[]` and the `r1` worktree has one path, answers 409 `threads.nothingToPublish`.
9. [integration] `POST .../publish` with `{ repoId: r1 }` while the thread's SESSION is RUNNING creates a `THREAD_PUBLISH` command whose payload is `{ repoId: r1 }`.
10. [integration] `POST .../publish` with `{ repoId: r1, openPr: true }` on a `full`-mode thread while its SESSION is RUNNING creates a `THREAD_PUBLISH` payload with `repoId` `r1`, `openPr` true and a `prBody`, and sets `prRequestedById` to the caller on the `r1` worktree.
11. [integration] `POST .../discard` with `{ repoId: r2 }` on a thread with no active job creates a THREAD job with `repoId` `r2` and a `FleetThreadTurn` with action `DISCARD` and `repoId` `r2`.
12. [integration] `POST .../plan` with `{ repoId: r1 }` on a PROJECT thread whose `r1` worktree has feature `f`, `specPath` `.nax/features/f/spec.md` and `specPublished` true dispatches a PLAN job on `r1` with `ref` `feat/f` and `planFrom` `.nax/features/f/spec.md`.
13. [integration] `POST .../plan` with `{ repoId: r2 }` whose `r2` worktree has `specPublished` false answers 409 `threads.notPublished`.
14. [integration] `POST .../publish` on a PROJECT thread with no worktree answers 409 `threads.noWorktree`.

### US-004

1. [unit] `writeLinePatch` for a worktree state with `writtenPaths` `['a.md']` and a `write_doc` line for `b.md` returns `{ writtenPaths: ['a.md', 'b.md'] }` plus its `lastWrite`, with no `session` key.
2. [integration] Ingesting a `published` line with `repoId` `r1`, sha `s1` and `specPresent` true for a PROJECT thread with worktrees on `r1` and `r2` sets the `r1` worktree's `publishedSha` to `s1`, `specPublished` to true and `writtenPaths` to `[]`, and leaves the `r2` worktree unchanged.
3. [integration] Ingesting a `write_doc` line with no `repoId` for a REPO thread appends its path to that thread's only worktree's `writtenPaths`.
4. [integration] Ingesting a `write_doc` line with no `repoId` for a thread with two worktrees changes neither worktree and logs `thread ingest: write line has no worktree`.
5. [integration] Ingesting a `write_doc` line whose `repoId` names no worktree of the thread changes no worktree and logs `thread ingest: write line has no worktree`.
6. [integration] Ingesting `session_started` with `staleRepoIds` `[r2]` sets the `r2` worktree's `stale` to true and leaves the `r1` worktree's `stale` false.
7. [integration] Ingesting `session_started` with `stale: true` for a REPO thread sets its worktree's `stale` to true, and the thread's stored `session` has no `stale` key.
8. [integration] Ingesting a `discarded` line with `repoId` `r2` sets the `r2` worktree's `stale` to false and its `writtenPaths` to `[]`.
9. [integration] Ingesting a `published` line with `repoId` `r1` and `pr` `{ url, number: 7, created: true }` sets the `r1` worktree's `prUrl` to that url, `prNumber` to 7 and `prError` to null.
10. [integration] Ingesting a `published` line with `repoId` `r1` emits one `ThreadSpecPublishedEvent` whose `repoId` is `r1`.
11. [integration] `ThreadPrReviewListener` handling a `ThreadSpecPublishedEvent` with `repoId` `r1` and a created PR, on a thread whose `r1` worktree has `prRequestedById` `u1`, records the review job id on the `r1` worktree's `prReviewJobId` and leaves the `r2` worktree's unchanged.
12. [unit] The thread-line parser keeps a string `repoId` on a `published` line.
13. [unit] The thread-line parser drops a non-string `repoId` and keeps the rest of the line.
14. [unit] The thread-line parser keeps `staleRepoIds` on `session_started` when it is a list of strings and drops it otherwise.

### US-005

1. [integration] `POST /api/projects/:slug/threads/:id/flows` on a REPO thread whose worktree has `publishedSha` `s1` creates a flow with `specSha` `s1`.
2. [integration] The same route on a REPO thread whose worktree has `publishedSha` null answers 409 `threads.notPublished`.
3. [integration] A `ThreadSpecPublishedEvent` whose `repoId` is the flow's repository and whose `sha` is the thread worktree's new `publishedSha` (different from the flow's `specSha`) makes `respec` record the new `specSha` on the flow.
4. [integration] A `ThreadSpecPublishedEvent` whose `repoId` is another repository leaves the flow's `specSha` unchanged.
5. [unit] `FleetFlowAdvanceService` choosing the head for a flow with a non-null `threadId` uses the `publishedSha` of the thread's worktree on the flow's `repoId`, read through `lockParent`.
6. [integration] The flow route on a PROJECT thread still answers 409 `threads.notRepoThread`.

### US-006

1. [unit] `threadCapabilityMisfit` for a PROJECT SESSION in mode `ask` with `worktreeCount` 0 on a runner without `threadWorktrees` returns `'thread_worktrees'`.
2. [unit] `threadCapabilityMisfit` for a PROJECT SESSION in mode `read` with `worktreeCount` 1 on a runner without `threadWorktrees` returns `'thread_worktrees'`.
3. [unit] `threadCapabilityMisfit` for a PROJECT PUBLISH on a runner with `threadWrite` and without `threadWorktrees` returns `'thread_worktrees'`.
4. [unit] `threadCapabilityMisfit` for a PROJECT SESSION in mode `read` with `worktreeCount` 0 on a runner without `threadWorktrees` returns what it returned before this feature for the same capabilities.
5. [unit] Parsing capabilities `{ threadWorktrees: true }` yields `threadWorktrees: true`, and `{ threadWorktrees: 'yes' }` yields no `threadWorktrees` key.
6. [integration] Placing a PROJECT SESSION job of a thread with worktrees on `acme/app` (created first) and `acme/lib` on a runner advertising `threadWorktrees` produces an assign whose `thread.worktrees` lists `acme/app` then `acme/lib`, each with `repoId`, `owner`, `name`, `defaultBranch`, `cloneUrl`, `feature` and `baseRef`.
7. [integration] Placing a PUBLISH job whose turn has `repoId` `r1` on a runner advertising `threadWorktrees` produces an assign with `thread.targetRepoId` `r1`.
8. [integration] Placing the same PUBLISH job on a runner without `threadWorktrees` (a REPO thread) produces an assign with no `targetRepoId` key.
9. [integration] A runner sync token request naming `repoId` `r2` for a running PROJECT SESSION job whose thread has a worktree on `r2` answers a git token for `r2` that is not marked `readOnly`.
10. [integration] A token request naming a fetchable project repository on which the thread has no worktree answers a `readOnly` token, as before.
11. [integration] A default token request (no `repoId`) for a PROJECT thread's PUBLISH job answers a token for the job's repository.
12. [integration] A default token request (no `repoId`) for a PROJECT thread's SESSION job answers `repo_not_assigned`, as before.
13. [unit] `buildProjectThreadInstructions` with worktrees `[{ owner: 'acme', name: 'app', feature: 'f' }]` returns text containing `acme/app on feat/f at worktrees/acme/app` and `koda_open_worktree`.

### US-007

1. [unit] `validateCreateThread({ kind: 'PROJECT', mode: 'ask', ... })` returns a PROJECT shape with `mode: 'ask'`.
2. [unit] `validateCreateThread` for a PROJECT thread with no `mode` returns `mode: 'read'`.
3. [unit] `validateCreateThread` for a PROJECT thread with mode `bogus` throws `threads.input` with `{ reason: 'mode' }`.
4. [unit] `validateCreateWorkspaceThread` with mode `ask` still throws `threads.input` with `{ reason: 'mode' }`.
5. [integration] `POST /api/projects/:slug/threads` creating a PROJECT thread in mode `ask` as a Developer answers 201 with `mode` `ask`.
6. [integration] `POST /api/projects/:slug/threads` creating a PROJECT thread in mode `full` as a principal without `thread.mode.full` answers the same 403 a REPO create in mode `full` answers for that principal.
7. [integration] `PATCH /api/projects/:slug/threads/:id/mode` with `{ mode: 'ask' }` on a PROJECT thread whose runner advertises `threadModes` and `threadWorktrees` answers 200 and the thread's `mode` is `ask`.
8. [integration] The same `PATCH` on a PROJECT thread whose runner lacks `threadWorktrees` answers the 409 that `assertThreadServed` answers for a REPO thread whose runner cannot serve the mode, and the mode stays `read`.
9. [integration] `PATCH .../mode` with `{ mode: 'ask' }` on a WORKSPACE thread still answers 400 `threads.input`.

### US-008

1. [integration] `POST /api/fleet/runner/jobs/:jobId/thread-worktrees?leaseEpoch=<n>` from the runner holding a RUNNING PROJECT SESSION job, with `{ repo: 'acme/app', feature: 'f' }`, answers `{ ok: true, created: true, worktree }` whose `worktree` has that repository's `repoId`, `owner` `acme`, `name` `app`, `defaultBranch`, `cloneUrl`, `feature` `f` and `baseRef` equal to the default branch, and a `ThreadWorktree` row exists with `specPath` `.nax/features/f/spec.md`.
2. [integration] Repeating the same request answers `{ ok: true, created: false }` with the same `worktree`, and the thread still has one `ThreadWorktree`.
3. [integration] A request for `acme/app` with feature `g` on a thread that already has `acme/app` on feature `f` answers `{ ok: false, reason: 'worktree_exists' }`.
4. [integration] A request whose repository and feature are held by another ACTIVE thread's worktree answers `{ ok: false, reason: 'feature_taken' }`.
5. [integration] A request for a repository of another project answers `{ ok: false, reason: 'repo_unknown' }`.
6. [integration] A request for a GitHub repository of the project with no installation answers `{ ok: false, reason: 'repo_not_fetchable' }`.
7. [integration] A request with feature `Bad Feature` answers `{ ok: false, reason: 'feature_invalid' }`.
8. [integration] A request whose job was requested by a principal without `thread.create` in the project answers `{ ok: false, reason: 'forbidden' }`.
9. [integration] A request from a REPO thread's SESSION job answers `{ ok: false, reason: 'thread_not_project' }`.
10. [integration] A request with a stale `leaseEpoch` answers 409 and writes no row.
11. [integration] A request for a THREAD job that is ASSIGNED, not RUNNING, answers 409 and writes no row.
12. [integration] Two concurrent requests from two PROJECT threads' running jobs for `acme/app` feature `f` end with exactly one `created: true` and one `{ ok: false, reason: 'feature_taken' }`.
13. [integration] A request with `baseRef` `develop` stores and answers `baseRef` `develop`.
14. [integration] A request from an ARCHIVED PROJECT thread's job answers `{ ok: false, reason: 'thread_not_project' }`.
15. [integration] A request from a WORKSPACE thread's SESSION job answers `{ ok: false, reason: 'thread_not_project' }`.

### US-009

1. [unit] A PROJECT SESSION opens its session on `threadDirFor(homeDir, threadId)`.
2. [unit] A PROJECT SESSION whose assign carries `worktrees` `[{ owner: 'acme', name: 'app', feature: 'f', baseRef: 'main', ... }]` over a temporary origin repository leaves a registered git worktree at `threads/<id>/worktrees/acme/app` whose `HEAD` is the origin's `main` tip.
3. [unit] When the clone has a local branch `feat/f`, the prepared worktree's `HEAD` is that branch's tip.
4. [unit] Preparing the worktrees calls `acquireRepo` once per worktree with that worktree's `repoId` and `cloneUrl`.
5. [unit] When one worktree's fetch fails, the session still opens and `list_repos` reports `acme/broken: worktree unavailable:` followed by the reason.
6. [unit] After preparation, the thread's `thread.json` holds `worktrees` with one `{ repoId, repoDir, dir }` entry per prepared worktree.
7. [unit] `pruneArchivedThreads` for an archived thread whose `thread.json` lists two worktrees removes both from their clones' `git worktree list` and deletes the thread directory.
8. [unit] `pruneArchivedThreads` for an archived REPO thread whose `thread.json` holds only `repoDir` withdraws its `wt` worktree as before.
9. [unit] The runner's advertised capabilities include `threadWorktrees: true`.

### US-010

1. [unit] `koda_open_worktree` with `{ repo: 'acme/app', feature: 'f' }` calls the runner client's open-worktree request with that body at the job's lease and, on `{ ok: true, created: true }`, leaves a git worktree at `threads/<id>/worktrees/acme/app` and answers `Opened acme/app on feat/f at worktrees/acme/app.`
2. [unit] When the route answers `{ ok: false, reason: 'feature_taken' }`, `koda_open_worktree` answers an error result containing `feature_taken` and creates no directory.
3. [unit] When preparing the worktree fails, `koda_open_worktree` answers an error result containing the failure reason and calls the route only once.
4. [unit] After a successful open, the thread's `thread.json` lists the new worktree.
5. [unit] When the route answers `created: false` for a worktree already prepared in this session, `koda_open_worktree` answers `Opened ...` without adding a second git worktree.
6. [unit] After `acme/app` is opened, `list_files` with `repo` `acme/app` lists a file that exists only in the worktree, not in the pinned mirror.
7. [unit] `read_file` for `acme/app` answers the worktree's edited content of a file whose mirror content differs.
8. [unit] `search_repo` for `acme/app` finds text present only in the worktree.
9. [unit] `list_files` for a repository without a worktree reads the pinned mirror as before.
10. [unit] `write_doc` with `{ repo: 'acme/app', path: '.nax/features/f/spec.md', content }` writes that file in the `acme/app` worktree and reports the write with `repoId` of `acme/app`.
11. [unit] `write_doc` with a `repo` that has no worktree answers an error result containing `no worktree for acme/other`.
12. [unit] `write_doc` with a path `isAllowedThreadDocPath` refuses for the worktree's feature answers the same refusal as before this feature.
13. [unit] `buildProjectThreadTools` given a context with a worktree set returns tool names including `koda_open_worktree` and `write_doc`; given none it returns `['load_skill', 'read_skill_file']`.

### US-011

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

### US-012

1. [unit] `ThreadWorktreeStrip` with two worktrees renders two `ThreadWorktreeRow`s showing `acme/app` with `feat/f` and `acme/lib` with `feat/g`.
2. [unit] `ThreadWorktreeRow` shows the worktree's written-file count.
3. [unit] Clicking Publish in the `acme/lib` row posts `POST .../publish` with body `{ repoId: <acme/lib id> }`.
4. [unit] Clicking Discard in the stale `acme/lib` row posts `POST .../discard` with body `{ repoId: <acme/lib id> }`.
5. [unit] Submitting Plan in the `acme/app` row posts `POST .../plan` with the handoff body plus `repoId` of `acme/app`.
6. [unit] Submitting Run in the `acme/app` row posts `POST .../run` with the handoff body plus `repoId` of `acme/app`.
7. [unit] The stale banner renders in the row whose worktree has `stale` true and not in the other row.
8. [unit] Each row's PR status shows that worktree's `prUrl` and `prNumber`.
9. [unit] `handoffActionState(thread, worktree, messages, 'publish')` for a `read`-mode thread whose worktree has `writtenPaths` `[]` reports the `nothingToPublish` block.
10. [unit] The thread page renders no worktree row for a PROJECT thread with `worktrees: []`.
11. [unit] The thread page renders one worktree row for a REPO thread with one worktree.
12. [unit] Every `fleet.threads.worktrees.*` key in `en.json` also exists in `zh.json`.

### US-013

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

### US-014

1. [review] `apps/api/prisma/schema.prisma` model `ChatThread` has none of `writtenPaths`, `publishedSha`, `specPublished`, `lastWrite`, `prUrl`, `prNumber`, `prError`, `prRequestedById`, `prRequestedByType`, `prReviewJobId`, `prReviewError`.
2. [review] `apps/api/prisma/migrations/20270121090000_drop_thread_worktree_columns/migration.sql` drops those eleven `ChatThread` columns.
3. [review] `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` `ChatThreadRecord` has none of those fields and `ThreadSession` has no `stale`.
4. [review] `openapi.json` schema `ThreadDto` has none of those eleven properties.
