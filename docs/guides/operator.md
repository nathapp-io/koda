# Operator

The operator is the part of koda that watches the fleet when nobody is looking. Once a minute it runs a fixed list of
checks and stores what they find. For two problems it also [acts](#actions): it stops a silent run, and it restarts a
runner that ignores a cancel. It uses rules only: no model, so it costs nothing to run.

It can also watch work that runs outside koda, such as a nightly backup: see [Heartbeats](heartbeats.md).

The page is **Operator** in the *Admin* group of the sidebar (`/admin/operator`).

## What this version does not do

- **No message per finding.** A finding reaches you through the page and the daily digest, see [Telegram](telegram.md).
- **Two actions only.** It does not rerun CI, and it never starts a job, also not one that it stopped.
- **No acknowledging or closing by hand.** A finding closes when its condition is over.
- **No thresholds on the page.** The checks and actions use the fleet settings of the API, see [the checks](#the-checks)
  and [the actions](#actions).
- No CLI commands, and no Operator page inside a project.

The fleet overview, the notifications about a runner or a credential, and their settings work as before.

## Findings

A finding is one condition over time, for example one runner that is offline. It opens when a check first sees the
condition, stays open while the condition lasts, and closes by itself. When the condition comes back later, a new
finding opens, so the list of closed findings is the history.

- **Open** lists errors before warnings, and the oldest first.
- **Closed** lists the newest first, each with the reason: *Condition over*, or *Check switched off*.
- **Project** shows the findings of one project. A finding that belongs to no project, such as one about a runner, is
  only in *All projects*.

A closed finding is kept for 30 days, then deleted during the night. An open one is kept however old it is. Findings of
a deleted project are no longer shown.

The page reads again every 15 seconds while its tab is visible. The fleet overview works out its list at the moment you
open it, and the operator stores the answer of the same rules once a minute, so the two can differ for about a minute.

## The checks

| Check | Opens a finding when | Setting of the API (default) |
|---|---|---|
| Silent jobs | A running job sent no sign of life, or an assigned job did not start. Only for jobs on a runner that is online. A running job counts only when its kind sends signs of life: runs, chat threads and config jobs. | `FLEET_JOB_SILENT_SEC` (180), an error after `FLEET_JOB_SILENT_ERROR_SEC` (600); `FLEET_JOB_START_SEC` (300) |
| Waiting approvals | A job waits for a person to approve something. | none |
| Jobs without a runner | A queued job has waited and no runner can take it. | `FLEET_JOB_QUEUED_WARN_SEC` (60) |
| Runner health | A runner is offline, a runner is connected but ignores a cancel, a credential is missing, unavailable, expired or about to expire, its interaction plugin does not work, or its nax is older than that of another online runner. A runner that you disabled is reported only when it went offline while it held jobs. | `FLEET_RUNNER_OFFLINE_SEC` (90), `FLEET_RUNNER_CANCEL_SEC` (600), `FLEET_CREDENTIAL_EXPIRY_WARN_DAYS` (7) |
| Secret stores | A store that a secret level uses is locked or cannot be reached. | none |
| CI secret copies | A secret could not be copied to CI. A temporary failure counts after 15 minutes. | none |
| Heartbeats | A script outside koda did not call in time, or reported a failure. See [Heartbeats](heartbeats.md). | none, set per heartbeat |
| Long jobs | An agent, plan, review or fix job has run for a long time. These jobs send no signs of life, so they are only reported, never stopped. | `FLEET_JOB_LONG_SEC` (3600) |

Each check shows how many findings it has open, when it last ran and how that ended:

- **Ran** — it saw everything.
- **Not every item could be checked** — there was more than one run reads, or a secret store's health could not be read.
  The check still opens findings, but closes none until a run sees everything again.
- **The last run failed** — nothing was opened or closed. The API log has the reason, and the next minute tries again.

### Switch a check off

Switching a check off asks first, because it closes the open findings of that check. It then finds nothing until you
switch it on again. It stops the operator only: the fleet overview still shows the condition, and notifications go on.

Switching on opens a finding for every condition that still holds, at the next run. These are new findings: how long the
condition was known before is in the closed ones.

**The actions need their check.** With *Silent jobs* off, no job is stopped. With *Runner health* off, no runner is
restarted.

## Actions

Both actions are on from the start. The operator does each at most once for one problem.

| Action | When | Setting of the API (default) |
|---|---|---|
| Stop a silent job | A run gave no sign of life for 30 minutes. The operator cancels it. | `FLEET_JOB_STOP_SILENT_SEC` (1800). A value below `FLEET_JOB_SILENT_ERROR_SEC` counts as that one. |
| Restart a runner | A runner is connected, but did not act on a cancel for 10 minutes. | `FLEET_RUNNER_CANCEL_SEC` (600) |

A healthy run can be silent for a while: one was silent for 17 minutes. Keep the limit for stopping well above that.

### Stop a silent job

Only a nax run on its own is stopped. A run that belongs to a flow or a mission is left alone, and so is every other
kind of job, chat threads included: the checks only report those.

The person who started the run gets a notification with a link to the job, or every global admin when an agent started
it. Start it again on its page if you still want it. When the job has not stopped after 20 minutes (twice
`FLEET_RUNNER_CANCEL_SEC`), the global admins are told.

### Restart a runner

A runner is restarted only when all of this is true:

- It is enabled and online.
- Every job it holds was cancelled and ignored that. With one other job on it, a chat thread included, it is left alone.
- A service manager starts it again. A runner that you started by hand would stay down, so it is never asked.

That needs a runner of this version, installed with `koda-runner install-service`. On Linux, a service installed by an
older version needs [one more step](../deployment/runner.md#let-koda-restart-the-runner).

When the runner is not back after 5 minutes, the global admins are told, and the operator does not try again for the same
cancel. Restart it [by hand](../deployment/runner.md#operate). A restart that worked sends no message.

### The action log

**Action log** on the page lists what the operator did, the newest first, with a link to the job or the runners. A line
says how the action ended: the job stopped, ended by itself or did not stop; the runner restarted or did not. The
[digest](telegram.md#the-daily-digest) counts them. A finished action is kept for 30 days.

### Switch an action off

The switches are under **Actions**. An action that is off starts nothing new; one that is under way is followed to its
end. The checks go on reporting.

## After a restart of the API

For the first `FLEET_RUNNER_OFFLINE_SEC` seconds the operator runs nothing, because every runner looks offline until it
has synced again. With `FLEET_SWEEP_ENABLED=false` it never runs, and neither do the other background checks of the fleet.

The operator runs inside the API. When the API is down, it is down too, and nothing in koda reports that. Watch
`/api/health` from outside if that matters to you.

## Permissions

All keys are global. A role in a project does not give them. Heartbeats have [keys of their own](heartbeats.md#permissions).

| Key | Allows |
|---|---|
| `fleet.operator.read` | Seeing the page. |
| `fleet.operator.check.update` | Switching a check on or off. Without it the switches of the checks are disabled. |
| `fleet.operator.action.update` | Switching an action on or off. Without it the switches of the actions are disabled. |

A policy can require an approval for a switch. It then stays as it was until the request is approved. The audit log
records every switch, every run that opened or closed a finding, and the start and the end of every action.
