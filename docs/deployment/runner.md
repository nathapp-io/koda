# Koda runner: install and operate

`koda-runner` runs nax jobs that koda dispatches. It runs as a service under a dedicated OS user, on macOS
(launchd) or Linux (systemd). Design: `docs/superpowers/specs/2026-09-30-fleet-s1-slice-3-runner-design.md`.

## Requirements

- macOS or Linux, arm64 or x64.
- Bun 1.4.5 or newer for the service user (the runner is Bun-only).
- git 2.30 or newer; `gh` (GitHub) or `glab` (GitLab) for the pull request nax opens.
- nax **0.83.1 or newer** on the service user's PATH. The runner refuses to start with an older nax.
  [Masked variables](#masked-variables) need nax **0.96.22 or newer**.
- Linux: `bwrap` (bubblewrap) for the nax sandbox. The sandbox is required: RUN, REVIEW, FIX and AGENT jobs always
  run sandboxed, and a runner that reports no sandbox refuses them (`capability mismatch: sandbox`).
- Every repository a FIX job works on has its **default branch protected**, with the bot unable to push to it
  (GitHub and GitLab). This is a deployment prerequisite, not a runner check: FIX pushes through nax, so koda's
  token broker refuses a FIX token for an unprotected default branch (`default_branch_unprotected`). The per-repo
  `fixAllowUnprotected` override (`PATCH /fleet/repos/:id/fix-unprotected`, global `fleet.repo.fix.unprotected`,
  approval-gated and audited) skips that check; use it only on purpose.
  GitLab details: [gitlab.md](gitlab.md#fix-and-default-branch-protection).

### Flow review agents

Flow steps `SPEC_REVIEW`, `PRD_REVIEW` and `RULE` default to `explore`. Upgrade
koda-runner and use a nax build that supports built-in agents in `nax agents run`
([nax #3189](https://github.com/nathapp-io/nax/issues/3189)). The runner checks
for this support in an empty home without sending a task to a model.

On older installations, set `FLEET_FLOW_REVIEW_AGENT` on the API to a custom
agent name such as `flow-reviewer` and install it on each eligible runner.
The name `explore` always requires built-in support for flows. Both review
steps use the `/spec-review` skill and need only read access to the checkout.

## Install the package

`@nathapp/koda-runner` is on npm, released with koda at the same version. As the service user:

```bash
bun add -g @nathapp/koda-runner@<version>
koda-runner --version
```

The service runs bun with the package's `dist/main.js` (`~/.bun/install/global/node_modules/@nathapp/koda-runner/`),
so an upgrade is the same `bun add -g` followed by a service restart (see [Operate](#operate)). A host that runs the
runner from a koda checkout instead (`bun apps/runner/src/main.ts`) needs `bun install` in that checkout on every
update.

## Service user

The runner never creates users. Create one, with a home directory.

macOS (pick an unused id: `dscl . -list /Users UniqueID`):

```bash
sudo dscl . -create /Users/koda-runner
sudo dscl . -create /Users/koda-runner UserShell /bin/zsh
sudo dscl . -create /Users/koda-runner UniqueID 550
sudo dscl . -create /Users/koda-runner PrimaryGroupID 20
sudo dscl . -create /Users/koda-runner NFSHomeDirectory /Users/koda-runner
sudo mkdir -p /Users/koda-runner && sudo chown koda-runner:staff /Users/koda-runner
```

Linux:

```bash
sudo useradd --create-home --shell /bin/bash koda-runner
```

As that user (`sudo -u koda-runner -H -i`), install bun and nax, and give nax its provider credentials
(`nax auth login <provider>` or `nax auth import`). koda never sees them.

## Enroll

An admin creates an enrollment token in koda. As the service user:

```bash
koda-runner enroll --server https://koda.example.com --token ke_...
```

This writes `~/.koda-runner/runner.json` and `identity.json` and reports what nax says this machine can run. Leave
`runner.json` without a `capabilities` block: the runner probes nax at start, every 10 minutes and on SIGHUP. A block
there overrides the probe.

## Job variables

A runner reports the `jobVariables` capability when it can set a job's
[secret variables](../guides/secret-store-openbao.md#what-koda-does-and-does-not-do) on the nax process it starts.
There is nothing to configure on the runner. koda places a job that has variables in scope only on a runner that
reports the capability (misfit `job_variables`), so upgrade an older runner to give it those jobs. This is checked when
a job is placed: a secret added afterwards does not reach a job already placed on an older runner, which starts without
it. The runner asks for the values at each start that needs them and keeps them in memory and in the child process's
environment. The runner itself does not write them to its disk, but a job's own output, which is written to the job
directory and shipped as logs, can contain whatever the job printed.

A runner also reports `threadVariables` when it can set them for the commands of a repository or project thread in Ask
or Full mode, with the native agent. Upgrade the **API first**, then the runners. Until its runner is upgraded, such a
thread with a variable in scope waits (misfit `job_variables`).

**Check before upgrading:** with the native agent, commands in Ask and Full threads no longer inherit these variables
from the runner's own environment: `GH_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GITHUB_TOKEN`, `GITLAB_TOKEN`, `GL_TOKEN`,
`NAX_FORGE_TOKEN`, `NAX_FORGE_TOKEN_FILE`, `NAX_FORGE_IDENTITY`, `NAX_FORGE_LOGIN`, `NAX_FORGE_USER_ID` and `KODA_PROVIDER_CRED_SOCKET`.
Read threads are unchanged. A thread with an external agent (such as Claude Code or Codex) still inherits the runner's
whole environment, tokens included. Removing these variables does not take away other forge logins that the runner's
user has on that machine.

For a thread command that needs a forge token, save it as a `low` job-variable secret under another name (koda refuses
the names above) and read it from a script in the repository. An Ask thread refuses a command that expands a variable,
and `gh` stops when the sandbox refuses its configuration folder, even with a token set, so the script does both:

```sh
#!/bin/sh
GH_TOKEN="$MY_GH_TOKEN" GH_CONFIG_DIR="${TMPDIR:-/tmp}/gh-thread" exec gh "$@"
```

Whether `gh` can reach GitHub still depends on the sandbox's network rules.

With nax 0.96.22 or newer, the commands of nax jobs no longer receive `KODA_PROVIDER_CRED_SOCKET` either.

## Masked variables

A job's commands can use a [masked variable](../guides/secret-store-openbao.md#masked-variables): a secret they call an
API with and do not see. The runner needs:

- nax **0.96.22 or newer**;
- its secret helper switched on. As the service user, with the runner's `--home` if it is not the default:

  ```bash
  koda-runner vault enable
  ```

  Then [probe nax again](#operate). The command writes an `auth` block to `config.json` of the nax home, so nax also
  asks this runner for model keys; for a provider koda holds no key for, nax uses the machine's own credentials. An
  `auth` block in nax's `config.local.json` overrides what `vault enable` writes, so remove it there.

A nax home holds one runner's helper. If two runners on one host are both to mask, give each its own `naxHome`.

Upgrade the **API first**, then the runners. An older runner leaves masked variables out without a notice. The reasons
a runner gives for leaving them out, or for not starting a job, are in the
[guide](../guides/secret-store-openbao.md#when-a-job-starts-without-them). A job that is to get masked variables and
whose secret socket cannot be opened does not start: `masked variables: secret store unavailable`.

## Trust the workspace

nax refuses to run in a folder it does not trust. Every clone lives under the runner's `workspaceRoot`
(default `~/.koda-runner/workspace`), so one entry covers them all. Trusting it means: any repository an admin
registers in koda may run its code on this machine. As the service user:

```bash
nax trust add ~/.koda-runner/workspace --yes
```

The daemon refuses to start until this is done; `install-service --trust-workspace` runs it for you.

## Private files

Sandboxed commands, those of nax jobs and of Ask and Full threads with the native agent, cannot read:

- the folder of the credential sockets;
- everything in the runner home except `workspace`, `project-code`, `skills` and `threads`, so `identity.json`,
  the journal, the logs, `thread-records` (each thread's transcript and `thread.json`) and `private` are closed;
- the `profiles` folder of the nax home, which holds the job profiles (nax closes its `credentials*` files itself);
- any runner home beside this one (a folder with an `identity.json`), and the socket folder, `credentials*` files and
  `profiles` folder it uses: those its `runner.json` names, else the defaults (`/tmp/koda-runner-<uid>` and `~/.nax`).
  A nax home set only in that runner's service environment is not known here: name it as `naxHome` in its `runner.json`.

Files you add for the runner, such as a wrapper's credentials file, belong in `<runner home>/private`.

Do not place a runner home or a nax home under a folder that nax always lets commands write to: a repository, the
temporary folder, or a package cache.

An agent's sandboxed commands therefore have no job login for `gh`, `glab` and `git push`. nax's own pushes and
pull requests keep it. A sandboxed command that runs nax itself cannot load a profile of the nax home.

A REVIEW or FIX job's forge token goes to nax as a file in the socket folder.

The job's profile, `koda-job-<job id>`, has the last word on the sandbox. Its
`execution.sandbox.filesystem.allowWrite` is the repository's list as resolved in the clone, an empty list when there
is none, and it replaces every other one, also for `nax bot review` and `nax bot fix`, which read the repository's
config from the pull request's base branch. The profile leaves out relative entries for folders of the repository,
which a session may write anyway where it runs in them; entries under `.nax/` stay. A folder of the repository that
is a link to another place is left out as well, so name the place it leads to. When masked variables are delivered
to a fix step, the network allow-list is likewise the one of the checkout plus the secrets' hosts, not the one of the
pull request's base branch. A job does not start:

- with `reserved nax profile name in the repository` when `.nax/profiles` of the clone holds a name that starts with
  `koda-job-`, or when `.nax` or `.nax/profiles` is a link. The runner makes an empty `.nax/profiles` when there is
  none, so that sandboxed commands cannot write there.
- with `sandbox rules not applied` when the config nax resolves for the whole profile chain does not hold the job's
  rules.
- with `sandbox rules not applied` when the repository's `execution.sandbox.filesystem.allowWrite` reaches the runner's
  private files, the nax home or other jobs' folders, or leaves the repository by a relative path. This holds for every
  job, with or without masked variables. The runner log then says `job may write the runner's private files` and names
  the setting. Name only the folder that is needed.

The socket folder is under `/tmp` by default. An `allowWrite` that names `/tmp`, or a folder above the runner's private
files such as the home folder, therefore stops the job: name a folder below it. A repository's `allowSharedTmp: true`
lets commands write to `/tmp` too. The runner's files there stay unreadable, but leave that setting off on a runner that
serves secrets.

Limits:

- RUN, REVIEW, FIX, AGENT and PHASE (mission) jobs always run sandboxed. A PLAN job does unless its nax config turns the sandbox off.
  Where the sandbox is off or does not work, nothing is closed. A thread with an external agent runs without it.
- The list is made when a job or session starts. A file created in the runner home afterwards is closed from the next
  start.
- Code that nax runs on the host, such as tests and gates, runs as the runner's user and can read what that user can.
- A job whose sandbox rules cannot be read or named does not start (`sandbox rules not readable`): its nax
  config does not resolve, or the path of a runner home or of the socket folder has one of `* ? [ ] { }`.

## Missions

A runner reports the `missions` capability when its nax is **0.96.26** or newer, has `nax agents run` and
`nax gates run --json`, and it can list processes (`ps` and `lsof` on macOS, `ps` and `/proc` on Linux). Only such a
runner gets the phases of a [mission](../guides/missions.md). There is nothing to configure. Upgrade the **API first**,
then the runners.

Such a runner also reports `missionReview` and gets the reviews of a mission's
[checkpoints](../guides/missions.md#checkpoints). A v0.6.0 runner has `missions` only: it gets phases, and a review
waits with the misfit `missions` until a newer runner is online. nax on the runner needs access to the review model as well as
the model of the phases.

A review is a read-only agent job in the repository's shared clone. For that job the runner:

- writes its own agent file, `<naxHome>/agents/koda-job-review.md`, at every start. Do not edit it, and do not use the
  name `koda-job-review` for an agent of your own;
- loads nothing from the repository's `.claude`, and replaces its nax rules with the rule override set in koda, or with
  no rules;
- deletes every `AGENTS.md`, `AGENTS.override.md` and `CLAUDE.md` from the checkout, except in folders whose name starts
  with a dot. The next job on the clone gets the tracked ones back.

A phase does not use the repository's shared clone. It keeps:

| What | Where | For how long |
|---|---|---|
| a mirror of the repository, one each | `<runner home>/.phase-mirrors/<hash>` | kept after the mission ends |
| a throwaway clone, one per phase job | `<workspaceRoot>/.phase/<job id>` | removed when the job ends; leftovers at the next start or phase |
| clones being removed | `<runner home>/.phase-mirrors/.trash` | until deleted |

Plan disk for one extra copy of each mission repository, and for a full checkout with its dependencies for each phase
that runs. Sandboxed commands cannot read the mirrors, like the rest of the runner home outside the folders listed
under [Private files](#private-files).

The gates of a phase run on the host, outside the sandbox, as the runner's user, and nobody watches. See the
[security notes](../guides/missions.md#security).

## Install the service

Look first, then install. The service runs the bun and the entry file that run this command, and `sudo` resets
`PATH` (Linux `secure_path`), so a bare `sudo koda-runner` either finds no bun or, run by an admin, records the
admin's bun. Name the service user's bun and the installed entry explicitly:

```bash
R=/Users/koda-runner/.bun/install/global/node_modules/@nathapp/koda-runner/dist/main.js
sudo /Users/koda-runner/.bun/bin/bun "$R" --home /Users/koda-runner/.koda-runner install-service --user koda-runner \
  --path /Users/koda-runner/.bun/bin:/usr/local/bin:/usr/bin:/bin --print
sudo /Users/koda-runner/.bun/bin/bun "$R" --home /Users/koda-runner/.koda-runner install-service --user koda-runner \
  --path /Users/koda-runner/.bun/bin:/usr/local/bin:/usr/bin:/bin
```

Check that the printed `ExecStart` (or `ProgramArguments`) names that bun and that `dist/main.js`. A runner run from
a koda checkout passes `apps/runner/src/main.ts` instead.

It checks the user, the enrolled home (owned by that user), nax on `--path`, and workspace trust, then writes
`/etc/systemd/system/koda-runner.service` (`systemctl enable --now`) or
`/Library/LaunchDaemons/dev.koda.runner.plist` (`launchctl bootstrap system`). Paths with spaces or quotes are
refused.

### Two runners on one host

A host may run more than one runner, for example one enrolled with a test server and one with production, each
with its own `--home` and its own `workspaceRoot` in `runner.json`. Never share a `workspaceRoot`: a runner could
then [stop processes](../guides/operator.md#stop-leftover-processes) of the other's jobs. Give every runner after the first
its own service with `--name`:

```bash
sudo /Users/koda-runner/.bun/bin/bun "$R" --home /Users/koda-runner/.koda-runner-prod install-service --user koda-runner \
  --path /Users/koda-runner/.bun/bin:/usr/local/bin:/usr/bin:/bin --name prod
```

`--name prod` installs `koda-runner-prod.service` or `dev.koda.runner-prod`; without it the names stay
`koda-runner.service` and `dev.koda.runner`. Pass the same `--name` to `uninstall-service`. In the Operate table
below, use the named unit or label in place of the default one.

`uninstall-service` stops and removes a service only when its file carries the marker `install-service` writes.
A service you wrote by hand is left loaded and in place. On Linux the shared AppArmor profile for bwrap is removed
only with the last runner unit `install-service` wrote.

Every command it runs is bounded: the nax trust calls get 30 s, everything else 120 s, and a timeout is reported as
the failure it is rather than a hang. When a check cannot be completed — nax not on the service user's `PATH`, or
`/etc/apparmor.d` unreadable — it says so instead of assuming there is nothing to find.

A restart or stop leaves running nax jobs alone (`KillMode=process`, `AbandonProcessGroup`); the next daemon
re-adopts them. Exit code 2 (the server refused the runner) is not restarted on Linux.

### Service environment

launchd and systemd do not load shell startup files (`.zshrc`, `.bashrc`, etc.). Installing the runner as a
service does not copy the environment of the terminal used to enroll it. Set `--path` explicitly, and provide
any nax plugin credentials separately. Never put tokens in the generated, world-readable plist/unit or in
`runner.json`.

nax is a Bun program that the runner starts inside a clone, so the runner starts it with
`--config=/dev/null --no-env-file`: nax does not read the repository's `bunfig.toml` and `.env`. Values from that
`.env` do not reach nax or the non-Bun programs it starts; use a [job variable](#job-variables) or a wrapper's
credentials file. A repository's own `bun` commands still read both. The runner finds nax when it starts, so restart
it after nax is installed in another place.

Both platforms support a wrapper through the existing `naxCommand` setting. As the service user, create the
[private](#private-files) directory and a credentials file in it (directory mode `0700`, file mode `0600`, owned by
that user):

```bash
mkdir -p ~/.koda-runner/private
chmod 700 ~/.koda-runner/private
install -m 600 /dev/null ~/.koda-runner/private/nax.env
```

Edit `nax.env` privately, using shell assignments for the variables your resolved nax configuration needs,
for example `NAX_TELEGRAM_TOKEN='...'` and `NAX_TELEGRAM_CHAT_ID='...'`. Treat this file as trusted shell code;
do not source a repository-controlled file or copy your whole shell startup file.

Create `~/.koda-runner/private/nax-service` with mode `0700`:

```sh
#!/bin/sh
set -eu
set -a
. "$HOME/.koda-runner/private/nax.env"
set +a
# Adapt these checks to the plugins this runner uses. They run for probe commands too.
: "${NAX_TELEGRAM_TOKEN:?NAX_TELEGRAM_TOKEN is required in the service env file}"
: "${NAX_TELEGRAM_CHAT_ID:?NAX_TELEGRAM_CHAT_ID is required in the service env file}"
exec /absolute/path/to/bun --config=/dev/null --no-env-file /absolute/path/to/nax "$@"
```

Use the wrapper's **absolute path** in `runner.json`, for example:

```json
{ "naxCommand": ["/Users/koda-runner/.koda-runner/private/nax-service"] }
```

The runner cannot add the two Bun flags through a wrapper, so the wrapper has to pass them, as above. For any nax it
cannot start that way (a wrapper, even one that passes them, or a compiled binary) the daemon warns at start:
`nax is not started through bun directly: it reads the Bun settings of the folder it runs in`.

Merge that setting into the existing config. The wrapper is used by the startup/HUP capability probe,
post-checkout job checks, and job processes. It inherits the runner's credential-filtered environment;
do not add GitHub/GitLab tokens to this file, since git credentials belong to the per-job broker.
Changing the file affects the next nax invocation. After configuring the wrapper, restart the service so
the daemon reloads `runner.json`, then request a capability refresh when credentials change. Already running
jobs keep their original environment. Test the wrapper as the service user with the service PATH before
dispatching a job. The wrapper's explicit checks catch missing required variables without contacting Telegram
or billing a model.

With a nax whose `nax config --json` reports `interaction`, the runner also checks this itself: at start and on
every capability refresh it asks nax to start the configured interaction plugin (offline: no message is sent, no
model is called) for the machine's base config and for each machine profile. A failure is logged as a probe
warning such as `interaction telegram failed for the base config: TELEGRAM_NOT_CONFIGURED`, reported to koda, and
shown on the fleet dashboard; placement then keeps jobs that would use that configuration off this runner
(misfit `interaction`) until the environment is fixed and capabilities are refreshed. A repository's own nax
config is checked after checkout: the job fails with `capability mismatch: interaction <plugin> (<code>)` before
nax starts. With an older nax nothing is reported and placement is unchanged. koda never re-implements
plugin-specific rules; nax decides what a plugin needs.

If PLAN produces no PRD, or RUN produces no status file, the runner emits an error lifecycle event containing
the last five non-empty lines of `nax.stderr` (at most 800 characters, secrets masked). The short failure reason
stays stable; inspect the job's lifecycle events for the underlying startup error. Full logs remain available
through the log viewer and run bundle under their existing access controls.

### Linux 24.04 and newer: AppArmor

Ubuntu 24.04 sets `kernel.apparmor_restrict_unprivileged_userns=1`, which stops `bwrap`, so the nax sandbox is
unavailable and profiles that need it are not placed here. `install-service` warns about it. With
`--apply-apparmor` it writes `/etc/apparmor.d/koda-runner-bwrap`, which lets `bwrap` create user namespaces for
every user on the machine, and loads it with `apparmor_parser -r`. It refuses when another profile already
attaches to `bwrap` — and when it cannot read `/etc/apparmor.d` to find out, because a conflict it cannot see would
make the profile fail to load. Check afterwards, as the service user: `nax sandbox probe --json` reports `available: true`.

## Bash approvals (S1.5)

A job dispatched with `bashMode: gated` or `escalate` relays nax's bash approval asks to the koda approvals inbox.

- Upgrade the **API first**: it accepts protocol v1 and v2. A v2 runner against an older API gets 426 and stops.
- The runner reports the relay only with nax 0.83.0 or later. Placement never sends a gated/escalate job to a runner
  without it (misfit `approvals_relay`; a pinned dispatch to such a runner is refused).
- For each such job the runner listens on `127.0.0.1` on a free port and writes the address and a per-job secret into
  `~/.nax/profiles/koda-job-<id>.json` (mode 0600). Nothing listens on other interfaces.
- The repo's nax config needs `Bash(...)` allow rules for the stages that should run commands; a stage without one
  never gets the Bash tool and never asks.
- If the daemon is down when nax asks, nax denies the command (it is not queued). After a restart the receiver
  re-binds its port; if that port was taken meanwhile, pending asks time out and are denied.
- An unanswered ask is denied at the job's `approvalTimeoutSec` (default 600 s).
- Choose the mode per job: the web dispatch form and schedule dialog have a "Shell command approvals" select (RUN only)
  and an ask timeout in minutes; the CLI takes `--bash-mode gated|escalate` and `--approval-timeout <seconds>` on
  `koda fleet dispatch`, `koda fleet schedule add` and `schedule edit`.
- Answer asks in the approvals inbox (`/<project>/approvals`, or `/approvals` across projects) or with
  `koda approval approve <id> --choice allow|allow_for_job` / `koda approval reject <id>` (find ids with
  `koda approval list --project <slug> --key fleet.job.shell.escalate --status pending`). An approver needs
  `approval.decide` in the project and the ask's own key `fleet.job.shell.escalate` (project developers and admins
  have both); they are notified when an ask opens. The job page shows "Waiting for approval" while an ask is open.
- An answer that reaches the runner after nax's deadline is not sent (`ask_expired`): nax has already denied it.

## Run logs (S2a)

A runner with protocol v3 streams nax's run log, stdout and stderr to koda while the job runs; nothing is sampled.

- Upgrade the **API first**: it accepts protocol v1, v2 and v3. A v3 runner against an older API gets 426 at enroll and
  sync and stops. Deploy the API and web of the same release before any v3 runner: until the web has the log viewer,
  a v3 job shows no log lines anywhere but `koda fleet job logs`.
- Read a job's logs on its page (Logs) at `/<project>/fleet/jobs/<id>/logs`: tabs for the run log, stdout and stderr,
  an attempt picker, and filters (minimum level, story, stage, role, text) that run on the server and live in the URL.
  While the job runs the viewer follows new lines; scroll up to stop, "Jump to latest" to resume. A filtered search
  reads at most 2 MiB per request and asks before reading further ("Keep searching"). Download saves a whole stream.
- A stream the runner could not finish uploading is filled from the job's bundle after it arrives; the viewer says
  "Filled from the bundle". A stream cut at `FLEET_LOG_MAX_BYTES` (256 MiB) keeps its full text only in the bundle.
- Logs, bundles and `log` timeline events of jobs that ended more than `FLEET_LOG_RETENTION_DAYS` (default 30, `0`
  keeps them) days ago are deleted at 04:45 every night; the job page then shows "Bundle expired".
- Unbilled check of the whole path on one machine (real daemon process, fake nax, ~50 MiB of logs, two daemon
  kills): `cd apps/api && bun run test:db:up && cd ../.. && bunx turbo run build --filter=@nathapp/koda-api`, then
  `cd apps/runner && KODA_DB_TESTS=1 KODA_LOG_LIVE=1 bun test test/live/log-shipping.live.spec.ts`. With
  `KODA_LOG_LIVE_KEEP=1` it leaves the stack up and prints how to open the web viewer on it.

## Operate

| Task | Linux | macOS |
|:--|:--|:--|
| Logs | `journalctl -u koda-runner -f` | `tail -f ~koda-runner/.koda-runner/runner.log` |
| Probe nax again (after changing nax profiles or credentials) | `sudo systemctl reload koda-runner` | `sudo launchctl kill HUP system/dev.koda.runner` |
| Restart | `sudo systemctl restart koda-runner` | `sudo launchctl kickstart -k system/dev.koda.runner` |
| Status | `sudo -u koda-runner -H koda-runner status` | same |
| Remove | `sudo koda-runner uninstall-service` (`--name <name>` for a named service) | same |

A job the machine cannot run fails before nax starts, with a `stateReason` such as
`capability mismatch: provider zai unavailable` or `project untrusted`. A provider the machine simply cannot report
is `unavailable` (the job can be placed elsewhere), never `missing`.

The runner reports what this machine can really do, bounded by what the server accepts: at most 64 profiles, 16
providers each, 64 credentials, and 64 KiB for the whole report. Anything that does not fit is dropped and named in
`journalctl` as a capability-probe warning, because a report the server rejects leaves the runner unplaceable.

### Let koda restart the runner

koda can restart a runner that is connected but ignores a cancel, see [Operator](../guides/operator.md#restart-a-runner).
The runner then exits with code 75 and its service starts it again. Upgrade the **API first**, then the runner.

- **macOS:** nothing more to do when `install-service` wrote the service.
- **Linux:** a unit that an older version wrote lacks the line that allows this. Run `uninstall-service`, then
  [`install-service`](#install-the-service) with the same options as before: it does not replace a service that exists.
  Running nax jobs go on. Check: `systemctl cat koda-runner | grep KODA_RUNNER_SUPERVISOR` shows `systemd`.
- **A service you wrote yourself:** set `KODA_RUNNER_SUPERVISOR` to `systemd` or `launchd` in its environment, and only
  when it starts the runner again after exit code 75.
- **A `capabilities` block in `runner.json`:** it replaces what the runner would report, so add `"restart": true` to it,
  and only when a service starts the runner again with `KODA_RUNNER_SUPERVISOR` set. Otherwise the runner refuses the
  restart. Add `"leftovers": true` as well, or koda does not see [what finished jobs left
  running](../guides/operator.md#stop-leftover-processes).

A runner without the variable works as before and never restarts on request.

### Upgrading an older runner: private files

Upgrade while no job runs: a fix job that an older runner prepared fails its fix step with
`sandbox rules not readable`. Then:

- If you ran `koda-runner vault enable` (nax takes provider keys from koda), run it again. Until then nax's
  credential helper starts the old way, and the daemon says so at start.
- Check each repository's `execution.sandbox.filesystem.allowWrite`. A job whose list reaches further than the rule
  under [Private files](#private-files) allows does not start (`sandbox rules not applied`). Look for `/tmp`, the home
  folder and other folders above the runner's private files, and name only the folder that is needed.
- If `naxCommand` is a wrapper, add the Bun flags and keep its files in `<runner home>/private`
  (see [Service environment](#service-environment)).
- At its first start the runner moves each thread's transcript and `thread.json` from `threads/<id>` to
  `thread-records/<id>`, once. A thread whose record cannot be moved does not run
  (`thread records could not be moved`). The runner log names the cause, such as permissions, a full disk or a link
  where a record belongs; fix it and use the thread again.
- After a rollback to an older runner, threads start without their earlier session history and web-reading mark,
  and archiving a thread leaves its git worktrees registered.
- At the next upgrade a thread that has a record in both places keeps the one written to last. The other is set aside
  in `thread-records/<id>` as `*.old`, and the thread stays marked as having read the web if either record was.

### Thread capacity and Codex model errors

Upgrade both the API and the runner for automatic slot release. When a compatible turn waits at capacity,
the API sends the slot limit on sync. The runner handles incoming commands first, then closes its oldest
idle session. A turn waiting for an answer or approval is still running. The next assignment waits for
the close to be reported. If every turn is active, a project operator with project-wide `thread.stop`
can use **Start now** to request a stop after confirmation. Normal queue order still applies.

For [Koda #644](https://github.com/nathapp-io/koda/issues/644), a model could appear in the Codex picker
and fail on the first turn with `model_not_in_accessible_catalog`, because the fallback in
`@nathapp/nax-agent-acp` 0.96.5 used `codex-acp@~2.1.1`. Since 0.96.9
([Nax #3173](https://github.com/nathapp-io/nax/issues/3173)) the fallback is `codex-acp@~2.14.1`. A
`codex-acp` on the service user's PATH still takes precedence, so keep it at 2.14.1 or later or remove it.
Verify with a first turn as well as the capability probe. When upgrading Nax, keep the runner's
three Nax dependencies and the API's `@nathapp/nax-agent` on the same release.

### MCP approvals after the Nax 0.96.22 upgrade

Since Nax 0.96.16 an approval covers a tool's description as well as its input schema, in a longer pin. Koda
cannot convert the old ones, so each approved tool is withheld as `schema-changed` until a person approves it
again. Upgrade in this order:

1. Upgrade the API. An older API ignores the new pins, so nothing would show up to approve.
2. Upgrade every runner. An older runner drops a whole server that carries a new pin, so do not approve before
   this step, and approve again after rolling a runner back.
3. Open a thread in each project that uses MCP servers, then approve the listed tools in the project's MCP
   settings. The approval applies from the next session.

Rolling the API back after step 3 has a cost: an older API refuses to save approvals that contain a new pin.

A repository that pins its own servers in `.nax/mcp-lock.json` needs that file refreshed with `nax mcp lock`.
Until then its tools are withheld, its command servers do not start, and the job log names the old version.

## Operate from the CLI

Runner and repo-registry commands need a global-admin user's access token (`KODA_API_KEY=<token>`); dispatch and
job commands need project membership (dispatch, cancel others' jobs and requeue need DEVELOPER or higher). Budget
commands without `--project` (global and runner policies) need the same admin token; project and repo budgets need
project ADMIN. Analytics commands need project membership; `koda fleet ingest …` and `koda fleet analytics spend
--all-projects` need the global-admin token.

```bash
koda fleet runner enroll-token --label linux       # prints the token once and the koda-runner enroll line
koda fleet runner list                             # online, enabled, labels, capacity, nax version, boot age
koda fleet runner disable <runnerId>               # drain: running jobs finish, nothing new is placed
koda fleet repo add acme/app --provider github     # GitLab subgroups: group/sub/app
koda fleet repo check <repoId>                     # exit 1 and a reason when koda can no longer broker git
koda fleet dispatch --repo acme/app --feature login --max-cost 5 --profile fast
koda fleet dispatch --repo acme/app --feature login --max-cost 2 --plan docs/specs/login.md --pin box-1
koda fleet dispatch --repo acme/app --feature login --max-cost 5 --bash-mode escalate --approval-timeout 900
koda fleet job list --state RUNNING
koda fleet job show <jobId>
koda fleet job cancel <jobId>
koda fleet job bundle <jobId> --out login.tar.gz
koda fleet job logs <jobId> --follow               # nax run log as it streams; --stream stdout|stderr, --level warn, --grep text
koda fleet budget list --project web                # spend against amount; WARN / PAUSED state
koda fleet budget set --scope project --window month --amount 50 --project web
koda fleet budget resume <policyId> --amount 80 --project web
koda approval list --status pending --project web  # bash asks and budget overrides; --key, --page / --size
koda approval show <id>                             # a pending budget override lists its re-queue candidates
koda approval approve <id> --amount 80 --requeue all   # raise the budget and resume; reject = keep paused
koda fleet schedule add --repo acme/app --feature login --cron "0 9 * * 1-5" --timezone Asia/Singapore --max-cost 5
koda fleet schedule list                            # next fire, or disabled (completed / no_progress / ...)
koda fleet schedule show <scheduleId>               # the template and the last 10 jobs it dispatched
koda fleet schedule disable <scheduleId>
koda fleet mission list                             # missions; see the missions guide
koda fleet analytics spend --group-by stage         # where the money goes; --bucket, --from/--to, --all-projects (admin)
koda fleet analytics quality                        # first pass, attempts, reviews, finish outcomes, escalation reasons
koda fleet analytics stories --sort attempts        # most looping stories; jobs = most expensive jobs with ledger drift
koda fleet job analytics <jobId>                    # cost by stage/role/model, stories, reviews, live vs ledger
koda fleet ingest status --status failed            # bundle ingest health (admin); backfill; rerun <jobId> | --all
```

`--label` and `--pin` are exclusive. A dispatch for a feature that already has an active job on the repo prints
that job's id instead of starting a second one. A schedule dispatches one RUN of its feature at each fire,
continues it on whichever runner is free, and disables itself when the feature completes, when its finish fails
with every story passed, or after three runs in a row without a newly passed story.

Budgets are also managed on the web: global and runner policies on `/admin/fleet/budgets` (global admins), project and
repo policies on `/<project>/fleet/budgets` (members read; project ADMINs add, edit, delete and resume). A paused or
past-warn policy that covers a project shows as a banner on that project's fleet pages. The CLI and the web call the same
routes, so a pause resumed in one shows in the other within 30 seconds. A hard stop pauses the policy, cancels its
**queued** jobs, and now also raises an approval that has to be answered. A job that a runner already took
(ASSIGNED or RUNNING) is only stopped when the policy's `runningJobs` is `cancel`; under the default `finish` it runs
to completion and keeps billing, so a hard stop is not a kill switch for work already in flight.

A global or project ADMIN (anyone holding `approval.decide` and `fleet.budget.override`) answers the approval with
`koda approval`: `koda approval list --key fleet.budget.override --status pending` finds it, `koda approval show <id>`
shows what it wants, and then either `koda approval reject <id>` keeps the pause or `koda approval approve <id>
--amount <usd>` raises the limit, clears the pause and re-queues the candidates named with `--requeue` (their job ids
come from `show`; `--requeue all` is refused once the candidate list is too long to be shown in full). `koda fleet budget resume` answers it too and resumes the policy,
but it needs `--amount`: without one the amount stays at the value the hard stop fired on, and a resume is only
accepted when the amount is above this window's spend.

Answer the override in the web: the header badge counts pending approvals, the jobs-list banner has a "Review
override" link, and `/<project>/approvals` (project and repo budgets) or `/approvals` (every project, plus fleet-wide
and runner budgets for global admins) lists them. "Raise and resume" takes a new limit above the spend and re-queues the ticked jobs the
pause cancelled before they started; "Keep paused" leaves the pause (resume later from the budgets page).

Schedules are also managed on the web: `/<project>/fleet/schedules` lists a project's schedules with their next fire in
the schedule's timezone and the reason a disabled one stopped; a schedule's page shows its template, the cost so far and
every run it dispatched (stories passed against the previous run, cost, merged fires, progress push, stop reason).
Project DEVELOPERs create schedules; the owner or a project ADMIN edits, enables, disables and deletes them. A job
dispatched by a schedule links back to it.

`FLEET_TEST_HOOKS=true` exposes a test-only route that fires a schedule at once; it is ignored when `NODE_ENV` is
`production`. Leave it unset outside the Playwright suite.

## Live check (release gate)

Run once per release of the runner, by a person, with approval: steps 4 and 5 start billed nax runs.

1. Both machines (one macOS, one Linux 24.04) have nax 0.83.1 or newer. In a koda checkout on each:
   `cd apps/runner && KODA_NAX_LIVE=1 bun run test:live` (read-only; the merge gate).
2. Build the binaries: `cd apps/runner && bun run build:all`; copy `dist/koda-runner-<platform>` to each machine as
   `/usr/local/bin/koda-runner`.
3. On each machine: service user, enroll, trust, install-service (Linux: `--apply-apparmor` if warned). In koda's
   admin API, each runner shows online with probed capabilities.
4. Dispatch a PLAN of a trivial feature pinned to the macOS runner, then a RUN of it pinned to the Linux runner
   (and the reverse). Each ends COMPLETED; the RUN opens a pull request through the GitHub App.
5. During a RUN, restart the service (`systemctl restart` / `launchctl kickstart -k`). The nax process survives
   (`ps -p <pid>`), the log shows a READOPT, and the job still completes.
6. Dispatch with a profile that needs a provider neither machine has: the job fails with `capability mismatch`
   and no nax process starts.
