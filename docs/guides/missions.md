# Missions

A mission takes a repository, a plan file and a budget, and builds the plan phase after phase on the branch
`mission/<name>`. You approve it once. Each phase is one job with a fresh agent session on a runner: the agent takes
the next small step of the plan and commits it, the runner runs the repository's gates and pushes the branch. Then the
next phase starts from what was pushed.

## What this version does not do

- **No pull request.** When you are ready, you open it yourself from `mission/<name>`.
- **No review and no merge.** koda never writes to the default branch. A person reads the changes and merges them.
- **No web page and no notification.** You follow a mission with the CLI. Only the approval is also on the web.
- GitLab repositories, two live missions on one repository, and external agents (`acp:` models) are refused.

## Requirements

- A **GitHub** repository registered in koda, with the GitHub App installed. The plan file must be on its default
  branch.
- **Gates configured in the repository** (the quality commands of its nax config). Check that `nax gates run` passes on
  a clean checkout. Without gates the first phase stops the mission, after its commits are pushed unchecked.
- A **protected default branch**, strongly advised. koda pushes only the mission branch, but the protection is what
  holds if something goes wrong.
- A **runner** of this release or newer, with **nax 0.96.26** or newer, a working sandbox, git 2.30 or newer, and a
  process listing (`ps` and `lsof` on macOS, `ps` and `/proc` on Linux). Such a runner reports the `missions`
  capability, and only such a runner gets a phase. The capability does not include the sandbox: a runner whose sandbox
  does not work can still be given a phase. It refuses it before the agent starts (`capability mismatch: sandbox`).
- A model that nax on that runner can use, written as `provider/model`.

Upgrade the **API first** (this release adds database migrations), then the runners. An older runner never gets a
phase; the job waits with the misfit `missions`.

## Write a plan that works

Every phase starts from nothing: it knows the plan, the ledger `docs/mission/<name>/ledger.md` and what koda puts in
its task. So:

- List the work as small steps that can each be built and tested within one phase, in order.
- Say for each step how to tell that it works: the tests or the behaviour you expect.
- Write down decisions already made (libraries, names, what not to touch). Nobody can be asked during a phase.
- Say when the plan is complete.
- Leave changes to CI, deploy settings and gate configuration out. A phase that changes a
  [protected path](#protected-paths) is dropped. Deploy settings and gate scripts (such as `package.json` scripts) are
  protected only when you add them with `--protect`.

A phase that changes nothing outside `docs/mission/<name>/` counts as no progress, so a plan of pure investigation
stops early.

**The plan is read live.** Each phase reads the plan from the mission branch, after merging the default branch into it.
Later edits of the plan change what is built. The plan is not a protected path: a phase can edit it too, so read its
diff like the rest.

## Start and approve

```bash
koda fleet mission start --repo acme/app --name search --plan docs/PLAN.md \
  --model <provider/model> --max-cost 10 --max-phases 20 --protect 'deploy/**'
```

| Option | Meaning |
|---|---|
| `--name` | lower-case letters, digits and `-`, at most 48; a repository cannot use a name twice |
| `--max-cost` | cap of the whole mission in USD, at most 1000 |
| `--max-phases` | 1-200, default 50 |
| `--phase-minutes` | time limit of one phase's agent, 5-240, default 60 |
| `--protect` | one more protected pattern; repeat it for each |

The mission is `PENDING` until a person approves it, on the web at `/<project>/approvals` or with
`koda approval show <id>` and `koda approval approve <id>`. The person who started it may approve it, if they are a
person and may start missions, unless an approval policy asks for someone else. A request that nobody answers expires
(after 24 hours unless a policy says otherwise) and the mission stops.

Starting, steering and answering take the `fleet.mission.*` permissions, which project developers and admins hold.
Whoever started the mission must keep that right while it runs.

## Follow and steer

```bash
koda fleet mission list
koda fleet mission show <id>        # state, stop reason, spend, phases, open questions, what is unverified
koda fleet mission pause <id>
koda fleet mission resume <id>
koda fleet mission stop <id>
koda fleet mission answer <id> <itemId> --text "Use PostgreSQL"
```

Each takes `--project <slug>` and `--json`.

The states are `PENDING`, `RUNNING`, `PAUSED`, `STOPPED` and `COMPLETED`. `STOPPED` and `COMPLETED` are final.

A phase ends as `green` (pushed), `red` (gates failed; pushed too), `protected_paths` (nothing pushed) or `failed`.
A failed phase is retried once. A red phase makes the next one's only task to turn the gates green.

**Gates that could not run** (none configured, nax could not answer, timeout) do not hold the push back. The phase ends
as `failed` and the mission stops with `gates_unavailable`, but the phase's commits **are** on the mission branch,
never checked.

**Steering.** Change the plan on the default branch: the next phase merges it in. To change the mission branch itself
(the code or the ledger), pause first and wait for the running phase to finish. If you push while a phase runs, its
push is refused, nothing is forced and the phase fails. If that was the phase's first attempt, its retry starts from
your commit; a refused second attempt stops the mission with `phase_failed`.

**Questions.** An agent that needs a decision asks and goes on with other work. `show` lists the open questions with
their item ids. Only a person can answer, so use a user access token (`KODA_API_KEY=<token>`), not an agent key. The
next phase that starts gets the answer. A "needs a person" item can be answered the same way.

**Pause** lets the running phase finish and starts no other. A mission also pauses:

- when a person cancels a phase job. `resume` then starts the second attempt of that phase; if the cancelled job was
  already the second attempt, the mission stops with `phase_failed`.
- when a budget rule of the fleet refuses the next phase. `show` names the rule. Lift it, then `resume`.
- when a green phase reports `blocked` while a question is open (reason `waiting_for_answers`). Answer **every** open
  question, then `resume`: the next phase gets the answers. A resume with a question still open pauses again. When
  a stop rule below also applies (the cap, the last allowed phase, three phases without progress), the mission stops.

Nothing resumes by itself, and no notification is sent, so look at `list` now and then. A paused mission still holds its
repository: no other mission can start there until it is resumed and ends, or is stopped.

**Stop** is for good. It cancels the running job. A push that already arrived stays on the branch.

**After a stop** there is no resume. Open a pull request for the mission branch and merge what you want to keep, then
start a new mission with a **new name**: it starts from the default branch, with a new ledger.

## Protected paths

A phase may not change these:

```
.github/workflows/**
.github/actions/**
.gitlab-ci.yml
.gitlab/**
.nax/config.json
.nax/config.local.json
.nax/mono/**/config.json
.nax/mono/**/config.local.json
.nax/hooks.json
.nax/plugins/**
```

Add your deploy scripts, secret files and whatever else your gates read with `--protect`. A pattern is a git glob that
starts with a file or folder name, matched without regard to case. The list is fixed when the mission starts.

A protected file passes when it has the same content as at the phase's start, or as on the default branch (so changes
that other people merged in are not the agent's). Otherwise it is a violation, also when the change is:

- a deletion or a rename away;
- left uncommitted, or a file that git ignores at a protected path;
- a link or a nested repository on the way to a protected path, or a new nested repository anywhere;
- a Git attribute (`ident`, `working-tree-encoding`) that makes a protected file read differently on disk.

On a violation the gates do not run and **nothing of the phase is pushed**. `show` lists a "needs a person" item with
the paths and the diff. If the change is wanted, make it yourself on the default branch.

## Why a mission stops

| Reason | When | What to do |
|---|---|---|
| `plan_complete` | a phase reports the plan done and its gates are green (state `COMPLETED`) | open the pull request, read it, merge it |
| `budget` | the spend reached the cap | keep what was built; for the rest, start a new mission with its own cap |
| `max_phases` | the last allowed phase has ended | check the plan and the size of its steps; start a new mission for the rest |
| `red_phases` | three red phases in a row | look at the gates on the branch and fix the code or the gates. A new mission starts from the default branch, so get the fix, and the work worth keeping, there first |
| `no_progress` | three phases in a row changed nothing outside `docs/mission/<name>/`, gave no readable report, or were dropped for protected paths | read their summaries and items; make the plan more concrete, or do the protected change yourself |
| `gates_unavailable` | the runner could not run the gates (none configured, nax could not answer, timeout); the phase's commits are pushed, never checked | read the detail; check those commits; make `nax gates run` work on a clean checkout |
| `phase_failed` | a phase job and its one retry failed | `koda fleet job list --feature mission-<name>`, then `koda fleet job show <jobId>` for the reason |
| `engine_failed` | koda failed five times in a row to move the mission on | read the detail and the API log |
| `approval_rejected` | the start request was rejected, expired or cancelled, or it was approved and then failed to execute | start a new mission |
| `stopped_by_person` | `koda fleet mission stop` | nothing |
| `creator_lost_access` | whoever started it was deleted or disabled (an agent: also paused), or may no longer start missions | a stopped mission cannot be revived: restore the right, or ask someone else, then start a new mission |

## Costs

The cap is checked **between phases**. A running phase is not cut off by it, so one phase can take the spend past the
cap; `--phase-minutes` bounds how much. A model for which nax knows no price reports no cost, and such a mission never
reaches its cap: `--max-phases` is then the only fixed limit. Retries do not count against it, and the rules for red
phases and no progress still apply.

## Security

- The **agent** works inside nax's sandbox and cannot push: the token that can write is asked for only after the agent
  and the gates have ended and the runner has ended what they left.
- **Not every process is ended.** The runner ends the job's process group, everything still working inside the clone,
  and what nax registered. A process that a gate detaches from all three survives, runs as the runner's user, and could
  reach the push token. This is one more reason to give the runner a user of its own.
- The **gates run on the runner's host as its user, outside the sandbox**. Agent-written tests run there, unattended,
  so they can reach whatever that user can reach. Give the runner a user of its own with nothing else to reach.
- git's proxy and CA settings are read before the agent starts. If the runner restarts after the gates ran, they are read
  again, so a gate that changed them could route that one push, with its token, through a proxy of its choice.
- The gates do not receive the job's variables. The agent's commands do, as in a run.
- The **mission branch is not protected**. The agent can write code that does harm when run, or tests that prove
  nothing. Read the changes before you merge. CI that runs on pushes to any branch runs this code as it arrives.
- A repository's `.claude` agents, hooks, plugins and MCP servers are **ignored** in phases.

## Limits

- Dependencies are installed again in every phase: each one starts in a new clone.
- A phase that would push new or changed **Git LFS** files is refused.
- A link or submodule that already leads to a protected path when a phase starts makes the phase fail
  (`protected path behind a link`). The retry fails the same way, and the mission stops.
- A branch that has diverged from the default branch and holds a file with CRLF line endings that was never normalized
  can fail to merge, and the phase fails.
- A host that needs `http.sslCert`, `http.sslKey` or `http.extraHeader` in git's config cannot push a phase. Proxy and
  CA settings (`http.proxy`, `http.sslCAInfo`, `http.sslCAPath`) are used.
- The runner keeps one extra copy of each repository that has had a mission
  ([runner guide](../deployment/runner.md#missions)).
