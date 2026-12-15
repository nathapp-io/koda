# SPEC: Queue and repo-listing hardening

Closes: #654, #655, #656, #657

## Summary

Four review findings on `main` after v0.5.12, bundled at the owner's request (2026-12-15) into one run:

- **#654**: a queued thread on a runner whose slots all hold running turns makes that runner poll the API about once a second. The runner now reports its idle thread sessions and wakes its poll when a session becomes idle. The API asks for an idle release only when the runner reports one. A sync that carries a release returns without waiting. A sync blocked by an unexpired claim waits until the claim expires, and any other waits the normal long poll.
- **#655**: the queued-thread notice can free a slot only for holders of the any-row `thread.stop` grant, says nothing about sessions outside the viewer's scope, and offers nothing on workspace threads. The holder's creator may now use the confirmed stop. The notice counts hidden holders, and workspace threads get the same confirmed stop. This deliberately relaxes the managers-only rule #652 put on confirmed stops; the creator could already stop the same turn without confirmation.
- **#656**: the available-repos listing shares no in-flight request, lets `refresh=true` bypass the cache without limit, fails whole when one installation fails, and builds `https://github.com/apps//installations/new` without an App slug. Each is fixed.
- **#657**: the workspace thread form offers no retry after its runner list fails to load. It now does.

## Motivation

These come from a code review of `v0.5.10..main` (2026-12-15). #654 is the one to fix before the next production deploy: a single queued thread turns a busy runner's 25-second long poll into a one-second loop, and each loop takes the runner lock and pages the thread queue. The other three are correctness and UX gaps in features merged since v0.5.10 (#652, #618, #641).

## Design

### Owner decisions (2026-12-15)

- One spec for all four issues.
- #654 is fixed with an idle-session count the runner reports, not with an API-side guess about which sessions are idle.

### Integration

Read-only symbols (verified at `82b7e859a`):

- `ThreadJobRun` (`apps/runner/src/thread/thread-job-run.ts`): `idleSince: number | null`, `isClosing`, and the private `armIdle()`. It has three callers: the end of `runTurn` (line 1389), a session that starts with nothing to run (line 1214), and `ThreadLivePublish.execute`'s `finally` (`thread-live-publish.ts:84`, wired at `thread-job-run.ts:603`). `armIdle` returns early without arming when the run no longer accepts input or is closing.
- `Supervisor.releaseIdleThread(capacity)` (`apps/runner/src/supervisor/supervisor.ts:154`) releases the run with the oldest `idleSince`, and does nothing while any thread run is closing. The API may therefore spend a claim on a runner that is mid-close; the claim expires and the next sync claims again. This is accepted.
- `SyncLoop` (`apps/runner/src/sync/sync-loop.ts`) aborts an idle long poll on `wake()`, which runs on every journal write (line 98). A thread turn's output goes to its event file and the log shipper (`thread-event-writer.ts`), not the journal, and `armIdle` writes nothing to the journal. So, today, a session that becomes idle does **not** wake the poll. US-003 and US-004 add that wake.
- `daemon.ts` builds the sync loop (lines 449-478) and cleans up its loop-bound listeners (`stopNeedListener`, `stopProviderKeyNeedListener`) in three places: the startup-failure closer pushed to `opened` (lines 483-488), `stop()` (lines 522-528) and `crash()` (lines 554-560).
- `ChatThreadRepository.command(scope, threadId, userId, type, payload, canOperate, expectedJobId)` (`apps/api/src/fleet/threads/prisma-chat-thread.repository.ts:570`) refuses a caller who is neither the creator nor `canOperate` with `ForbiddenAppException` `permissions`, before and after the thread lock. Under the lock it checks `expectedJobId` and the streaming turn, and answers `ConflictAppException` `threads.noSession` when the session is gone.
- `RequiresGuard` (`apps/api/src/permissions/requires.guard.ts`) lets a caller holding only the own-row grant (`thread.stop.own`) through a `@Requires('thread.stop')` route; the service checks the row.
- `RepoCheckException.reason: RepoCheckReason` (`apps/api/src/fleet/git-broker/repo-check.exception.ts`).
- Web: `usePermissions` exposes `has(key)` (any-row) and `hasOwn(key)` (own-row or any-row). `useAuth()` exposes the signed-in user (`user.value?.id`). `common.retry` exists in both locales. The workspace thread page already reads `homePermissions` (`useProjectPermissionsFor` on the thread's home project) and gates its own Stop button on `hasOwn('thread.stop')` (line 221). The page specs' `mount-sfc` helper passes the spec's globals into every `~/` module it loads, and already supplies `useI18n`, `useAppToast`, `useConfirm` and `useAuth`.

Changed symbols. A baseline only locates the code. It is never the interface to implement.

**Sync, API side (US-001, US-002)**

- `SyncRequest` (`packages/fleet-protocol/src/index.ts:272`).
  Target: adds `idleThreadSessions?: number`, the count of the runner's thread sessions that are idle and not closing. Older runners omit it. This type-only edit is the one change outside `apps/api` that US-001 makes; the package has no per-package config.
- `parseSyncRequest` (`apps/api/src/fleet/sync/sync-request.parser.ts`).
  Target: accepts an absent `idleThreadSessions`, or an integer from 0 to 64. Any other value fails with the parser's existing validation failure, naming `idleThreadSessions`. The value is carried on `ParsedSync`.
- `SyncService.reserveIdleRelease` (`apps/api/src/fleet/sync/sync.service.ts:60`).
  Baseline: `Promise<number | undefined>`, a process-local `Set` of job ids, each removed by an unref'd 5 s timer.
  Target: `Promise<{ capacity: number } | { retryInMs: number } | undefined>`, backed by a process-local `Map<jobId, expiresAtMs>` with the same window (`IDLE_RELEASE_WINDOW_MS = 5_000`, exported).
  - An entry is unexpired while `expiresAtMs > now`. An unexpired entry answers `{ retryInMs: expiresAtMs - now }` without reading the job.
  - Otherwise the job is read. It answers `undefined` when the job is not `QUEUED` or is pinned to another runner. Else it claims synchronously after the read (re-checking for an unexpired entry first, so concurrent polls cannot both claim) and answers `{ capacity }`.
  - Each claim starts an unref'd timer for the window. The timer deletes the entry only if it still holds the `expiresAtMs` that claim set, so a stale timer never deletes a newer claim.
- `SyncService.sync` (same file).
  Baseline: placement fill, then the idle wait (capped at 1000 ms whenever placement reported pressure), then the reservation.
  Target: the reservation runs before the idle wait, for every sync (idle or not), when placement reported pressure **and** `idleThreadSessions` is absent or greater than 0. The idle wait is then chosen by an ordered pipeline:
  1. No pressure, or `idleThreadSessions === 0`: no reservation; the idle wait is `syncWaitMs`.
  2. The reservation returned `{ capacity }`: the response carries `threadCapacityPressure: capacity`, and the idle wait is skipped (no `notifier.wait` call).
  3. The reservation returned `{ retryInMs }`: the idle wait is `min(syncWaitMs, retryInMs)`.
  4. The reservation returned `undefined` or threw (logged with `logger.warn` as today): the idle wait is `syncWaitMs`.
  A non-idle sync (acks, commands, tokens or keys to return) never waits, as today, and still carries `threadCapacityPressure` when it claimed.

**Sync, runner side (US-003, US-004)**

- `ThreadRunDeps` (`apps/runner/src/thread/thread-job-run.ts:184`) gains optional `onIdle?: () => void`. `ThreadJobRun` calls it at the end of `armIdle()`, after `idleSince` is set, only when `armIdle` actually arms (never on its early return). So a listener that reads `idleThreadSessions()` already counts the run.
- `Supervisor` (`apps/runner/src/supervisor/supervisor.ts`):
  - `idleThreadSessions(): number`: the number of `ThreadJobRun`s with `idleSince !== null` and `isClosing === false`.
  - `onThreadIdle(listener: () => void): () => void`: registers a listener and returns its unsubscribe. `threadDeps` passes an `onIdle` that calls each listener from a copy of the listener set, each inside a `try`/`catch` that logs with `log.warn` and continues, so one failing listener never reaches `runTurn` or skips the others.
- `buildSyncRequest` (`apps/runner/src/sync/batch.ts:66`) and `SyncLoopDeps` (`apps/runner/src/sync/sync-loop.ts`).
  Target: `BuildInput` gains `idleThreadSessions?: number`, written to the request clamped to 0..64 when present, and the key is omitted when absent. `SyncLoopDeps` gains optional `idleThreadSessions?: () => number`, read once per `syncOnce`.
- New `apps/runner/src/daemon/thread-sync-hooks.ts`:
  - `threadSyncDeps(supervisor: Pick<Supervisor, 'idleThreadSessions' | 'releaseIdleThread'>): { idleThreadSessions: () => number; onThreadCapacityPressure: (capacity: number) => void }`.
  - `wireThreadIdleWake(supervisor: Pick<Supervisor, 'onThreadIdle'>, loop: Pick<SyncLoop, 'wake'>): () => void`: subscribes `loop.wake` to `onThreadIdle` and returns the unsubscribe.
- `daemon.ts`: spreads `threadSyncDeps(supervisor)` into the `SyncLoop` dependencies in place of the inline `onThreadCapacityPressure`, calls `wireThreadIdleWake(supervisor, loop)` beside `stopNeedListener`, and calls its unsubscribe next to `stopNeedListener()` in all three cleanup sites (the `opened` closer, `stop()` and `crash()`).

**Queued notice, API side (US-005, US-006)**

- `ThreadsService.stop` (`apps/api/src/fleet/threads/threads.service.ts:201`).
  Baseline: with `expectedJobId`, throws `ForbiddenAppException` `permissions` when `!canOperate`.
  Target: with `expectedJobId`, calls `threads.command(scope, threadId, userId, THREAD_STOP_TURN, { expectedTurnId }, canOperate, expectedJobId)` whatever `canOperate` is. `command` admits the creator, refuses anyone else without `canOperate`, and keeps the job and turn checks.
- `WorkspaceThreadsService.stop(principal, threadId)` (`apps/api/src/fleet/threads/workspace-threads.service.ts:185`).
  Target: `stop(principal, threadId, expectedJobId?: string, expectedTurnId?: string)`. With `expectedJobId`, after the existing `requireOwnedThread` and `assertThreadKey(principal, 'thread.stop', thread)` checks, it calls `threads.command({ kind: 'workspace', userId: principal.id }, threadId, principal.id, THREAD_STOP_TURN, { expectedTurnId }, false, expectedJobId)` and skips the unstarted-turn cancel. Without it, the method makes exactly the calls it makes today.
- `WorkspaceThreadsController.stop(id, principal)` (`workspace-threads.controller.ts:211-228`).
  Target: `stop(id, principal, expectedJobId?, expectedTurnId?)`, the two `@Query` parameters appended after `principal`, validated as the project route does (`threads.controller.ts:213-219`: both or neither, non-empty, at most 200 characters, `ValidationAppException` `threads.input`). The approval route input carries them only when present, spread conditionally, so a plain stop's input stays `{ id }`.
- The workspace `thread.stop` route command (`workspace-thread-route.commands.ts:54-59`).
  Target: `parse` accepts `['id', 'expectedJobId', 'expectedTurnId']` when the input has `expectedJobId`, otherwise `['id']`, as the project command does (`thread-route.commands.ts:161-164`). `run` passes both values to `WorkspaceThreadsService.stop`.
- `ChatThreadRepository.slotHolders` (interface `domain/chat-thread.domain.ts:335`; Prisma implementation `prisma-chat-thread.repository.ts:307`).
  Target: each row also carries `createdById: string`, selected from the thread.
- New `ChatThreadRepository.slotSessionCounts(runnerIds: string[]): Promise<Map<string, number>>` (interface and Prisma implementation): for each runner, the number of `SESSION` turns whose job is `RUNNING` on it, across all scopes. Runners with none are absent from the map. (Prisma cannot group by a relation field, so a `fleetJob.groupBy` on `runnerId` filtered to jobs with a `SESSION` thread turn is one way.)
- `withSlotHolders` (`apps/api/src/fleet/threads/queued-holders.ts`).
  Baseline: holders are built with an explicit pick `({ id, title, jobId, turnId })`.
  Target: the pick also copies `createdById`, and each reason with a `runnerId` gets `hiddenHolders: number = max(0, count - holders.length)`, where `count` is that runner's entry from `slotSessionCounts` (0 when absent).
- Types: the holder entry of `QueuedVerdict.reasons` (`apps/api/src/fleet/jobs/placement.service.ts:50`) gains `createdById: string` and the reason gains `hiddenHolders?: number`. DTOs (`apps/api/src/fleet/threads/dto/thread.dto.ts`): `ThreadSlotHolderDto.createdById: string`; `QueuedTurnReasonDto.hiddenHolders?: number`.

**Queued notice, web (US-007, US-008)**

- Web types (`apps/web/lib/thread-types.ts`): `ThreadSlotHolder.createdById: string`; the queued reason's `hiddenHolders?: number`.
- `ThreadQueuedNotice.vue` (`apps/web/components/fleet/threads/`).
  Baseline props: `{ thread, project?, canStopAny?, busy? }`; the button shows only with `project && canStopAny && holder.turnId`.
  Target props: `{ thread, project?, canStop: (holder: ThreadSlotHolder) => boolean, busy? }`. `project` keeps choosing link targets. The button shows when `holder.turnId && canStop(holder)`. A reason with `hiddenHolders > 0` shows `t('fleet.threads.queued.hiddenHolders', { count })`.
- New composable `apps/web/composables/useStartNow.ts`: the confirm, recheck and stop flow now inline in `pages/[project]/threads/[id].vue` (`startNow`, lines 143-169). Signature: `useStartNow(controller: Pick<ThreadController, 'thread' | 'reloadThread' | 'stopHolder'>, canStop: (holder: ThreadSlotHolder) => boolean): { startNow(holder: ThreadSlotHolder): Promise<void>; freeingSlot: Ref<boolean> }`. It uses `useConfirm`, `useI18n` and `useAppToast`. Pages import it explicitly (`import { useStartNow } from '~/composables/useStartNow'`), so `tests/helpers/mount-sfc.ts` needs no change.
- `thread-controller.ts` `stopHolder(id, jobId, turnId)` (`apps/web/lib/thread-controller.ts:500`).
  Baseline: returns `{ ok: false }` without a project slug.
  Target: without `deps.slug` but with `deps.threadPath` (a workspace thread), it reads and stops `apiPath\`/threads/${id}\`` with the same active-job check and query string.
- Gates the pages pass as `canStop`, and both pages bind the notice's `startNow` event to `useStartNow`'s `startNow`:
  - Project thread page: `permissions.has('thread.stop') || (permissions.hasOwn('thread.stop') && holder.createdById === auth.user.value?.id)`.
  - Workspace thread page (`pages/threads/[id].vue`, notice at line 189): `homePermissions.permissions.value.hasOwn('thread.stop')`. Holders are always the viewer's own workspace threads; one whose home project withholds `thread.stop` is refused by the API, and the refusal is shown as a toast.
- Locale key `fleet.threads.queued.hiddenHolders` with a `{count}` parameter, in en and zh.

**Repo listing (US-009, US-010, US-011)**

- `AvailableInstallation` (`apps/api/src/fleet/git-broker/github-available-repos.ts`) gains `error: RepoCheckReason | null`.
- `GitHubAppClient.listAvailableRepos` (`apps/api/src/fleet/git-broker/github-app-client.ts:209`).
  Target: a failure inside one installation no longer rejects the listing. That installation is returned with `repos: []` (repos already read from earlier pages are discarded) and `error` set as follows:
  - Listing-token mint (`mintListingToken`): 404 → `app_not_installed`; 403 or 422 → `app_permissions_insufficient`; any other failure → `provider_error`.
  - A non-200 repository page, a page whose envelope has no `repositories` array, a malformed repository entry, or a transport exception from `http.request` → `provider_error`.
  - Successful installations carry `error: null`.
  - The installations call failing, or a malformed installation entry or installations body, still rejects the listing as today.
- `FleetAvailableReposService.listing` (`apps/api/src/fleet/repos/fleet-available-repos.service.ts`).
  Target:
  - Concurrent calls share one in-flight `listAvailableRepos()` promise, for `refresh` true or false. The promise is cleared when it settles.
  - `refresh: true` returns the cached entry without calling the client when `now - cached.fetchedAt < AVAILABLE_REPOS_MIN_REFRESH_MS` (exported, `10_000`; strict `<`).
  - A rejected listing stores nothing and rejects every caller that shared it.
- `toDto` and the DTOs (`apps/api/src/fleet/repos/dto/available-repos.dto.ts`).
  Target: `AvailableInstallationDto.error: string | null`, mapped from the installation's `error` (`null` when it is null or missing). `AvailableReposDto.installUrl: string | null` is `null` when `githubAppSlug` is undefined or empty.
- Web types (`apps/web/lib/fleet-types.ts`): `FleetAvailableInstallation.error: string | null`; `FleetAvailableRepos.installUrl: string | null`.
- `RepoPicker.vue`: for each account whose `error` is a non-empty string, a note `t('fleet.repos.picker.installationUnavailable', { account })`, rendered outside the per-account repo groups (an account with no repos has no group). The install link renders only when `installUrl` is not null. Locale key in en and zh.
- `WorkspaceThreadForm.vue`: the runner-load watcher's body becomes `loadRunners(slug)`, which keeps the watcher's stale-response guard: a result applies only while `slug` is still the selected host. The watcher and a new Retry button (`common.retry`) beside the runner error both call it.

### Failure Handling

| Case | Behaviour |
|---|---|
| `idleThreadSessions` is not an integer in 0..64 | The sync request is rejected as invalid, like any malformed field. |
| Reservation lookup throws | Logged with `logger.warn` as today; no pressure is sent; the wait is `syncWaitMs`. |
| An idle listener throws | Logged with `log.warn`; the remaining listeners still run. |
| Confirmed stop by someone who is neither the creator nor holds the any-row `thread.stop` | 403 `permissions`, from `command`. |
| Confirmed stop whose session has ended | 409 `threads.noSession`, from `command`, unchanged. |
| One installation fails to list | 200; that installation has `repos: []` and `error` set; the others are listed. |
| The installations call fails | 422 `fleet.repoCheck` with the reason, as today; the cache is unchanged. |
| A shared in-flight listing rejects | Every caller sharing it gets the rejection; the next call starts a new listing. |
| Runner reload after Retry fails | The error shows again; Retry stays available. |

## Out of Scope

- Persisting the idle-release reservation (a lease column or a `THREAD_RELEASE_IDLE` command). The API runs as a single instance; the reservation stays process-local.
- Changing the placement scan's stop condition in `fillRunnerThreads` (`pressure !== undefined || (count > 0 && slots <= 0)`).
- Making `Supervisor.releaseIdleThread` release while another thread run is closing.
- Rewriting the shipped `vcs_connection_repo_binding` migration. It ran in v0.5.11, and editing an applied migration breaks its checksum.
- Advertising native catalog-override models only for providers with a credential. Listing them whatever the credential state is intended (thread-native-catalog spec, matching nax chat).
- Moving the approval ticket snapshot capture out of the opening transaction. Failing closed is intended (approval-previews spec).
- Raising or removing the `16 * runnerIds.length` row limit in `slotHolders`.
- Showing hidden holders' titles, ids, projects or creators. Only their count is shown.
- Reading each workspace holder's own home-project permissions in the web gate. The workspace page gates on the viewed thread's home project, and the API refuses the rest.
- Retrying a failed installation separately from the whole listing, or caching per installation.
- Showing an install link when no GitHub App slug is configured.
- Any change to thread ownership rules other than the confirmed stop.
- Editing anything under `.nax/`.

## Stories

### US-001: The idle-release claim reports its remaining time

No dependencies. Workdir: `apps/api`.

Adds `idleThreadSessions` to `SyncRequest` and `parseSyncRequest`. Rewrites `reserveIdleRelease` on a `Map` with remaining-time answers and timer ownership. Tests: parser cases in `sync-request.parser.spec.ts`; claim cases in the new `sync-idle-release.spec.ts`.

### US-002: The sync waits only as long as a release can be delivered

Depends on US-001. Workdir: `apps/api`.

Reorders `SyncService.sync` to reserve before the wait, and applies the four-step wait pipeline in Design. Tests: the new `sync-wait-pipeline.spec.ts`.

### US-003: The runner tracks idle thread sessions and reports them

Depends on US-001. Workdir: `apps/runner`.

`ThreadJobRun` calls `onIdle` when it arms idle. `Supervisor` counts idle sessions and fans idle events out to isolated listeners. `buildSyncRequest` and `SyncLoop` carry the count. Tests: `test/unit/thread-job-run-turns.spec.ts`, `test/unit/supervisor-thread-jobs.spec.ts`, `src/sync/batch.spec.ts`, `src/sync/sync-loop.spec.ts`.

### US-004: The daemon wakes its poll when a session goes idle

Depends on US-003. Workdir: `apps/runner`.

Adds `thread-sync-hooks.ts` and wires it into `daemon.ts`, with the unsubscribe in all three cleanup sites. Tests: the new `src/daemon/thread-sync-hooks.spec.ts` and `test/unit/daemon-thread-wiring.spec.ts`.

### US-005: Creators and workspace threads can use the confirmed stop

No dependencies. Workdir: `apps/api`.

The confirmed project stop admits the holder's creator. The workspace stop route, route command and service accept the confirmed stop. Tests: `thread-stop.spec.ts`, `workspace-threads.service.spec.ts`, `workspace-threads.controller.spec.ts`, `workspace-thread-route.commands.spec.ts`; the route cases go in `test/e2e/api-endpoint/endpoint.e2e.spec.ts` (per `.nax/rules/api-testing.md`). `openapi.json` is regenerated with `bun run generate`.

### US-006: Slot holders carry their creator, and hidden holders are counted

No dependencies. Workdir: `apps/api`.

`slotHolders` returns `createdById`, the new `slotSessionCounts` counts every scope, and `withSlotHolders` adds `createdById` and `hiddenHolders`. Tests: `prisma-chat-thread.repository.spec.ts`, the new `queued-holders.spec.ts`, and `threads.service.spec.ts` for `get`. `openapi.json` is regenerated.

### US-007: The queued notice, Start now flow and workspace stop call

Depends on US-005, US-006. Workdir: `apps/web`.

`ThreadQueuedNotice` takes `canStop` and shows the hidden count. `useStartNow` holds the confirm-and-stop flow. `stopHolder` supports workspace threads. Locale key added. Tests: `tests/components/thread-queued-notice.spec.ts`, the new `tests/composables/useStartNow.spec.ts`, `tests/lib/thread-controller.spec.ts`.

### US-008: Both thread pages offer Start now to the right viewers

Depends on US-007. Workdir: `apps/web`.

The project and workspace thread pages pass their `canStop` gates and bind Start now to `useStartNow`. Tests: `tests/pages/threads-detail-page.spec.ts`, `tests/pages/workspace-thread-detail-page.spec.ts`.

### US-009: One failing installation no longer fails the repo listing

No dependencies. Workdir: `apps/api`.

`listAvailableRepos` returns per-installation `error`. Tests: `github-app-client.available-repos.spec.ts`.

### US-010: The listing is shared, refreshes are limited, and the install URL is honest

Depends on US-009. Workdir: `apps/api`.

The service shares one in-flight listing, limits forced refreshes and maps `error`; `installUrl` is `null` without an App slug. Tests: `fleet-available-repos.service.spec.ts`. `openapi.json` is regenerated.

### US-011: The repo picker shows failed installations, and the workspace form can retry

Depends on US-010. Workdir: `apps/web`.

`RepoPicker.vue` notes failed installations and hides the install link without a URL. `WorkspaceThreadForm.vue` gets Retry. Locale key added. Tests: `tests/components/add-repo-dialog-picker.spec.ts`, `tests/pages/workspace-threads-new-page.spec.ts`.

### Context Files

**US-001**
- `apps/api/src/fleet/sync/sync.service.ts` — `reserveIdleRelease`
- `apps/api/src/fleet/sync/sync-request.parser.ts` — sync envelope parser
- `packages/fleet-protocol/src/index.ts` — `SyncRequest`
- `apps/api/src/fleet/sync/sync-reprobe.spec.ts` — existing harness for pressure delivery

**US-002**
- `apps/api/src/fleet/sync/sync.service.ts` — `sync`, the wait and the reservation
- `apps/api/src/fleet/sync/sync-reprobe.spec.ts` — existing harness for pressure delivery
- `apps/api/src/fleet/jobs/placement.service.ts` — `fillRunnerThreads` pressure contract

**US-003**
- `apps/runner/src/thread/thread-job-run.ts` — `armIdle`, `idleSince`, `isClosing`, `ThreadRunDeps`
- `apps/runner/src/supervisor/supervisor.ts` — `releaseIdleThread`, `threadDeps`
- `apps/runner/src/sync/batch.ts` — `buildSyncRequest`
- `apps/runner/src/sync/sync-loop.ts` — `SyncLoopDeps`, `syncOnce`
- `apps/runner/test/unit/supervisor-thread-jobs.spec.ts` — supervisor thread fixtures

**US-004**
- `apps/runner/src/daemon/daemon.ts` — sync loop wiring and cleanup sites
- `apps/runner/src/sync/sync-loop.ts` — `wake`
- `apps/runner/test/unit/daemon-thread-wiring.spec.ts` — daemon harness capturing sync bodies

**US-005**
- `apps/api/src/fleet/threads/threads.service.ts` — project `stop`
- `apps/api/src/fleet/threads/workspace-threads.service.ts` — workspace `stop`
- `apps/api/src/fleet/threads/workspace-threads.controller.ts` — workspace stop route
- `apps/api/src/fleet/threads/workspace-thread-route.commands.ts` — workspace route command
- `apps/api/src/fleet/threads/threads.controller.ts` — project stop validation to mirror

**US-006**
- `apps/api/src/fleet/threads/queued-holders.ts` — `withSlotHolders`
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `slotHolders`
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — repository interface
- `apps/api/src/fleet/threads/dto/thread.dto.ts` — holder and reason DTOs
- `apps/api/src/fleet/jobs/placement.service.ts` — `QueuedVerdict`

**US-007**
- `apps/web/components/fleet/threads/ThreadQueuedNotice.vue` — the notice
- `apps/web/pages/[project]/threads/[id].vue` — current `startNow` flow
- `apps/web/lib/thread-controller.ts` — `stopHolder`
- `apps/web/lib/thread-types.ts` — holder and reason types

**US-008**
- `apps/web/pages/[project]/threads/[id].vue` — project thread page
- `apps/web/pages/threads/[id].vue` — workspace thread page
- `apps/web/composables/useStartNow.ts` — created by US-007, used here
- `apps/web/tests/helpers/mount-sfc.ts` — how page specs resolve imports and globals

**US-009**
- `apps/api/src/fleet/git-broker/github-app-client.ts` — `listAvailableRepos`, `mintListingToken`
- `apps/api/src/fleet/git-broker/github-available-repos.ts` — listing types
- `apps/api/src/fleet/git-broker/repo-check.exception.ts` — reasons

**US-010**
- `apps/api/src/fleet/repos/fleet-available-repos.service.ts` — cache and DTO mapping
- `apps/api/src/fleet/repos/dto/available-repos.dto.ts` — DTOs
- `apps/api/src/fleet/git-broker/github-available-repos.ts` — listing types

**US-011**
- `apps/web/components/fleet/RepoPicker.vue` — the picker
- `apps/web/lib/fleet-types.ts` — `FleetAvailableRepos`
- `apps/web/components/fleet/threads/WorkspaceThreadForm.vue` — runner load and error
- `apps/web/tests/pages/workspace-threads-new-page.spec.ts` — existing form tests

### Creates

**US-001**
- `apps/api/src/fleet/sync/sync-idle-release.spec.ts`

**US-002**
- `apps/api/src/fleet/sync/sync-wait-pipeline.spec.ts`

**US-004**
- `apps/runner/src/daemon/thread-sync-hooks.ts`
- `apps/runner/src/daemon/thread-sync-hooks.spec.ts`

**US-006**
- `apps/api/src/fleet/threads/queued-holders.spec.ts`

**US-007**
- `apps/web/composables/useStartNow.ts`
- `apps/web/tests/composables/useStartNow.spec.ts`

### Modifies

**US-002**
- `apps/api/src/fleet/sync/sync-reprobe.spec.ts` — the test "delivers thread pressure promptly with a bounded wait" asserts `notifier.wait` was called with 1000 ms. The invariant that replaces it: a sync whose reservation succeeds returns `threadCapacityPressure` without calling `notifier.wait`. The file's concurrent-claim and assigned-job tests still pass unchanged.

**US-005**
- `apps/api/src/fleet/threads/thread-stop.spec.ts` — the test "restricts confirmed interruptions to managers and never cancels a replacement queued turn" expects `service.stop('p1', 't1', 'u1', false, 'j1')` to reject, then asserts `threads.command` was called exactly once. The invariant that replaces it: with `canOperate` false and an `expectedJobId`, `stop` delegates to `threads.command` with `canOperate` false and that `expectedJobId` (the repository refuses non-creators); it never cancels a replacement queued turn; and the call-count assertion counts both calls.
- `openapi.json` — regenerated by `bun run generate` for the workspace stop query parameters.
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — gains the confirmed-stop cases for the project route (creator holding only `thread.stop.own`, and a non-creator) and the workspace route (ended session).

**US-006**
- `openapi.json` — regenerated by `bun run generate` for `ThreadSlotHolderDto.createdById` and `QueuedTurnReasonDto.hiddenHolders`.

**US-007**
- `apps/web/tests/components/thread-queued-notice.spec.ts` — the tests mount the notice with `canStopAny` and expect a button only when `project` and `canStopAny` are set. The invariant that replaces it: the button shows exactly for holders with a `turnId` for which the `canStop` prop returns true.

**US-009**
- `apps/api/src/fleet/git-broker/github-app-client.available-repos.spec.ts` — AC-4 compares installations with `toEqual` and has no `error` field; the replacement expects `error: null` on each. In AC-6, only the repository-envelope loop changes: a malformed repository envelope now resolves with that installation's `repos: []` and `error: 'provider_error'`, while the malformed installations body (`{}`) still rejects. AC-11, AC-12, AC-13 and AC-15 expect `listAvailableRepos()` to reject when one installation's token mint, repository page or repository entry fails; the replacement expects the listing to resolve with that installation's `repos: []` and `error` set (`app_not_installed`, `provider_error`, `provider_error`, and the status-mapped mint reason respectively). AC-10 (the installations call fails) still rejects.

**US-010**
- `apps/api/src/fleet/repos/fleet-available-repos.service.spec.ts` — the test "AC-10: refresh=true lists the forge again inside the TTL" refreshes 1 000 ms after a listing and expects a second client call. The replacement: a refresh inside `AVAILABLE_REPOS_MIN_REFRESH_MS` returns the cached listing, and a refresh after it, still inside the 60 s TTL, lists again. The file's `installation()` helper may add `error: null`.
- `openapi.json` — regenerated by `bun run generate` for `AvailableInstallationDto.error` and the nullable `installUrl`.

**US-011**
- `apps/web/tests/components/add-repo-dialog-picker.spec.ts` — its listing fixtures build accounts without `error`; they gain `error: null` so the fixtures match the new `FleetAvailableInstallation` type. No assertion changes.

### Seams

- US-003 → US-001: the runner writes `idleThreadSessions` in the shape `parseSyncRequest` accepts (an integer from 0 to 64, or absent).
- US-004 → US-003: `wireThreadIdleWake` subscribes to `Supervisor.onThreadIdle`; `threadSyncDeps` reads `Supervisor.idleThreadSessions`. US-004's daemon-level ACs prove both reach the real `SyncLoop` through `startDaemon`.
- US-007 → US-005, US-006: the web reads `holders[].createdById` and `hiddenHolders` exactly as the DTOs name them, and calls `POST /threads/:id/stop?expectedJobId=…&expectedTurnId=…` for workspace holders.
- US-008 → US-007: both pages bind the notice's `startNow` event to `useStartNow`'s `startNow`; US-008's page ACs click the real notice.
- US-011 → US-010: the web reads `accounts[].error` (string or null) and `installUrl` (string or null).

## Acceptance Criteria

### US-001

1. [unit] `parseSyncRequest` given a valid body without `idleThreadSessions` returns a result whose `idleThreadSessions` is undefined.
2. [unit] `parseSyncRequest` given `idleThreadSessions: 3` returns a result whose `idleThreadSessions` is 3.
3. [unit] `parseSyncRequest` throws its validation failure naming `idleThreadSessions` for each of -1, 65, 1.5 and the string `"2"`.
4. [unit] `reserveIdleRelease` for an unclaimed `QUEUED` job with pressure capacity 2 returns `{ capacity: 2 }`.
5. [unit] A second `reserveIdleRelease` for the same job 2 000 ms after the claim (fake timers) returns `{ retryInMs: 3000 }`.
6. [unit] That second `reserveIdleRelease` answers without calling `repository.findById` again (one call across both).
7. [unit] `reserveIdleRelease` for a job that `repository.findById` reports as `ASSIGNED` returns `undefined`.
8. [unit] `reserveIdleRelease` for a `QUEUED` job pinned to another runner returns `undefined`.
9. [unit] After fake timers advance by `IDLE_RELEASE_WINDOW_MS` from a claim, `reserveIdleRelease` for the same job returns `{ capacity }` again.
10. [unit] When the clock passes a claim's expiry without its timer running and the job is claimed again, running the first claim's timer afterwards leaves the new claim in place: a further call within the new window returns `{ retryInMs }`.
11. [unit] Two concurrent `reserveIdleRelease` calls from different runners for the same unpinned `QUEUED` job yield exactly one `{ capacity }` answer.

### US-002

1. [unit] An idle `SyncService.sync` with placement pressure (capacity 2), `idleThreadSessions: 1` and a `QUEUED` job returns `threadCapacityPressure` 2.
2. [unit] That same sync does not call `notifier.wait`.
3. [unit] An idle `SyncService.sync` with placement pressure and `idleThreadSessions: 0` never calls `repository.findById`.
4. [unit] An idle `SyncService.sync` with placement pressure and `idleThreadSessions: 0` calls `notifier.wait` with `syncWaitMs`.
5. [unit] An idle `SyncService.sync` with placement pressure and no `idleThreadSessions` returns `threadCapacityPressure`.
6. [unit] An idle `SyncService.sync` (`syncWaitMs` 25 000) made 2 000 ms after another sync claimed the same queued job (fake timers) calls `notifier.wait` with 3 000.
7. [unit] An idle `SyncService.sync` with `syncWaitMs` 1 000, made 2 000 ms after a claim on the same job, calls `notifier.wait` with 1 000.
8. [unit] An idle `SyncService.sync` with placement pressure for a job `repository.findById` reports as `ASSIGNED` calls `notifier.wait` with `syncWaitMs`.
9. [unit] An idle `SyncService.sync` whose reservation lookup (`repository.findById`) rejects calls `logger.warn`.
10. [unit] An idle `SyncService.sync` whose reservation lookup rejects calls `notifier.wait` with `syncWaitMs`.
11. [unit] An idle `SyncService.sync` with no placement pressure calls `notifier.wait` with `syncWaitMs`.
12. [unit] A non-idle `SyncService.sync` (one carrying a job ack) with placement pressure and `idleThreadSessions: 1` returns `threadCapacityPressure`.

### US-003

1. [unit] A `ThreadJobRun` whose turn completes calls its `onIdle` dependency exactly once.
2. [unit] Inside that `onIdle` call, the run's `idleSince` is not null.
3. [unit] A `ThreadJobRun` that is closing when its turn ends does not call `onIdle`.
4. [unit] A `ThreadJobRun` without an `onIdle` dependency has a non-null `idleSince` after a completed turn.
5. [unit] `Supervisor.idleThreadSessions()` returns 2 when it holds three thread runs, two with a non-null `idleSince` and not closing, and one with a null `idleSince`.
6. [unit] `Supervisor.idleThreadSessions()` returns 0 for a supervisor whose only thread run has `idleSince` set and `isClosing` true.
7. [unit] `Supervisor.idleThreadSessions()` returns 0 when it holds no thread runs.
8. [unit] A listener registered with `Supervisor.onThreadIdle` is called when a thread run the supervisor started becomes idle.
9. [unit] A listener removed with the unsubscribe that `Supervisor.onThreadIdle` returned is not called when a thread run becomes idle.
10. [unit] When the first of two `onThreadIdle` listeners throws, the second is still called for the same idle event.
11. [unit] A throwing `onThreadIdle` listener is reported through the supervisor's `log.warn`.
12. [unit] `buildSyncRequest` given `idleThreadSessions: 2` returns a request whose `idleThreadSessions` is 2.
13. [unit] `buildSyncRequest` given `idleThreadSessions: 90` returns a request whose `idleThreadSessions` is 64.
14. [unit] `buildSyncRequest` given no `idleThreadSessions` returns a request without the `idleThreadSessions` key.
15. [unit] A `SyncLoop` whose `idleThreadSessions` dependency returns 1 sends, on `syncOnce`, a request whose `idleThreadSessions` is 1.

### US-004

1. [unit] The `idleThreadSessions` returned by `threadSyncDeps(supervisor)` returns the supervisor's `idleThreadSessions()` value.
2. [unit] The `onThreadCapacityPressure` returned by `threadSyncDeps(supervisor)`, called with 3, calls `supervisor.releaseIdleThread(3)`.
3. [unit] `wireThreadIdleWake(supervisor, loop)` makes one idle event from `supervisor.onThreadIdle` call `loop.wake()` once.
4. [unit] After the unsubscribe returned by `wireThreadIdleWake` is called, an idle event does not call `loop.wake()`.
5. [unit] A daemon started with `startDaemon` and a thread host, whose thread session completes a turn, sends a `/sync` request whose `idleThreadSessions` is 1.
6. [unit] In that daemon, the idle long-poll `/sync` request in flight when the session becomes idle has its fetch signal aborted.
7. [unit] After `daemon.stop()`, a thread session becoming idle starts no further `/sync` request.
8. [unit] After the daemon's `crash()`, a thread session becoming idle starts no further `/sync` request.

### US-005

1. [unit] `ThreadsService.stop('p1', 't1', 'u1', false, 'j1', 'turn1')` calls `threads.command` with `THREAD_STOP_TURN`, payload `{ expectedTurnId: 'turn1' }`, `canOperate` false and `expectedJobId` `'j1'`.
2. [integration] A confirmed project stop (`POST /projects/:slug/threads/:id/stop?expectedJobId=…&expectedTurnId=…`) by the thread's creator, who holds only `thread.stop.own`, against a running session with a streaming turn, enqueues one `THREAD_STOP_TURN` command for that job.
3. [integration] The same confirmed project stop by a project member who is not the creator and holds only `thread.stop.own` answers 403 with the `permissions` error prefix.
4. [integration] That refused stop enqueues no `THREAD_STOP_TURN` command.
5. [unit] `WorkspaceThreadsService.stop(principal, 't1', 'j1', 'turn1')` for the principal's own thread calls `threads.command` with the workspace scope, `THREAD_STOP_TURN`, payload `{ expectedTurnId: 'turn1' }`, `canOperate` false and `expectedJobId` `'j1'`.
6. [unit] `WorkspaceThreadsService.stop(principal, 't1', 'j1', 'turn1')` does not call `unstartedTurnJob`.
7. [unit] `WorkspaceThreadsService.stop(principal, 't1')` without `expectedJobId` calls `unstartedTurnJob`.
8. [unit] `WorkspaceThreadsController.stop('t1', principal, 'j1', undefined)` throws `ValidationAppException` with the `threads.input` prefix.
9. [unit] `WorkspaceThreadsController.stop` given an `expectedJobId` longer than 200 characters throws `ValidationAppException` with the `threads.input` prefix.
10. [unit] `WorkspaceThreadsController.stop('t1', principal, 'j1', 'turn1')` passes the route gate the input `{ id: 't1', expectedJobId: 'j1', expectedTurnId: 'turn1' }`.
11. [unit] The workspace `thread.stop` route command's `parse` accepts `{ id, expectedJobId, expectedTurnId }`.
12. [unit] The workspace `thread.stop` route command's `run` calls `WorkspaceThreadsService.stop` with the parsed `expectedJobId` and `expectedTurnId`.
13. [integration] A confirmed workspace stop (`POST /threads/:id/stop?expectedJobId=…&expectedTurnId=…`) by the thread's owner against a session that has ended answers 409 with the `threads.noSession` error.

### US-006

1. [unit] `PrismaChatThreadRepository.slotHolders` maps a turn row whose thread has `createdById: 'u2'` to a holder with `createdById` `'u2'`.
2. [unit] `PrismaChatThreadRepository.slotSessionCounts(['r1', 'r2'])` returns a map holding each runner's count of `SESSION` turns whose job is `RUNNING` on it.
3. [unit] The query `slotSessionCounts` issues carries no thread-scope filter.
4. [unit] `withSlotHolders` returns each holder with the `createdById` its `slotHolders` row carried.
5. [unit] `withSlotHolders` given a reason on runner `r1` with one visible holder and a session count of 3 returns that reason with `hiddenHolders` 2.
6. [unit] `withSlotHolders` given a reason whose visible holders outnumber the session count returns `hiddenHolders` 0.
7. [unit] `withSlotHolders` given a reason whose runner is absent from the session counts returns `hiddenHolders` 0.
8. [unit] `ThreadsService.get` for a thread with a queued turn returns holders that carry `createdById`.
9. [unit] `ThreadsService.get` for a thread with a queued turn returns `hiddenHolders` on each runner-bound reason.

### US-007

1. [unit] `ThreadQueuedNotice` renders a Start now button for a holder with a `turnId` when `canStop` returns true for that holder.
2. [unit] `ThreadQueuedNotice` renders no Start now button for a holder whose `canStop` returns false.
3. [unit] `ThreadQueuedNotice` renders no Start now button for a holder without a `turnId`, even when `canStop` returns true.
4. [unit] `ThreadQueuedNotice` given a reason with `hiddenHolders: 2` translates `fleet.threads.queued.hiddenHolders` with `{ count: 2 }`.
5. [unit] `ThreadQueuedNotice` given a reason with `hiddenHolders: 0` renders no hidden-holders text.
6. [unit] `useStartNow`'s `startNow(holder)`, when the confirm dialog resolves true and the reloaded queue still lists that holder with the same `turnId`, calls `controller.stopHolder(holder.id, holder.jobId, holder.turnId)`.
7. [unit] `useStartNow`'s `startNow(holder)` does not call `stopHolder` when the confirm dialog resolves false.
8. [unit] `useStartNow`'s `startNow(holder)` does not call `stopHolder` when the reloaded queue no longer lists that holder.
9. [unit] `useStartNow`'s `startNow(holder)` does not call `stopHolder` when `canStop(holder)` returns false.
10. [unit] The workspace thread controller's `stopHolder('t2', 'j1', 'turn1')` posts to `/threads/t2/stop?expectedJobId=j1&expectedTurnId=turn1` when its read of `/threads/t2` shows job `j1` `RUNNING`.
11. [unit] The workspace thread controller's `stopHolder('t2', 'j1', 'turn1')` returns `{ ok: false }` without posting when `/threads/t2` shows a different active job.
12. [unit] The `fleet.threads.queued.hiddenHolders` key resolves in both the `en` and `zh` locale files.

### US-008

1. [unit] On the project thread page, a viewer whose permissions answer `hasOwn('thread.stop')` true and `has('thread.stop')` false sees Start now on a holder whose `createdById` equals the signed-in user's id.
2. [unit] On the project thread page, that viewer sees no Start now on a holder created by another user.
3. [unit] On the project thread page, clicking Start now on a holder (confirm resolves true, the reloaded queue unchanged) calls `controller.stopHolder(holder.id, holder.jobId, holder.turnId)`.
4. [unit] On the workspace thread page, a holder with a `turnId` shows Start now when the home project's permissions answer `hasOwn('thread.stop')` true.
5. [unit] On the workspace thread page, no Start now shows when the home project's permissions answer `hasOwn('thread.stop')` false.
6. [unit] On the workspace thread page, clicking Start now on a holder (confirm resolves true, the reloaded queue unchanged) calls the controller's `stopHolder(holder.id, holder.jobId, holder.turnId)`.

### US-009

1. [unit] `listAvailableRepos`, for an installation whose token mint answers 404, resolves with that installation's `repos` `[]` and `error` `'app_not_installed'`.
2. [unit] In that listing, a second installation whose mint and pages succeed is returned with its repos and `error` null.
3. [unit] `listAvailableRepos`, for an installation whose token mint answers 403, resolves with that installation's `error` `'app_permissions_insufficient'`.
4. [unit] `listAvailableRepos`, for an installation whose first repository page answers 403, resolves with that installation's `repos` `[]` and `error` `'provider_error'`.
5. [unit] `listAvailableRepos`, for an installation whose second repository page answers 500 after a full first page, resolves with that installation's `repos` `[]`.
6. [unit] `listAvailableRepos`, for an installation whose repository page has no `repositories` array, resolves with that installation's `error` `'provider_error'`.
7. [unit] `listAvailableRepos`, for an installation whose repository-page `http.request` throws, resolves with that installation's `error` `'provider_error'`.
8. [unit] `listAvailableRepos` rejects with reason `provider_error` when the installations page answers 500.

### US-010

1. [unit] Two concurrent `FleetAvailableReposService.list` calls on an empty cache call `listAvailableRepos` once.
2. [unit] Both of those calls resolve with the same `fetchedAt`.
3. [unit] `list({ refresh: true })` called concurrently with `list({ refresh: false })` on an empty cache calls `listAvailableRepos` once.
4. [unit] `list({ refresh: true })` made 5 000 ms after a completed listing (fake timers) does not call `listAvailableRepos`.
5. [unit] `list({ refresh: true })` made 11 000 ms after a completed listing calls `listAvailableRepos` again.
6. [unit] When the shared listing rejects, both concurrent callers reject with the same reason.
7. [unit] After a shared listing rejects, the next `list` call starts a new `listAvailableRepos` call.
8. [unit] `list` maps an installation with `error: 'app_not_installed'` to an `AvailableInstallationDto` whose `error` is `'app_not_installed'`.
9. [unit] `list` maps an installation without an `error` field to an `AvailableInstallationDto` whose `error` is null.
10. [unit] `list` returns `installUrl` null when `githubAppSlug` is undefined.
11. [unit] `list` returns `installUrl` null when `githubAppSlug` is the empty string.

### US-011

1. [unit] `RepoPicker` given an account `acme` with `error: 'app_not_installed'` translates `fleet.repos.picker.installationUnavailable` with `{ account: 'acme' }`.
2. [unit] `RepoPicker` given an account with `error` null renders no installation-unavailable text.
3. [unit] `RepoPicker` given an account without an `error` field renders no installation-unavailable text.
4. [unit] `RepoPicker` given `installUrl` null and no repos renders no install link.
5. [unit] `RepoPicker` given an `installUrl` and no repos renders the install link with that href.
6. [unit] `WorkspaceThreadForm` whose runner load rejects renders a Retry button labelled with `common.retry`.
7. [unit] Clicking Retry calls `runnerSummaries.load` again with the current host slug.
8. [unit] A Retry whose load resolves hides the runner error.
9. [unit] A Retry whose load rejects again keeps the runner error and the Retry button.
10. [unit] A Retry whose load resolves after the host changed to another slug leaves the new slug's runner state unchanged.
11. [unit] The `fleet.repos.picker.installationUnavailable` key resolves in both the `en` and `zh` locale files.
