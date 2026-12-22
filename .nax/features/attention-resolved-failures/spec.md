# SPEC: Attention shows only unresolved job failures

Closes: #736

## Summary

The home page and the Jobs page say which fleet jobs need attention. Today they count every job that ended FAILED, ESCALATED or CRASHED, even when a later attempt succeeded or the pull request was merged. After this feature a failed job needs attention only while it is the newest attempt of its kind, its pull request is still open, and nobody dismissed it. Both pages use one rule, and people can dismiss a failure or undo that.

## Motivation

A project with nothing left to do can say "5 need attention" for a week (#736). On a real project with six failures in its history, only one still needed a person: the others had been retried successfully. Because the list is mostly noise, a new failure is easy to miss, and the only way to clear one is to wait 7 days.

## Design

### The rule

A job is an **unresolved failure** when all of these hold:

1. Its `state` is `FAILED`, `ESCALATED` or `CRASHED`.
2. `attentionDismissedAt` is null.
3. `prState` is neither `merged` nor `closed`.
4. No other job of the same **attempt key** is newer.

The **attempt key** is `(repoId, command, feature)`. For the `AGENT` command only, it also includes the agent step: `flowStep` when it is set, else the `name` in `agentInput`. Other commands ignore `flowStep`, so a RUN started by hand supersedes a failed RUN of a flow. A review step and a ruling step of one flow share a command and a feature, so without the step one would hide the other.

Job `n` is **newer** than failed job `j` when they share the attempt key, `n.id` differs from `j.id`, and one of these holds:

- `n` is active: `QUEUED`, `ASSIGNED`, `RUNNING` or `UPLOADING`.
- `n` is `COMPLETED`, `FAILED`, `ESCALATED` or `CRASHED`, and ended later. The end is `finishedAt`, or `queuedAt` when `finishedAt` is null. When two ends are equal, the greater `id` is newer.

A `CANCELLED` job is never newer. The comparison uses the end time because a requeue keeps the job's original `queuedAt`.

Conditions 2 and 3 apply to the job itself and never to the comparison. Dismissing the newest failure therefore does not bring an older one back.

The four conditions are independent filters joined by AND, so their order does not matter. A caller's time window is one more such filter on the failed job; it never limits which jobs count as newer.

### One query

New file `apps/api/src/fleet/jobs/attention-failures.query.ts`:

```ts
export interface AttentionFailureScope {
  /** Absent means every project. An empty list answers no ids. */
  projectIds?: readonly string[];
  /** Keeps jobs that ended at or after this time, and jobs whose finishedAt is null. */
  finishedSince?: Date;
}

/** Ids of the unresolved failures in scope, in no particular order. */
export function findAttentionFailureIds(
  db: Pick<PrismaClient, '$queryRaw'>, scope: AttentionFailureScope,
): Promise<string[]>;
```

It is one SQL statement with a `NOT EXISTS` subquery, because Prisma cannot express the comparison. It returns at most one id per attempt key, so callers pass the ids to an ordinary Prisma filter. `finishedSince` is bound the way `casAssign` in `prisma-fleet-job.repository.ts` binds its time, so the session time zone cannot shift it.

### Integration

Read, not changed:

- `ACTIVE_STATES` and `TERMINAL_STATES` in `apps/api/src/fleet/jobs/job-state.ts`.
- `prNumberFor(repo, url): number | null` in `apps/api/src/fleet/sync/pr-attribution.service.ts`.
- `prNumberOfReviewFeature(feature): number | null` in `apps/api/src/fleet/common/review-jobs.ts`.
- `mapPrState`, already used by `FleetPrStateRefresher`.
- `ApprovalRouteGate.run`, `routeCommand` and `parseRouteInput`, as the job requeue route uses them.

Changed. Each baseline exists only to locate the code; the target is what to build.

- `FleetJob` in `apps/api/prisma/schema.prisma`
  - Baseline: no columns about pull request state or dismissal.
  - Target: adds `prState String?`, `prRefreshedAt DateTime?`, `attentionDismissedAt DateTime?`, `attentionDismissedById String?`, `attentionDismissedByType String?` and the index `[repoId, command, feature]`.
- `PrismaHomeRepository.findFailedJobs`, `countFailedJobs` and `countAttentionJobsByProject` in `apps/api/src/home/prisma-home.repository.ts`
  - Baseline: filter on the three failed states and the 7-day window.
  - Target: same signatures; the failed jobs are the ids `findAttentionFailureIds` answers for the given projects and window. Jobs blocked on an approval are added as today.
- The `group === 'attention'` branch of the job list in `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts`
  - Baseline: every failed job of the project, plus jobs with a pending ask.
  - Target: the unresolved failures of the project with no time limit, plus jobs with a pending ask.
- `FleetPrStateRefresher` in `apps/api/src/fleet/tickets/fleet-pr-state.refresher.ts`
  - Baseline: two phases, ticket links and thread worktrees.
  - Target: a third phase for unresolved failures, after the other two, in the same pass and with the same per-repository readers. It takes the job repository through `FLEET_JOB_REPOSITORY` as its last constructor argument.
- `HomeJobView` in `apps/api/src/home/home.types.ts`
  - Baseline: no field about dismissing.
  - Target: adds `canDismiss: boolean`. `buildHomeView` takes an optional `dismissableProjectIds`, a set of project ids; when it is absent, `canDismiss` is false on every row. `HomeService` fills it with `PermissionService.canHoldKey`, which accepts the `{ type, id }` principal the service already builds. `HomeCaller` does not change.
- `FleetJobDto` in `apps/api/src/fleet/jobs/dto/fleet-job.dto.ts`
  - Baseline: no dismissal fields.
  - Target: adds `attentionDismissedAt: string | null` and `attentionDismissedByName: string | null`.

### Pull request state

A job's pull request number is `prNumberOfReviewFeature(feature)` when that is not null, else `prNumberFor(repo, resultPrUrl)`. A job with neither has no pull request.

New methods on `IFleetJobRepository`:

```ts
export interface RefreshableJobPr {
  id: string;
  prNumber: number;
  prState: string | null;
  repo: RefreshableWorktreeRepo;
}

findRefreshableJobPrs(limit: number): Promise<RefreshableJobPr[]>;
/** Stores the state and stamps prRefreshedAt, for jobs still in a failed state. Answers how many rows it wrote. */
setJobPrState(ids: readonly string[], prState: string): Promise<number>;
/** Stamps prRefreshedAt alone, for jobs still in a failed state. */
touchJobPrRefresh(ids: readonly string[]): Promise<void>;
```

`findRefreshableJobPrs` works out the pull request numbers before it applies `limit`, so jobs without one never use up the batch. It sorts by `prRefreshedAt`, never-refreshed first, then by `id`. It leaves out jobs of soft-deleted projects.

It reads the candidate rows without `take`, which `.nax/rules/api-data.md` asks for on unbounded tables. This read is bounded another way: it selects by the ids of `findAttentionFailureIds`, at most one per attempt key, and only rows that have a `resultPrUrl` or a `review-pr-` feature.

The phase groups jobs by repository and pull request number and reads each pull request once. In the summary, `checked` counts the pull requests read. `changed` counts the pull requests whose new state differs from the stored state of at least one of their jobs and for which `setJobPrState` wrote at least one row. The writes are derived refresh state, so they run as bookkeeping under the new reason `fleet.job-pr-refresh`. Every successful read is written, even when the state did not change, so an open pull request moves behind the others. Like the worktree phase, this phase emits no events. It injects `FLEET_JOB_REPOSITORY` across modules, as `PrAttributionService` already does.

A requeue starts a new attempt, so it clears `prState`, `prRefreshedAt` and the three dismissal columns together with the result fields it already clears.

### Dismissing

- `POST /api/projects/:slug/fleet/jobs/:id/dismiss` answers 200 with `FleetJobDto`.
- `POST /api/projects/:slug/fleet/jobs/:id/undismiss` answers 200 with `FleetJobDto`.

Both use the new project permission key `fleet.job.dismiss` and are approval-gated like requeue, with the variants `rest:fleet-jobs.dismiss` and `rest:fleet-jobs.undismiss`. The Developer role already holds `fleet.job.*`, so it gets the key. The service methods are `dismiss` and `undismiss` on `FleetJobsService`, each taking the actor id, the project id and the job id. Each locks the job row, refuses a job that is not in a failed state, writes, and records an audit entry in one transaction. After the commit each publishes the job's live event, so other open pages reload. Both routes answer the job as cancel does, with its tickets and pending approvals. Both answers carry `attentionDismissedByName`, resolved like `requesterName`, so the page can show the name at once; list responses keep it null.

A dismissal is for everyone and does not change the job's state.

### Web

The home page row of a failed job gets a Dismiss button when `canDismiss` is true. `HomeNeedsYou` owns the button, the call and its messages, and emits `dismissed` after a success; `pages/index.vue` answers that event with its `refresh`. The page shows its loading state only while it has no data yet, so a reload keeps the list on screen. The page itself gains no new composable.

The job page gets a Dismiss button for a failed job, and a note once the job is dismissed. The note has an Undo button for a viewer who holds `fleet.job.dismiss`.

Both places call the routes through `useFleetJobs(slug)`. A pending approval is kept in `useHeldRequests` under `fleet.job.dismiss:<jobId>` (Undo uses `fleet.job.undismiss:<jobId>`), and its button stays disabled while the hold lasts. Both routes share one permission key, so the pending answer of either one carries `permissionKey` `fleet.job.dismiss`; only the hold keys differ. The job page releases the hold where it releases the cancel and requeue holds. `HomeNeedsYou` re-reads each held request of its rows when it mounts and when its rows change, and releases a hold whose request is no longer pending.

### Failure Handling

| Situation | Behaviour |
|:---|:---|
| The forge cannot find the pull request (404) | The state is unknown, not closed. Only the attempt time is stored. |
| Reading one pull request throws | Its jobs get the attempt time; the next pull request is still read. |
| No reader can be built for a repository | Its jobs get the attempt time; the repository counts once in `failedRepos`. |
| A job is requeued while its pull request is being read | Nothing is written for that job. |
| Dismiss or undismiss on a job that is not FAILED, ESCALATED or CRASHED | 409 `fleet.jobState`. |
| Dismiss on a dismissed job, or undo on one that is not dismissed | 200 with the job unchanged, and no audit entry. |

## Out of Scope

- Dismissing for one person only: a dismissal applies to everyone in the project.
- Dismissing several jobs at once.
- `koda` CLI commands and assistant tools for dismiss and undismiss.
- Clearing a failure when a job of a different command succeeds, for example a completed RUN clearing a failed PLAN.
- Showing a failure again when a closed pull request is reopened: once `prState` is `merged` or `closed` the job is no longer refreshed.
- Any change to the 7-day window of the home page, or adding a window to the Jobs page filter.
- Any change to the fleet dashboard's own attention list in `apps/api/src/fleet/dashboard`, which reports runners and active jobs.
- Any change to notifications about failed jobs.
- Activity feed rows for dismiss and undismiss; the audit log records them.
- Backfilling `prState` in the migration: the refresher fills it on its next passes.

## Stories

Nine stories, one capability: every story serves the single question of which failures still need a person, and none is useful on its own. The split comes from the 15-criteria limit and the two packages.

### US-001: Find unresolved failures

Workdir: `apps/api`

No dependencies.

Add the five `FleetJob` columns and the index with a Prisma migration, map the columns on `FleetJobRecord`, and add `findAttentionFailureIds`, which applies the rule in one SQL statement. Nothing calls it yet; US-002 wires it in.

### US-002: Home and the Jobs page use the rule

Workdir: `apps/api`

Depends on US-001.

Make the home counts, the home list and the Jobs page "Needs attention" group read their failed jobs from `findAttentionFailureIds`. Jobs waiting on an approval keep counting as they do today. The state filter still finds every failed job. The API descriptions of `attentionJobs` and `reason` in `home-dashboard.dto.ts` say the new rule; regenerate the root `openapi.json` with `bun run api:export-spec`.

### US-003: Read and store the pull request state of failed jobs

Workdir: `apps/api`

Depends on US-001.

Add `findRefreshableJobPrs`, `setJobPrState` and `touchJobPrRefresh` to `IFleetJobRepository` and its Prisma implementation, with the bookkeeping reason `fleet.job-pr-refresh`. US-004 calls them.

### US-004: Refresh those pull requests in the background

Workdir: `apps/api`

Depends on US-002, US-003.

Add the third phase to `FleetPrStateRefresher`, and import `FleetJobsModule`, which provides `FLEET_JOB_REPOSITORY`, in its module.

### US-005: Dismiss a failure

Workdir: `apps/api`

Depends on US-001, US-002.

Add the permission key, the gated dismiss route, its route command and `FleetJobsService.dismiss`. `FleetJobDto` gains `attentionDismissedAt`. Regenerate the root `openapi.json` with `bun run api:export-spec`.

### US-006: Undo a dismissal, approve one, and reset on requeue

Workdir: `apps/api`

Depends on US-005.

Add the gated undismiss route, its route command and `FleetJobsService.undismiss`. A requeue clears the two pull request columns and the three dismissal columns. Regenerate the root `openapi.json` with `bun run api:export-spec`.

### US-007: Say who dismissed a job and who may dismiss it

Workdir: `apps/api`

Depends on US-006.

Fill `attentionDismissedByName` on the job detail and on the dismiss answer, and `canDismiss` on each home job row from the caller's `fleet.job.dismiss` permission in that row's project. Regenerate the root `openapi.json` with `bun run api:export-spec`.

### US-008: Dismiss from the home page

Workdir: `apps/web`

Depends on US-007.

Add `dismiss` to `useFleetJobs`, the Dismiss button to the job rows of `HomeNeedsYou`, the `dismissed` event the page reloads on, and the English and Chinese texts, including the label of `fleet.job.dismiss` under `approvals.keys`.

### US-009: Dismiss and undo on the job page

Workdir: `apps/web`

Depends on US-008.

Add `undismiss` to `useFleetJobs`, the Dismiss button and the dismissed note with Undo to the job page, and the English and Chinese texts. The hint of the "Needs attention" filter on the Jobs page says that only the newest attempt counts.

### Context Files

**US-001**
- `apps/api/prisma/schema.prisma` — the `FleetJob` model
- `apps/api/src/fleet/jobs/domain/fleet-job.domain.ts` — `FleetJobRecord`, and the `Mutable` columns of `FleetJobPatch`
- `apps/api/src/fleet/jobs/job-state.ts` — the state lists
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts` — the row mapping, and raw SQL precedent
- `apps/api/test/integration/fleet/fleet-job-repository.integration.spec.ts` — how job rows are seeded

**US-002**
- `apps/api/src/fleet/jobs/attention-failures.query.ts` — created by US-001, called here
- `apps/api/src/home/prisma-home.repository.ts` — the three home reads
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts` — the attention group of the job list
- `apps/api/test/integration/home/home-api.integration.spec.ts` — the home fixture
- `apps/api/test/integration/fleet/fleet-jobs.integration.spec.ts` — the attention group test

**US-003**
- `apps/api/src/fleet/jobs/domain/fleet-job.domain.ts` — `IFleetJobRepository`
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts` — its implementation
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — `findRefreshableWorktreePrs`, `setWorktreePrState` and `touchWorktreePrRefresh`, the methods these mirror
- `apps/api/src/fleet/sync/pr-attribution.service.ts` — `prNumberFor`
- `apps/api/src/action-context/audit-coverage.reasons.ts` — the bookkeeping reasons

**US-004**
- `apps/api/src/fleet/tickets/fleet-pr-state.refresher.ts` — the worktree phase this one mirrors
- `apps/api/src/fleet/tickets/fleet-pr-state.module.ts` — provider wiring
- `apps/api/src/fleet/tickets/fleet-pr-state.refresher.spec.ts` — the forge stubs
- `apps/api/src/fleet/jobs/domain/fleet-job.domain.ts` — the three methods US-003 adds

**US-005**
- `apps/api/src/fleet/jobs/fleet-jobs.controller.ts` — the requeue route to mirror
- `apps/api/src/fleet/jobs/fleet-job-route.commands.ts` — the route commands
- `apps/api/src/fleet/jobs/fleet-jobs.service.ts` — `cancel` and `requeue`
- `apps/api/src/permissions/catalog.ts` — `NEW_KEY_SCOPES`
- `apps/api/test/integration/permissions/enforce-fleet-jobs.integration.spec.ts` — permission tests of the job routes

**US-006**
- `apps/api/src/fleet/jobs/fleet-jobs.controller.ts` — the dismiss route of US-005
- `apps/api/src/fleet/jobs/fleet-job-route.commands.ts` — the route commands
- `apps/api/src/fleet/jobs/fleet-jobs.service.ts` — `dismiss`, and the requeue patch
- `apps/api/test/integration/fleet/gated-fleet-job-routes.integration.spec.ts` — gated route tests

**US-007**
- `apps/api/src/home/home.service.ts` — the snapshot
- `apps/api/src/home/home.types.ts` — `HomeJobView` and `buildHomeView`
- `apps/api/src/home/dto/home-dashboard.dto.ts` — the home DTO
- `apps/api/src/fleet/jobs/fleet-jobs.service.ts` — `get`, which resolves `requesterName`
- `apps/api/src/permissions/permission.service.ts` — `canHoldKey`

**US-008**
- `apps/web/components/home/HomeNeedsYou.vue` — the job rows
- `apps/web/pages/index.vue` — the home page and its `refresh`
- `apps/web/composables/useFleetJobs.ts` — the job calls
- `apps/web/composables/useHeldRequests.ts` — pending approvals of this tab
- `apps/web/pages/[project]/fleet/jobs/[id]/index.vue` — how requeue answers a pending approval

**US-009**
- `apps/web/pages/[project]/fleet/jobs/[id]/index.vue` — the job page and its requeue flow
- `apps/web/composables/useFleetJobs.ts` — the job calls
- `apps/web/lib/fleet-jobs.ts` — `JobViewer` and the button rules
- `apps/web/lib/fleet-job-labels.ts` — `preserveJobLabels`
- `apps/web/tests/pages/fleet-job-detail.spec.ts` — how the page is mounted in tests

### Creates

**US-001**
- `apps/api/src/fleet/jobs/attention-failures.query.ts` — `findAttentionFailureIds`
- `apps/api/test/integration/fleet/attention-failures.integration.spec.ts` — the rule on Postgres
- `apps/api/prisma/migrations/20270128090000_fleet_job_attention/migration.sql` — the columns and the index

**US-003**
- `apps/api/test/integration/fleet/job-pr-repository.integration.spec.ts` — the three methods on Postgres

**US-004**
- `apps/api/test/integration/fleet/job-pr-refresh.integration.spec.ts` — the phase on Postgres with a stubbed forge

**US-005**
- `apps/api/test/integration/fleet/fleet-job-dismiss.integration.spec.ts` — the dismiss route

**US-006**
- `apps/api/test/integration/fleet/fleet-job-undismiss.integration.spec.ts` — undo, approval and requeue

### Modifies

**US-003**
- `apps/api/src/action-context/audit-coverage.bookkeeping.spec.ts` — it compares the keys of `BOOKKEEPING_REASONS` with the closed list `EXPECTED_REASON_IDS`. The list gains `fleet.job-pr-refresh`.

**US-004**
- `apps/api/src/fleet/tickets/fleet-pr-state.refresher.spec.ts` — it builds `FleetPrStateRefresher` with ten positional arguments. The class takes the job repository as an eleventh. Every construction passes a stub whose `findRefreshableJobPrs` answers an empty list, and the existing expectations stay as they are.

**US-005**
- `apps/api/src/permissions/catalog.spec.ts` — it keeps its own `NEW_KEY_SCOPES` and asserts that the catalog holds exactly those keys and the inventory keys, with an exact length. Its `NEW_KEY_SCOPES` gains `'fleet.job.dismiss': 'project'`, and every other expectation stays as it is.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — the snapshot lists every key for every role. It gains `fleet.job.dismiss`, with the same values `fleet.job.requeue` has in each block.
- `apps/api/src/permissions/role-matrix.spec.ts` — it pins the number of catalog columns at 269. The number becomes 270, and every other expectation stays as it is.
- `apps/api/src/approvals/approval-openapi.contract.spec.ts` — it compares the operations with a 202 response with the closed list `gatedOperations` and pins its length at 167. The list gains the POST operation of the new dismiss route and the length becomes 168.
- `apps/api/test/integration/permissions/permission-contract.integration.spec.ts` — it pins the number of gated routes of the booted app at 167. The number becomes 168.

**US-006**
- `apps/api/src/approvals/approval-openapi.contract.spec.ts` — it compares the operations with a 202 response with the closed list `gatedOperations` and pins its length, 168 after US-005. The list gains the POST operation of the new undismiss route and the length becomes 169.
- `apps/api/test/integration/permissions/permission-contract.integration.spec.ts` — it pins the number of gated routes of the booted app, 168 after US-005. The number becomes 169.

**US-007**
- `apps/api/src/home/home.service.spec.ts` — its `permissions` stub has only `approvalDecideScopes`. The stub gains `canHoldKey`, and the existing expectations stay as they are.

**US-008**
- `apps/web/tests/components/home-needs-you.spec.ts` — it mounts `HomeNeedsYou` with a fixed list of globals. The list gains the composables the component now uses, the job fixture gains `canDismiss: false`, and the existing expectations stay as they are.
- `apps/web/tests/components/board-layout.spec.ts` — it mounts `HomeNeedsYou` with a fixed list of globals. That list gains the composables the component now uses, and the existing expectations stay as they are.

### Seams

- US-002 calls `findAttentionFailureIds` from US-001. US-002 AC-1 and AC-4 prove it through `GET /api/home` and the job list route.
- US-004 calls `findRefreshableJobPrs` and `setJobPrState` from US-003, and the US-001 query reads the stored state. US-004 AC-9 proves the chain from `refresh()` to `GET /api/home`.
- US-005 writes `attentionDismissedAt`, which the US-001 query reads. US-005 AC-10 proves it from the dismiss route to `GET /api/home`.
- US-008 and US-009 read `canDismiss`, `attentionDismissedAt` and `attentionDismissedByName`, which US-005 and US-007 declare.

## Acceptance Criteria

### US-001

1. [integration] With one FAILED, one ESCALATED, one CRASHED, one COMPLETED and one CANCELLED job of five different features, `findAttentionFailureIds(db, { projectIds: [projectId] })` answers exactly the ids of the first three.
2. [integration] For a FAILED job and a COMPLETED job of the same repo, command and feature that finished later, `findAttentionFailureIds` answers no ids.
3. [integration] For two FAILED jobs of the same attempt key, one with a `finishedAt` and one with `finishedAt` null and a `queuedAt` later than that, `findAttentionFailureIds` answers only the id of the second.
4. [integration] For two FAILED jobs of the same attempt key with equal `finishedAt`, `findAttentionFailureIds` answers only the greater id.
5. [integration] For a FAILED job and a QUEUED job of the same attempt key, `findAttentionFailureIds` answers no ids.
6. [integration] For a FAILED job and a CANCELLED job of the same attempt key that finished later, `findAttentionFailureIds` answers the FAILED job's id.
7. [integration] For a FAILED PLAN with a later COMPLETED RUN of the same repo and feature, and a second FAILED PLAN with a later COMPLETED PLAN of the same feature in another repo, `findAttentionFailureIds` answers exactly the two FAILED ids.
8. [integration] For two FAILED AGENT jobs of one feature with `flowStep` `SPEC_REVIEW` and `PRD_REVIEW`, and a later COMPLETED AGENT job of that feature with `flowStep` `PRD_REVIEW`, `findAttentionFailureIds` answers exactly the id of the `SPEC_REVIEW` job.
9. [integration] For a FAILED AGENT job without `flowStep` whose `agentInput` name is `explore`, and a later COMPLETED AGENT job of the same feature without `flowStep` whose name is `general`, `findAttentionFailureIds` answers the FAILED job's id.
10. [integration] For a FAILED RUN with a `flowStep` and a later COMPLETED RUN of the same repo and feature without one, `findAttentionFailureIds` answers no ids.
11. [integration] For job A queued first, job B queued second and FAILED, both of one attempt key, and A requeued and COMPLETED after B finished, `findAttentionFailureIds` answers no ids.
12. [integration] For four FAILED jobs of different features with `prState` `merged`, `closed`, `open` and null, `findAttentionFailureIds` answers exactly the last two.
13. [integration] For two features with two FAILED jobs each, where the newer job of the first has `attentionDismissedAt` set and the newer job of the second has `prState` `merged`, `findAttentionFailureIds` answers no ids.
14. [integration] With `finishedSince` set and three FAILED jobs of different features, one finished after it, one finished before it and one with `finishedAt` null, `findAttentionFailureIds` answers exactly the first and the third.
15. [integration] `findAttentionFailureIds(db, { projectIds: [] })` answers an empty list while a FAILED job exists.

### US-002

1. [integration] When a project's only failed job was followed by a COMPLETED job of the same attempt key, `GET /api/home` reports `attentionJobs` 0 for that project.
2. [integration] In that situation, `GET /api/home` reports `needsYou.jobsTotal` 0.
3. [integration] In that situation, `GET /api/home` reports an empty `needsYou.jobs`.
4. [integration] `GET /api/projects/:slug/fleet/jobs?group=attention` leaves out a FAILED job that a later COMPLETED job of the same attempt key followed.
5. [integration] `GET /api/projects/:slug/fleet/jobs?state=FAILED` still returns that job.
6. [integration] `GET /api/projects/:slug/fleet/jobs?group=attention` returns an unresolved failure that finished 30 days ago.
7. [integration] When a project has one unresolved failure and one QUEUED job of a different feature with a pending approval, `GET /api/home` reports `attentionJobs` 2 for that project.

### US-003

1. [integration] `findRefreshableJobPrs(10)` answers an ESCALATED RUN whose `resultPrUrl` names pull request 12 of its repo, with `prNumber` 12.
2. [integration] `findRefreshableJobPrs(10)` answers a FAILED FIX of feature `review-pr-8` without `resultPrUrl`, with `prNumber` 8.
3. [integration] `findRefreshableJobPrs(1)` answers the FAILED job whose `resultPrUrl` names a pull request of its repo when an older FAILED job has a `resultPrUrl` of another repo.
4. [integration] `findRefreshableJobPrs(10)` leaves out a FAILED FIX that a COMPLETED FIX of the same pull request followed.
5. [integration] With three candidates, `findRefreshableJobPrs(2)` answers the one never refreshed first, then the one with the oldest `prRefreshedAt`.
6. [integration] `findRefreshableJobPrs(10)` leaves out a FAILED job with a pull request whose project is soft-deleted.
7. [integration] `setJobPrState([id], 'open')` on a FAILED job stores `prState` `open` together with a non-null `prRefreshedAt`.
8. [integration] `setJobPrState([id], 'merged')` answers 0 and leaves `prState` null when the job is QUEUED again.
9. [integration] `touchJobPrRefresh([id])` on a FAILED job stores a non-null `prRefreshedAt` and leaves `prState` null.
10. [integration] `touchJobPrRefresh([id])` leaves `prRefreshedAt` null when the job is QUEUED again.

### US-004

1. [unit] When two jobs of one repo name the same pull request, `refresh()` calls `setJobPrState` exactly once, with both ids.
2. [unit] In that situation, `refresh()` reads the pull request from the forge exactly once.
3. [unit] When the forge answers that a job's pull request does not exist, `refresh()` calls `touchJobPrRefresh` with the job's id.
4. [unit] In that situation, `refresh()` never calls `setJobPrState`.
5. [unit] When reading the first of two pull requests throws, `refresh()` calls `touchJobPrRefresh` for the first job.
6. [unit] In that situation, `refresh()` still calls `setJobPrState` for the second job.
7. [unit] When no reader can be built for a repo with two jobs, `refresh()` calls `touchJobPrRefresh` with both ids.
8. [unit] In that situation, `refresh()` answers `failedRepos` 1.
9. [integration] With the forge stubbed to report a job's pull request as merged, after `FleetPrStateRefresher.refresh()` the route `GET /api/home` reports `attentionJobs` 0 for the job's project.
10. [unit] For one job with `prState` null whose pull request is open, `refresh()` answers `checked` 1, `changed` 1 and `failedRepos` 0.
11. [unit] For one job with `prState` `open` whose pull request is still open, `refresh()` answers `changed` 0.
12. [unit] In that situation, `refresh()` calls `setJobPrState` with the job's id and `open`.

### US-005

1. [integration] `POST /api/projects/:slug/fleet/jobs/:id/dismiss` on a FAILED job as a developer answers 200 with a non-null `attentionDismissedAt`.
2. [integration] That request leaves the job's `state` at `FAILED`.
3. [integration] That request stores the developer's id and `USER` in `attentionDismissedById` and `attentionDismissedByType`.
4. [integration] That request records exactly one audit entry with key `fleet.job.dismiss` for the job.
5. [integration] A second dismiss answers 200 with the `attentionDismissedAt` of the first.
6. [integration] Two dismiss requests sent at the same time for one FAILED job leave exactly one audit entry with key `fleet.job.dismiss`.
7. [integration] Dismiss on a COMPLETED job answers 409.
8. [integration] Dismiss as a project viewer answers 403.
9. [integration] Dismiss through a project the job does not belong to answers 404.
10. [integration] After a developer dismisses a project's only unresolved failure, `GET /api/home` reports `attentionJobs` 0 for that project to another member.
11. [unit] `dismiss` publishes one live job event for the job after its transaction.
12. [unit] `dismiss` on a job that is already dismissed publishes no live job event.

### US-006

1. [integration] `POST /api/projects/:slug/fleet/jobs/:id/undismiss` on a dismissed FAILED job answers 200 with `attentionDismissedAt` null.
2. [integration] That request records exactly one audit entry with key `fleet.job.dismiss` whose summary differs from the one dismissing recorded.
3. [integration] After that request, `GET /api/home` reports `attentionJobs` 1 for the project again.
4. [integration] Undismiss on a FAILED job that is not dismissed answers 200.
5. [integration] That request records no audit entry.
6. [integration] Undismiss on a COMPLETED job answers 409.
7. [integration] Undismiss as a project viewer answers 403.
8. [integration] Undismiss through a project the job does not belong to answers 404.
9. [unit] `undismiss` publishes one live job event for the job after its transaction.
10. [integration] With an approval policy that asks for `fleet.job.dismiss`, dismiss answers 202 with a pending request.
11. [integration] While that request is pending, the job's `attentionDismissedAt` is null.
12. [integration] When an approver approves that request, the job has a non-null `attentionDismissedAt`.
13. [integration] With the same policy, when an approver approves an undismiss request, the job has `attentionDismissedAt` null.
14. [integration] After `POST /api/projects/:slug/fleet/jobs/:id/requeue` on a dismissed FAILED job with `prState` `open`, the columns `prState`, `prRefreshedAt`, `attentionDismissedAt`, `attentionDismissedById` and `attentionDismissedByType` are all null.
15. [integration] Two undismiss requests sent at the same time for one dismissed job leave exactly one audit entry for undoing.

### US-007

1. [integration] `GET /api/projects/:slug/fleet/jobs/:id` for a job a user dismissed reports that user's display name in `attentionDismissedByName`.
2. [integration] For a job an agent dismissed, that route reports the agent's name in `attentionDismissedByName`.
3. [integration] That route reports `attentionDismissedByName` null for a dismissed job whose dismisser no longer exists.
4. [integration] The answer of `POST /api/projects/:slug/fleet/jobs/:id/dismiss` reports the dismisser's display name in `attentionDismissedByName`.
5. [integration] `GET /api/home` as a developer reports `canDismiss` true on a failed job row.
6. [integration] `GET /api/home` as a project viewer reports `canDismiss` false on the same row.
7. [integration] `GET /api/home` as a developer reports `canDismiss` false on a row whose `reason` is `blocked`.
8. [unit] With three failed rows of one project, `HomeService.snapshot` calls `PermissionService.canHoldKey` for `fleet.job.dismiss` once.

### US-008

1. [unit] `HomeNeedsYou` shows a Dismiss button on a job row whose `canDismiss` is true.
2. [unit] `HomeNeedsYou` shows no Dismiss button on a job row whose `canDismiss` is false.
3. [unit] The Dismiss button of a row has an accessible name that contains the row's job label.
4. [unit] The Dismiss button of a row is not inside the row's link.
5. [unit] Clicking Dismiss in `HomeNeedsYou` calls `dismiss` of `useFleetJobs` for the row's project slug with the row's job id.
6. [unit] `dismiss('j1')` of `useFleetJobs('web')` posts to `/projects/web/fleet/jobs/j1/dismiss`.
7. [unit] After a successful dismiss, `HomeNeedsYou` emits `dismissed` once.
8. [unit] When `HomeNeedsYou` emits `dismissed`, the home page requests `/home` a second time.
9. [unit] When the dismiss call answers a pending approval with `permissionKey` `fleet.job.dismiss`, `HomeNeedsYou` disables that row's Dismiss button.
10. [unit] In that situation, `HomeNeedsYou` shows the pending-approval message.
11. [unit] In that situation, `HomeNeedsYou` does not emit `dismissed`.
12. [unit] When `HomeNeedsYou` mounts with a held dismiss request that has been rejected, that row's Dismiss button is enabled.
13. [unit] When the dismiss call is refused, `HomeNeedsYou` shows the text `extractApiError` returns.
14. [unit] When the rows of `HomeNeedsYou` change after a held dismiss request was rejected, that row's Dismiss button is enabled again.
15. [unit] While the home page reloads after `dismissed`, it keeps showing the job rows.

### US-009

1. [unit] The job page shows a Dismiss button for each of a FAILED, an ESCALATED and a CRASHED job that is not dismissed when the viewer has `fleet.job.dismiss`.
2. [unit] The job page shows no Dismiss button when the viewer lacks `fleet.job.dismiss`.
3. [unit] The job page shows no Dismiss button for a COMPLETED job.
4. [unit] After a successful dismiss, the job page shows the dismissed note with the name from `attentionDismissedByName`.
5. [unit] The dismissed note shows a text without a name when `attentionDismissedByName` is null.
6. [unit] The dismissed note has no Undo button when the viewer lacks `fleet.job.dismiss`.
7. [unit] Clicking Undo calls `undismiss` of `useFleetJobs` with the job id.
8. [unit] `undismiss('j1')` of `useFleetJobs('web')` posts to `/projects/web/fleet/jobs/j1/undismiss`.
9. [unit] The dismissed note is gone once the undismiss answer has `attentionDismissedAt` null.
10. [unit] When the dismiss call answers a pending approval, the job page still shows the job and disables its Dismiss button.
11. [unit] When the undismiss call answers a pending approval with `permissionKey` `fleet.job.dismiss`, the job page still shows the dismissed note and disables its Undo button.
12. [unit] When a live update arrives after the held dismiss request was rejected, the job page enables the Dismiss button again.
13. [unit] The hint of the "Needs attention" filter on the Jobs page says in English that only the newest attempt of each run counts.
14. [unit] The Chinese hint of that filter says the same.
