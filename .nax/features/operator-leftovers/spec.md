# SPEC: The operator finds and stops processes that a job left behind

UI impact: changes

## Summary

A runner notices processes that a finished job left running and reports them to koda. koda shows them as a finding on the Operator page, and after ten minutes asks the runner to stop them. The runner stops only a process that provably belongs to that finished job. The action is recorded in the action log, followed to its end, counted in the daily digest, and has a switch. A person is told only when it did not work.

## Motivation

Agents start servers in the background and forget them. Four runs of koda's own repository once left 75 database servers behind, which held 3.2 GB for days. The rules of today miss them: the runner ends what is left of a mission phase only, and finds it by process group or working directory. A server that an agent started in a group of its own, or from another directory, escapes both, and for the other kinds of job nothing looks at all.

## Design

### Background

Applies to: background.

This is the seventh and last slice of the always-on operator: rules on a schedule, no model. The owner decided on 2027-01-01: stopping is switched on from the start; it happens ten minutes after the job ended; containers are not part of this feature, because nothing proves which job a container belongs to.

Measured the same day. nax hands only a short list of variables to the agents it starts over ACP, so a variable of koda's own would be lost there, while `PATH` is always handed on. On macOS `ps -E` shows the environment of node, bun and python processes, also inside the sandbox, but hides it for the programs of the system, such as `/bin/bash` and `/bin/sleep`. It writes a line break inside a value as `\012`, so a value cannot fake a line of the listing.

### The marker of a job (US-002)

New file `apps/runner/src/executor/job-marker.ts`:

```ts
/** `<workspace>/.jobs/<jobId>/koda-job`. Nothing ever exists at this path. */
export function jobMarker(workspaceRoot: string, jobId: string): string;
/** The PATH value without any entry that is a marker under this workspace root. */
export function withoutJobMarkers(path: string, workspaceRoot: string): string;
/** `withoutJobMarkers`, and then the marker of the job as the last entry. */
export function withJobMarker(path: string, workspaceRoot: string, jobId: string): string;
/** The ids of the jobs whose marker under this workspace root stands in any value of the environment. */
export function inheritedJobIds(env: Readonly<Record<string, string | undefined>>, workspaceRoot: string): Set<string>;
```

`jobMarker` is built on `jobDirFor`. `HostExecutor` sets the `PATH` of every nax process it starts through `withJobMarker`: in `spawn`, `spawnFixStep` and `spawnGateStep`, with or without credentials. Every process inherits it. Being the last entry, and a path that does not exist, it changes no command lookup. A retry of a job has the same marker, because the job directory is the same.

A runner can itself be started from inside a job, or from a service file that was written there, and then its own `PATH` carries the marker of that job. Everything it starts would count as a leftover of it, live jobs included. So `startDaemon` does two things before it starts any process:

1. It remembers the **inherited jobs**: every job id whose marker under its workspace root stands anywhere in its own environment, in any variable, read by `inheritedJobIds(env, workspaceRoot)` of the same file.
2. It puts its own `process.env.PATH` through `withoutJobMarkers`, so that the jobs it starts do not carry those markers.

The second alone is not enough. Another variable can hold a copy of the `PATH`, and a child that Bun starts without an explicit environment gets the one the runner was started with. So a process with the marker of an inherited job is never reported and never signalled by this runner.

### Listing marked processes (US-003)

New file `apps/runner/src/executor/job-processes.ts`:

```ts
export interface MarkedProcess { readonly pid: number; readonly jobIds: readonly string[]; readonly program: string }
export function listMarkedProcesses(workspaceRoot: string, deps?: MarkedProcessDeps): Promise<MarkedProcess[]>;
```

It answers the processes of the runner's own user whose **environment** holds a marker under this workspace root, where the directory between `.jobs/` and `/koda-job` passes `assertSegment`. `jobIds` has each such job once: a process can carry several markers when one job started another. Left out: pids up to 1, zombies, and the runner with every parent of it, by the same rule as `lineage` in `leftover-processes.ts`, which is exported for this and takes any entries with a `pid` and a `ppid`.

- **Linux:** `/proc/<pid>/environ`. A process whose file cannot be read is left out.
- **macOS:** two listings of `ps`, one with the environment (`-E`) and one without, both unlimited in width. The environment is what follows the command text of the same pid in the first listing. When the text of the first does not begin with the text of the second, the process is left out of this listing. So a marker that stands only in the arguments of a command, as in `ls <marker>`, does not count.

`program` is the base name of `comm` as `ps` prints it, on both systems, without control characters, at most 60 characters. Arguments and environments can hold secrets: they are never logged, stored or reported, also not in an error.

The listing rejects when a command fails or is ended by its time limit. Commands are run with `commandOutput` of `leftover-processes.ts`. `MarkedProcessDeps` is `{ platform?, run?, readEnviron?, selfPid?, uid? }`: the platform, the command runner with the signature of `commandOutput`, the read of `/proc/<pid>/environ`, and who the runner is. Each has the real one as its default.

### The wire (US-001)

`packages/fleet-protocol` gains four things. The protocol version does not move.

```ts
/** What a finished job left running on this runner. */
export interface JobLeftovers { jobId: string; processes: number; programs: string[] }
```

- `RunnerCapabilities.leftovers?: true`: this runner lists and stops what its jobs leave behind.
- `SyncRequest.leftovers?: JobLeftovers[]`: the complete list of the newest look, empty when there is nothing; absent when there is no new look to report.
- `SyncResponse.stopLeftovers?: string[]`: ids of finished jobs whose leftovers the runner should stop.

koda names jobs and never process ids, so a reused pid cannot be hit.

### The runner looks and reports (US-004)

New `LeftoverWatch` in `apps/runner/src/daemon/leftover-watch.ts`, with `look(): Promise<void>`, and `next()` and `settle(status)` like `HousekeepingReport`. Its dependencies are `{ list, journal, inheritedJobIds, log, signal, sleep, nowMs }`, so a test needs no real process and no real clock. Two looks never run at once: a call during a running one makes exactly one more look follow it.

`LeftoverWatch.close(): Promise<void>` starts nothing new and resolves when a running look or stop has ended. From the moment it is called no signal is sent and the journal is not read any more: a look or pass that waits for a listing or a pause ends at its next step, and a pause ends at once. So a caller that does not wait may close the journal right after it.

`look` lists the marked processes and then reads the journal. A job is **finished** for the runner when the journal has no row of it without a `doneAt`; a job whose rows were pruned is finished too. A process with the marker of an inherited job does not count. Any other counts only when **every** job in its `jobIds` is finished, and then it counts for each of them. The report has one entry for each finished job with such a process: the number of processes, and at most 5 different program names in alphabetical order. The entries are in the order of their job ids as text, and only the first `LEFTOVER_JOBS_MAX`, 100, are kept. What the API would refuse is left out: a job id of more than 64 characters, and an empty program name.

The newest report replaces one that was not sent, and `settle` never drops a report that is newer than the one the request carried. `next()` answers it until a request that carried it was answered with 2xx, 400 or 413. When a listing rejects, nothing is reported, and one warning is logged until a listing works again.

### The report travels with the sync (US-005)

`Tuning` gains `leftoverLookMs`, 60000. The daemon builds the watch, calls `look` once at its start and then at that interval, with its other timers. `stop()` stops the timer and awaits `close()` before the journal is closed and the home is released; `crash()` calls `close()` before it closes the journal and does not wait.

`SyncLoopDeps` gains `leftovers?: { next(): JobLeftovers[] | undefined; settle(status: number | null): void }`. The report does not keep a sync from being woken, and is no reason to answer at once. Its bytes count against the limit of a request, like those of the housekeeping report. A request with a report is not one that only tries the capabilities, and the requests that do try them carry no report. So a refused report never makes the runner withhold its capabilities.

### The runner stops them (US-006)

`LeftoverWatch.stop(jobIds: readonly string[]): void` works through the jobs in the background, one pass for each; ids that arrive meanwhile wait, each once. An id that does not pass `assertSegment` is dropped. For one job a pass goes like this:

1. List the marked processes, and **after** the listing read the journal. When the job is not finished, the pass ends with one warning, and nothing is signalled. A process is a target only when it carries the marker of this job, no marker of an inherited job, and every other job in its `jobIds` is finished too. A retry has the same marker, and its row is written before its nax starts, so its processes are never signalled.
2. Send SIGTERM to each listed process of the job that did not get one.
3. List again every `LEFTOVER_STOP_POLL_MS`, 250 ms, with the same check. Two listings in a row without a process of the job end the pass.
4. After `LEFTOVER_STOP_GRACE_MS`, 5 seconds, send SIGKILL instead, and give up 2 seconds later with one warning.

Between the read of the journal and a signal nothing is awaited. Each process is signalled on its own, never a process group, because a group could hold a process without the marker. A signal that fails is ignored; the next listing tells. After a pass `look` runs at once, so the next sync reports the result. The log line of a pass has the job id, the number of processes and the program names.

### The request reaches the runner (US-007)

`SyncLoopDeps` gains `onStopLeftovers?: (jobIds: readonly string[]) => void`, called after the commands of the answer were handled when `stopLeftovers` has an id. The daemon passes the ids to `LeftoverWatch.stop`.

### Saying that a runner can do it (US-008)

`NaxProbeDeps` gains `listsMarkedProcesses?: () => Promise<boolean>`. `NaxCapabilityProbe` reports `leftovers: true` when it answers true, and no such field when it answers false or is absent. The configuration that `createCapabilityProbe` takes gains `workspaceRoot`, and it passes one that calls `listMarkedProcesses` with that root and answers whether it resolved. A runner whose capabilities are written in `runner.json` reports what that file says. The parser of that file in `runner-config.ts` keeps known fields only, so it and `StaticCapabilities` gain `leftovers?: true`; any other value than `true` is a configuration error. This story comes after the stop, so a runner that says it can also does.

### Storing the report (US-009)

One migration, `20270308120000_runner_leftovers`, adds to `Runner`: `leftovers Json?`, `leftoversAt DateTime?`, `leftoverStopJobIds String[] @default([])` and `leftoverStopRequestedAt DateTime?`.

The API parses the capability as strictly as `worktreeCleanup`. `parseSyncRequest` takes `leftovers`: at most 100 entries, each with a `jobId` of 1 to 64 characters, `processes` a whole number from 1 to 100000, and at most 5 `programs` of 1 to 60 characters each; the same job twice, or anything else, is a 400 for the field `leftovers`. `recordRunnerSync` stores the list and the time of the sync in the write of the heartbeat; a sync without the field keeps both.

### The check (US-010)

`ATTENTION_KINDS` gains `job_leftover` at its end, and with it the operator gains a twelfth check. The digest calls it `Leftover processes`. `AttentionItem` and its DTO gain `leftover?: { processes: number; programs: string[] }` and `runnerId?: string`, which this kind alone sets.

`IDashboardRepository` gains `findLeftovers(scope: DashboardScope, finishedBefore: Date, limit: number): Promise<JobLeftover[]>`, with `JobLeftover` `{ runnerId, runnerName, jobId, feature, projectId, projectSlug, processes, programs, finishedAt }`. It reads the stored reports of the enabled runners whose stored capabilities have `leftovers`, and answers the entries whose job exists in the scope, has a project that is not deleted, is in a terminal state and has a `finishedAt` before `finishedBefore`, the oldest first and then by job id. A job that the report names but that is not terminal in koda is not answered. The report of a runner that is offline still counts, because it is the last thing known.

`readAttention` asks for `LEFTOVER_ITEMS_MAX`, 200, entries that ended more than `LEFTOVER_SETTLE_SEC`, 120 seconds, ago: a normal end can take a moment. A full answer makes the kind partial. `leftoverItems` in the new file `attention-leftovers.ts` makes one item of each: key `job_leftover:<runnerId>:<jobId>`, severity `warning`, subject type `job`, the job's id, its feature as the name, its project's slug, `since` the job's `finishedAt`, `runnerId`, `runnerName` and `leftover`. `buildAttention` adds them in both scopes, and `AttentionInput` gains `leftovers`.

### Asking for a stop (US-011)

`RunnersService` gains `requestLeftoverStop(runnerId: string, jobId: string, now: Date): Promise<{ name: string; processes: number; programs: string[] } | null>`, for a caller that holds the transaction. It locks the runner's row, and answers null and writes nothing unless the runner is enabled, online, has the capability `leftovers`, and has a stored report that names the job and is at most `LEFTOVER_REPORT_TTL_MS`, 5 minutes, old. Else it adds the job's id to `leftoverStopJobIds`, once, and sets `leftoverStopRequestedAt` to `now`.

The same service gains `leftoverState(runnerId: string, jobId: string): Promise<{ reportedAt: Date | null; present: boolean } | null>`, null when the runner does not exist, which locks the row, and `clearLeftoverStop(runnerId, jobId)`, which removes the one id. `wakeRunner` is used as it is.

### Handing the request to the runner (US-012)

`IFleetJobRepository` gains `hasPendingLeftoverStop(runnerId, now)` and `takeLeftoverStops(runnerId, now): Promise<string[]>`, beside the two methods of the restart request. Taking empties the list and the time in one conditional statement, and answers the ids only when the runner is enabled and the request is at most `LEFTOVER_STOP_TTL_MS`, 5 minutes, old. `SyncService` wakes from its wait for such a request, takes it after the restart request as bookkeeping under `runner.command-delivery`, whose text also names it, and sends `stopLeftovers` only when it got at least one id, so a take that answers nothing adds no key. It is not taken when the runner closed the request. A lost answer loses the request.

### The action (US-013, US-014)

`OPERATOR_ACTION_KINDS` gains `stop_leftovers`, and `OPERATOR_ACTION_OUTCOMES` gains `cleaned` and `not_cleaned`; the last is a failure. The evidence is `{ runnerId, runnerName, leaseEpoch, repo, processes, programs }`, as `StopLeftoversEvidence`. `OperatorActionDto` gains `processes` and `programs`, null for the other kinds. `OPERATOR_ACTION_EVENT_OUTCOMES_OF` gains the kind with an empty list until US-015, so a settled stop tells nobody before that story.

`IFleetConfig` gains `leftoverStopSec`, from `FLEET_LEFTOVER_STOP_SEC`, 600 when absent, validated in `env.validation.ts` from 120 to 86400.

### When the operator asks for a stop (US-013)

`OperatorActions.run` starts a stop for each item of the kind `job_leftover` whose `since` is at least `leftoverStopSec` ago, when that check is on, after the CI reruns, each in a transaction of its own:

1. `lockSwitch('stop_leftovers')`. When it is off, nothing happens.
2. `requestLeftoverStop`, which locks the row of the runner. When it answers null, nothing happens.
3. Read the job with `findById`, without a lock: the order of locks is runner before job, and the runner checks again before every signal. When the job does not exist or is not in a terminal state, the transaction is rolled back.
4. `create` with the key `stop_leftovers:<runnerId>:<jobId>:<leaseEpoch>`, the job as the subject, its feature as the name and its project. When an action with that key exists, the transaction is rolled back, so no request is stored. So leftovers of one attempt are stopped once, and never again while the action is kept.
5. One audit entry, `system.operator.act`, resource type `fleet-job`, summary `leftover stop requested`.

After the commit the runner is woken. The runner of an item is its `runnerId`.

### How a stop ends (US-014)

Settling a pending stop: `leftoverState` first, which locks the row of the runner, then the job with `findById`. The rows apply in this order:

| What is found | Outcome |
|---|---|
| the job does not exist, is not in a terminal state, or has another `leaseEpoch` than the evidence | `ended` |
| the runner does not exist | `not_cleaned` |
| a report newer than the start of the action does not name the job | `cleaned` |
| anything else, and the action started more than 5 minutes ago | `not_cleaned` |
| anything else | stays `pending` |

`ended` means that the job was started again or is gone, so nothing says any more whose processes these are. What is left after a new attempt is a new case with a key of its own. `ended` and `not_cleaned` also call `clearLeftoverStop`. Each has one audit entry, summary `leftover stop: <outcome>`.

### Telling a person (US-015)

`OPERATOR_ACTION_EVENT_OUTCOMES` gains `not_cleaned`, for the kind `stop_leftovers` only. `cleaned` and `ended` send nothing. The payload has the project and the repository, and null for who asked. Every global admin gets one notification of the category `FLEET_HEALTH` and the kind `operator_leftovers_not_cleaned`, titled `Operator could not stop leftover processes on <runner>`, with the parameters `runner` and `feature` and a link to the job's page. `FleetOperatorActionPayload` gains `runner: string | null` for it, null for the other kinds; for those a payload without the key is read as null, and for a `stop_leftovers` it is malformed. When the project is deleted nothing is sent.

### The digest (US-016)

The line of the actions in the section Operator gains a part after the CI runs: `2 jobs cleaned up`, or `1 job cleaned up`, left out when it is zero. `not_cleaned` counts as failed, and `ended` is not counted, as today. `actionCounts` answers `cleaned` as well.

### The web (US-017)

No new layout: the lists of findings, switches, log rows and checks exist, and this story adds their words in both languages.

- The web's `ATTENTION_KINDS` gains `job_leftover`, and its `AttentionItem` gains `leftover`. `attentionMessage` words it with the number of processes, the programs and the runner. Without the field it is `unknown`, as for the other kinds. It links to the job, as every item with the subject type `job` does.
- The check and the switch `stop_leftovers` each have a name and a sentence. The sentence of the switch says that koda stops only processes that carry the mark of a finished job.
- The action log words `pending`, `cleaned`, `ended` and `not_cleaned` with the number of processes and the programs, links to the job, and marks `not_cleaned` as an error.
- The notification kind has its words.

### The CLI (US-018)

`koda fleet status` words `job_leftover` with the number of processes, the programs and the runner, in the singular for one process.

### Failure Handling

Applies to: US-004, US-006, US-010, US-013, US-014.

- When the processes cannot be listed, the runner reports nothing, and the stored report and its findings stay (US-004).
- When a listing fails during a stop, the pass ends for that job with one warning and nothing further is signalled (US-006).
- When the stored report of one runner cannot be read as a list, it counts as empty, and the other runners are read (US-010).
- When starting or settling one stop fails, its transaction is rolled back, the error is logged, and the others go on (US-013, US-014).

### Integration

Applies to: US-002, US-003, US-005, US-007, US-008, US-009, US-010, US-013, US-015, US-016.

Symbols this feature changes. The baselines only locate the code:

- **`lineage`** in `leftover-processes.ts`. Baseline: private. Target: exported, with entries of `Pick<ProcessEntry, 'pid' | 'ppid'>`; what it answers stays the same (US-003).
- **`HostExecutor`**. Baseline: `PATH` is the shim directory and the daemon's `PATH`. Target: the marker follows as the last entry in all three starts (US-002).
- **`startDaemon`**. Target: reads the inherited jobs and takes their markers out of its own `PATH` first (US-002), and runs and closes the watch (US-005).
- **`SyncLoopDeps`**. Target: also `leftovers?: { next(); settle(status) }` (US-005) and `onStopLeftovers` (US-007).
- **`createCapabilityProbe`**. Target: its configuration also has `workspaceRoot` (US-008).
- **`recordRunnerSync`**. Target: also takes `leftovers?: JobLeftovers[]` (US-009).
- **`AttentionInput`**. Target: also `leftovers: readonly JobLeftover[]` (US-010).
- **`OperatorActions`**. Target: its `OperatorActionsConfig` also has `leftoverStopSec`, and its `jobRepo` also offers `findById`; the number of constructor parameters stays as it is (US-013).
- **`OperatorActionEvidence`**. Target: also `StopLeftoversEvidence` (US-013).
- **`TelegramDigestActionCounts`**. Target: also `cleaned: number` (US-016).

Used as they are: `jobDirFor`, `assertSegment`, `commandOutput`, `endLeftovers`, `isRunnerOnline`, `readCapabilities`, `isTerminal`, `lockRunners`, `RunnerNotifier`, `AuditRecorder`, `bookkeeping`, `OutboxService`, `NotificationWriter`, `extractApiError`.

## Out of Scope

- Containers that a job started, neither listing nor stopping them.
- Processes of thread sessions and of the config jobs `CONFIG_EDIT` and `CONFIG_DRIFT`. They carry no marker, and the ledger of owned processes covers the backends of threads.
- Processes whose environment the system hides. On macOS these are the programs of the system itself, such as a plain `/bin/bash` loop.
- Processes that a service manager started for a job, such as with `launchctl` or `systemd-run`. They inherit nothing from the job.
- Changing how a mission phase ends what it left in its group and its clone. `endLeftovers` stays as it is.
- Stopping leftovers of a job that runs again. They carry the same marker as the new attempt and are stopped after it ended.
- A shared service that a job started on purpose, such as a virtual machine or a terminal multiplexer. It carries the marker and is stopped like any other leftover.
- Trying a second time to stop the leftovers of one attempt. A person does it after `not_cleaned`.
- A button or a CLI command to stop leftovers by hand, and changing the time on the page.
- Reporting arguments, environments, working directories or process ids to koda.
- A leftover stop on a runner that is offline, disabled or older than this feature.
- Windows runners.
- Two runners that share one workspace root. Each would take the jobs of the other for finished.
- Leftovers of a job from inside which the runner itself was started. This runner leaves them alone.
- Editing `.nax/`, the guides and the changeset file. A person does that after the run, no story does.
- US-004 only: more than 100 finished jobs with leftovers on one runner. The list is cut, and a job that is cut off reads as cleaned.
- US-006 only: a process that forks faster than it is signalled. The pass gives up after 7 seconds and the action becomes `not_cleaned`.
- US-006 only: a pid that is reused between a listing and the signal that follows it without a wait. The time is too short to matter.
- US-012 only: sending a request again when its answer was lost.
- US-013 only: more than one API process running the operator. The unique key and the row locks keep an action from starting twice.

## Stories

Eighteen stories, one capability: what a job leaves running is seen, stopped and accounted for.

### US-001: Declare leftovers in the protocol

Workdir: `packages/fleet-protocol`

No dependencies.

**No-test:** optional fields of interfaces; the package has no runtime code for them.

### US-002: Mark the processes of a job

Workdir: `apps/runner`

No dependencies.

Add the marker to the three starts of nax, and read and remove the markers that the daemon itself was started with.

### US-003: List the marked processes

Workdir: `apps/runner`

Depends on US-002.

Add the listing for macOS and Linux.

### US-004: Find what finished jobs left behind

Workdir: `apps/runner`

Depends on US-001, US-003.

Add the watch with its look, its report and its end.

### US-005: Send the report with the sync

Workdir: `apps/runner`

Depends on US-004.

Run the watch in the daemon and carry its report in the sync request.

### US-006: Stop the leftovers of a job

Workdir: `apps/runner`

Depends on US-004.

Add the stop pass to `LeftoverWatch`.

### US-007: Stop on the request of koda

Workdir: `apps/runner`

Depends on US-005, US-006.

Add the call in the sync loop and wire it in the daemon.

### US-008: Say that a runner handles leftovers

Workdir: `apps/runner`

Depends on US-007.

Add the capability to the probe.

### US-009: Store what a runner reports

Workdir: `apps/api`

Depends on US-001.

Add the migration, the capability, the parser and the write.

### US-010: Report leftovers as a finding

Workdir: `apps/api`

Depends on US-009.

Add the read, the rule, the kind and its name in the digest. Run `bun run generate:spec` at the repository root.

### US-011: Keep a stop request for a runner

Workdir: `apps/api`

Depends on US-009.

Add the request, its state and its removal to `RunnersService`.

### US-012: Hand the stop request to the runner

Workdir: `apps/api`

Depends on US-011.

Add taking the request and sending it in the sync.

### US-013: Stop leftovers after ten minutes

Workdir: `apps/api`

Depends on US-010, US-012.

Add the action with its setting, starting it, and its fields in the log. The action stays pending until US-014. Run `bun run generate:spec` at the repository root.

### US-014: Follow a stop to its end

Workdir: `apps/api`

Depends on US-013.

Add settling a pending stop.

### US-015: Tell the admins when a stop did not work

Workdir: `apps/api`

Depends on US-014.

Add the outcome to the event, its parser, the draft and the branch in the subscriber.

### US-016: Count cleaned jobs in the digest

Workdir: `apps/api`

Depends on US-010, US-013.

Add the count and the part of the line.

### US-017: Word leftovers in the web

Workdir: `apps/web`

Depends on US-010, US-013, US-015.

Add the words of the finding, the check, the switch, the log and the notification in both languages.

### US-018: Word leftovers in the CLI

Workdir: `apps/cli`

Depends on US-010.

Run `bun run generate:cli` at the repository root before the work, so that the types know the new field.

### Context Files

**US-001**
- `packages/fleet-protocol/src/index.ts` — `worktreeCleanup`, `housekeeping` and `restart` are the models

**US-002**
- `apps/runner/src/executor/host-executor.ts` — the three starts of nax
- `apps/runner/src/executor/nax-env.ts` — how the environment is put together
- `apps/runner/src/paths/safe-segment.ts` — `jobDirFor`
- `apps/runner/src/daemon/daemon.ts` — the start of the daemon

**US-003**
- `apps/runner/src/executor/phase-job/leftover-processes.ts` — `lineage`, `commandOutput` and a listing for both systems
- `apps/runner/src/executor/job-marker.ts` — created by US-002
- `apps/runner/src/paths/safe-segment.ts` — `assertSegment`

**US-004**
- `apps/runner/src/daemon/housekeeping-report.ts` — such a report with `next` and `settle`
- `apps/runner/src/executor/job-processes.ts` — created by US-003
- `apps/runner/src/journal/journal.ts` — the rows of a job

**US-005**
- `apps/runner/src/daemon/daemon.ts` — timers, the loop and the two ways to end
- `apps/runner/src/daemon/tuning.ts` — the intervals
- `apps/runner/src/sync/sync-loop.ts` — how a report is sent and settled, and the requests that only try the capabilities
- `apps/runner/src/sync/batch.ts` — what counts against the size of a request
- `apps/runner/src/daemon/leftover-watch.ts` — created by US-004

**US-006**
- `apps/runner/src/daemon/leftover-watch.ts` — created by US-004
- `apps/runner/src/executor/phase-job/leftover-processes.ts` — the same order of signals

**US-007**
- `apps/runner/src/sync/sync-loop.ts` — where `onRestart` is called
- `apps/runner/src/daemon/daemon.ts` — where `restart` is wired

**US-008**
- `apps/runner/src/capabilities/nax-probe.ts` — the capabilities, and `listsProcesses` as such a dependency
- `apps/runner/src/capabilities/create-probe.ts` — builds the probe
- `apps/runner/src/config/runner-config.ts` — the capabilities that `runner.json` can hold
- `apps/runner/src/executor/job-processes.ts` — created by US-003

**US-009**
- `apps/api/src/fleet/sync/sync-request.parser.ts` — the limits and the parsers
- `apps/api/src/fleet/common/capabilities-core.ts` — `worktreeCleanup`
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts` — `recordRunnerSync`
- `apps/api/src/fleet/sync/sync.service.ts` — the call

**US-010**
- `apps/api/src/fleet/dashboard/dashboard.types.ts` — kinds and the item; the DTO is in `dto/fleet-dashboard.dto.ts` beside it
- `apps/api/src/fleet/dashboard/attention-releases.ts` — such a rule
- `apps/api/src/fleet/dashboard/attention-rules.ts` — where the rules are joined
- `apps/api/src/fleet/dashboard/dashboard.service.ts` — the reads and the partial kinds
- `apps/api/src/fleet/dashboard/prisma-dashboard.repository.ts` — the reads; the interface is in `domain/dashboard.domain.ts` beside it, and the name for the digest is in `telegram-digest.builder.ts`

**US-011**
- `apps/api/src/fleet/runners/runners.service.ts` — `requestOperatorRestart` is the model
- `apps/api/src/fleet/runners/prisma-runner.repository.ts` — the writes of a restart request; the interface is in `domain/runner.domain.ts` beside it

**US-012**
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts` — `takeRestartRequest`; the interface is in `domain/fleet-job.domain.ts` beside it
- `apps/api/src/fleet/sync/sync.service.ts` — where it is taken and sent

**US-013**
- `apps/api/src/fleet/operator/operator-actions.ts` — the other three actions
- `apps/api/src/fleet/operator/domain/operator-action.domain.ts` — kinds, outcomes and evidence
- `apps/api/src/fleet/operator/dto/operator-action.dto.ts` — the log row
- `apps/api/src/config/fleet.config.ts` — the settings

**US-014**
- `apps/api/src/fleet/operator/operator-actions.ts` — `settleRestart` is the model
- `apps/api/src/fleet/runners/runners.service.ts` — `leftoverState` and `clearLeftoverStop` of US-011

**US-015**
- `apps/api/src/notifications/fleet/fleet-notification-events.ts` — the event and its parser
- `apps/api/src/notifications/fleet/fleet-notification-drafts.ts` — the drafts
- `apps/api/src/notifications/fleet/operator-action.subscriber.ts` — who is told
- `apps/api/src/fleet/operator/operator-actions.ts` — the payload

**US-016**
- `apps/api/src/telegram/telegram-digest.builder.ts` — the line
- `apps/api/src/telegram/prisma-telegram-digest.repository.ts` — the count

**US-017**
- `apps/web/lib/fleet-dashboard.ts` — the words of an item
- `apps/web/lib/fleet-dashboard-types.ts` — the kinds
- `apps/web/components/fleet/operator/ActionList.vue` — the log row
- `apps/web/lib/fleet-operator-types.ts` — the action and the failures
- `apps/web/i18n/locales/en.json` — the words; the Chinese ones are in `zh.json` beside it

**US-018**
- `apps/cli/src/commands/fleet-status.ts` — the words of an item

### Creates

**US-002**
- `apps/runner/src/executor/job-marker.ts` — the marker

**US-003**
- `apps/runner/src/executor/job-processes.ts` — the listing

**US-004**
- `apps/runner/src/daemon/leftover-watch.ts` — the look and the report

**US-009**
- `apps/api/prisma/migrations/20270308120000_runner_leftovers/migration.sql` — the four columns

**US-010**
- `apps/api/src/fleet/dashboard/attention-leftovers.ts` — the rule

### Modifies

**US-005**
- `apps/runner/src/daemon/tuning.spec.ts` — it compares the complete `TUNING`. It gains `leftoverLookMs: 60_000`.

**US-008**
- `apps/runner/src/capabilities/create-probe.spec.ts` — it builds the configuration by hand. Each gains a temporary `workspaceRoot`, and the expectations stay the same.

**US-009**
- `apps/api/test/integration/fleet/thread-worktree-cleanup-migration.integration.spec.ts` — it creates a `Runner` in a schema that stops at an older migration. It also applies the new migration, as it does for the restart columns.

**US-010**
- `apps/api/src/fleet/dashboard/attention-heartbeats.spec.ts` — it pins `OPERATOR_CHECK_IDS` as a closed list of 11 and builds a complete `AttentionInput`. The list gains `job_leftover` at its end, the number is 12, and the input gains an empty `leftovers`.
- `apps/api/src/fleet/dashboard/attention-ci-timeouts.spec.ts` — it pins `OPERATOR_CHECK_IDS` as a closed list of 11 and builds a complete `AttentionInput`. The list gains `job_leftover` at its end, the number is 12, and the input gains an empty `leftovers`.
- `apps/api/src/fleet/dashboard/attention-releases.spec.ts` — it pins the two kinds of the release watch as the last two of `ATTENTION_KINDS`. `job_leftover` now follows them, and the two stay next to each other.
- `apps/api/src/fleet/dashboard/attention-rules.spec.ts` — its complete `AttentionInput` gains an empty `leftovers`, and the expectations stay the same.
- `apps/api/src/fleet/dashboard/dashboard.service.spec.ts` — its fake repository gains `findLeftovers` with no entries, and the expectations stay the same.

**US-013**
- `apps/api/src/common/test-helpers/fleet-config.ts` — the complete test configuration gains `leftoverStopSec: 600`.
- `apps/api/src/config/fleet.config.spec.ts` — it goes through the settings and their defaults. It gains `leftoverStopSec`.
- `apps/api/src/fleet/operator/operator-actions.spec.ts` — its configuration and its fake `RunnersService` gain what the new action reads, and the expectations of the other actions stay the same.
- `apps/api/src/fleet/fleet-openapi.contract.spec.ts` — it pins the complete list of the fields of `OperatorActionDto`. The list gains `processes` and `programs`, and still holds no user and no process id.
- `apps/api/test/integration/fleet/operator/operator-actions-api.integration.spec.ts` — it pins the closed list of switches and complete log rows. The list gains `stop_leftovers`, switched on, at its end, and the rows gain `processes` and `programs`, null.
- `apps/api/test/integration/fleet/operator/operator-action-repository.integration.spec.ts` — it pins the closed list of switches. The list gains `stop_leftovers`, switched on, at its end.

**US-015**
- `apps/api/src/notifications/fleet/fleet-notification-events.spec.ts` — it compares complete payloads. Each gains `runner`, null for the other kinds.
- `apps/api/src/notifications/fleet/fleet-notification-drafts.spec.ts` — its complete payload gains `runner`, null.
- `apps/api/src/fleet/operator/operator-actions.spec.ts` — it compares complete payloads of the event. Each gains `runner`, null for the other kinds.

**US-016**
- `apps/api/src/telegram/telegram-digest.builder.spec.ts` — its fake repository answers complete action counts. Each gains `cleaned`, 0, and the expected texts stay the same.
- `apps/api/test/integration/telegram/telegram-digest.integration.spec.ts` — it compares complete action counts. They gain `cleaned`.

**US-017**
- `apps/web/tests/i18n/fleet-locale-parity.spec.ts` — its closed lists gain the switch `stop_leftovers` and the four log rows of that kind.
- `apps/web/tests/i18n/notifications-fleet-kinds-locale-parity.spec.ts` — its closed list gains `operator_leftovers_not_cleaned` with `runner` and `feature`.
- `apps/web/tests/pages/admin-operator-actions.spec.ts` — its complete `OperatorAction` fixtures gain `processes` and `programs`, null. The sentences and links it expects stay the same.
- `apps/web/tests/components/fleet-operator-check-list.spec.ts` — it goes through the known checks and their names. It gains `job_leftover`.

### Seams

- S-1: a process that `HostExecutor.spawn` started is found by `listMarkedProcesses` (US-003).
- S-2: the daemon's sync request carries what `LeftoverWatch` found (US-005).
- S-3: a sync answer with `stopLeftovers` ends a real leftover process (US-007).
- S-4: a report that arrives through `POST /fleet/runner/sync` becomes an open finding through `OperatorTicker.run` (US-010).
- S-5: `OperatorTicker.run` stores a request that the next `POST /fleet/runner/sync` of that runner answers with (US-013).
- S-6: a settled `not_cleaned` reaches the notifications of the admins through the outbox (US-015).

## Acceptance Criteria

### US-001

1. [review] `RunnerCapabilities` in `packages/fleet-protocol/src/index.ts` has the optional field `leftovers` of the type `true`, with a comment that says what a runner with it can do.
2. [review] `JobLeftovers` is exported from `packages/fleet-protocol/src/index.ts` with `jobId`, `processes` and `programs`.
3. [review] `SyncRequest` has the optional field `leftovers` of the type `JobLeftovers[]`, with a comment that says that an empty list means nothing was found and an absent one that there is no new look.
4. [review] `SyncResponse` has the optional field `stopLeftovers` of the type `string[]`, with a comment that says that it names finished jobs.

### US-002

1. [unit] `withJobMarker('/usr/bin:/bin', '/ws', 'job-1')` answers `/usr/bin:/bin:/ws/.jobs/job-1/koda-job`.
2. [integration] `HostExecutor.spawn` starts nax for a `RUN` job with credentials with a `PATH` whose first entry is the shim directory and whose last entry is the marker of the job.
3. [integration] `HostExecutor.spawn` starts nax for a `PLAN` job without credentials with a `PATH` whose last entry is the marker of the job.
4. [integration] `HostExecutor.spawnFixStep` starts nax with a `PATH` whose last entry is the marker of the job.
5. [integration] `HostExecutor.spawnGateStep` starts nax with a `PATH` whose last entry is the marker of the job.
6. [unit] `withJobMarker` answers a value without the marker of another job that stood in the given value.
7. [unit] `withoutJobMarkers` keeps a marker under another workspace root.
8. [integration] A daemon that was started with the marker of a job in its `PATH` has no such entry in `process.env.PATH` after its start.
9. [unit] `inheritedJobIds` answers a job whose marker stands in a variable other than `PATH`, and none under another workspace root.

### US-003

1. [integration] `listMarkedProcesses` answers the pid and the job id of a real bun process that was started detached, with the marker in its `PATH` and another working directory. Skipped inside the sandbox of nax, which refuses `ps`.
2. [integration] `listMarkedProcesses` answers a bun process that `HostExecutor.spawn` started as nax, with the id of its job. Skipped inside the sandbox of nax.
3. [unit] On macOS `listMarkedProcesses` leaves out a process that has the marker only in its command text.
4. [unit] On macOS `listMarkedProcesses` leaves out a process whose line with the environment does not begin with its command text of the other listing.
5. [unit] On Linux `listMarkedProcesses` answers the other processes when the `environ` of one cannot be read.
6. [unit] `listMarkedProcesses` leaves out a process with a marker under another workspace root.
7. [unit] `listMarkedProcesses` leaves out the runner and a parent of the runner that carry a marker.
8. [unit] `listMarkedProcesses` leaves out a marked process of another user and a marked zombie.
9. [unit] `program` is `node` for the executable `/opt/homebrew/bin/node`, and is cut to 60 characters.
10. [unit] `listMarkedProcesses` rejects when `ps` exits with an error, and the message of the error holds nothing that `ps` printed.
11. [unit] `listMarkedProcesses` answers both job ids for a process with the markers of two jobs.

### US-004

1. [unit] After `look`, `next()` of `LeftoverWatch` answers `[{ jobId: 'job-1', processes: 2, programs: ['bun', 'node'] }]` for a finished job with a marked `node` and a marked `bun` process.
2. [unit] `next()` answers an empty list after a look that found nothing.
3. [unit] `look` leaves out a job whose older journal row has a `doneAt` and whose newer row has none.
4. [unit] `look` reports a job that has no row in the journal.
5. [unit] `look` leaves out a process that carries the markers of a finished job and of a job that is not finished.
6. [unit] An entry with processes of 7 different programs names the first 5 in alphabetical order.
7. [unit] `look` reports the 100 lowest job ids when 101 finished jobs have marked processes.
8. [unit] `next()` answers undefined after `settle(200)` until the next look.
9. [unit] `next()` answers the same report again after `settle(503)`.
10. [unit] `settle(200)` keeps a report of a look that ended after the request was built.
11. [unit] Two looks in a row whose listing rejects log one warning and leave `next()` at undefined.
12. [unit] Two calls of `look` during a running one start one more listing after it.
13. [unit] `look` leaves out a process with the marker of an inherited job.
14. [unit] `look` leaves out a job id of 65 characters.
15. [unit] `close` during a pending listing resolves, and the journal is not read after it was called.

### US-005

1. [unit] `SyncLoop.syncOnce` sends the pending report in `leftovers`.
2. [unit] A request that carries only `leftovers` is ended by `wake`.
3. [unit] When the API answers 400 to a request with capabilities and `leftovers`, the request that tries the capabilities alone has no `leftovers`.
4. [unit] When only the request with `leftovers` is refused, the runner goes on reporting its capabilities.
5. [unit] `buildSyncRequest` takes fewer events into a request when the report needs the bytes.
6. [integration] A daemon whose journal has a finished job with a live marked bun process sends that job in `leftovers` of a sync request. Skipped inside the sandbox of nax.
7. [integration] The daemon looks again after `leftoverLookMs`: a process that is started after the first look is in a later sync request. Skipped inside the sandbox of nax.
8. [integration] A daemon with the marker of a finished job in a variable of its own environment reports no leftovers of that job.
9. [integration] `crash()` of the daemon during a look leaves no unhandled rejection.

### US-006

1. [unit] `LeftoverWatch.stop` sends SIGTERM once to each marked process of the job.
2. [unit] `stop` sends no signal to a process that carries the marker of the job and of a job that is not finished.
3. [unit] `stop` sends SIGKILL to a process that is still listed 5 seconds after its SIGTERM.
4. [unit] `stop` sends no signal when the journal has a row of the job without a `doneAt`.
5. [unit] When such a row appears between the SIGTERM and the time for the SIGKILL, `stop` sends no SIGKILL.
6. [unit] `stop` ends with one warning that names the job when a process is still listed 2 seconds after the SIGKILL.
7. [unit] When a listing rejects, `stop` sends no further signal for that job and works on the next one.
8. [unit] `stop` ends only after two listings in a row without a process of the job.
9. [unit] An id that arrives twice during a pass is worked through once after it.
10. [unit] `stop` starts no listing for the id `../other`.
11. [unit] After a pass that ended the process, `next()` answers a report without the job.
12. [unit] The log line of a pass has the job id, the number of processes and the program names.
13. [unit] `close` during a pass resolves, and no signal is sent after it was called.
14. [unit] `stop` sends no signal to a process with the marker of an inherited job.

### US-007

1. [unit] `SyncLoop` calls `onStopLeftovers` with the ids of `stopLeftovers` after it handled the commands of the same answer.
2. [unit] `SyncLoop` does not call `onStopLeftovers` for an answer without `stopLeftovers`.
3. [integration] A daemon that is answered `stopLeftovers` with a finished job ends a real detached bun process that carries the marker of the job. Skipped inside the sandbox of nax.
4. [integration] A real bun process that ignores SIGTERM still lives 6 seconds after `stop()` of the daemon resolved, when `stop()` was called during the grace time. Skipped inside the sandbox of nax.

### US-008

1. [unit] `NaxCapabilityProbe` reports `leftovers: true` when `listsMarkedProcesses` answers true.
2. [unit] `NaxCapabilityProbe` reports no `leftovers` when `listsMarkedProcesses` answers false.
3. [unit] `NaxCapabilityProbe` reports no `leftovers` without `listsMarkedProcesses`.
4. [integration] The probe of `createCapabilityProbe` reports `leftovers: true` on this host. Skipped inside the sandbox of nax.
5. [unit] A `runner.json` with `capabilities.leftovers: true` gives a probe that reports `leftovers: true`.
6. [unit] A `runner.json` with capabilities and without `leftovers` gives a probe that reports no `leftovers`.
7. [unit] `parseRunnerConfig` refuses `capabilities.leftovers: false`.

### US-009

1. [unit] `parseCapabilitiesCore` keeps `leftovers: true`.
2. [unit] `parseCapabilitiesCore` refuses `leftovers: false` with the field name `leftovers`.
3. [unit] `parseSyncRequest` answers the entries of `leftovers`, and answers an empty list for an empty list.
4. [unit] `parseSyncRequest` answers no key `leftovers` for a request without it.
5. [unit] `parseSyncRequest` refuses 101 entries.
6. [unit] `parseSyncRequest` refuses `processes` of 0 and of 1.5.
7. [unit] `parseSyncRequest` refuses an entry with 6 programs, and one with a program of 61 characters.
8. [unit] `parseSyncRequest` refuses the same job twice.
9. [integration] `POST /fleet/runner/sync` with `leftovers` stores the list and the time of the sync on the row of the runner.
10. [integration] A later sync without the field keeps the stored list and its time.
11. [integration] A later sync with an empty list stores an empty list and a new time.

### US-010

1. [integration] `findLeftovers` answers a job in the state `COMPLETED` that a runner reported, with the runner's name, the project's slug, the number of processes and the programs.
2. [integration] `findLeftovers` leaves out a reported job that is `RUNNING`.
3. [integration] `findLeftovers` leaves out a job whose `finishedAt` is not before `finishedBefore`.
4. [integration] `findLeftovers` leaves out the report of a disabled runner, and of a runner without the capability.
5. [integration] `findLeftovers` in the scope of a project answers only jobs of that project.
6. [integration] `findLeftovers` leaves out a job of a deleted project, and an id that no job has.
7. [integration] `findLeftovers` answers the entries of the other runners when the stored report of one is not a list.
8. [unit] `leftoverItems` answers exactly the item of the design for one entry: kind, key, severity, subject, project, `since`, runner and `leftover`.
9. [unit] `attentionCheck` asks for jobs that ended more than 120 seconds ago.
10. [unit] `attentionCheck` names `job_leftover` in `partialKinds` when 200 entries were answered.
11. [integration] A report that arrived through `POST /fleet/runner/sync` opens one finding of the check `job_leftover` in the next run of `OperatorTicker.run`.
12. [integration] The finding closes in the next run after a report without the job arrived.
13. [unit] The digest names an open finding of the check `Leftover processes`.
14. [integration] `findLeftovers` answers the job that ended first when the limit is 1.

### US-011

1. [integration] `requestLeftoverStop` for a reported job of an online runner stores the job's id and the time, and answers the runner's name, the number of processes and the programs.
2. [integration] `requestLeftoverStop` for a second job keeps the id of the first.
3. [integration] `requestLeftoverStop` twice for one job stores its id once.
4. [integration] `requestLeftoverStop` answers null and stores nothing when the runner is offline.
5. [integration] `requestLeftoverStop` answers null when the runner is disabled.
6. [integration] `requestLeftoverStop` answers null when the report does not name the job.
7. [integration] `requestLeftoverStop` answers null when the report is older than 5 minutes.
8. [integration] `requestLeftoverStop` answers null for a runner without the capability.
9. [integration] `leftoverState` answers `present` true for a reported job and false for another, with the time of the report.
10. [integration] `leftoverState` answers null for a runner that does not exist.
11. [integration] `clearLeftoverStop` removes the one id and keeps the others.

### US-012

1. [integration] `POST /fleet/runner/sync` answers `stopLeftovers` with the stored ids and empties them, and the next sync answers without the key.
2. [integration] A request older than 5 minutes is emptied and not sent.
3. [unit] `SyncService.sync` takes no request when its signal is aborted.
4. [unit] The wait of `SyncService.sync` ends when `hasPendingLeftoverStop` answers true.
5. [unit] The answer of `SyncService.sync` has no key `stopLeftovers` when nothing was taken.
6. [integration] A request for a runner that was disabled meanwhile is not sent.

### US-013

1. [integration] `OperatorTicker.run` with a reported job that ended 11 minutes ago stores one pending `stop_leftovers` with the evidence, and the next `POST /fleet/runner/sync` of that runner answers `stopLeftovers` with the job.
2. [integration] That run writes one audit entry `system.operator.act` with the resource type `fleet-job` and the summary `leftover stop requested`.
3. [integration] Nothing is started for a job that ended 9 minutes ago.
4. [integration] Nothing is started while the switch `stop_leftovers` is off.
5. [unit] Nothing is started while the check `job_leftover` is off.
6. [integration] `OperatorActions.run` with an item of a job that is `RUNNING` by now stores no action and no request on the runner.
7. [integration] A second run with the same report, after the action ended, stores no second action and no request.
8. [unit] When starting a stop for one item rejects, the error is logged and the next item is started.
9. [integration] `GET /fleet/operator/actions` answers `processes` and `programs` for a `stop_leftovers`.
10. [unit] `leftoverStopSec` is 600 without `FLEET_LEFTOVER_STOP_SEC` and takes its value when it is set.
11. [unit] The validation of the environment refuses `FLEET_LEFTOVER_STOP_SEC` of 119.
12. [unit] After a stored stop `wakeRunner` is called once with the runner of the item, and not after one that was rolled back.

### US-014

1. [integration] A pending stop is `ended` when the job was started again and is `RUNNING`, also when a newer report does not name it.
2. [integration] A pending stop is `ended` when the job ended again with a higher `leaseEpoch`.
3. [integration] A pending stop is `cleaned` when a report that is newer than its start does not name the job.
4. [integration] A pending stop stays `pending` when the newest report is older than its start, also when it does not name the job.
5. [integration] A pending stop that started more than 5 minutes ago and is still reported is `not_cleaned`, and the id of the job is not in `leftoverStopJobIds`.
6. [integration] A pending stop is `not_cleaned` when the runner does not exist any more.
7. [integration] A stop that settles writes one audit entry `system.operator.act` with the summary `leftover stop: cleaned` or `leftover stop: not_cleaned`.
8. [unit] When settling one stop rejects, the error is logged and the next pending action is settled.
9. [integration] `ended` removes the id of the job from `leftoverStopJobIds`.

### US-015

1. [integration] A stop that settles as `not_cleaned` gives every global admin one notification `operator_leftovers_not_cleaned` of the category `FLEET_HEALTH` with the runner's name, the feature and a link to the job's page.
2. [integration] A stop that settles as `cleaned` gives nobody a notification.
3. [unit] `parseOperatorActionPayload` answers the payload of a `stop_leftovers` with `not_cleaned` and its `runner`.
4. [unit] `parseOperatorActionPayload` answers null for a `stop_leftovers` with the outcome `stopped`, and for a `stop_job` with `not_cleaned`.
5. [unit] `parseOperatorActionPayload` reads a payload of a `stop_job` without the key `runner` as one with `runner` null.
6. [integration] Nothing is sent when the project of the job is deleted.
7. [unit] `parseOperatorActionPayload` answers null for a `stop_leftovers` without `runner`.

### US-016

1. [integration] `actionCounts` counts an action that ended as `cleaned` in the period in `cleaned`.
2. [integration] `actionCounts` counts an action that ended as `not_cleaned` in `failed`.
3. [unit] The digest has `2 jobs cleaned up` in the line of the actions, after the part of the CI runs, for `cleaned` 2.
4. [unit] The digest has `1 job cleaned up` for `cleaned` 1.
5. [unit] The digest has no such part for `cleaned` 0.

### US-017

1. [unit] `attentionMessage` for a `job_leftover` answers the key and the parameters of the number of processes, the programs and the runner.
2. [unit] `attentionMessage` for a `job_leftover` without `leftover` answers the key `unknown`.
3. [unit] The list of checks shows the name and the sentence of `job_leftover` in English and in Chinese.
4. [unit] `ActionList` shows the name and the sentence of the switch `stop_leftovers`.
5. [unit] `ActionList` words a `stop_leftovers` that ended as `cleaned` with the number of processes and the programs, and links to the job.
6. [unit] `ActionList` marks a `stop_leftovers` that ended as `not_cleaned` as an error.
7. [unit] `ActionList` words a pending `stop_leftovers`.
8. [unit] The notification kind `operator_leftovers_not_cleaned` has a text with `runner` and `feature` in both languages.

### US-018

1. [cli] `koda fleet status` prints `2 processes left running on build-1: node, vite` for a `job_leftover` with these two programs.
2. [cli] `koda fleet status` prints `1 process left running on build-1: node` for one process.
3. [cli] `koda fleet status` prints `Processes left running` for a `job_leftover` without the field `leftover`.
