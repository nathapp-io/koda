# Missions

A mission takes a repository, a plan and a budget, and builds the plan phase after phase on the branch
`mission/<name>`. You approve it once. Each phase is one job with a fresh agent session on a runner: the agent takes
the next small step of the plan and commits it, the runner runs the repository's gates and pushes the branch. Then the
next phase starts from what was pushed. At [checkpoints](#checkpoints) koda opens a pull request, has a second model
review it and reads its CI. The mission is complete only after a clean checkpoint. A person merges the pull request, or
koda does when you [switch that on](#let-koda-merge) for the repository.

## What this version does not do

- **No merge unless you allow it.** By default koda opens the pull request and a person reads and merges it. See
  [let koda merge](#let-koda-merge).
- **No start from a thread in the CLI.** The web starts a mission from a plan file or
  [from a thread](#from-a-thread); the CLI only from a plan file.
- **No change of limits in the CLI.** The budget, the number of phases and the models of a mission
  [change on the web](#change-the-limits).
- GitLab repositories, two live missions on one repository, and external agents (`acp:` models) are refused.

## Requirements

- A **GitHub** repository registered in koda, with the GitHub App installed. A plan file must be on its default
  branch; a plan [from a thread](#from-a-thread) need not be. For checkpoints the App needs contents and pull requests
  (write), and checks, commit statuses and actions (read).
- **CI that runs on pull requests**, strongly advised. Without it a checkpoint waits 30 minutes for CI to appear, then
  goes on with the review alone.
- **Gates configured in the repository** (the quality commands of its nax config). Check that `nax gates run` passes on
  a clean checkout. Without gates the first phase stops the mission, after its commits are pushed unchecked.
- A **protected default branch**, strongly advised, and required when koda merges. koda pushes only the mission branch,
  but the protection is what holds if something goes wrong.
- A **runner** of this release or newer, with **nax 0.96.26** or newer, a working sandbox, git 2.30 or newer, and a
  process listing (`ps` and `lsof` on macOS, `ps` and `/proc` on Linux). Such a runner reports the `missions`
  capability, and only such a runner gets a phase. The capability does not include the sandbox: a runner whose sandbox
  does not work can still be given a phase. It refuses it before the agent starts (`capability mismatch: sandbox`).
- Two models that nax on that runner can use: one builds, the other reviews. Write them as `provider/model`. They must
  differ: `openai/x` and `openai/x[high]` count as one model.

Upgrade the **API first** (this release adds database migrations), then the runners and the CLI. A runner without
missions never gets a phase, and a v0.6.0 runner gets phases but no reviews: the job waits with the misfit `missions`.
A v0.6.0 CLI cannot start a mission on a newer API, because it does not send a review model.

A mission created before the upgrade has no review model. It goes on without checkpoints, and you open its pull request
yourself. koda never merges for it.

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
Later edits of the plan change what is built. For a plan from a thread this means edits of the file on the mission
branch, not later versions in the thread. The plan is not a protected path: a phase can edit it too, so read its
diff like the rest.

## Start and approve

**On the web**, *Start mission* on the project's *Missions* page opens a form. Choose a repository, then one of the
Markdown files of its default branch, or type another path. The list leaves out `docs/mission/` and stops at 1000
files. The form suggests a name, and the models of the runners that are online; you can type others. The number of
phases, the minutes for each phase and more protected paths are under *More options*. The button shows for people who
may start missions.

**With the CLI:**

```bash
koda fleet mission start --repo acme/app --name search --plan docs/PLAN.md \
  --model <provider/model> --review-model <other-provider/model> --max-cost 10 --max-phases 20 --protect 'deploy/**'
```

| Option | Meaning |
|---|---|
| `--name` | lower-case letters, digits and `-`, at most 48; a repository cannot use a name twice |
| `--model` | builds the phases |
| `--review-model` | reviews the checkpoints; required, and not the same model as `--model` |
| `--max-cost` | cap of the whole mission in USD, reviews included, at most 1000; the mission pauses there |
| `--max-phases` | 1-200, default 50; the mission pauses after the last one |
| `--phase-minutes` | time limit of one phase's agent, 5-240, default 60 |
| `--protect` | one more protected pattern; repeat it for each |

A start is refused when the branch `mission/<name>` already exists in the repository. Choose another name, or delete
the branch if nobody needs it. koda looks again just before the first phase: a branch that somebody made in the
meantime stops the mission with `branch_exists`, and koda leaves that branch alone.

### From a thread

The spec of a koda thread can be the plan, without publishing it or merging it first. On the thread's page, *Start
mission* opens the form with the newest saved version of the spec. It shows for repository and project threads that
are not archived. A thread with more than one GitHub repository has one button for each, and the button is disabled
while that repository has no saved spec version.

- **The version is fixed.** The form and the approval request name it, and koda keeps its own copy. Later versions in
  the thread do not change the mission, and deleting the thread does not either.
- koda creates `mission/<name>` from the default branch before the first phase, and commits the spec there as
  `docs/mission/<name>/plan.md`. To change the plan later, [change that file on the mission
  branch](#follow-and-steer).
- **Only the spec comes along.** Code that the thread wrote does not.
- You need the right to read threads (`thread.read`) as well as the right to start missions.

The thread's page lists the missions that were started from it, and the mission's page links back to the thread.

### Approval

The mission is `PENDING` until a person approves it, on the web at `/<project>/approvals` or with
`koda approval show <id>` and `koda approval approve <id>`. The person who started it may approve it, if they are a
person and may start missions, unless an approval policy asks for someone else. A request that nobody answers expires
(after 24 hours unless a policy says otherwise) and the mission stops.

Starting, steering and answering take the `fleet.mission.*` permissions, which project developers and admins hold.
Whoever started the mission must keep that right while it runs.

## Follow and steer

**On the web**, *Missions* in the project's fleet menu lists the missions, newest first. A mission's page shows why it
paused or ended, its questions, its terms, its checkpoints with findings and merges, and its phases with a link to each
job. While the mission is live the page reads it again every 15 seconds. It has the buttons *Pause*, *Resume*, *Stop*
and [*Change limits*](#change-the-limits), and an answer field for each open item, for people who hold the permission.
When an approval policy asks somebody else first, the button or the field stays blocked and the page links to the
request.

**On the home page**, the card *Missions* under *Needs you* lists the missions that wait for a person, in the projects
whose missions you may read (`fleet.mission.read`): each `RUNNING` or `PAUSED` one with an open question or "needs a
person" item, and each one that koda paused, with the reason. A mission that a person paused is not listed for that
alone. One that paused at a limit stays listed after the limit was raised, until somebody resumes it. A start or a raise
that waits for approval is among the approvals instead.

**With the CLI:**

```bash
koda fleet mission list
koda fleet mission show <id>        # state, stop reason, spend, phases, checkpoints, open questions, what is unverified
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

**Steering.** Change the plan on the default branch: the next phase merges it in. A plan from a thread is only on the
mission branch, so change it there. To change the mission branch itself (the code, the ledger or a plan from a thread),
pause first and wait for the running phase to finish. If you push while a phase runs, its push is refused, nothing is
forced and the phase fails. If that was the phase's first attempt, its retry starts from your commit; a refused second
attempt stops the mission with `phase_failed`.

**Questions.** An agent that needs a decision asks and goes on with other work. `show` lists the open questions with
their item ids. Only a person can answer: on the mission's page, or in the CLI with a user access token
(`KODA_API_KEY=<token>`), not an agent key. The next phase that starts gets the answer. A "needs a person" item can be
answered the same way. An agent can ask an open question again in other words: that is a second item, and it needs an
answer too.

**Pause** lets the running phase finish and starts no other. A mission also pauses:

- when the spend reaches the cap (reason `budget`), or the last allowed phase has ended and the plan is not done (reason
  `max_phases`). [Raise the limit](#change-the-limits), then resume. Until then a resume is refused.
- when a person cancels a phase job. `resume` then starts the second attempt of that phase; if the cancelled job was
  already the second attempt, the mission stops with `phase_failed`.
- when a budget rule of the fleet refuses the next phase. `show` names the rule. Lift it, then `resume`.
- when a green phase reports `blocked` while a question is open (reason `waiting_for_answers`). Answer **every** open
  question, then `resume`: the next phase gets the answers. A resume with a question still open pauses again. At the
  cap or the last allowed phase the reason is that limit instead, and after three phases without progress the mission
  stops.
- when a checkpoint fails (reason `checkpoint_failed`). See [when a checkpoint fails](#when-a-checkpoint-fails).

Nothing resumes by itself. koda [notifies](#notifications) you of a pause that it made itself. A paused mission still
holds its repository: no other mission can start there until it is resumed and ends, or is stopped.

**Stop** is for good. It cancels the running job. A push that already arrived stays on the branch, and an open pull
request stays open.

**After a stop** there is no resume. Take the mission's pull request, or open one when no checkpoint has done so, and
merge what you want to keep. Then start a new mission with a **new name**: it starts from the default branch, with a new
ledger.

### Change the limits

The budget, the number of phases, the build model and the review model of a `RUNNING` or `PAUSED` mission can change. On
the mission's page, *Change limits* opens a form with the present values. It shows for people who may steer missions
(`fleet.mission.steer`). There is no CLI command; `koda fleet mission show` prints the present values.

- **A lower budget or fewer phases apply at once.** The budget cannot go below what is spent, nor the phases below the
  last phase that started. At exactly that value the mission pauses at its next step.
- **A higher budget, more phases or another model need an approval.** One of them is enough for the change as a whole. The
  request shows the old and the new values, and until it is approved the mission keeps the old ones. A person decides it
  like [the start](#approval), and needs `fleet.mission.extend`, which project developers and admins hold. An agent can
  ask, but not approve.
- **Only one raise can wait.** A second one is refused. A lower limit that is applied meanwhile cancels the waiting raise:
  ask again.
- **The review model must still differ from the build model**, as both are after the change. A mission without a review
  model cannot get one.

**An approved raise does not resume the mission.** When it paused at a limit, the page says that the limit was raised;
press *Resume*, or use `koda fleet mission resume <id>`. A mission that also meets a rule that
[stops it](#why-a-mission-stops), such as three red phases in a row, stops after that resume, so look at its phases
before you raise a limit.

**New values hold from the next phase or review.** A job that is already queued or running keeps the model and the budget it
was given.

The page lists the changes, newest first, with who asked, who approved and the outcome:

| Outcome | Meaning |
|---|---|
| Waiting for approval | nobody has decided the request yet; the page links to it |
| Applied | the mission has the new values |
| Superseded | a lower limit was applied while this raise waited |
| Terms changed | the mission's values were no longer the ones that the request showed |
| Mission ended | the mission had stopped or completed before the approval |
| Minimum passed | the mission had meanwhile spent more, or started more phases, than the new value allows |
| Not approved | the request was rejected, expired or cancelled |

Only *Applied* changed the mission. An approval that comes too late changes nothing, and its result says so.

### Notifications

koda notifies the user who started the mission and the person who approved it. Somebody who is both gets one
notification. It links to the mission's page.

| When | Note |
|---|---|
| a phase left new open items | with the text of the items; an item that is already open in the same words is not sent again |
| the mission paused, stopped or completed | a pause and a stop give the reason |
| koda merged a pull request | |
| a clean checkpoint's pull request waits for a person to merge it | with the reason when koda may merge but could not |
| the spend passed 80% of the cap and is still below it | once for each cap: a raised budget can give it again. A phase that goes past the cap gives only the pause |

What a person does gives no notification: pause, resume, stop, a rejected start, a cancelled phase job. A start request
that expired does give one. The notifications belong to the category *Fleet needs you*. Whoever switches that off gets
none of them, and nobody gets them after losing access to the project. When an agent started the mission, only the
approver is notified.

**Some notifications clear by themselves.** Those that ask something of you are marked read and resolved, for everybody
who got them, once the need is gone:

| Notification | Clears when |
|---|---|
| new open items | every item in it has an answer, or the mission stopped or completed |
| paused | the mission was resumed or stopped |
| 80% of the cap | the mission stopped or completed, not when the budget is raised |

The others are news and stay until you read them. So does every notification from before the upgrade to this version. A
page that is already open shows the change when it reads its data again.

## Checkpoints

A checkpoint is due after a green phase, when one of these holds:

- the phase reported the plan complete;
- five phases have been green since the last checkpoint;
- the last checkpoint had findings to fix, so the fix is reviewed at once (not when the phase reported `blocked`
  without progress).

No phase runs during a checkpoint. koda does this:

1. **Pull request.** It finds the open pull request from `mission/<name>` to the default branch, or opens one. One that
   koda opens is not a draft. When the branch holds nothing new, the checkpoint is `clean` with the detail `nothing to review`.
2. **What can weaken a check.** koda lists deleted or skipped tests, files with fewer tests, and changes to check
   settings (`.nax/`, `package.json`, linter and test configuration, `AGENTS.md` and the like). It also compares the
   [protected paths](#protected-paths) on GitHub's own copy.
3. **Review.** A job with the review model reads the whole difference from the default branch, the plan and the
   mission's notes. It must rule on every listed change: justified, or weakening. It cannot change or push anything, and has 30
   minutes. A review that fails or cannot be read is tried once more.
4. **CI.** koda reads the checks and commit statuses of the reviewed commit, at most once a minute, until they settle.
5. **Merge**, only when [koda may merge](#let-koda-merge), and only without a blocker or major finding.

The checkpoint then ends as:

| Outcome | When | What happens |
|---|---|---|
| `clean` | no blocker and no major finding | the mission goes on, or completes when the plan is done |
| `findings` | at least one blocker or major finding | the next phases get the findings, to resolve before other work of the plan |
| `failed` | koda could not finish the checkpoint | the mission pauses |

A weakened check and red CI are major findings. A changed protected file is a blocker. Minor findings alone leave a
checkpoint `clean`, and are then only shown. Three checkpoints in a row with findings stop the mission.

koda also posts the result [on the pull request](#the-comment-on-the-pull-request).

`koda fleet mission show <id>` prints one line per checkpoint, with its findings below it (example):

```
Checkpoints
  1  phase 5  findings  review done  CI red  https://github.com/acme/app/pull/12
      major (review): src/search.ts: an empty query returns every row
      major (ci): CI failed: test
```

`CI none` means that no CI was found for the commit. GitHub also runs no pull request workflow while the pull request
has merge conflicts, so look at the pull request before you trust a `clean` checkpoint with `CI none`.

### The comment on the pull request

When a checkpoint ends as `clean` or `findings`, koda's GitHub App posts one comment on the pull request, in English
(example):

> **koda checkpoint 1: findings**
>
> - Mission `search`, up to phase 5
> - Reviewed commit `3f2a9c1b7d4e...`
> - CI: red
>
> Findings:
>
> - **major** (review): `src/search.ts: an empty query returns every row`
> - **major** (ci): `CI failed: test`

When koda may merge, the comment also says what the pull request was merged as, or why it was not merged. The
findings are the same as on the mission's page.

- **Whoever can read the pull request can read the findings.** In a public repository that is everybody, and a finding
  can describe a weakness that is not fixed yet. There is no setting to switch the comment off.
- Every checkpoint gets a comment of its own. koda does not edit or delete an earlier one, so an old comment can list
  findings that are fixed by now.
- A failed checkpoint, one with nothing to review, and one that ended before the upgrade to this version get no comment.
- The comment does not decide anything. When GitHub does not take it, koda tries again a limited number of times, and the
  mission goes on meanwhile. In rare cases such a second try posts the comment twice.

### Let koda merge

Off by default. When it is on, koda merges the pull request of a clean checkpoint without a person, and the mission goes
on from there.

> **A merge starts whatever the repository runs on its default branch, deploys included.** Nobody looks at the change
> first. Do not switch this on for a repository whose default branch deploys to production, unless you want exactly that.

**Switch it on** per repository, on the web: *Merge mission pull requests*, on the admin repositories page or under the
automation settings of the project's repositories page. It takes the global permission `fleet.repo.mission.merge`, which
is `critical`: a request by an agent always waits for a person. There is no CLI command and no start option for it.

Two things must both be true for a merge:

- **The mission's own term.** It is copied from the setting when the mission is started, shown in the approval as
  `kodaMayMerge`, and never changes. Switching the setting on does nothing for missions that already exist.
- **The repository's setting.** It is read again for each merge, so switching it off stops merging for running missions
  too. A merge that koda has already asked GitHub for cannot be called back.

koda merges **the commit that was reviewed**, with a merge commit, and only when all of this holds:

- the CI of that commit is green. `CI none` never merges;
- the default branch is protected, by a ruleset that restricts updates or requires pull requests, or by classic branch
  protection;
- the pull request is open, is not a draft, still targets the default branch, and nothing was pushed since the review;
- no [protected path](#protected-paths) differs, and koda could list and compare all changes.

**Set the protection so that koda can merge.** koda does not go around your rules. Require a pull request and your CI
checks, and allow merge commits. If you require an approving review, every merge is refused, because koda does not
approve its own pull requests. Merge queues are not supported.

**To hold one merge**, turn the pull request into a draft, or pause the mission.

When koda may not merge, the checkpoint stays `clean`, the mission **goes on**, and the pull request grows until the next
clean checkpoint, or until you merge it. `koda fleet mission show <id>` prints
`Merge: koda merges clean checkpoints with green CI` for a mission that may merge, and the result under each checkpoint
(example):

```
Checkpoints
  1  phase 5  clean  review done  CI green  https://github.com/acme/app/pull/12
      merged as 3f2a9c1b7d4e
  2  phase 10  clean  review done  CI none  https://github.com/acme/app/pull/15
      not merged: no CI for the reviewed commit
```

| `not merged:` | What to do |
|---|---|
| `no CI for the reviewed commit` | make CI run on pull requests; look for merge conflicts, which keep GitHub from running it |
| `CI is not green for the reviewed commit` | a check changed after koda first read it; look at the CI run |
| `CI is still running` | a check started again and did not finish within ten minutes; look at the CI run |
| `the default branch is not protected` | protect it |
| `branch protection could not be read` | GitHub did not say within ten minutes; look at the App's access and GitHub's status |
| `GitHub refused the merge: <message>` | a rule of the repository, or a conflict, stood in the way for ten minutes; the message is GitHub's |
| `the branch moved after the review` | somebody pushed to the mission branch; the next checkpoint reviews it |
| `the pull request is a draft`, `pull request closed`, `the pull request no longer targets the default branch` | somebody changed the pull request; merge it yourself or put it back |
| `pull request merged at another commit` | somebody merged it with commits that were not reviewed |
| `protected path differs: <path>` | read that change; if it is wanted, make it yourself on the default branch |
| `the changes could not be listed completely`, `protected paths could not be compared` | the change or the repository is too large for koda to check; read and merge it yourself |
| `merging is off for this repository` | the setting was switched off after the mission started |
| `forge: <reason>` | as in the table [below](#when-a-checkpoint-fails) |

koda does not come back to a checkpoint that ended as `not merged`. Merge the pull request yourself, or let the next
clean checkpoint take it along. After the last checkpoint there is no next one: the mission is `COMPLETED`, merged or
not, so look at `show`.

koda does not watch the default branch after a merge, does not revert, and does not delete the mission branch.

### When a checkpoint fails

The mission pauses with the reason `checkpoint_failed`, and `show` prints the detail. Fix the cause, then
`koda fleet mission resume <id>`: a new checkpoint starts for the same phase.

| Detail | Meaning | What to do |
|---|---|---|
| `pull request refused` | GitHub did not let koda open the pull request | open it yourself from the mission branch to the default branch; koda uses it |
| `pull request does not follow the branch` | ten minutes after the push the pull request still had an older commit | look at the pull request and GitHub's status |
| `review cancelled` | a person cancelled the review job | resume when you want the review |
| `review job failed`, `review unreadable` | the second attempt failed too, or gave no usable verdict | `koda fleet job list --feature mission-<name>`, then `koda fleet job show <jobId>`. If the review model is the cause, [change it](#change-the-limits) before you resume |
| `ci did not finish` | CI was still running two hours after koda first looked | look at the CI run; resume when it can finish |
| `forge: app_permissions_insufficient`, `forge: app_not_installed`, `forge: repo_not_found` | koda's GitHub App cannot reach the repository, or lacks a permission | correct the App's installation or permissions |

A review job cannot be requeued by hand: resume the mission instead.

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

A checkpoint checks the same paths again on GitHub's own copy, which also catches a change that did not come from a
phase. A difference is a blocker for the next phase.

## Why a mission stops

The cap and the last allowed phase are not in this list: a mission [pauses there](#change-the-limits). Only a mission that
reached one of them before this version has stopped with `budget` or `max_phases`, and stays stopped: start a new mission
for the rest.

| Reason | When | What to do |
|---|---|---|
| `plan_complete` | a phase reports the plan done, its gates are green and its checkpoint is clean (state `COMPLETED`) | read the pull request and merge it, unless `show` says that koda merged it |
| `red_phases` | three red phases in a row | look at the gates on the branch and fix the code or the gates. A new mission starts from the default branch, so get the fix, and the work worth keeping, there first |
| `review_rounds` | three checkpoints in a row ended with findings | read the findings with `show`; fix them yourself on the pull request, or make the plan more concrete and start a new mission |
| `no_progress` | three phases in a row changed nothing outside `docs/mission/<name>/`, gave no readable report, or were dropped for protected paths | read their summaries and items; make the plan more concrete, or do the protected change yourself |
| `gates_unavailable` | the runner could not run the gates (none configured, nax could not answer, timeout); the phase's commits are pushed, never checked | read the detail; check those commits; make `nax gates run` work on a clean checkout |
| `phase_failed` | a phase job and its one retry failed | `koda fleet job list --feature mission-<name>`, then `koda fleet job show <jobId>` for the reason |
| `engine_failed` | koda failed five times in a row to move the mission on | read the detail and the API log |
| `branch_exists` | `mission/<name>` appeared in the repository after the start and before the first phase, and koda did not make it | start a new mission with another name |
| `approval_rejected` | the start request was rejected, expired or cancelled, or it was approved and then failed to execute | start a new mission |
| `stopped_by_person` | `koda fleet mission stop` | nothing |
| `creator_lost_access` | whoever started it was deleted or disabled (an agent: also paused), or may no longer start missions | a stopped mission cannot be revived: restore the right, or ask someone else, then start a new mission |

## Costs

The cap is checked **between phases**. A running phase is not cut off by it, so one phase can take the spend past the
cap; `--phase-minutes` bounds how much. Reviews count too, so leave room for them: at least one for every five phases,
one after each fix and one at the end. No review starts once the cap is reached: a finished plan whose last review can no
longer be paid for pauses with `budget`, and completes only after a raise, a resume and a clean checkpoint. A model for which nax knows no price
reports no cost, and such a mission never reaches its cap: the number of phases is then the only fixed limit. Retries do not
count against it, and the rules for red phases and no progress still apply.

## Security

- The **agent** works inside nax's sandbox and cannot push: the token that can write is asked for only after the agent
  and the gates have ended and the runner has ended what they left.
- **Not every process is ended.** The runner ends the job's process group, everything still working inside the clone,
  and what nax registered. A process that a gate detaches from all three survives, runs as the runner's user, and could
  reach the push token. This is one more reason to give the runner a user of its own.
- **The push token can do more than push the mission branch.** It is limited to the one repository, but GitHub has no
  permission for a single branch, and it counts merging a pull request as writing contents. So whoever holds the token
  can also push to an unprotected default branch, and merge a pull request that your rules let through, also when koda's
  merging is off. koda itself uses it only to push the mission branch. What limits it is the protection of the default
  branch: a required approving review stops such a merge, but koda's own merges too.
- The **gates run on the runner's host as its user, outside the sandbox**. Agent-written tests run there, unattended,
  so they can reach whatever that user can reach. Give the runner a user of its own with nothing else to reach.
- git's proxy and CA settings are read before the agent starts. If the runner restarts after the gates ran, they are read
  again, so a gate that changed them could route that one push, with its token, through a proxy of its choice.
- The gates do not receive the job's variables. The agent's commands do, as in a run.
- The **mission branch is not protected**. The agent can write code that does harm when run, or tests that prove
  nothing. Read the changes before you merge, or know that nobody does when [koda merges](#let-koda-merge). CI that runs on pushes to any branch, or on pull requests, runs this code
  as it arrives.
- **A clean checkpoint is not an approval.** The reviewer is a model that reads text written by another model. It can
  miss things, and the code can try to mislead it. It lowers the risk; it does not replace your own reading. When koda
  merges, that review and your CI are all that stands between the agent's code and the default branch.
- The branch cannot choose its reviewer: the runner brings the review agent, and leaves out the repository's nax rules
  and its `AGENTS.md`, `AGENTS.override.md` and `CLAUDE.md` files. The reviewer still sees changes to them in the diff.
- A repository's `.claude` agents, hooks, plugins and MCP servers are **ignored** in phases and reviews.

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
