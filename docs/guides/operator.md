# Operator

The operator is the part of koda that watches the fleet when nobody is looking. Once a minute it runs a fixed list of
checks and stores what they find. For four problems it also [acts](#actions): it stops a silent run, it restarts a
runner that ignores a cancel, it reruns CI that ran out of time, and it stops processes that a finished job left running.
It uses rules only: no model, so it costs nothing to run. A CI rerun does use CI minutes.

It can also watch work that runs outside koda, such as a nightly backup: see [Heartbeats](heartbeats.md). And it can
report finished work that [waits for a release or a deployment](#unreleased-and-undeployed-work).

The page is **Operator** in the *Admin* group of the sidebar (`/admin/operator`).

## What this version does not do

- **No message per finding.** A finding reaches you through the page and the daily digest, see [Telegram](telegram.md).
- **Four actions only.** It never starts a koda job, also not one that it stopped, and it does not rerun CI that really
  failed.
- **No releasing and no deploying.** It only reports that work waits for it.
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

The settings below are environment variables of the API. The compose files of koda do not pass the `FLEET_*` ones: to change
one, add it under `environment` of the `api` service. In `.env` alone it has no effect.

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
| CI time limits | A GitHub Actions run of an open pull request hit the time limit of a job. Only for repositories where [CI rerun](#rerun-ci-after-a-timeout) is switched on. An error when it failed again after a rerun. | `FLEET_CI_POLL_SEC` (300), how often koda asks GitHub, from 60 to 3600 |
| Unreleased work | Commits waited too long for a stable release. Only for repositories where the [release watch](#unreleased-and-undeployed-work) is switched on. | `FLEET_RELEASE_POLL_SEC` (900), how often koda looks, from 300 to 21600. The days are set per repository. |
| Undeployed releases | An environment of such a repository runs an older version than the latest stable release for too long, or koda could not read its version for 24 hours. | the same |
| Leftover processes | A job ended more than 2 minutes ago, and processes that it started still run on its runner. See [which ones koda can see](#stop-leftover-processes). | none |

Each check shows how many findings it has open, when it last ran and how that ended:

- **Ran** — it saw everything.
- **Not every item could be checked** — there was more than one run reads, a secret store's health could not be read, the
  CI of a repository was not read for three times `FLEET_CI_POLL_SEC`, or its releases for three times
  `FLEET_RELEASE_POLL_SEC`. The check still opens findings, but closes none until a run sees everything again.
- **The last run failed** — nothing was opened or closed. The API log has the reason, and the next minute tries again.

### Switch a check off

Switching a check off asks first, because it closes the open findings of that check. It then finds nothing until you
switch it on again. It stops the operator only: the fleet overview still shows the condition, and notifications go on.

Switching on opens a finding for every condition that still holds, at the next run. These are new findings: how long the
condition was known before is in the closed ones.

**The actions need their check.** With *Silent jobs* off, no job is stopped. With *Runner health* off, no runner is
restarted. With *CI time limits* off, no CI is rerun. With *Leftover processes* off, no process is stopped.

## Actions

All four are on from the start, but CI is rerun only for repositories that you switch on. The operator does each at most
once for one problem.

| Action | When | Setting of the API (default) |
|---|---|---|
| Stop a silent job | A run gave no sign of life for 30 minutes. The operator cancels it. | `FLEET_JOB_STOP_SILENT_SEC` (1800). A value below `FLEET_JOB_SILENT_ERROR_SEC` counts as that one. |
| Restart a runner | A runner is connected, but did not act on a cancel for 10 minutes. | `FLEET_RUNNER_CANCEL_SEC` (600) |
| Rerun timed-out CI | A GitHub Actions run failed only because a job hit its time limit. Its failed jobs run once more. | none, [set per repository](#rerun-ci-after-a-timeout) |
| Stop leftover processes | A job ended 10 minutes ago, and processes that it started still run. The runner ends them. | `FLEET_LEFTOVER_STOP_SEC` (600), from 120 to 86400 |

A healthy run can be silent for a while: one was silent for 17 minutes. Keep the limit for stopping well above that.

After the machine of the API slept, the checks and actions wait at least 90 seconds, so that running jobs can report first.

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

### Rerun CI after a timeout

Off for every repository at first. To switch it on:

1. Give koda's GitHub App the repository permission **Actions: Read and write**. The owner of the installation must accept
   the change on GitHub.
2. Switch on **Rerun CI after a timeout** for the repository, on the admin repositories page or on the project's
   repositories page. It takes the global permission `fleet.repo.ci.rerun`, which is `critical`: a request by an agent
   always waits for a person. koda refuses while the App lacks the permission.

koda then reads the CI of every open pull request whose branch is in the repository itself, whoever opened it. Runs that
ended before the switch was on do not count. Try it on a repository that does not matter first.

A run is rerun only when all of this is true:

- A job hit its time limit, and no other job really failed. A job that failed only because it waits for the timed-out one
  does not count as a failure.
- No person cancelled the run or ran it again.
- The pull request is open and has no newer commit.

GitHub runs the failed jobs again, and the jobs that depend on them. Jobs that passed keep their result. **Each run is
rerun once**, never twice. A run that koda may not rerun is still a finding, and the finding says why.

The global admins are told when CI failed again, and when GitHub did not take the rerun. A rerun that passed sends no
message; the log and the digest show it. A job that keeps hitting its limit needs a higher `timeout-minutes` or less work:
koda changes neither.

Not covered: GitLab, other CI systems, pull requests from a fork, and runs of a push, a schedule or a tag.

### Stop leftover processes

Agents start servers in the background and forget them. A runner marks the processes that a job starts, and looks once a
minute for marked processes whose job has ended. koda shows them as a finding on the page, with their number, the names of
at most five programs and the runner. It never gets their arguments or their environment.

Ten minutes after the job ended, koda asks the runner to stop them. The runner checks again that the job has ended, asks
each process to end, and after 5 seconds forces it. A process without the mark is never touched, and neither is one that
also belongs to a job that still runs.

**A service that a job starts on purpose is stopped too**, for example a database, a build daemon, a terminal multiplexer
or a virtual machine that was not running before. Start what should outlive a job yourself, outside koda, or switch the
action off.

**Two runners on one host need a `workspaceRoot` each.** With a shared one, a runner cannot tell whether a job of the
other still runs. koda asks only for jobs that have ended, but in rare cases, such as a job that is started again at that
moment, the wrong runner can stop processes that still work.

The global admins are told when the runner has not confirmed within 5 minutes that the processes ended. koda does not try
again for the same attempt of the job: end them by hand on the runner's machine. A stop that worked sends no message.

It needs a runner of this version that is enabled and online. A `capabilities` block in `runner.json` must have
`"leftovers": true`, because such a block replaces what the runner would report.

koda cannot see:

- **Containers** that a job started.
- **Processes of chat threads and config jobs.**
- **Processes started with a fresh `PATH`**, for example through `env -i`, or through a login shell on Linux systems whose
  `/etc/profile` sets `PATH` anew. The mark is an entry of `PATH`.
- **Processes that a service manager started** for a job, for example with `systemd-run` or `launchctl`.
- **On macOS, programs of the system itself**, such as `/bin/bash` or `/bin/sleep`. It sees node, bun and python.
- **Processes of jobs that started before the runner was upgraded.**

### The action log

**Action log** on the page lists what the operator did, the newest first, with a link to the job, the runners or the CI
run. A line says how the action ended: the job stopped, ended by itself or did not stop; the runner restarted or did not;
CI passed, failed again, was not rerun, or no longer needed it because the pull request changed, somebody else reran it or
koda could not read the repository for a day; the leftover processes stopped or did not, or the stop was dropped because
the job was started again or is gone. The [digest](telegram.md#the-daily-digest) counts them, except a rerun that was no
longer needed and a stop of leftover processes that was dropped. A finished action is kept for 30 days.

### Switch an action off

The switches are under **Actions**. An action that is off starts nothing new; one that is under way is followed to its
end. The checks go on reporting. *Rerun timed-out CI* covers all repositories at once; the switch of a repository covers
only that one, and with it off koda does not read the repository's CI at all.

## Unreleased and undeployed work

Finished work is easily forgotten, first between the merge and the release, then between the release and the deployment.
koda can report both. The findings are warnings, on the page and in the [digest](telegram.md#the-daily-digest) under
*Waiting on you*. They send no message of their own.

### Watch the releases of a repository

Off for every repository at first. Switch on **Report unreleased work** for the repository, on the admin repositories
page or on the project's repositories page, and set **Days to wait**, from 1 to 90 and 7 at first. It takes the global
permission `fleet.repo.release.watch`. The repository must be on GitHub and connected through koda's GitHub App, which
needs no new permission for this.

koda then compares the default branch with the latest stable tag. A finding opens when the oldest commit that is not in
that release is older than the days to wait. It says how many commits wait, and links to the comparison on GitHub. It
closes after the next release.

- **The latest stable tag** is the one with the highest version, not the newest one. A tag counts when it is three numbers
  with or without a `v`, such as `v1.2.3`. A GitHub release is not needed, only the tag.
- **A prerelease is not a release.** Work that is only in `v1.3.0-rc.1` still waits.
- **Every commit counts**, also one that changes only documents.
- **The age is the date of the commit**, not of the merge or of the switch. So a finding can open at the first look,
  within about 15 minutes of switching on.
- **Without a stable tag** nothing is reported.

Not covered: GitLab, and tags of one package in a monorepo, such as `web@1.2.0`.

### Watch an environment

An environment is a place where a release runs, such as production. Add it under **Environments** on the Operator page:

| Field | What to enter |
|---|---|
| Repository | The GitHub repository whose release runs there. It cannot be changed later. |
| Name | For example `production`. Each name once per repository. |
| Address | An address that answers the running version as JSON, without a login. |
| Field with the version | `version` at first. Use dots for a nested field, such as `app.version`. |

**Its repository must be watched too.** Until then the environment says *Not watched*, and koda does not call the address.

koda itself can be watched: `https://koda.example.com/api/health` answers its `version`.

- **The address must hold no secret.** Everybody who may see the environments can read it, and so can the person who
  decides on an approval request.
- **The answer** must come within 5 seconds, with status 200 and at most 64 KB. A redirect is not followed. The version
  must be three numbers, such as `1.2.3` or `v1.2.3-rc.1`.
- **A private address, or one with `http`**, is refused until its host is in `WEBHOOK_ALLOWED_HOSTS` of the API. Check
  that your compose file passes the variable to the `api` service. That list also counts for outgoing webhooks, so an entry opens the host for both.

A finding opens in two cases:

- **It runs an older version** than the latest stable release, and the days to wait of the repository are over. They count
  from the date of the release. A newer release does not start them again; only catching up does.
- **Its version could not be read for 24 hours.** The API log has a line with the id of the environment and the reason:

| Reason in the log | Meaning |
|---|---|
| `blocked` | The address is private or uses `http`, and its host is not in `WEBHOOK_ALLOWED_HOSTS`. |
| `unreachable` | No answer in time, a status other than 200, or an answer that is too long. |
| `no_version` | The answer is not JSON, or has no version in that field. |

Changing the address or the field forgets the version that was read. There can be 100 environments in all.

### Switch it off

With the switch of a repository off, koda reads neither its releases nor its environments, and their findings close.
Switching on again starts fresh, with the days you had set.

Switching off a *check* only stops its findings. koda goes on reading the repositories and the environments.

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
| `fleet.repo.ci.rerun` | Switching CI rerun on or off for a repository. |
| `fleet.repo.release.watch` | Switching the release watch on or off for a repository, and setting its days. |
| `fleet.environment.read` | Seeing the environments, with their addresses. |
| `fleet.environment.create` | Adding an environment. |
| `fleet.environment.update` | Changing an environment. |
| `fleet.environment.delete` | Deleting an environment. |

A policy can require an approval for a switch or for a change of an environment. It then stays as it was until the request
is approved. The audit log records every switch, every change of an environment without its address, every run that opened
or closed a finding, and the start and the end of every action.
