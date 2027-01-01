# SPEC: The operator reruns CI that ran out of time

UI impact: changes

## Summary

koda watches the CI of the pull requests of a repository that has opted in. When a GitHub Actions run fails only because a job hit its time limit, the operator reruns the failed jobs once, follows the result, and records it in the action log. When the rerun fails too, or GitHub does not accept it, a global admin is told. It never reruns a job that really failed.

## Motivation

A CI job that hits its time limit is usually not broken: on 2026-12-13 the job `test` of a release pull request reached its 10 minutes because a version bump had emptied the cache, and the rerun passed in under 5. Today a person has to notice, open GitHub and press the button, and the pull request waits until then.

## Design

### Background

Applies to: background.

This is the fifth slice of the always-on operator: rules on a schedule, no model. The owner decided on 2026-12-31: the switch is per repository and off by default, and the first repository is a sandbox; every open pull request from a branch of the repository itself is watched, whoever opened it; a repository without the switch is not read at all; a run that also has a real failure is reported and not rerun.

How GitHub behaves was observed on real runs on the same day:

- A job that hits its time limit has the conclusion `cancelled`, not `timed_out`, and so has its run. Its check run carries the annotation `The job has exceeded the maximum execution time of 10m0s`.
- A job that a newer push replaced has `Canceling since a higher priority waiting request for ... exists` instead. After a person cancelled the run there is `The run was canceled by @name.`
- A job that depends on the timed-out one and checks its result ends as `failure`. It starts only after the timed-out job has ended.
- `POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs` answers 201 and starts the timed-out jobs and the jobs that depend on them again, as attempt 2 of the same run. Jobs that passed keep their result. While the run is still going it answers 403.

### Reading and rerunning on GitHub (US-001)

`GitHubAppClient` gains two mints beside `mintMergeToken`, with the same endpoint and error mapping:

- `mintCiReadToken(installationId, repoName)`: `actions`, `checks`, `pull_requests` and `metadata` read.
- `mintCiRerunToken(installationId, repoName)`: `actions` write and `metadata` read. It never leaves the API.

New `GithubCiRunsClient` in `apps/api/src/fleet/ci-runs/github-ci-runs.client.ts`, built on `FleetHttpClient`, with the headers and the base address that `GithubCiSecretsClient` uses:

```ts
export interface CiRunFacts {
  runId: string; workflow: string; headSha: string; attempt: number;
  status: string; conclusion: string | null; url: string; updatedAt: Date;
}
export interface CiJobFacts { id: string; name: string; conclusion: string | null; startedAt: Date | null; completedAt: Date | null }

listPullRequestRuns(token: string, owner: string, name: string, headSha: string): Promise<CiRunFacts[]>;
getRun(token: string, owner: string, name: string, runId: string): Promise<CiRunFacts | null>;
listJobs(token: string, owner: string, name: string, runId: string): Promise<CiJobFacts[]>;
listJobNotes(token: string, owner: string, name: string, jobId: string): Promise<string[]>;
rerunFailedJobs(token: string, owner: string, name: string, runId: string): Promise<boolean>;
```

- `listPullRequestRuns` reads `/actions/runs` with `head_sha`, `event=pull_request` and `per_page=100`, one page.
- `getRun` answers null on 404.
- `listJobs` reads `/actions/runs/{id}/jobs` with `filter=latest`, at most 10 pages of 100; more is a `provider_error`.
- `listJobNotes` reads `/check-runs/{job id}/annotations`, one page of 100, and answers the messages.
- `rerunFailedJobs` answers true for 201 and false for any other JSON answer. A request without an answer, a redirect or an unreadable body rejects, because GitHub may have taken the request.

A read answered with 403 rejects with `app_permissions_insufficient`, any other unexpected status or shape with `provider_error`, both as `RepoCheckException`. No message holds the token.

### The switch of a repository (US-002)

One migration, `20270304120000_fleet_ci_runs`, for US-002 and US-003 together. It adds to `FleetRepo`: `ciRerun Boolean @default(false)`, `ciRerunEnabledAt DateTime?` and `ciCheckedAt DateTime?`, and the table of the next section.

`PATCH /fleet/repos/:id/ci-rerun` with `{ enabled }`, built like the route `mission-merge`: the new global key `fleet.repo.ci.rerun`, risk `critical`, through the approval gate with the variant `rest:fleet-repos.ci-rerun`. `FleetReposService.configureCiRerun(principal, id, dto)`:

- Enabling needs a GitHub repository with an App installation, else 422 with the reason `github app required`.
- Enabling mints a rerun token before anything is written, to find out whether the App may rerun. When that rejects with `app_permissions_insufficient`, the answer is 422 with the reason `the GitHub App needs the permission Actions: write`. The token is dropped. Any other failure of the mint is passed on.
- Enabling stores `ciRerun` true, `ciRerunEnabledAt` now and `ciCheckedAt` null; disabling stores false and two nulls. Disabling is always allowed. The stored CI runs of the repository stay; they are not reported while the switch is off, nor after it was turned on again.
- A switch that already has the value writes nothing and records nothing. Else one audit entry with the key, resource type `fleet-repo`, the repository's project and the summary `CI rerun allowed` or `CI rerun disallowed`, in the transaction of the write, which locks the row with `lockById`.

The 422 is a `CiRerunException`, `fleet.ciRerun` in both languages. `FleetRepoDto` gains `ciRerun: boolean`.

### The table of CI runs (US-002, US-003)

New table `FleetCiRun`: `id` (cuid), `repoId` (relation to `FleetRepo`, cascade), `runId String`, `workflow String`, `prNumber Int`, `headSha String`, `url String`, `timedOutJobs String[]`, `blockedBy String?`, `endedAt DateTime`, `attempt Int`, `status String`, `conclusion String?`, `rerunRequestedAt DateTime?`, `clearedAt DateTime?`, `createdAt DateTime @default(now())`. Unique `[repoId, runId]`, index `[clearedAt]`.

A row is a run that ended badly at its first attempt and was looked at. A run without a timed-out job gets a row too, with an empty `timedOutJobs`: it is never reported, and its jobs are not read again.

### Stored CI runs (US-003)

`ICiRunRepository` behind `CI_RUN_REPOSITORY`, implemented by `PrismaCiRunRepository`, a deliberate exception to `AbstractPrismaRepository` like `PrismaOperatorRepository`:

- `listWatchedRepos()`: the repositories with `ciRerun`, provider `github`, an installation and a project that is not deleted, by id.
- `findOpen(repoId)`: the rows without `clearedAt`. `knownRunIds(repoId, runIds)`: those of the ids that have a row.
- `insert(row): Promise<boolean>`: false, changing nothing, when the run has a row.
- `updateSeen(id, { attempt, status, conclusion })`, `clear(ids, now)`, `markChecked(repoId, now)`, `pruneCleared(before): Promise<number>`.

The stories that read rows for the check, the claim and the outcome add their own methods to it. The token is private: `CiRunsCoreModule` exports services only, and `CiRunsModule` provides the repository again for itself, as `CiSyncModule` does.

`classifyCiRun(jobs)` in `ci-run.domain.ts` is a pure function over the jobs, each with its notes, and answers `{ timedOutJobs: string[]; blockedBy: 'failure' | 'cancelled' | null }`:

1. A job is timed out when its conclusion is `timed_out`, or is `cancelled` with a note that begins with `The job has exceeded the maximum execution time of`.
2. Without a timed-out job the answer is an empty list and null.
3. `blockedBy` is `cancelled` when a note of any job begins with `The run was canceled by`: a person stopped the run.
4. Else it is `failure` when a job with the conclusion `failure` has no start time, or started before the last timed-out job ended. A job that started later is a consequence of the timeout and does not count.
5. Else it is null.

### Watching (US-004, US-005)

New `CiRunPoller` in `apps/api/src/fleet/ci-runs/ci-run.poller.ts`, `@SystemWriter('system.ci.watch')`, a timer of its own like `OperatorTicker`: every `ciPollSec`, not with `sweepEnabled` false, and never two passes at once. `IFleetConfig` gains `ciPollSec` from `FLEET_CI_POLL_SEC`, 300 when absent, validated in `env.validation.ts` from 60 to 3600. All its writes are bookkeeping under the new reason `fleet.ci-watch`.

`poll(now)` handles the watched repositories one after the other. For one repository:

1. Mint a read token and call `GitHubAppClient.listOpenPullRequests`. Only pull requests whose `headRepoFullName` is the repository itself, compared without case, count. A fork never does.
2. Read the runs of each of their head commits.
3. For each run that is `completed` with the conclusion `cancelled`, `failure` or `timed_out`, at attempt 1, updated after `ciRerunEnabledAt`, and without a row: read its jobs, read the notes of the jobs that are `cancelled`, classify, and insert the row with `endedAt` the run's update time.
4. For each open row whose run was not read in step 2, read the run with `getRun`. So a rerun that ended just before its pull request was merged or got a new commit is not lost.
5. Store the attempt, status and conclusion of each open row whose run was read in step 2 or 4. When the attempt is above 1, the status `completed` and the conclusion `success`, clear the row as well.
6. Clear each open row whose run was not read in step 2: the pull request was closed, or got a new commit. `listOpenPullRequests` answers at most 100; when it answers 100, only a row whose run does not exist any more is cleared, because an absent pull request then proves nothing.
7. Store `ciCheckedAt`.

After the repositories a pass deletes the rows that were cleared more than 30 days ago. US-004 does the steps 1, 2, 3 and 7; US-005 does the rest.

### The check (US-006)

`ATTENTION_KINDS` gains `ci_timed_out` at its end, and with it the operator gains a ninth check. `SUBJECT_TYPES` gains `ci_run`.

New `CiTimeoutReader`, `read(projectId: string | null, now: Date): Promise<{ timeouts: CiTimeout[]; partial: boolean }>`, in `CiRunsCoreModule`, which has no forge client and which `DashboardModule` imports. It answers the rows without `clearedAt` that have a timed-out job, whose repository has the switch on and a project that is not deleted, and whose `endedAt` is after `ciRerunEnabledAt`, at most `CI_TIMEOUTS_MAX`, 200, the oldest first. `partial` is true when 200 came back, or when a watched repository was not checked for three times `ciPollSec`, counted from `ciRerunEnabledAt` while `ciCheckedAt` is null. Then the check says that not every item could be checked, and closes nothing.

`FleetDashboardService` takes the reader as a further constructor parameter, the last one, and reads it in both scopes; a read that rejects fails the whole read, as for heartbeats. `AttentionInput` gains `ciTimeouts`. New `ciTimeoutItems` answers for each: key `ci_timed_out:<row id>`, subject type `ci_run`, subject id the row id, subject name `<workflow> on #<pr number>`, the project's slug, `since` the `endedAt`, and the new field

```ts
ciRun?: { repo: string; prNumber: number; url: string; jobs: string[]; blockedBy: 'failure' | 'cancelled' | null; state: 'timed_out' | 'rerunning' | 'failed_again' };
```

`state` is `timed_out` at attempt 1, `rerunning` at a higher attempt that is not completed, else `failed_again`. The severity is `error` for `failed_again` and `warning` otherwise. The digest calls the check `CI time limits`.

### Claiming and sending a rerun (US-007)

New `CiRerunService` in `apps/api/src/fleet/ci-runs/ci-rerun.service.ts`:

- `prepare(id: string): Promise<PreparedCiRerun | null>`, outside a transaction. It answers null without a call to GitHub when the stored row cannot be claimed. Else, with a read token, it reads the pull request with `GitHubAppClient.getPullRequest` and the run with `getRun`. It answers null when the pull request does not exist, is not open or has another head commit, or when the run is gone, is not `completed` or is above attempt 1: a person was faster, and rerunning a replaced commit could cancel the newer run. Else it mints a rerun token. `PreparedCiRerun` is `{ id, projectId, subjectName, owner, name, runId, prNumber, repo, url, jobs, token: string | null }`, with `subjectName` `<workflow> on #<pr number>` and `repo` `<owner>/<name>`. `token` is null when the mint rejects with `app_permissions_insufficient`; every other rejection is passed on.
- `claim(id: string, now: Date): Promise<boolean>`, for a caller that holds the transaction. It locks the row, stores `rerunRequestedAt` and answers true, only when the row can be claimed: it is not cleared, is at attempt 1, has a timed-out job, has no `blockedBy` and no `rerunRequestedAt`, and its repository has the switch on. Else it answers false and writes nothing. `rerunRequestedAt` stays for as long as the row does, so a run is never rerun twice, also after the action log was purged.
- `send(prepared): Promise<'sent' | 'refused'>`. Without a token it is `refused`. Else it calls `rerunFailedJobs` once and nothing else: true is `sent`, false is `refused`. A push between `prepare` and `send` is accepted.

The token is never logged and never stored.

### Starting a rerun (US-008)

`OPERATOR_ACTION_KINDS` gains `rerun_ci` at its end; its switch is on without a row, because the repository's own switch is off. `OPERATOR_ACTION_OUTCOMES` gains `passed`, `failed_again`, `not_rerun` and `superseded`; `failed_again` and `not_rerun` are failures. The evidence is `RerunCiEvidence`, `{ repo, prNumber, url, jobs }`.

`OperatorActions` takes `CiRerunService` as a further constructor parameter, the last one. When the check `ci_timed_out` is on, `run` starts a rerun for each item of that kind with the state `timed_out` and no `blockedBy`, after the restarts. While the switch `rerun_ci` is off, by `listSwitches`, it calls nothing of `CiRerunService`. For each item:

1. `prepare`. When it answers null, nothing happens. When it rejects, the error is logged, nothing is stored, and the next run tries again: an outage of GitHub does not use up the one rerun.
2. In a transaction of its own: `lockSwitch('rerun_ci')`; `claim`; `create` with the key `rerun_ci:<row id>`, the `subjectId` the row id, the prepared `subjectName` and project, and the evidence; one audit entry, `system.operator.act`, resource type `ci-run`, resource id the row id, summary `rerun requested`. When the switch is off or `claim` answers false nothing is stored, and when `create` answers null the transaction is rolled back.
3. `send`, only after that commit. A crash in between loses the rerun and never doubles it. When `send` rejects, the error is logged and the action stays pending, because GitHub may have taken the request.

### Following a rerun (US-009)

`CiRerunService.outcome(id: string, startedAt: Date): Promise<CiRerunOutcome | null>` answers from what the poller stored, never from GitHub. The rows apply in this order:

| The stored run | Outcome |
|---|---|
| has an attempt above 1, `completed` and `success` | `passed` |
| has an attempt above 1, `completed` and a conclusion other than `cancelled` | `failed_again` |
| does not exist, is cleared, or its repository has the switch off or a deleted project | `superseded` |
| has an attempt above 1 and is `completed`, so it ran out of time again | `failed_again` |
| is at attempt 1, and `ciCheckedAt` is at least 5 minutes after `startedAt` | `not_rerun` |
| anything else | null, the action stays pending |

So nothing is decided while GitHub cannot be read. `OperatorActions` settles a pending `rerun_ci` with it, through one method: `finish`, `recordOperatorEvent` and one audit entry with the resource type `ci-run` and the summary `rerun: <outcome>`, in a transaction of its own. The same method finishes an action as `not_rerun` at once when `send` answered `refused`.

### Telling a person (US-010)

The event `fleet_operator_action` is also recorded for `failed_again` and `not_rerun`, wherever such an action is finished. `passed` and `superseded` send nothing; the action log and the digest show them. The payload has the project and `repo`; `requestedById` and `requestedByType` are null for this kind.

`OperatorActionSubscriber` delivers both to every global admin, category `FLEET_HEALTH`, link `/admin/operator`, the parameters `repo` and `run` (the subject name):

| Outcome | Kind | Title |
|---|---|---|
| `failed_again` | `operator_ci_failed_again` | `CI failed again after a rerun on <repo>` |
| `not_rerun` | `operator_ci_not_rerun` | `Operator could not rerun CI on <repo>` |

When the project is deleted nothing is sent.

### The log and the digest (US-011)

`OperatorActionDto` gains `url: string | null` and `ciJobs: string[] | null`, from the evidence of a `rerun_ci`, null for the other kinds.

`TelegramDigestActionCounts` gains `ciPassed`. The line gains the part `1 CI run passed after a rerun`, in the plural `2 CI runs passed after a rerun`, between the restarted runners and the failures. `failed_again` and `not_rerun` count as `failed`; `superseded` is not counted.

### The switch in the web (US-012)

The mock is `.nax/features/operator-ci-rerun/mocks/ci-rerun.html`. Where the mock and this text differ, this text decides.

New `RepoCiRerun.vue`, built like `RepoMissionMerge.vue`, on `/admin/fleet/repos` and on the project's page of repositories, at the same places and under the same conditions, with the key `fleet.repo.ci.rerun`. Label `Rerun CI after a timeout`. The hint says that koda reruns the failed jobs of a pull request's GitHub Actions run once when a job hit its time limit, that this uses CI minutes, and that the GitHub App needs the permission Actions: write.

### The Operator page in the web (US-013)

- `attentionMessage` words `ci_timed_out` by its state, with the names of the jobs: hit the time limit; rerunning; failed again after a rerun. At `timed_out` a second line says why it is not rerun: another job failed, or a person cancelled the run. At most three names are shown, then how many more.
- `attentionLink` answers `ciRun.url` for a `ci_run`, only when it begins with `https://`, else null.
- The check `ci_timed_out` and the action `rerun_ci` have a name and a sentence.
- A row of the action log for `rerun_ci` links to `url` under the same rule, and has one sentence per outcome with the job names. `FAILED_ACTION_OUTCOMES` gains the two failures.
- The two kinds of notification have words. All of it is in both languages.

### The CLI (US-014)

`koda fleet status` words `ci_timed_out` with the state, the job names and the reason it is not rerun.

### Failure Handling

Applies to: US-004, US-006, US-008, US-009.

- When reading one repository fails, the error is logged as a warning without the token, its rows and `ciCheckedAt` stay as they are, and the next repository is read (US-004).
- When a repository cannot be read for three intervals, the check is partial and its findings stay open (US-006).
- When starting or settling one rerun fails, its transaction is rolled back, the error is logged, and the others go on (US-008, US-009).

### Integration

Applies to: US-002, US-004, US-006, US-008, US-010.

Symbols this feature changes. The baselines only locate the code:

- **`FleetDashboardService`**. Baseline: eight constructor parameters. Target: `CiTimeoutReader` as the ninth (US-006).
- **`OperatorActions`**. Baseline: eight constructor parameters. Target: `CiRerunService` as the ninth (US-008).
- **`AttentionInput`**. Target: also `ciTimeouts` (US-006).
- **`OPERATOR_ACTION_EVENT_OUTCOMES_OF`**. Target: `rerun_ci` with no outcome in US-008, and with `failed_again` and `not_rerun` in US-010.
- **`IFleetRepoRepository`**. Target: also `updateCiRerun(id, { ciRerun, ciRerunEnabledAt })`, which sets `ciCheckedAt` to null (US-002).
- **`NEW_KEY_SCOPES`**. Target: also `fleet.repo.ci.rerun` with `global` (US-002) and `system.ci.watch` with `any` (US-004).
- **`BOOKKEEPING_REASONS`**. Target: also `fleet.ci-watch` (US-004).
- **`OperatorModule`** imports `CiRunsModule`, which exports `CiRerunService` (US-008). **`FleetModule`** imports `CiRunsModule` (US-004).

Used as they are: `FleetHttpClient`, `RepoCheckException`, `listOpenPullRequests`, `ApprovalRouteGate`, `routeCommand`, `AuditRecorder`, `bookkeeping`, `runAsSystemWriter`, `OutboxService`, `NotificationWriter`, `planFindings`, `extractApiError`.

## Out of Scope

- GitLab. The switch is refused for a GitLab repository, whose groups have a rule of their own against automatic retries.
- Rerunning a job that really failed, that a person cancelled, or that a newer push replaced.
- Rerunning a run more than once, and rerunning a second or later attempt.
- CI of a fork, of a push to a branch, of a schedule and of a release tag. Only runs of the event `pull_request` count.
- Reporting timeouts of repositories that did not opt in.
- CI systems other than GitHub Actions, and commit statuses.
- Raising a job's time limit, and explaining why a job was slow.
- Reacting to GitHub webhooks. koda asks GitHub on a timer.
- A button that reruns CI by hand, and CLI commands for the switch or the actions.
- Granting the GitHub App the permission Actions: write. The owner does it on GitHub.
- Unreleased and undeployed work, and processes that a job left behind.
- Editing `.nax/`, the guides and the changeset file. A person does that after the run, no story does.
- US-004 only: more than one API process running the poller. The unique run id and `rerunRequestedAt` keep a run from being rerun twice.
- US-008 only: sending a rerun again when the API stopped between the commit and the call. The action becomes `not_rerun`.
- US-009 only: telling apart why the second attempt was cancelled while the pull request kept its commit. It counts as `failed_again`, also when a person cancelled it.
- US-005 only: clearing the rows of merged pull requests of a repository with 100 or more open ones. They stay open until a pass sees fewer.

## Stories

Fourteen stories, one capability: a CI run that ran out of time is noticed, rerun once and followed to its end.

### US-001: Read and rerun GitHub Actions runs

Workdir: `apps/api`

No dependencies.

Add the two mints and the client.

### US-002: Switch CI rerun on for a repository

Workdir: `apps/api`

Depends on US-001.

Add the migration with all of its parts, the route, the key and the field of the answer. Run `bun run generate:spec` at the repository root.

### US-003: Store and classify CI runs

Workdir: `apps/api`

Depends on US-002.

Add the domain file with the classification, the repository and its core module.

### US-004: Watch the CI of pull requests

Workdir: `apps/api`

Depends on US-001, US-003.

Add the poller with finding and storing new runs, its timer, its setting, its system key and its module.

### US-005: Follow the stored CI runs

Workdir: `apps/api`

Depends on US-004.

Add reading open rows again, storing what changed, clearing and deleting old rows.

### US-006: Report a CI run that ran out of time

Workdir: `apps/api`

Depends on US-003, US-005.

Add the reader, the kind with its item, and the name in the digest. Run `bun run generate:spec` at the repository root.

### US-007: Claim and send a rerun

Workdir: `apps/api`

Depends on US-001, US-004.

Add `CiRerunService` with `prepare`, `claim` and `send`, exported by `CiRunsModule`.

### US-008: Rerun a timed-out CI run

Workdir: `apps/api`

Depends on US-006, US-007.

Add the kind, the outcomes and the evidence, and the start in `OperatorActions`. Run `bun run generate:spec` at the repository root.

### US-009: Follow a rerun to its end

Workdir: `apps/api`

Depends on US-008.

Add `outcome`, the settling in `OperatorActions`, and finishing a refused rerun at once.

### US-010: Tell a person when a rerun did not help

Workdir: `apps/api`

Depends on US-009.

Record the event for the two failures, parse it, and add the drafts and the delivery.

### US-011: Show reruns in the log and the digest

Workdir: `apps/api`

Depends on US-009.

Add the two fields and the count. Run `bun run generate:spec` at the repository root.

### US-012: Switch CI rerun on in the web

Workdir: `apps/web`

Depends on US-002.

Add the component, the call and the words in both languages.

### US-013: Show reruns on the Operator page

Workdir: `apps/web`

Depends on US-006, US-010, US-011.

Add the words, the links and the failures in both languages.

### US-014: Word CI timeouts in the CLI

Workdir: `apps/cli`

Depends on US-006.

Run `bun run generate:cli` at the repository root before the work, so that the types know the new field.

### Context Files

**US-001**
- `apps/api/src/fleet/git-broker/github-app-client.ts` — the mints and how answers are mapped
- `apps/api/src/fleet/ci-sync/github-ci-secrets.client.ts` — a small client of its own on `FleetHttpClient`
- `apps/api/src/fleet/git-broker/fleet-http-client.ts` — what a request answers and when it rejects

**US-002**
- `apps/api/src/fleet/repos/fleet-repos.service.ts` — `configureMissionMerge` is the model
- `apps/api/src/fleet/repos/fleet-repos.controller.ts` — the route `mission-merge`
- `apps/api/src/fleet/repos/prisma-fleet-repo.repository.ts` — the writes of a switch; the gated command is in `fleet-repo-route.commands.ts` beside it
- `apps/api/src/permissions/catalog.ts` — key scopes and the risk
- `apps/api/src/fleet/repos/domain/fleet-repo.domain.ts` — the record and the repository; the answer is in `dto/fleet-repo.dto.ts` beside it

**US-003**
- `apps/api/src/fleet/operator/prisma-operator-action.repository.ts` — such a store with a row lock
- `apps/api/src/fleet/ci-sync/ci-sync-core.module.ts` — a core module without a forge client
- `apps/api/prisma/schema.prisma` — `FleetRepo` and the table of US-002

**US-004**
- `apps/api/src/fleet/operator/operator.ticker.ts` — a timer with a guard and a system writer
- `apps/api/src/config/fleet.config.ts` — the settings
- `apps/api/src/action-context/audit-coverage.reasons.ts` — the reasons
- `apps/api/src/fleet/ci-runs/github-ci-runs.client.ts` — created by US-001
- `apps/api/src/fleet/ci-runs/ci-run.domain.ts` — created by US-003

**US-005**
- `apps/api/src/fleet/ci-runs/ci-run.poller.ts` — created by US-004
- `apps/api/src/fleet/ci-runs/prisma-ci-run.repository.ts` — created by US-003
- `apps/api/src/fleet/ci-runs/github-ci-runs.client.ts` — created by US-001

**US-006**
- `apps/api/src/fleet/dashboard/attention-heartbeats.ts` — such an item; `attention-rules.ts` beside it joins the rules
- `apps/api/src/fleet/dashboard/dashboard.service.ts` — the reads and partial kinds
- `apps/api/src/fleet/dashboard/dashboard.types.ts` — kinds and the item
- `apps/api/src/telegram/telegram-digest.builder.ts` — the names of the checks
- `apps/api/src/fleet/ci-runs/prisma-ci-run.repository.ts` — created by US-003; `ci-runs-core.module.ts` beside it

**US-007**
- `apps/api/src/fleet/git-broker/github-app-client.ts` — `getPullRequest` and the mints
- `apps/api/src/fleet/ci-runs/github-ci-runs.client.ts` — created by US-001
- `apps/api/src/fleet/ci-runs/prisma-ci-run.repository.ts` — created by US-003
- `apps/api/src/fleet/operator/prisma-operator.repository.ts` — a row lock

**US-008**
- `apps/api/src/fleet/operator/operator-actions.ts` — how a restart is started and settled
- `apps/api/src/fleet/operator/domain/operator-action.domain.ts` — kinds, outcomes and evidence
- `apps/api/src/notifications/fleet/fleet-notification-events.ts` — the outcomes per kind
- `apps/api/src/fleet/ci-runs/ci-rerun.service.ts` — created by US-007

**US-009**
- `apps/api/src/fleet/operator/operator-actions.ts` — `settleRestart`
- `apps/api/src/fleet/ci-runs/ci-rerun.service.ts` — created by US-007
- `apps/api/src/fleet/ci-runs/prisma-ci-run.repository.ts` — created by US-003

**US-010**
- `apps/api/src/notifications/fleet/fleet-notification-events.ts` — the payload and its parser
- `apps/api/src/notifications/fleet/fleet-notification-drafts.ts` — the drafts of an action
- `apps/api/src/notifications/fleet/operator-action.subscriber.ts` — the delivery
- `apps/api/src/fleet/operator/operator-actions.ts` — where the event is recorded

**US-011**
- `apps/api/src/fleet/operator/dto/operator-action.dto.ts` — the row of the log
- `apps/api/src/telegram/telegram-digest.builder.ts` — the line
- `apps/api/src/telegram/prisma-telegram-digest.repository.ts` — the counts

**US-012**
- `apps/web/components/fleet/RepoMissionMerge.vue` — the model
- `apps/web/composables/useFleetRepos.ts` — `setMissionMerge`; the type `FleetRepo` is in `apps/web/lib/fleet-types.ts`
- `apps/web/pages/admin/fleet/repos.vue` — a place of the switch
- `apps/web/pages/[project]/repos.vue` — the other place
- `.nax/features/operator-ci-rerun/mocks/ci-rerun.html` — the mock

**US-013**
- `apps/web/lib/fleet-dashboard.ts` — words and links of an item
- `apps/web/lib/fleet-dashboard-types.ts` — the types of an item
- `apps/web/lib/fleet-operator-types.ts` — the types of the page
- `apps/web/components/fleet/operator/ActionList.vue` — the log
- `.nax/features/operator-ci-rerun/mocks/ci-rerun.html` — the mock

**US-014**
- `apps/cli/src/commands/fleet-status.ts` — the words

### Creates

**US-001**
- `apps/api/src/fleet/ci-runs/github-ci-runs.client.ts` — the client
- `apps/api/src/fleet/ci-runs/github-ci-runs.client.spec.ts` — its tests

**US-002**
- `apps/api/prisma/migrations/20270304120000_fleet_ci_runs/migration.sql` — the columns and the table
- `apps/api/src/fleet/repos/dto/update-ci-rerun.dto.ts` — the body
- `apps/api/src/fleet/repos/ci-rerun.exception.ts` — the refusal
- `apps/api/src/fleet/repos/fleet-repos.ci-rerun.spec.ts` — the service
- `apps/api/test/integration/fleet/fleet-repo-ci-rerun-route.integration.spec.ts` — the route

**US-003**
- `apps/api/src/fleet/ci-runs/ci-run.domain.ts` — records, token and classification
- `apps/api/src/fleet/ci-runs/ci-run.domain.spec.ts` — the classification
- `apps/api/src/fleet/ci-runs/prisma-ci-run.repository.ts` — the store
- `apps/api/src/fleet/ci-runs/ci-runs-core.module.ts` — the store without a forge client
- `apps/api/test/integration/fleet/ci-runs/ci-run-repository.integration.spec.ts` — the store against PostgreSQL

**US-004**
- `apps/api/src/fleet/ci-runs/ci-run.poller.ts` — the pass
- `apps/api/src/fleet/ci-runs/ci-runs.module.ts` — the client and the poller
- `apps/api/test/integration/fleet/ci-runs/ci-run-poller.integration.spec.ts` — passes against PostgreSQL with a fake GitHub

**US-005**
- `apps/api/test/integration/fleet/ci-runs/ci-run-follow.integration.spec.ts` — rows that change and end

**US-006**
- `apps/api/src/fleet/ci-runs/ci-timeout.reader.ts` — the read of the dashboard
- `apps/api/src/fleet/dashboard/attention-ci-timeouts.ts` — the item
- `apps/api/src/fleet/dashboard/attention-ci-timeouts.spec.ts` — its tests
- `apps/api/test/integration/fleet/ci-runs/ci-timeout-check.integration.spec.ts` — a timeout that becomes a finding

**US-007**
- `apps/api/src/fleet/ci-runs/ci-rerun.service.ts` — claim and send
- `apps/api/src/fleet/ci-runs/ci-rerun.service.spec.ts` — its tests
- `apps/api/test/integration/fleet/ci-runs/ci-rerun-claim.integration.spec.ts` — the claim against PostgreSQL

**US-008**
- `apps/api/test/integration/fleet/operator/operator-rerun-ci.integration.spec.ts` — a timed-out run that is rerun

**US-010**
- `apps/api/test/integration/notifications/operator-ci-notifications.integration.spec.ts` — a failed rerun that becomes a notification

**US-012**
- `apps/web/components/fleet/RepoCiRerun.vue` — the switch
- `apps/web/tests/components/repo-ci-rerun.spec.ts` — its tests

### Modifies

**US-002**
- `apps/api/src/permissions/catalog.spec.ts` — its closed lists of key scopes, risks and critical keys gain `fleet.repo.ci.rerun` with `global` and `critical`.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — the snapshot holds every key for every role. It gains the rows of `fleet.repo.ci.rerun`, equal to those of `fleet.repo.mission.merge`.
- `apps/api/src/approvals/approval-openapi.contract.spec.ts` — it pins the list and the number, 189, of the gated operations. The list gains the new write, and the number is 190.
- `apps/api/test/integration/permissions/permission-contract.integration.spec.ts` — it pins 189 gated routes. The number is 190.
- `apps/api/src/fleet/repos/fleet-repo-route.commands.spec.ts` — its closed list of variants gains `rest:fleet-repos.ci-rerun`.
- `apps/api/test/integration/fleet/thread-worktree-cleanup-migration.integration.spec.ts` — it creates a `FleetRepo` in a schema that stops at an older migration. It also applies the new migration, as it does for `missionMerge`.
- `apps/api/test/integration/fleet/thread-worktree-spec-refusal-migration.integration.spec.ts` — it creates a `FleetRepo` in a schema that stops at an older migration. It also applies the new migration, as it does for `missionMerge`.
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — the lifecycle test of all endpoints lacks the route. It gains a good and a refused case.

**US-004**
- `apps/api/src/common/test-helpers/fleet-config.ts` — the complete test configuration gains `ciPollSec: 300`.
- `apps/api/src/permissions/catalog.spec.ts` — its closed list of key scopes gains `system.ci.watch` with `any`.
- `apps/api/src/permissions/system-writer.decorator.spec.ts` — its closed list of system writers gains `CiRunPoller` with `system.ci.watch`, and the pinned number grows from 65 to 66.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — the snapshot gains the rows of `system.ci.watch`.
- `apps/api/src/action-context/audit-coverage.bookkeeping.spec.ts` — `EXPECTED_REASON_IDS` is a closed list. It gains `fleet.ci-watch`.

**US-006**
- `apps/api/src/fleet/dashboard/attention-heartbeats.spec.ts` — it pins `OPERATOR_CHECK_IDS` as eight entries with `job_long` last, and builds a complete `AttentionInput`. The list has nine entries with `ci_timed_out` last, and the input gains an empty `ciTimeouts`.
- `apps/api/src/fleet/dashboard/attention-rules.spec.ts` — its complete `AttentionInput` gains an empty `ciTimeouts`.
- `apps/api/src/fleet/dashboard/dashboard.service.spec.ts` — it builds the service with eight arguments. Each gains a reader that answers no timeouts and `partial` false, and the expectations stay the same.
- `apps/api/src/telegram/telegram-digest.builder.spec.ts` — it goes through the names of all checks. It gains `CI time limits`.

**US-008**
- `apps/api/src/fleet/operator/operator-actions.spec.ts` — it builds `OperatorActions` with eight arguments. It gains a ninth, and its expectations stay the same.
- `apps/api/test/integration/fleet/operator/operator-action-repository.integration.spec.ts` — it pins the switches of an empty table as two entries. `rerun_ci`, on, joins at the end.
- `apps/api/test/integration/fleet/operator/operator-actions-api.integration.spec.ts` — it answers the switches of an empty table. `rerun_ci`, on, joins at the end.
- `apps/api/test/integration/fleet/operator/operator-reads.integration.spec.ts` — it compares the whole overview. Its `actions` gain `rerun_ci`, on.

**US-010**
- `apps/api/src/notifications/fleet/fleet-notification-events.spec.ts` — it goes through the kinds and outcomes the parser takes. It gains `rerun_ci` with its two outcomes.

**US-011**
- `apps/api/src/fleet/fleet-openapi.contract.spec.ts` — it pins the properties of `OperatorActionDto` as a closed list of ten. The list gains `ciJobs` and `url`.
- `apps/api/src/telegram/telegram-digest.builder.spec.ts` — its fake `actionCounts` gains `ciPassed` 0, and every other digest stays the same.
- `apps/api/test/integration/telegram/telegram-digest.integration.spec.ts` — it compares the whole answer of `actionCounts`. That gains `ciPassed`.
- `apps/api/test/integration/fleet/operator/operator-actions-api.integration.spec.ts` — it compares whole rows of the log. A stop and a restart gain `url` null and `ciJobs` null.

**US-012**
- `apps/web/tests/helpers/mount-sfc.ts` — its closed list of components gains `FleetRepoCiRerun`.
- `apps/web/tests/pages/project-repos-page.spec.ts` — its table of stubbed components gains `FleetRepoCiRerun`.
- `apps/web/tests/pages/admin-fleet-repos.spec.ts` — its list of mounted components gains `FleetRepoCiRerun`.

**US-013**
- `apps/web/tests/i18n/fleet-locale-parity.spec.ts` — its closed lists gain the action `rerun_ci`, its outcomes and the words of `ci_timed_out`.
- `apps/web/tests/i18n/notifications-fleet-kinds-locale-parity.spec.ts` — its closed list of kinds gains the two kinds with their parameters.
- `apps/web/tests/components/fleet-operator-check-list.spec.ts` — it goes through the known checks and their names. It gains `ci_timed_out`.

### Seams

- S-1: `CiRunPoller.poll` reaches `GithubCiRunsClient` of US-001 and `classifyCiRun` of US-003, and stores a row (US-004).
- S-2: a stored row becomes an open finding through `OperatorTicker.run` (US-006).
- S-3: `OperatorTicker.run` reaches `prepare`, `claim` and `send` of US-007, and through them `rerunFailedJobs` of US-001 (US-008).
- S-4: a second attempt stored by the poller settles the action through `OperatorTicker.run` (US-009).
- S-5: an action settled as `failed_again` reaches an admin as a notification (US-010).

## Acceptance Criteria

### US-001

1. [unit] `mintCiReadToken` asks GitHub for exactly `actions`, `checks`, `pull_requests` and `metadata` with `read`, for the one repository.
2. [unit] `mintCiRerunToken` asks GitHub for exactly `actions` with `write` and `metadata` with `read`, for the one repository.
3. [unit] `mintCiRerunToken` rejects with the reason `app_permissions_insufficient` when GitHub answers 422.
4. [unit] `listPullRequestRuns` requests `/repos/acme/web/actions/runs` with `head_sha`, `event=pull_request` and `per_page=100`, and answers each run's id, workflow name, commit, attempt, status, conclusion, `html_url` and update time.
5. [unit] `getRun` answers null when GitHub answers 404.
6. [unit] `listJobs` requests `filter=latest` and answers the jobs of both pages when the first page has 100.
7. [unit] `listJobs` rejects with `provider_error` when the tenth page has 100 jobs.
8. [unit] `listJobNotes` requests `/repos/acme/web/check-runs/<job id>/annotations` and answers the messages in order.
9. [unit] `rerunFailedJobs` sends one `POST` to `/repos/acme/web/actions/runs/<run id>/rerun-failed-jobs` and answers true for 201.
10. [unit] `rerunFailedJobs` answers false when GitHub answers 403.
11. [unit] `rerunFailedJobs` rejects when the HTTP client rejects with `provider_unreachable`.
12. [unit] `listPullRequestRuns` rejects with `app_permissions_insufficient` when GitHub answers 403.
13. [unit] `listPullRequestRuns` rejects with `provider_error` when GitHub answers 200 without a list `workflow_runs`.

### US-002

1. [integration] `PATCH /fleet/repos/:id/ci-rerun` with `{ enabled: true }` by a user who holds `fleet.repo.ci.rerun` globally answers 200 with `ciRerun` true.
2. [integration] That request stores `ciRerun` true, `ciRerunEnabledAt` set and `ciCheckedAt` null.
3. [integration] The request with `{ enabled: false }` stores `ciRerun` false and `ciRerunEnabledAt` null.
4. [integration] The request answers 403 to a user without the key.
5. [integration] The request of an agent that holds the key answers 202, and `ciRerun` stays false.
6. [unit] `configureCiRerun` with `enabled` true rejects with 422 and the reason `github app required` for a GitLab repository, and for a GitHub repository without an installation.
7. [unit] `configureCiRerun` with `enabled` true rejects with 422 and the reason `the GitHub App needs the permission Actions: write`, and does not call `updateCiRerun`, when `mintCiRerunToken` rejects with `app_permissions_insufficient`.
8. [unit] `configureCiRerun` with `enabled` true passes on a `provider_unreachable` of `mintCiRerunToken`.
9. [unit] `configureCiRerun` with `enabled` false does not call `mintCiRerunToken`.
10. [unit] `configureCiRerun` records one audit entry `fleet.repo.ci.rerun` with the summary `CI rerun allowed` in the transaction of the write.
11. [unit] `configureCiRerun` with the value the repository already has calls neither `updateCiRerun` nor the audit recorder.
12. [unit] `FleetRepoDto.from` answers `ciRerun` false for a record without the field.
13. [unit] The catalog entry of `fleet.repo.ci.rerun` has the scope `global` and the risk `critical`.

### US-003

1. [unit] `classifyCiRun` lists a `cancelled` job with the note `The job has exceeded the maximum execution time of 10m0s` as timed out, with `blockedBy` null.
2. [unit] `classifyCiRun` lists a job with the conclusion `timed_out` and no note as timed out.
3. [unit] `classifyCiRun` answers an empty list for a `cancelled` job whose note is `Canceling since a higher priority waiting request for ci-1 exists`.
4. [unit] `classifyCiRun` answers `blockedBy` null when a `failure` job started after the last timed-out job ended.
5. [unit] `classifyCiRun` answers `blockedBy` `failure` when a `failure` job started after the first and before the last timed-out job ended.
6. [unit] `classifyCiRun` answers `blockedBy` `failure` for a timed-out job beside a `failure` job without a start time.
7. [unit] `classifyCiRun` answers `blockedBy` `cancelled` for a timed-out job, a job that failed by itself and a job with the note `The run was canceled by @sam.`
8. [integration] A second `insert` of the same repository and run id answers false, and one row exists.
9. [integration] `listWatchedRepos` answers a GitHub repository with the switch on, and leaves out one with the switch off and one of a deleted project.
10. [integration] `findOpen` leaves out a row that `clear` was called for.
11. [integration] `pruneCleared(before)` deletes a row cleared before the date and keeps an open row created before it.

### US-004

1. [integration] `CiRunPoller.poll` stores a row with the names of both jobs for a completed run of an open pull request in which two jobs hit the time limit.
2. [integration] `poll` stores nothing for a pull request whose head repository is a fork.
3. [integration] `CiRunPoller.poll` stores the row of a pull request whose `headRepoFullName` differs from the repository only in case.
4. [integration] `poll` stores nothing for such a run that was updated before `ciRerunEnabledAt`.
5. [integration] `poll` stores a row with an empty `timedOutJobs` for a run that failed by itself.
6. [integration] The next `poll` does not call `listJobs` for a run that has a row.
7. [integration] `poll` stores nothing for a run without a row that is at attempt 2.
8. [integration] When GitHub rejects for the first of two repositories, `poll` leaves the `ciCheckedAt` of the first unchanged.
9. [integration] In that pass `poll` sets the `ciCheckedAt` of the second repository.
10. [unit] `CiRunPoller` calls `poll` each time `ciPollSec` seconds have passed when `sweepEnabled` is true.
11. [unit] `CiRunPoller` starts no timer when `sweepEnabled` is false.
12. [unit] A second `CiRunPoller` tick during a running pass does not list the watched repositories again.
13. [unit] `fleetConfig()` answers `ciPollSec` 300 without the variable.
14. [unit] The environment validation refuses `FLEET_CI_POLL_SEC=30`.
15. [integration] The started application resolves `CiRunPoller` through `FleetModule`.

### US-005

1. [integration] `CiRunPoller.poll` stores attempt 2 and the status `in_progress` on the open row of a run that was started again.
2. [integration] `poll` clears the row of a run whose attempt 2 ended with `success`.
3. [integration] `poll` leaves the row open of a run whose attempt 2 ended with `failure` while the pull request keeps its commit.
4. [integration] `poll` clears the row of a run whose pull request is no longer open.
5. [integration] `poll` stores attempt 2 and `success` on that row when the rerun ended before the pull request was closed.
6. [integration] With 100 open pull requests `poll` leaves the row open of a run whose pull request is not among them.
7. [integration] With 100 open pull requests `poll` clears the row of a run for which `getRun` answers null.
8. [integration] With 100 open pull requests `poll` sets `ciCheckedAt`.
9. [integration] When GitHub rejects for a repository, `poll` clears none of its rows.
10. [integration] `poll` deletes a row that was cleared 31 days ago.

### US-006

1. [unit] `ciTimeoutItems` answers for a row at attempt 1 one `warning` item with the key `ci_timed_out:<row id>`, the subject name `CI on #12`, the project's slug and `ciRun.state` `timed_out`.
2. [unit] `ciTimeoutItems` answers `ciRun.state` `rerunning` for attempt 2 with the status `in_progress`.
3. [unit] `ciTimeoutItems` answers an `error` item with `ciRun.state` `failed_again` for attempt 2 that is `completed` with `failure`.
4. [integration] `CiTimeoutReader.read` leaves out a row with an empty `timedOutJobs`.
5. [integration] `CiTimeoutReader.read` leaves out a row whose repository has the switch off.
6. [integration] `CiTimeoutReader.read` leaves out a row whose `endedAt` is before the repository's `ciRerunEnabledAt`.
7. [integration] `CiTimeoutReader.read` with a project id answers only the rows of that project's repositories.
8. [integration] `CiTimeoutReader.read` answers the 200 oldest of 201 rows with `partial` true.
9. [integration] `CiTimeoutReader.read` answers `partial` true when a watched repository was last checked 901 seconds ago, and false for 899 seconds, with `ciPollSec` 300.
10. [integration] `CiTimeoutReader.read` answers `partial` false for a watched repository without `ciCheckedAt` that was enabled 899 seconds ago, with `ciPollSec` 300.
11. [integration] `OperatorTicker.run` opens one finding of the check `ci_timed_out` for a stored timeout.
12. [integration] `OperatorTicker.run` closes that finding after the row was cleared.
13. [integration] `OperatorTicker.run` keeps that finding open while the repository was not checked for 901 seconds, also after the row was cleared.
14. [unit] `FleetDashboardService.attentionCheck` rejects when `CiTimeoutReader.read` rejects.
15. [unit] The digest names an open finding of the check `ci_timed_out` as `- CI time limits: <subject name>`.

### US-007

1. [unit] `prepare` answers the run id, the subject name `CI on #12`, the repository `acme/web` and the minted token for an open pull request whose head is the stored commit.
2. [unit] `prepare` answers null without a call to GitHub for a row that has `rerunRequestedAt`.
3. [unit] `prepare` answers null when `getRun` answers null, a run at attempt 2, or a run that is not `completed`.
4. [unit] `prepare` answers null when the pull request is closed or has another head commit.
5. [unit] `prepare` answers `token` null when `mintCiRerunToken` rejects with `app_permissions_insufficient`.
6. [unit] `prepare` rejects when `getRun` rejects with `provider_unreachable`.
7. [integration] `claim` answers true and stores `rerunRequestedAt` for a timed-out row at attempt 1.
8. [integration] A second `claim` of the row answers false.
9. [integration] `claim` answers false for a row with `blockedBy` `failure`, a row with an empty `timedOutJobs`, and a row at attempt 2.
10. [integration] `claim` answers false for a cleared row.
11. [integration] `claim` answers false and leaves `rerunRequestedAt` empty when the repository has the switch off.
12. [unit] `send` calls `rerunFailedJobs` once and answers `sent` when it answers true.
13. [unit] `send` answers `refused` when `rerunFailedJobs` answers false.
14. [unit] `send` answers `refused` without a call of `rerunFailedJobs` when `token` is null.
15. [unit] `send` rejects when `rerunFailedJobs` rejects.

### US-008

1. [integration] `OperatorTicker.run` calls `rerunFailedJobs` once with the run id of a stored timeout.
2. [integration] That run stores one `pending` action `rerun_ci` with the row id as `subjectId` and the `subjectName` `CI on #12`.
3. [integration] The evidence of that action holds `repo`, `prNumber`, `url` and `jobs`.
4. [integration] A second `OperatorTicker.run` does not call `rerunFailedJobs` again.
5. [integration] `OperatorTicker.run` does not call `rerunFailedJobs` for a run whose action was purged and whose `rerunRequestedAt` is set.
6. [integration] `OperatorTicker.run` stores no action for a row with `blockedBy` `failure`.
7. [integration] `OperatorTicker.run` stores no action while the switch `rerun_ci` is off.
8. [integration] `OperatorTicker.run` stores no action while the check `ci_timed_out` is off.
9. [unit] `OperatorActions.run` calls `send` only after the transaction that stored the action has ended.
10. [integration] `OperatorTicker.run` stores no action and leaves `rerunRequestedAt` empty when GitHub cannot be reached for `getRun`.
11. [integration] The next `OperatorTicker.run`, with GitHub back, calls `rerunFailedJobs` for that run.
12. [integration] The action is still `pending` after an `OperatorTicker.run` in which `rerunFailedJobs` rejected.
13. [unit] When starting the rerun of the first of two items rejects, `OperatorActions.run` resolves, logs an error and starts the second.
14. [integration] `OperatorTicker.run` records one audit entry `system.operator.act` with the resource type `ci-run` and the summary `rerun requested`.

### US-009

1. [integration] A pending `rerun_ci` becomes `passed` in the `OperatorTicker.run` after its row was stored with attempt 2, `completed` and `success`, although the row is cleared.
2. [integration] It becomes `failed_again` when its row has attempt 2, `completed` and `failure`, also when the row is cleared.
3. [integration] It becomes `failed_again` when its open row has attempt 2, `completed` and `cancelled`.
4. [integration] It becomes `superseded` when its cleared row has attempt 2, `completed` and `cancelled`.
5. [integration] It becomes `superseded` when its row was cleared at attempt 1.
6. [integration] It becomes `superseded` when the repository's switch was turned off.
7. [integration] It becomes `not_rerun` when its row is at attempt 1 and `ciCheckedAt` is 300 seconds after the start.
8. [integration] It stays `pending` when its row is at attempt 1 and `ciCheckedAt` is 299 seconds after the start.
9. [integration] It stays `pending` when its row has attempt 2 and the status `in_progress`.
10. [integration] Settling records one audit entry `system.operator.act` with the summary `rerun: passed`.
11. [unit] When settling the first of two pending reruns rejects, `OperatorActions.run` resolves, logs an error and settles the second.
12. [integration] The action is `not_rerun` after the one `OperatorTicker.run` in which GitHub answered the rerun with 403.
13. [integration] That run records the audit entry `system.operator.act` with the summary `rerun: not_rerun`.

### US-010

1. [integration] A rerun that `OperatorTicker.run` settles as `failed_again` gives every global admin one notification of the kind `operator_ci_failed_again` with the category `FLEET_HEALTH` and the link `/admin/operator`.
2. [integration] A rerun that GitHub refused gives every global admin one notification of the kind `operator_ci_not_rerun`.
3. [integration] A rerun that is settled as `passed` stores no event `fleet_operator_action`.
4. [integration] A rerun that is settled as `superseded` stores no event `fleet_operator_action`.
5. [unit] The draft for `failed_again` has the title `CI failed again after a rerun on acme/web` and the parameters `repo` `acme/web` and `run` `CI on #12`.
6. [unit] The draft for `not_rerun` has the title `Operator could not rerun CI on acme/web`.
7. [unit] `parseOperatorActionPayload` answers a `rerun_ci` payload with `requestedById` null.
8. [unit] `parseOperatorActionPayload` answers null for a `rerun_ci` payload with the outcome `stopped`.
9. [integration] Nothing is delivered when the project of the run is deleted.

### US-011

1. [integration] `GET /fleet/operator/actions` answers a `rerun_ci` with its `url` and `ciJobs`.
2. [integration] `GET /fleet/operator/actions` answers `url` null and `ciJobs` null for a `stop_job`.
3. [integration] `actionCounts` counts a `passed` rerun that finished in the period in `ciPassed`.
4. [integration] `actionCounts` counts a `failed_again` and a `not_rerun` in `failed`.
5. [integration] `actionCounts` does not count a `superseded` rerun.
6. [unit] The digest has the line `- Actions: 1 job stopped, 1 CI run passed after a rerun, 1 failed` for `stopped` 1, `restarted` 0, `ciPassed` 1 and `failed` 1.
7. [unit] The digest has the line `- Actions: 2 CI runs passed after a rerun` for `ciPassed` 2 and zeros.

### US-012

1. [unit] `RepoCiRerun` calls `PATCH /fleet/repos/<id>/ci-rerun` with `{ enabled: true }` when the switch is turned on.
2. [unit] `RepoCiRerun` emits `saved` with the repository of the answer.
3. [unit] `RepoCiRerun` shows the pending notice and keeps the switch off when the answer is an approval request.
4. [unit] `RepoCiRerun` shows the text of `extractApiError` in an element with the role `alert` when the call fails.
5. [unit] The switch of `RepoCiRerun` is disabled without the key `fleet.repo.ci.rerun`.
6. [unit] The admin page of repositories shows `RepoCiRerun` for a GitHub repository with an installation, and not for a GitLab one.
7. [unit] The project's page of repositories shows `RepoCiRerun` to a viewer whose only repository key is `fleet.repo.ci.rerun`.

### US-013

1. [unit] `attentionMessage` words a `ci_timed_out` with the state `timed_out` with the names of its jobs.
2. [unit] `attentionMessage` adds the line that another job failed when `blockedBy` is `failure`.
3. [unit] `attentionMessage` adds the line that a person cancelled the run when `blockedBy` is `cancelled`.
4. [unit] `attentionMessage` words the state `failed_again` with a sentence of its own.
5. [unit] `attentionMessage` words the state `rerunning` with a sentence of its own.
6. [unit] `attentionMessage` names three of five jobs and says that there are 2 more.
7. [unit] `attentionLink` answers the `url` of a `ci_run` that begins with `https://`.
8. [unit] `attentionLink` answers null for a `ci_run` whose `url` begins with `javascript:`.
9. [unit] The Operator page shows the switch `Rerun timed-out CI` after the other two when the overview has `rerun_ci`.
10. [unit] A `passed` row of the action log links to its `url` and shows the names of its jobs.
11. [unit] A `failed_again` and a `not_rerun` row of the action log are marked as errors.
12. [unit] The check `ci_timed_out` is shown with the name `CI time limits`.

### US-014

1. [unit] `koda fleet status` words a `ci_timed_out` with the state `timed_out` as `CI hit its time limit: test, build`.
2. [unit] It adds `; not rerun, another job failed` when `blockedBy` is `failure`.
3. [unit] It adds `; not rerun, a person cancelled the run` when `blockedBy` is `cancelled`.
4. [unit] It words the state `rerunning` as `CI is running again after a time limit: test`.
5. [unit] It words the state `failed_again` as `CI failed again after a rerun: test`.
