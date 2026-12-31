# SPEC: The operator stops silent jobs and restarts an unresponsive runner

UI impact: changes

## Summary

The operator gets its first two actions. It cancels a nax run that gave no sign of life for 30 minutes, and it restarts a runner that is connected but ignores a cancel. It does each at most once for one problem, records it in an action log, follows it to its end, and tells a person when a job was stopped or an action failed. Each action has a switch. The feature also corrects the check *Silent jobs*, which today reports healthy jobs, and adds a check for jobs that run very long.

## Motivation

A run that hangs keeps its slot and can keep spending until somebody looks. A runner whose job run hangs keeps syncing, so it looks healthy, but the cancelled job never ends and the slot stays taken. Today a person has to notice both and act by hand.

The check that should show silent jobs cannot be trusted as a trigger yet. Only `RUN`, `THREAD`, `CONFIG_EDIT` and `CONFIG_DRIFT` jobs send a heartbeat. `AGENT`, `PLAN`, `REVIEW`, `FIX` and `PHASE` jobs never do, so each of them is reported as silent three minutes after its start.

## Design

### Background

Applies to: background.

This is the fourth slice of the always-on operator: rules on a schedule, no model. The owner decided: a run is stopped after 30 minutes; jobs without a heartbeat are only reported, after 60 minutes, and never stopped; both actions start switched on. One healthy run in production ended 17 minutes after its last heartbeat, so the limit must stay well above the ten minutes at which the check turns into an error.

The operator never starts a billed model run. A stopped job is offered for a new start on its page; it is never started again by the operator.

### Silent and long jobs (US-001)

New constant `HEARTBEAT_COMMANDS` in `attention-jobs.ts`: `RUN`, `THREAD`, `CONFIG_EDIT`, `CONFIG_DRIFT`. For a `RUNNING` job, `jobSilentItems` answers an item only when its command is in that list. The rule for an `ASSIGNED` job that did not start stays the same for every command.

`ATTENTION_KINDS` gains `job_long` at its end, and with it the operator gains an eighth check, because `OPERATOR_CHECK_IDS` is that list. New `jobLongItems(jobs, runnersById, now, thresholds)` in `attention-jobs.ts` answers one item for each `RUNNING` job on an online runner whose command is `AGENT`, `PLAN`, `REVIEW` or `FIX` and whose `startedAt` is more than `jobLongSec` ago: kind `job_long`, severity `warning`, subject type `job`, `since` its `startedAt`, `runnerName`, and the new field `runningSec?: number` of `AttentionItem` and `AttentionItemDto`. `buildAttention` adds these items in both scopes. Like `job_silent` the kind is partial when the active jobs were cut short. A `PHASE` job is in neither rule: its mission has a watchdog of its own.

`IFleetConfig` and `AttentionThresholds` gain `jobLongSec`, from `FLEET_JOB_LONG_SEC`, 3600 when absent. Like each new setting of this feature, it is also validated in `env.validation.ts` beside `FLEET_JOB_SILENT_SEC`. The digest calls the check `Long jobs`.

### A runner that ignores a cancel (US-002)

A cancel is ignored when a job is `ASSIGNED` or `RUNNING`, has a runner, and its `cancelRequestedAt` is more than `runnerCancelSec` ago. `IFleetConfig` and `AttentionThresholds` gain `runnerCancelSec`, from `FLEET_RUNNER_CANCEL_SEC`, 600 when absent.

`IDashboardRepository` gains `findIgnoredCancels(before: Date): Promise<IgnoredCancel[]>`, with `IgnoredCancel` `{ jobId: string; runnerId: string; cancelRequestedAt: Date }`, the oldest first. The number is bounded by what runners hold, as for `findHeldRefs`.

`CONDITION_TYPES` gains `unresponsive`, and `RunnerCondition` and its DTO gain `ignoredCancels?: number`. `runnerUnhealthyItems` adds the condition, before the credential conditions, for a runner that is enabled, online and has an ignored cancel, with their number. The item is then an `error`, and its `since` is the oldest of their `cancelRequestedAt`. In project scope the item stays reduced to `configuration` or left out exactly as for the other runner conditions; the number never reaches a project. `forProjectScope` also sets `since` to null for an item without the condition `offline`, because the time of a cancel can belong to a job of another project.

### Action records and switches (US-003)

One migration, `20270302120000_operator_actions`, adds two tables and one column:

- `OperatorAction`: `id` (cuid), `kind String`, `key String @unique`, `subjectId String`, `subjectName String`, `projectId String?` (relation to `Project`, cascade), `evidence Json`, `outcome String`, `startedAt DateTime`, `finishedAt DateTime?`. Indexes: `[finishedAt]`, `[projectId, startedAt]` and `[startedAt]`.
- `OperatorActionSwitch`: `id String @id` (the kind), `enabled Boolean @default(true)`.
- `Runner.restartRequestedAt DateTime?`.

New domain file `apps/api/src/fleet/operator/domain/operator-action.domain.ts`:

```ts
export const OPERATOR_ACTION_KINDS = ['stop_job', 'restart_runner'] as const;
export const OPERATOR_ACTION_OUTCOMES = ['pending', 'stopped', 'ended', 'not_stopped', 'restarted', 'not_restarted'] as const;
/** stop_job: silentSec, leaseEpoch, repo, requestedById, requestedByType. restart_runner: ignoredCancels, bootId. */
export type OperatorActionEvidence = StopJobEvidence | RestartRunnerEvidence;
```

`not_stopped` and `not_restarted` are the failures. `pending` is the only outcome without a `finishedAt`.

`IOperatorActionRepository` behind `OPERATOR_ACTION_REPOSITORY`, implemented by `PrismaOperatorActionRepository`, a deliberate exception to `AbstractPrismaRepository` like `PrismaOperatorRepository`:

- `lockSwitch(kind)` creates the row when it is missing, as bookkeeping under the new reason `fleet.operator-action`, locks it until the transaction ends and answers whether it is on. `listSwitches()` answers both kinds, on when there is no row. `setSwitch(kind, enabled)`.
- `create(data): Promise<string | null>` inserts a `pending` row and answers its id, or null when a row with that `key` exists.
- `findPending(limit)`, the oldest first. `finish(id, outcome, now): Promise<boolean>` changes a row only while it is `pending`.
- `lastRestartAt(runnerId): Promise<Date | null>`, the newest `startedAt` of a restart of that runner.
- `findPage(filter, page)`, the newest `startedAt` first, then by id, with an optional `projectId`; rows of a deleted project are left out, rows without a project stay.
- `purgeFinished(before): Promise<number>`.

`OperatorRetentionProcessor` also deletes actions that finished more than 30 days ago, as a step of its own with its own audit entry `purged <n> finished actions`, and no entry when nothing was deleted.

### Cancelling a silent job (US-004)

`FleetJobsService` gains `cancelForOperator(jobId: string, silentBefore: Date, now: Date): Promise<{ job: FleetJobRecord; cancellation: BudgetCancelResult } | null>`, for a caller that holds the transaction. It goes through `cancelOwnedJobs`, so the job is read again under its row lock, with the reason `OPERATOR_STOPPED_REASON`, `'stopped by operator'`, and the system as the actor. The job qualifies only when all of these hold, else the answer is null and nothing is written:

- its state is `RUNNING` and its command is `RUN`;
- `flowId`, `missionId` and `missionReviewKey` are empty;
- no cancel was requested;
- its `lastHeartbeatAt`, or its `startedAt` when there is none, is before `silentBefore`.

`IFleetConfig` gains `jobStopSilentSec`, from `FLEET_JOB_STOP_SILENT_SEC`, 1800 when absent.

The caller publishes with `publishCancellation` after the commit. `BudgetCancelResult`, `cancelOwnedJobs` and `publishCancellation` are used as they are.

`FleetJobOutcomeRecorder` sets `wake` to false for a job whose `cancelReason` is `OPERATOR_STOPPED_REASON`: the thread that started the job still gets its note, but the operator does not start a model turn.

### When the operator stops a job (US-005)

New `OperatorActions` in `apps/api/src/fleet/operator/operator-actions.ts`, `@SystemWriter('system.operator.act')`, with `run(check: AttentionCheck, on: ReadonlySet<AttentionKind>, now: Date): Promise<void>`. `OperatorTicker.run` calls it once after its checks, in every run that read the dashboard; `on` is the set of checks that are on. So nothing is done during the first `runnerOfflineSec` after a start, nor when the dashboard could not be read. When every check is off the dashboard is not read either, and a pending action waits until a check is on again; this is accepted. `run` does its work through `runAsSystemWriter`, so its entries carry its own key. It first settles the pending actions, then starts new ones.

A stop is started for each item of the kind `job_silent` with the stage `running` whose `silentSec` is more than the limit, when that check is on. The limit is the larger of `jobStopSilentSec` and `jobSilentErrorSec`, so `silentBefore` is that many seconds before `now`. For each, in a transaction of its own:

1. `lockSwitch('stop_job')`. When it is off, nothing happens.
2. `cancelForOperator`. When it answers null, nothing happens.
3. `create` with the key `stop_job:<jobId>:<leaseEpoch>`. When it answers null, the transaction is rolled back: the cancel, its command and its event are not stored, and nothing is published. This happens when the runner refused the first cancel because the run was already uploading.
4. One audit entry with the key `system.operator.act`, the resource type `fleet-job`, the job's id and project, and the summary `stop requested`.

Settling a pending stop, by the job as it is now:

| The job | Outcome |
|---|---|
| is `CANCELLED`, or is `CRASHED` with the `cancelReason` `OPERATOR_STOPPED_REASON`, or is not in a terminal state and has a higher `leaseEpoch` | `stopped` |
| ended in another state, or does not exist | `ended` |
| anything else, and the action started more than twice `runnerCancelSec` ago | `not_stopped` |
| anything else | stays `pending` |

A job is `CRASHED` with that reason when its runner restarted and could not take the hung run over again; the operator still stopped it. The rows apply in this order. Each change of an outcome is a transaction of its own with one audit entry, `system.operator.act`, summary `stop: <outcome>`. A run settles the actions that `findPending(100)` answers.

### The wire of a restart (US-006, US-007)

`packages/fleet-protocol` gains two optional fields. `RunnerCapabilities.restart?: true` says that a service manager starts the runner again after it exits. `SyncResponse.restart?: true` asks the runner to exit now. The protocol version does not move.

The API parses the capability as strictly as `worktreeCleanup`. `IFleetJobRepository` gains `hasPendingRestart(runnerId, now)` and `takeRestartRequest(runnerId, now): Promise<boolean>`, beside the two methods for the re-probe. `SyncService` takes it as bookkeeping under the reason `runner.command-delivery`, whose text also names the restart request. Taking clears `restartRequestedAt` in one conditional statement and answers true only for a request that is at most `RESTART_REQUEST_TTL_MS`, 5 minutes, old; an older one is cleared and not sent. `SyncService` wakes from its wait for such a request, and takes it last, right after the re-probe request, so that it travels in the answer of this sync. It is not taken when the runner closed the request. A lost answer loses the request.

### The runner restarts itself (US-008)

**Whether it may.** A runner is supervised when the environment variable `KODA_RUNNER_SUPERVISOR` is `launchd` or `systemd`. The launchd plist sets it already; the systemd unit gains `Environment=KODA_RUNNER_SUPERVISOR=systemd`. An installed systemd unit has it after `install-service` ran again; until then that runner reports no `restart` and is never restarted. `DaemonOptions` gains `supervised?: boolean`, set by `runCommand`, and `createCapabilityProbe` passes it to `NaxCapabilityProbe`, which reports `restart: true` only when it is true. A runner whose capabilities are written in `runner.json` reports what that file says, so it is not restarted unless the file has `restart`. A runner started by hand would stay down.

**What happens.** `SyncLoopDeps` gains `onRestart?: () => void`, called after the commands of the answer were handled. The daemon then refuses, with one warning in its log, when it is not supervised, or when its journal has a job that is neither done nor in a terminal state and has no `cancelRequestedAt`; this closes the gap between the API's check and the arrival of the request. Otherwise the daemon logs that koda asked for a restart, and the loop stops with the new reason `{ kind: 'restart', message }`. It does not go through `onStop`, whose log line says that the server refused the runner.

`runCommand` answers the exit code `RESTART_EXIT_CODE`, 75, for that reason, under every supervisor: launchd restarts on a failed exit only, and systemd on every exit but 2. It waits for `daemon.stop()` at most `RESTART_STOP_TIMEOUT_MS`, 30 seconds. The limit is the point of the feature: `stop()` waits for every job run to end, and a job run that hangs is why the restart was asked for. `RunDeps` gains `exit(code)` and `sleep`; for a restart `runCommand` calls `exit(75)` itself, because an open handle of the hung run would keep the process alive. `main.ts` passes `process.exit`.

Ending without a clean stop is safe: every journal row is written before the send that reports it, nax runs in a process group of its own and survives, and the next start re-adopts or ends each job as after a crash. A run whose cancel is recorded then ends in one of two ways: with a fresh heartbeat it is re-adopted and gets its SIGTERM, and the job is `CANCELLED`; with a stale one its process is killed, and the job is `CRASHED`.

### Restarting an unresponsive runner (US-009)

`RunnersService` gains `requestOperatorRestart(runnerId: string, ignoredBefore: Date, now: Date): Promise<{ name: string; bootId: string; ignoredCancels: number; oldestCancelAt: Date } | null>`, for a caller that holds the transaction. It locks the runner's row and reads the jobs it holds after that. It sets `restartRequestedAt` to `now` and answers, only when all of these hold, else null with nothing written:

- the runner is enabled, online, and its capabilities have `restart`;
- it holds at least one job, and every job it holds, thread sessions included, is `ASSIGNED` or `RUNNING` with a `cancelRequestedAt` before `ignoredBefore`.

The same service gains `wakeRunner(runnerId)`, which calls the notifier and is used after the commit, `restartState(runnerId): Promise<{ bootId: string } | null>`, null when the runner does not exist, and `clearRestartRequest(runnerId)`.

`OperatorActions.run` starts a restart for each item of the kind `runner_unhealthy` that has the condition `unresponsive`, when that check is on, after the stops, each in a transaction of its own: `lockSwitch('restart_runner')`; `requestOperatorRestart`; then `create` with the key `restart_runner:<runnerId>:<oldestCancelAt as ISO text>`; then one audit entry, `system.operator.act`, resource type `fleet-runner`, summary `restart requested`.

**Never twice for one problem.** No restart is started when `lastRestartAt` of the runner is not before the oldest cancel that is ignored now: that cancel was already ignored at the last restart. This is checked in the same transaction, after the runner's row is locked. When it, or `create`, refuses, the transaction is rolled back, so no restart request is stored.

Settling a pending restart, through `restartState`: the runner's `bootId` differs from the one in the evidence, `restarted`; the runner does not exist, or the action started more than 5 minutes ago, `not_restarted`; else it stays `pending`. `not_restarted` also clears `restartRequestedAt`. Each has one audit entry, summary `restart: <outcome>`.

The two actions follow each other on purpose: when the operator stops a job and its runner ignores that cancel for `runnerCancelSec`, the runner becomes `unresponsive` and is restarted, and the job ends.

### Telling a person (US-010)

New outbox event `fleet_operator_action`, `FLEET_OPERATOR_ACTION`, recorded in the transaction that settles an action, for the outcomes `stopped`, `not_stopped` and `not_restarted`. The other outcomes send nothing. It joins `GLOBAL_OUTBOX_TYPES`, because a restart has no project. The payload is `{ actionId, kind, outcome, subjectId, subjectName, projectId, repo, requestedById, requestedByType }`, the last four null for a restart.

New `OperatorActionSubscriber` in `apps/api/src/notifications/fleet/`, `@SystemWriter('system.notification.fleet')`, built like `FleetHealthAlertSubscriber` but without a reconcile step, because an action that ended does not change:

| Outcome | To | Category and kind | Title | Link |
|---|---|---|---|---|
| `stopped` | the user who asked for the job; every global admin when an agent did | `FLEET_NEEDS_YOU`, `operator_job_stopped` | `Operator stopped a silent job on <repo>` | the job's page |
| `not_stopped` | every global admin | `FLEET_HEALTH`, `operator_job_not_stopped` | `Operator could not stop a job on <repo>` | the job's page |
| `not_restarted` | every global admin | `FLEET_HEALTH`, `operator_runner_not_restarted` | `Operator could not restart runner <name>` | `/admin/operator` |

The parameters are `repo` and `feature` for a job, `runner` for a runner. The source type is `operator_action` and the source id the action's id, so one action gives a user one notification. When the project of a job is deleted nothing is sent.

### Reading and switching (US-011, US-013)

- `GET /fleet/operator` also answers `actions: { id, enabled }[]`, in the order of `OPERATOR_ACTION_KINDS`.
- `GET /fleet/operator/actions` with `projectId`, `current` and `size`, key `fleet.operator.read`: a page of `OperatorActionDto`: `id`, `kind`, `outcome`, `subjectId`, `subjectName`, `projectSlug`, `startedAt`, `finishedAt`, `silentSec`, `ignoredCancels`; the last two are null when they do not apply. It holds no user and no boot id.
- `PATCH /fleet/operator/actions/:id` with `{ enabled }`, new global key `fleet.operator.action.update`, medium risk, through the approval gate like the switch of a check. An id that is no action answers 404 before the gate. A switch that keeps its value writes nothing. Else one audit entry with that key, the resource type `operator-action`, the id and the summary `on` or `off`. Switching off starts nothing new; a pending action is still settled.

### The digest (US-012)

The section Operator gains one line about the actions that finished in the period, for whoever sees that section, after the line of the findings: `- Actions: 2 jobs stopped, 1 runner restarted, 1 failed`. A part that is zero is left out, one job or runner is worded in the singular, `ended` is not counted, and without anything to count there is no line. The read is a new method of `ITelegramDigestRepository`, `actionCounts(start, end): Promise<{ stopped: number; restarted: number; failed: number }>`.

### The section Actions of the page (US-013)

The mock is `.nax/features/operator-actions/mocks/operator.html`. Where the mock and this text differ, this text decides.

`/admin/operator` gains the section *Actions* between Findings and Checks: one switch per action with a name and a sentence, disabled without `fleet.operator.action.update`, and the log below it. Neither direction of a switch asks first, because switching off closes nothing. A write that answers a pending approval is shown as on the switch of a check. `actions` is optional in the web's `OperatorOverview`. The switches come from the overview, and the first page of the log is read after the first overview that has them; an API without the field shows no section, and the page then does not request `/fleet/operator/actions`. The log follows the project filter of the page and has *Newer* and *Older*. From then on it is read with the page's other reads. A row shows the subject, the project, the age of `startedAt`, and one sentence for its kind and outcome with the silent time or the number of ignored cancels; a failure is marked as an error. A job links to its page, a runner to `/admin/fleet/runners`. An outcome the web does not know is worded with `humanizeCode`.

### Words of the new findings and notifications (US-014)

`attentionMessage` words `job_long`, running for how long and on which runner, and the condition `unresponsive`, with its number. The check `job_long` has a name and a sentence. The three kinds of notification have words. All of it is in both languages.

### Failure Handling

Applies to: US-005, US-008, US-009, US-012, US-013.

- When starting or settling one action fails, its transaction is rolled back, the error is logged, and the others go on (US-005, US-009).
- When the actions fail as a whole, the run of the checks still counts as done, with the outcomes it saved (US-005).
- When the runner refuses or never gets the request, the restart becomes `not_restarted` and is not tried again (US-008, US-009).
- When the actions cannot be read, the digest is not sent and is tried again, as for its other reads (US-012).
- When a write fails in the browser, a toast shows `extractApiError` of the error and the switch keeps its value (US-013).

### Integration

Applies to: US-001, US-002, US-003, US-004, US-005, US-007, US-008, US-009, US-010, US-011.

Symbols this feature changes. The baselines only locate the code:

- **`jobSilentItems`**. Baseline: every `RUNNING` job. Target: only commands in `HEARTBEAT_COMMANDS` (US-001).
- **`runnerUnhealthyItems`**. Baseline: five parameters. Target: a sixth, `ignoredCancels: ReadonlyMap<string, { count: number; oldest: Date }>` by runner id (US-002).
- **`AttentionInput`**. Target: also `ignoredCancels`, with the same type (US-002).
- **`OperatorTicker`**. Baseline: five constructor parameters. Target: `OperatorActions` as the sixth. `run` still answers `OperatorRunResult` (US-005).
- **`SyncResponse` answer of `SyncService.sync`**. Target: also `restart: true` when a request was taken; the key is absent otherwise (US-007).
- **`StopReason`** in `sync-loop.ts`. Baseline: kinds `protocol` and `auth`. Target: also `restart` (US-008).
- **`NotificationSourceType`**. Target: also `operator_action` (US-010).
- **`BOOKKEEPING_REASONS`**. Target: also `fleet.operator-action`, for the switch row that a lock creates before anybody knows whether an audit entry follows (US-003).
- **`OperatorRetentionProcessor`** and **`OperatorService`**. Target: `IOperatorActionRepository` as a further constructor parameter, the last one (US-003, US-011).
- **`RunnersService`**. Target: `IFleetJobRepository` through `FLEET_JOB_REPOSITORY` as a further constructor parameter, the last one, for `lockRunners` and `findRunnerHeld` (US-009).
- **`NEW_KEY_SCOPES`**. Target: also `system.operator.act` with `any` (US-005) and `fleet.operator.action.update` with `global` (US-011).
- **`OperatorModule`** also imports `FleetJobsModule` (US-005) and `RunnersModule` (US-009).

Used as they are: `isRunnerOnline`, `cancelOwnedJobs`, `publishCancellation`, `findRunnerHeld`, `lockRunners`, `RunnerNotifier`, `AuditRecorder`, `bookkeeping`, `runAsSystemWriter`, `OutboxService`, `FanOutPublisher`, `NotificationWriter`, `ApprovalRouteGate`, `routeCommand`, `remapPage`, `humanizeCode`, `ageParts`, `pendingApproval`.

## Out of Scope

- Starting a stopped job again. A person does it with the button on the job's page.
- Stopping `AGENT`, `PLAN`, `REVIEW` or `FIX` jobs, which send no heartbeat. A long one is only reported.
- Giving those jobs a heartbeat. A heartbeat that only says that the process exists would hide a hang.
- Stopping jobs of a flow or a mission, mission reviews, thread sessions and config jobs. Their owners have rules of their own.
- Reporting or stopping a `PHASE` job by its running time. The mission's watchdog does that.
- Restarting a runner that is offline, that was started by hand, or after an upgrade.
- Restarting a runner from the page by hand.
- Placement avoiding a runner that was asked to restart. The runner itself refuses when it got a new job.
- Per-project or per-job limits, and changing the limits on the page. They are settings of the API.
- Rerunning CI, unreleased and undeployed work, and processes that a job left behind.
- Showing the action log to project members. The page is for global admins.
- CLI commands for the actions.
- Editing `.nax/`, the guides and the changeset file. A person does that after the run, no story does.
- US-005 only: more than one API process running the operator. The unique key and the row locks keep an action from starting twice.
- US-008 only: a runner whose sync loop itself hangs. It goes offline and is reported as that.
- US-007 only: sending a restart request again when its answer was lost.

## Stories

Fifteen stories, one capability: the operator acts on two problems by itself, with the evidence, the record and the words it needs.

### US-001: Report silent and long jobs correctly

Workdir: `apps/api`

No dependencies.

Limit the silence rule, add the kind `job_long` with its setting and its name in the digest. Run `bun run generate:spec` at the repository root.

### US-002: Report a runner that ignores a cancel

Workdir: `apps/api`

Depends on US-001.

Add the read, the condition and the setting. Run `bun run generate:spec` at the repository root.

### US-003: Store the actions and their switches

Workdir: `apps/api`

No dependencies.

Add the migration, the domain file, the repository and its provider in `OperatorModule`, and the retention.

### US-004: Cancel a silent job for the operator

Workdir: `apps/api`

Depends on US-001.

Add `cancelForOperator`, the reason, the setting and the rule for the wake of a thread.

### US-005: Stop a silent job

Workdir: `apps/api`

Depends on US-001, US-002, US-003, US-004.

Add `OperatorActions` with starting and settling a stop, the call in the ticker and the system key.

### US-006: Declare the restart in the protocol

Workdir: `packages/fleet-protocol`

No dependencies.

**No-test:** two optional fields of interfaces; the package has no runtime code for them.

### US-007: Send a restart request to a runner

Workdir: `apps/api`

Depends on US-003, US-006.

Parse the capability, and take and send the request in the sync.

### US-008: Restart the runner on request

Workdir: `apps/runner`

Depends on US-006.

Report the capability, handle the request, and exit within the time limit.

### US-009: Restart an unresponsive runner

Workdir: `apps/api`

Depends on US-002, US-005, US-007.

Add `requestOperatorRestart`, and starting and settling a restart in `OperatorActions`. The tests that US-005 made for `OperatorActions` build it by hand: they may gain the new constructor parameter, and what they expect stays the same.

### US-010: Tell a person about an action

Workdir: `apps/api`

Depends on US-009.

Add the event, where actions are settled, its parser, the drafts and the subscriber. The tests that earlier stories made for `OperatorActions` may gain the new constructor parameter, and what they expect stays the same.

### US-011: Read the actions and switch them

Workdir: `apps/api`

Depends on US-003, US-005.

Add the field of the overview, the two routes, the key and the route command. Run `bun run generate:spec` at the repository root.

### US-012: Put the actions in the digest

Workdir: `apps/api`

Depends on US-003.

Add the read and the line.

### US-013: Show the actions on the Operator page

Workdir: `apps/web`

Depends on US-011.

Add the section, its calls and its words in both languages.

### US-014: Word the new findings and notifications in the web

Workdir: `apps/web`

Depends on US-002, US-010.

Add the words of the new kind, its check, the condition and the notifications in both languages.

### US-015: Word the new findings in the CLI

Workdir: `apps/cli`

Depends on US-002.

`koda fleet status` words `job_long` and `unresponsive`. Run `bun run generate:cli` at the repository root before the work, so that the types know the new fields.

### Context Files

**US-001**
- `apps/api/src/fleet/dashboard/attention-jobs.ts` — the rule
- `apps/api/src/fleet/dashboard/attention-rules.ts` — where the rules are joined
- `apps/api/src/fleet/dashboard/dashboard.types.ts` — kinds, thresholds and the item
- `apps/api/src/fleet/dashboard/dashboard.service.ts` — thresholds and partial kinds
- `apps/api/src/config/fleet.config.ts` — the settings

**US-002**
- `apps/api/src/fleet/dashboard/attention-runners.ts` — the conditions of a runner
- `apps/api/src/fleet/dashboard/attention-rules.ts` — what a project sees of a runner
- `apps/api/src/fleet/dashboard/prisma-dashboard.repository.ts` — the reads
- `apps/api/src/fleet/dashboard/dashboard.service.ts` — where they are used

**US-003**
- `apps/api/src/fleet/operator/prisma-operator.repository.ts` — such a store with a row lock and a page
- `apps/api/src/fleet/operator/domain/operator.domain.ts` — a domain file of the operator
- `apps/api/src/fleet/operator/operator-retention.processor.ts` — gains a step
- `apps/api/test/integration/fleet/operator/operator-repository.integration.spec.ts` — such a store against PostgreSQL

**US-004**
- `apps/api/src/fleet/jobs/fleet-jobs.service.ts` — `cancelOwnedJobs`
- `apps/api/src/fleet/jobs/job-outcome.recorder.ts` — the wake of a thread
- `apps/api/src/config/fleet.config.ts` — the settings

**US-005**
- `apps/api/src/fleet/operator/operator.ticker.ts` — the run
- `apps/api/src/fleet/jobs/fleet-jobs.service.ts` — `cancelForOperator` of US-004
- `apps/api/src/permissions/catalog.ts` — the system keys
- `apps/api/src/fleet/operator/domain/operator-action.domain.ts` — created by US-003

**US-006**
- `packages/fleet-protocol/src/index.ts` — `worktreeCleanup` and `reprobe` are the models

**US-007**
- `apps/api/src/fleet/sync/sync.service.ts` — where the re-probe request is taken
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts` — `takeReprobeRequest`
- `apps/api/src/fleet/common/capabilities-core.ts` — the strict flags
- `apps/api/src/fleet/sync/sync-reprobe.spec.ts` — the tests of the re-probe

**US-008**
- `apps/runner/src/commands/run.ts` — exit codes
- `apps/runner/src/sync/sync-loop.ts` — where an answer is applied
- `apps/runner/src/daemon/daemon.ts` — the loop and `stop`
- `apps/runner/src/capabilities/nax-probe.ts` — the report; `create-probe.ts` beside it builds the probe
- `apps/runner/src/service/units.ts` — the units

**US-009**
- `apps/api/src/fleet/runners/runners.service.ts` — the runner's service
- `apps/api/src/fleet/runners/prisma-runner.repository.ts` — `requestReprobe`
- `apps/api/src/fleet/jobs/domain/fleet-job.domain.ts` — `findRunnerHeld` and `lockRunners`
- `apps/api/src/fleet/operator/operator-actions.ts` — created by US-005

**US-010**
- `apps/api/src/notifications/fleet/fleet-health-alert.subscriber.ts` — a subscriber for admins
- `apps/api/src/notifications/fleet/fleet-notification-events.ts` — payloads and parsers
- `apps/api/src/notifications/fleet/fleet-notification-drafts.ts` — the words
- `apps/api/src/outbox/global-outbox-types.ts` — events without a project
- `apps/api/src/fleet/operator/operator-actions.ts` — created by US-005

**US-011**
- `apps/api/src/fleet/operator/fleet-operator.controller.ts` — the routes
- `apps/api/src/fleet/operator/operator.service.ts` — the switch of a check
- `apps/api/src/fleet/operator/operator-route.commands.ts` — the gated write
- `apps/api/src/fleet/operator/domain/operator-action.domain.ts` — created by US-003
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — the lifecycle test of all endpoints

**US-012**
- `apps/api/src/telegram/telegram-digest.builder.ts` — the section Operator
- `apps/api/src/telegram/prisma-telegram-digest.repository.ts` — the reads

**US-013**
- `apps/web/pages/admin/operator.vue` — the page
- `apps/web/composables/useFleetOperator.ts` — reads, filter and the switch of a check
- `apps/web/components/fleet/operator/CheckList.vue` — rows with a switch
- `apps/web/lib/fleet-operator-types.ts` — the wire types of the page
- `.nax/features/operator-actions/mocks/operator.html` — the mock

**US-014**
- `apps/web/lib/fleet-dashboard.ts` — the words of a kind and a condition
- `apps/web/lib/fleet-dashboard-types.ts` — the kinds and conditions of the web
- `.nax/features/operator-actions/mocks/operator.html` — the mock

**US-015**
- `apps/cli/src/commands/fleet-status.ts` — the words

### Creates

**US-003**
- `apps/api/prisma/migrations/20270302120000_operator_actions/migration.sql` — the tables and the column
- `apps/api/src/fleet/operator/domain/operator-action.domain.ts` — kinds, outcomes, records and token
- `apps/api/src/fleet/operator/prisma-operator-action.repository.ts` — the store
- `apps/api/test/integration/fleet/operator/operator-action-repository.integration.spec.ts` — the store against PostgreSQL

**US-004**
- `apps/api/test/integration/fleet/jobs/cancel-for-operator.integration.spec.ts` — which jobs qualify

**US-005**
- `apps/api/src/fleet/operator/operator-actions.ts` — starting and settling
- `apps/api/src/fleet/operator/operator-actions.spec.ts` — its tests
- `apps/api/test/integration/fleet/operator/operator-stop-job.integration.spec.ts` — a silent job that is stopped

**US-007**
- `apps/api/src/fleet/sync/sync-restart.spec.ts` — the request in the sync

**US-008**
- `apps/runner/test/unit/daemon-restart.spec.ts` — the request in a started daemon

**US-009**
- `apps/api/test/integration/fleet/operator/operator-restart-runner.integration.spec.ts` — an unresponsive runner that is restarted

**US-010**
- `apps/api/src/notifications/fleet/operator-action.subscriber.ts` — the notifications
- `apps/api/test/integration/notifications/operator-action-notifications.integration.spec.ts` — an action that becomes a notification

**US-011**
- `apps/api/src/fleet/operator/dto/operator-action.dto.ts` — the answers and the body
- `apps/api/test/integration/fleet/operator/operator-actions-api.integration.spec.ts` — the routes in the started application

**US-013**
- `apps/web/components/fleet/operator/ActionList.vue` — the switches and the log
- `apps/web/tests/pages/admin-operator-actions.spec.ts` — the section on the page

### Modifies

**US-001**
- `apps/api/src/fleet/dashboard/attention-heartbeats.spec.ts` — it pins `OPERATOR_CHECK_IDS` as seven entries with `heartbeat_late` last. The list has eight entries, with `job_long` last.
- `apps/api/src/fleet/operator/operator.ticker.spec.ts` — it lists the checks of a run by their ids and number. `job_long` joins them.
- `apps/api/src/fleet/dashboard/dashboard.service.spec.ts` — with 201 active jobs it pins `partialKinds` as exactly `job_silent` and `job_waiting_approval`. `job_long` joins them.
- `apps/api/src/telegram/telegram-digest.builder.spec.ts` — it goes through the names of all checks. It gains `Long jobs`.
- `apps/api/test/integration/fleet/operator/operator-reads.integration.spec.ts` — it lists the checks of the overview in order. `job_long` joins at the end.
- `apps/api/src/common/test-helpers/fleet-config.ts` — the complete test configuration gains `jobLongSec: 3600`.
- `apps/api/src/common/test-helpers/fleet-dashboard.ts` — the complete test thresholds gain `jobLongSec: 3600`.

**US-002**
- `apps/api/src/common/test-helpers/fleet-config.ts` — the complete test configuration gains `runnerCancelSec: 600`.
- `apps/api/src/common/test-helpers/fleet-dashboard.ts` — the complete test thresholds gain `runnerCancelSec: 600`.
- `apps/api/src/fleet/dashboard/dashboard.service.spec.ts` — its fake repositories lack `findIgnoredCancels`. They answer an empty list, and every other expectation stays.
- `apps/api/src/fleet/dashboard/attention-runners.spec.ts` — it calls `runnerUnhealthyItems` with five arguments. Each call gains an empty map, and the answers stay the same.
- `apps/api/src/fleet/dashboard/attention-rules.spec.ts` — its complete `AttentionInput` gains an empty `ignoredCancels`.
- `apps/api/src/fleet/dashboard/attention-heartbeats.spec.ts` — its complete `AttentionInput` gains an empty `ignoredCancels`.

**US-003**
- `apps/api/src/fleet/operator/operator-retention.processor.spec.ts` — it builds the processor with two arguments and pins one purge. It gains the action repository, and the purge of findings stays as it is.
- `apps/api/test/integration/fleet/operator/operator-retention.integration.spec.ts` — it builds the processor with two arguments. It gains the action repository, and its expectations stay the same.
- `apps/api/src/action-context/audit-coverage.bookkeeping.spec.ts` — `EXPECTED_REASON_IDS` is a closed list. It gains `fleet.operator-action`.

**US-004**
- `apps/api/src/common/test-helpers/fleet-config.ts` — the complete test configuration gains `jobStopSilentSec: 1800`.

**US-005**
- `apps/api/src/fleet/operator/operator.ticker.spec.ts` — it builds the ticker with five arguments. It gains a sixth, and the answers of `run` stay the same.
- `apps/api/src/permissions/catalog.spec.ts` — `NEW_KEY_SCOPES` there is a closed list. It gains `system.operator.act` with `any`.
- `apps/api/src/permissions/system-writer.decorator.spec.ts` — it holds the closed list of system writers. It gains `OperatorActions` with `system.operator.act`, and the pinned number of writers grows by one.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — the snapshot holds every key for every role. It gains the rows of `system.operator.act`.

**US-008**
- `apps/runner/src/service/units.spec.ts` — it pins the whole systemd unit, and that it does not contain `KODA_RUNNER_SUPERVISOR`. The unit now has the line `Environment=KODA_RUNNER_SUPERVISOR=systemd` after the `PATH` line.
- `apps/runner/src/commands/run.spec.ts` — its complete `RunDeps` gains `exit` and `sleep`. The exit codes of the other stops stay the same.
- `apps/runner/test/unit/daemon-home-ownership.spec.ts` — it calls `runCommand` with a complete `RunDeps`. That gains `exit` and `sleep`, and the expectations stay the same.
- `apps/runner/test/fixtures/daemon-home-worker.ts` — it calls `runCommand` with a complete `RunDeps`. That gains `exit` and `sleep`.

**US-009**
- `apps/api/src/fleet/runners/runners.service.spec.ts` — it builds the service with eight arguments. It gains the job repository as the last one, and its expectations stay the same.

**US-010**
- `apps/api/src/permissions/system-writer.decorator.spec.ts` — its closed list of system writers gains `OperatorActionSubscriber` with `system.notification.fleet`, and the pinned number of writers grows by one.

**US-011**
- `apps/api/src/fleet/operator/operator.service.spec.ts` — it builds the service with three arguments. It gains the action repository as the last one. The compared overview gains `actions`.
- `apps/api/src/approvals/approval-openapi.contract.spec.ts` — it pins the list and the number, 188, of the gated operations. The list gains the write that switches an action, and the number is 189.
- `apps/api/test/integration/permissions/permission-contract.integration.spec.ts` — it pins 188 gated routes. The number is 189.
- `apps/api/src/permissions/catalog.spec.ts` — `NEW_KEY_SCOPES` there is a closed list. It gains `fleet.operator.action.update` with `global`.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — the snapshot gains the rows of `fleet.operator.action.update`.
- `apps/api/test/integration/fleet/operator/operator-reads.integration.spec.ts` — it compares the whole overview. The overview gains `actions` with both kinds on.
- `apps/api/test/e2e/api-endpoint/endpoint.e2e.spec.ts` — the lifecycle test of all endpoints lacks the two routes. Each gains a good and a refused case.

**US-012**
- `apps/api/src/telegram/telegram-digest.builder.spec.ts` — its fake repository lacks `actionCounts`. It answers zero for all three, and every other digest stays the same.

**US-013**
- `apps/web/tests/i18n/fleet-locale-parity.spec.ts` — its closed list of keys gains the words of the section Actions.

**US-014**
- `apps/web/tests/components/fleet-operator-check-list.spec.ts` — it goes through the known checks and their names. It gains `job_long`.
- `apps/web/tests/i18n/fleet-locale-parity.spec.ts` — its closed list of keys gains the words of `job_long` and `unresponsive`.
- `apps/web/tests/i18n/notifications-fleet-kinds-locale-parity.spec.ts` — its closed list of kinds gains the three kinds with their parameters.

### Seams

- S-1: `OperatorTicker.run` reaches `OperatorActions.run` (US-005).
- S-2: `OperatorTicker.run` reaches `cancelForOperator` of US-004, and the job's runner gets a `CANCEL` command (US-005).
- S-3: `restartRequestedAt` set by US-009 reaches the runner as `restart: true` through US-007, and the runner of US-008 exits on it.
- S-4: an action settled in US-005 or US-009 reaches a user as a notification through US-010.

## Acceptance Criteria

### US-001

1. [unit] `jobSilentItems` answers nothing for a `RUNNING` job on an online runner that started 700 seconds ago and has no heartbeat, for each of the commands `AGENT`, `PLAN`, `REVIEW`, `FIX` and `PHASE`.
2. [unit] `jobSilentItems` answers one error item with the stage `running` for a job of the same age, for each of the commands `RUN`, `THREAD`, `CONFIG_EDIT` and `CONFIG_DRIFT`.
3. [unit] `jobSilentItems` answers an item with the stage `starting` for an `AGENT` job that is `ASSIGNED` for 301 seconds.
4. [unit] `jobLongItems` answers, for a `REVIEW` job that runs for 3601 seconds on an online runner, one item with the kind `job_long`, the severity `warning`, the key `job_long:<job id>`, `runningSec` 3601, the runner's name, and its `startedAt` as `since`.
5. [unit] `jobLongItems` answers nothing for a `REVIEW` job that runs for exactly 3600 seconds.
6. [unit] `jobLongItems` answers nothing for a `RUN`, a `THREAD` and a `PHASE` job that run for 7200 seconds.
7. [unit] `jobLongItems` answers nothing for a job whose runner is offline.
8. [unit] `buildAttention` for a project holds the `job_long` item of a job of that project.
9. [unit] `FleetDashboardService.attentionCheck` lists `job_long` in `partialKinds` when more active jobs exist than the limit reads.
10. [unit] `fleetConfig()` answers `jobLongSec` 3600 without the variable, and 900 with `FLEET_JOB_LONG_SEC=900`; the environment validation refuses `FLEET_JOB_LONG_SEC=abc`.
11. [unit] The digest names an open finding of the check `job_long` as `- Long jobs: <subject name>`.

### US-002

1. [integration] `findIgnoredCancels(before)` answers a `RUNNING` and an `ASSIGNED` job whose cancel was requested before the date, the older request first.
2. [integration] `findIgnoredCancels(before)` leaves out an `UPLOADING` job, a `CANCELLED` job, and a job whose cancel was requested after the date.
3. [unit] `runnerUnhealthyItems` answers, for an enabled online runner with two ignored cancels and no other condition, one `error` item whose only condition is `{ type: 'unresponsive', ignoredCancels: 2 }` and whose `since` is the older request.
4. [unit] `runnerUnhealthyItems` puts `unresponsive` before a credential condition of the same runner.
5. [unit] `runnerUnhealthyItems` answers no `unresponsive` condition for a runner that is offline.
6. [unit] `runnerUnhealthyItems` answers nothing for a disabled online runner with an ignored cancel.
7. [unit] `buildAttention` for a project carries neither the type `unresponsive` nor `ignoredCancels` in any item.
8. [unit] `FleetDashboardService.attentionCheck(now)` calls `findIgnoredCancels` with the date `runnerCancelSec` before `now`, and its items hold the runner with the condition.
9. [unit] `fleetConfig()` answers `runnerCancelSec` 600 without the variable, and 300 with `FLEET_RUNNER_CANCEL_SEC=300`; the environment validation refuses `FLEET_RUNNER_CANCEL_SEC=abc`.
10. [unit] `buildAttention` for a project answers `since` null for an online runner whose only condition is an ignored cancel, and keeps `since` for a runner that is offline.

### US-003

1. [integration] `listSwitches()` on an empty table answers `stop_job` and `restart_runner`, both on.
2. [integration] After `setSwitch('stop_job', false)`, `lockSwitch('stop_job')` answers off and `lockSwitch('restart_runner')` answers on.
3. [integration] `create` answers an id and stores the row with the outcome `pending` and no `finishedAt`.
4. [integration] A second `create` with the same `key` answers null, and one row exists.
5. [integration] `finish(id, 'stopped', now)` answers true and sets the outcome and `finishedAt`.
6. [integration] `finish` on a row that is not `pending` answers false and keeps its outcome.
7. [integration] `findPending(1)` answers the oldest of two pending rows.
8. [integration] `lastRestartAt` answers the newest `startedAt` of the restarts of that runner, and null for a runner without one.
9. [integration] `findPage` answers the newest `startedAt` first, and with a `projectId` only the rows of that project.
10. [integration] `findPage` leaves out a row of a deleted project and keeps a row without a project.
11. [integration] `purgeFinished(before)` deletes a row that finished before the date and keeps a `pending` one that started before it.
12. [unit] `OperatorRetentionProcessor.purge(now)` calls `purgeFinished` with the date 30 days before `now` and records `purged 3 finished actions` when it answers 3, and records nothing when it answers 0.
13. [unit] `OperatorRetentionProcessor.purge` still purges the actions when purging the findings rejects.

### US-004

1. [integration] `cancelForOperator` for a `RUNNING` job of the command `RUN` whose last heartbeat is before `silentBefore` sets its `cancelRequestedAt` and the `cancelReason` `stopped by operator`, and stores one `CANCEL` command for its runner.
2. [integration] That call answers the job, and a cancellation that lists the job under `requested` and its runner under `wake`.
3. [integration] `cancelForOperator` does the same for a job without a heartbeat whose `startedAt` is before `silentBefore`.
4. [integration] `cancelForOperator` answers null and leaves the job unchanged for a silent `RUN` job with a `flowId`.
5. [integration] `cancelForOperator` answers null and leaves the job unchanged for a silent `RUN` job with a `missionId`.
6. [integration] `cancelForOperator` answers null and leaves the job unchanged for a silent `RUN` job with a `missionReviewKey`.
7. [integration] `cancelForOperator` answers null and leaves the job unchanged for a silent `RUN` job whose cancel was requested already.
8. [integration] `cancelForOperator` answers null and leaves the job unchanged for a silent job of the command `THREAD`.
9. [integration] `cancelForOperator` answers null for a job whose heartbeat arrived after `silentBefore`.
10. [unit] `FleetJobOutcomeRecorder.onTerminal` records `wake` false for a `CANCELLED` job with an origin thread and the `cancelReason` `stopped by operator`.
11. [unit] `FleetJobOutcomeRecorder.onTerminal` records `wake` true for such a job with the `cancelReason` `budget:p1`.
12. [unit] `fleetConfig()` answers `jobStopSilentSec` 1800 without the variable, and 2400 with `FLEET_JOB_STOP_SILENT_SEC=2400`.
13. [unit] The environment validation refuses `FLEET_JOB_STOP_SILENT_SEC=abc`.

### US-005

1. [integration] `OperatorTicker.run` stores one `CANCEL` command for the runner of a `RUNNING` job of the command `RUN` whose last heartbeat is 1801 seconds old, and none for one whose last heartbeat is 1700 seconds old.
2. [integration] That run stores one action `stop_job` with the outcome `pending` and `silentSec` 1801, and one audit entry `system.operator.act` with the summary `stop requested`.
3. [integration] A second `OperatorTicker.run` stores no second action.
4. [integration] When the `cancelRequestedAt` of the still silent job was cleared after the first run, the next `OperatorTicker.run` leaves it empty and stores no second `CANCEL` command.
5. [integration] `OperatorTicker.run` stores no action for a silent job while the switch `stop_job` is off.
6. [integration] `OperatorTicker.run` stores no action for a silent job while the check `job_silent` is off.
7. [unit] With `jobStopSilentSec` 60 and `jobSilentErrorSec` 600, `OperatorActions.run` starts no stop for an item with `silentSec` 599.
8. [integration] A pending stop becomes `stopped` when its job is `CANCELLED`, and also when it is `CRASHED` with the `cancelReason` `stopped by operator`.
9. [integration] A pending stop becomes `stopped` when its job is `QUEUED` with a higher `leaseEpoch`.
10. [unit] A pending stop becomes `ended` when its job is `COMPLETED`, and also when the job does not exist.
11. [integration] A pending stop whose job is still `RUNNING` stays `pending` 1200 seconds after its start, and becomes `not_stopped` after 1201 seconds.
12. [unit] When starting the stop of the first of two items rejects, `OperatorActions.run` resolves, logs an error and starts the second.
13. [unit] When settling the first of two pending actions rejects, `OperatorActions.run` resolves, logs an error and settles the second.
14. [unit] `OperatorTicker.run` answers the opened and closed counts of its checks when `OperatorActions.run` rejects.
15. [unit] `OperatorTicker.run` does not call `OperatorActions.run` within `runnerOfflineSec` after the start, nor when `attentionCheck` rejects.

### US-006

1. [review] `packages/fleet-protocol/src/index.ts` interface `RunnerCapabilities` declares `restart?: true` with a comment that says that a service manager starts the runner again, and that a runner without the field is never asked to restart.
2. [review] `packages/fleet-protocol/src/index.ts` interface `SyncResponse` declares `restart?: true` with a comment that says that the runner should exit so that it is started again, and that a runner that does not know the field ignores it.

### US-007

1. [unit] `parseCapabilities` keeps `restart: true`.
2. [unit] `parseCapabilities` rejects `restart: false` and `restart: 'yes'`.
3. [integration] `takeRestartRequest(runnerId, now)` answers true for a request that is 299 seconds old and clears `restartRequestedAt`; a second call answers false.
4. [integration] `takeRestartRequest(runnerId, now)` answers false for a request that is 301 seconds old and clears `restartRequestedAt`.
5. [unit] `SyncService.sync` answers `restart: true` when `takeRestartRequest` answers true.
6. [unit] The answer of `SyncService.sync` has no key `restart` when `takeRestartRequest` answers false.
7. [unit] `SyncService.sync` does not call `takeRestartRequest` when the runner closed the request.
8. [unit] The condition that `SyncService.sync` gives to the notifier's wait answers true while `hasPendingRestart` answers true.

### US-008

1. [unit] `systemdUnit(spec)` has the line `Environment=KODA_RUNNER_SUPERVISOR=systemd`.
2. [unit] `NaxCapabilityProbe.probe()` reports `restart: true` when it was built as supervised, and no key `restart` otherwise.
3. [unit] `runCommand` starts the daemon with `supervised` true when `KODA_RUNNER_SUPERVISOR` is `launchd` or `systemd`, and false when it is absent.
4. [unit] `SyncLoop` calls `onRestart` once for an answer with `restart: true`, after `handleCommands` settled for the commands of the same answer.
5. [unit] A supervised daemon without open jobs whose server answers `restart: true` settles `stopped` with a reason of the kind `restart`.
6. [unit] A supervised daemon with a `RUNNING` job that has a `cancelRequestedAt`, and a `COMPLETED` job that is not done yet, settles `stopped` with a reason of the kind `restart`.
7. [unit] A supervised daemon that holds a `RUNNING` job without a `cancelRequestedAt` keeps syncing after `restart: true` and logs one warning.
8. [unit] A daemon that is not supervised keeps syncing after `restart: true` and logs one warning.
9. [unit] `runCommand` calls `exit` with 75 after `daemon.stop()` resolved, when `stopped` settles with the kind `restart` under `launchd`.
10. [unit] `runCommand` calls `exit` with 75 after 30 seconds of the injected `sleep` when `daemon.stop()` never resolves.
11. [unit] `runCommand` does not call `exit` for a reason of the kind `auth` and answers 0 under `launchd` and 2 under `systemd`.

### US-009

1. [integration] `OperatorTicker.run` with an enabled online runner that has `restart` and holds only one `RUNNING` job whose cancel was requested 601 seconds ago sets the runner's `restartRequestedAt`, and stores one action `restart_runner` with the outcome `pending` and `ignoredCancels` 1.
2. [integration] The next `POST /fleet/runner/sync` of that runner answers `restart: true`.
3. [integration] `requestOperatorRestart` answers null and leaves `restartRequestedAt` empty for a runner that also holds a `RUNNING` thread job without a cancel.
4. [integration] `requestOperatorRestart` answers null for a runner that also holds an `UPLOADING` job.
5. [integration] `requestOperatorRestart` answers null for a runner whose capabilities have no `restart`, and for a disabled runner.
6. [integration] A pending restart becomes `restarted` in the next `OperatorTicker.run` after the runner synced with a new boot id.
7. [integration] A pending restart whose runner keeps its boot id becomes `not_restarted` 301 seconds after its start, and `restartRequestedAt` is empty.
8. [integration] After a restart, `OperatorTicker.run` starts no second one while a cancel that was requested before that restart is still ignored, also when the oldest ignored cancel of that restart has ended.
9. [integration] `OperatorTicker.run` starts a new restart for a cancel that was requested after the last restart and is ignored for 601 seconds.
10. [integration] `OperatorTicker.run` sets no `restartRequestedAt` while the switch `restart_runner` is off.
11. [integration] Starting and settling a restart record the audit entries `restart requested` and `restart: restarted` with the key `system.operator.act`.
12. [unit] When starting a restart rejects, `OperatorActions.run` resolves and logs an error.
13. [integration] `OperatorTicker.run` sets no `restartRequestedAt` while the check `runner_unhealthy` is off.
14. [integration] A pending restart whose runner was deleted becomes `not_restarted`.
15. [integration] When an action with the key of the restart exists already, `OperatorTicker.run` leaves `restartRequestedAt` empty.

### US-010

1. [integration] When `OperatorTicker.run` settles a stop as `stopped`, the user who asked for the job gets one notification `operator_job_stopped` of the category `FLEET_NEEDS_YOU` with the title `Operator stopped a silent job on <owner>/<name>` and the link to the job's page.
2. [integration] For a job that an agent asked for, every global admin gets that notification.
3. [integration] When a stop is settled as `not_stopped`, every global admin gets one notification `operator_job_not_stopped` of the category `FLEET_HEALTH`.
4. [integration] When a restart is settled as `not_restarted`, every global admin gets one notification `operator_runner_not_restarted` with the runner's name in the title and the link `/admin/operator`.
5. [unit] `OperatorActions.run` records no `fleet_operator_action` event for the outcomes `ended` and `restarted`.
6. [integration] Delivering the same event twice leaves one notification for each user.
7. [integration] No notification is sent for a stopped job whose project is deleted.
8. [unit] The parser of the payload answers null for an unknown outcome, and for a job without a `projectId`.

### US-011

1. [integration] `GET /fleet/operator` answers `actions` with `stop_job` and `restart_runner` in that order, both enabled, on an empty database.
2. [integration] `GET /fleet/operator/actions` answers a stored stop with its kind, outcome, subject name, project slug and `silentSec`, and `ignoredCancels` null.
3. [integration] The answer of `GET /fleet/operator/actions` holds neither the requester's id nor the runner's boot id.
4. [integration] `GET /fleet/operator/actions` with a `projectId` answers only the actions of that project.
5. [integration] `GET /fleet/operator/actions` answers 403 to a user without `fleet.operator.read`.
6. [integration] `PATCH /fleet/operator/actions/stop_job` with `enabled` false answers the action switched off, and the next `GET /fleet/operator` shows it off.
7. [integration] That write records one audit entry `fleet.operator.action.update` with the summary `off`; the same write again records none.
8. [integration] `PATCH /fleet/operator/actions/unknown` answers 404.
9. [integration] `PATCH /fleet/operator/actions/stop_job` answers 403 to a user without `fleet.operator.action.update`.
10. [integration] With an approval policy on `fleet.operator.action.update`, the `PATCH` answers 202 and the switch keeps its value.
11. [integration] With `stop_job` switched off, a pending stop of a job that is `CANCELLED` is still settled as `stopped` by the next `OperatorTicker.run`.

### US-012

1. [integration] `actionCounts(start, end)` counts the actions that finished in the period: `stopped`, `restarted`, and `not_stopped` with `not_restarted` as failed.
2. [integration] `actionCounts(start, end)` counts neither an `ended` action, nor a pending one, nor one that finished before the period, nor one of a deleted project.
3. [unit] The digest of a user with `fleet.operator.read` has the line `- Actions: 2 jobs stopped, 1 runner restarted, 1 failed` in the section Operator for these counts.
4. [unit] The digest has the line `- Actions: 1 job stopped` when only one job was stopped.
5. [unit] The digest has no line that starts with `- Actions` when all counts are zero.
6. [unit] The digest of a user without `fleet.operator.read` does not call `actionCounts`.
7. [unit] The builder rejects when `actionCounts` rejects.

### US-013

1. [unit] The Operator page shows the section Actions between Findings and Checks, with one switch for each action of the overview.
2. [unit] The page shows no section Actions and does not request `/fleet/operator/actions` when the overview has no field `actions`.
3. [unit] Using the switch of `stop_job` sends `PATCH /fleet/operator/actions/stop_job` with `enabled` false without asking first, and shows the switch off after the answer.
4. [unit] The switches are disabled for a viewer without `fleet.operator.action.update`.
5. [unit] When the `PATCH` answers a pending approval, the switch keeps its value and a toast says that an approval is pending.
6. [unit] When the `PATCH` fails, the switch keeps its value and a toast shows the message of the error.
7. [unit] A log row of a stopped job links to the job's page, names the project, and shows the sentence for `stopped` with the silent time.
8. [unit] A log row with the outcome `not_restarted` is marked as an error, links to `/admin/fleet/runners` and shows its own sentence.
9. [unit] A log row with an outcome the web does not know shows its code in readable words.
10. [unit] Choosing a project reads `/fleet/operator/actions` again with that `projectId` and the first page.
11. [unit] The log says that there are no actions yet when its page is empty.

### US-014

1. [unit] The check `job_long` has a name and a sentence in both languages, and the list of checks shows them.
2. [unit] `attentionMessage` words a `job_long` item with its running time and its runner in both languages.
3. [unit] `attentionMessage` words the condition `unresponsive` with the number of jobs in both languages.
4. [unit] The inbox words `operator_job_stopped`, `operator_job_not_stopped` and `operator_runner_not_restarted` with their parameters in both languages.

### US-015

1. [unit] `describeAttention` words a `job_long` item with `runningSec` 3900 on `runner-1` as `Running for 1h 5m on runner-1`, in the form `secText` gives to that time.
2. [unit] `describeAttention` words a runner item with the condition `unresponsive` and `ignoredCancels` 2 as `connected, but 2 job(s) ignore their cancel`.
