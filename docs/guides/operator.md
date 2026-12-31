# Operator

The operator is the part of koda that watches the fleet when nobody is looking. Once a minute it runs a fixed list of
checks and stores what they find. It uses rules only: no model, so it costs nothing to run.

It can also watch work that runs outside koda, such as a nightly backup: see [Heartbeats](heartbeats.md).

The page is **Operator** in the *Admin* group of the sidebar (`/admin/operator`).

## What this version does not do

- **No message per finding.** A finding reaches you through the page and the daily digest, see [Telegram](telegram.md).
- **No actions.** The operator reports. It does not restart a runner, stop a job or rerun CI.
- **No acknowledging or closing by hand.** A finding closes when its condition is over.
- **No thresholds on the page.** The checks use the fleet settings of the API, see [the checks](#the-checks).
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
| Silent jobs | A running job sent no sign of life, or an assigned job did not start. Only for jobs on a runner that is online. | `FLEET_JOB_SILENT_SEC` (180), an error after `FLEET_JOB_SILENT_ERROR_SEC` (600); `FLEET_JOB_START_SEC` (300) |
| Waiting approvals | A job waits for a person to approve something. | none |
| Jobs without a runner | A queued job has waited and no runner can take it. | `FLEET_JOB_QUEUED_WARN_SEC` (60) |
| Runner health | A runner is offline, a credential is missing, unavailable, expired or about to expire, its interaction plugin does not work, or its nax is older than that of another online runner. A runner that you disabled is reported only when it went offline while it held jobs. | `FLEET_RUNNER_OFFLINE_SEC` (90), `FLEET_CREDENTIAL_EXPIRY_WARN_DAYS` (7) |
| Secret stores | A store that a secret level uses is locked or cannot be reached. | none |
| CI secret copies | A secret could not be copied to CI. A temporary failure counts after 15 minutes. | none |
| Heartbeats | A script outside koda did not call in time, or reported a failure. See [Heartbeats](heartbeats.md). | none, set per heartbeat |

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

## After a restart of the API

For the first `FLEET_RUNNER_OFFLINE_SEC` seconds the operator runs nothing, because every runner looks offline until it
has synced again. With `FLEET_SWEEP_ENABLED=false` it never runs, and neither do the other background checks of the fleet.

The operator runs inside the API. When the API is down, it is down too, and nothing in koda reports that. Watch
`/api/health` from outside if that matters to you.

## Permissions

Both keys are global. A role in a project does not give them. Heartbeats have [keys of their own](heartbeats.md#permissions).

| Key | Allows |
|---|---|
| `fleet.operator.read` | Seeing the page. |
| `fleet.operator.check.update` | Switching a check on or off. Without it the switches are disabled. |

A policy can require an approval for the switch. It then stays as it was until the request is approved. The audit log
records every switch, and every run that opened or closed a finding.
