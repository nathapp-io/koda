# Missions: design

Status: draft. The owner accepted the trust model and host-side gates (section 9, items 1 and 2) on 2026-12-27; items 3 and 4 are open. The concept was approved on 2026-12-25; this document fits it to the code (checked against v0.5.21) and settles what was left to the builder. Section 9 lists what the owner decides.

## 1. Intent

Hand koda a repository, a plan file and a budget, and have it build phase after phase without waiting for a person. The work is pushed after every phase, and an independent review and CI stand between it and the default branch.

**Goals**

- After one approval a mission runs until the plan is done, the budget is spent or a stop rule fires.
- Every accepted phase is on the forge. Nothing lives only on a runner.
- The default branch receives only work that passed the gates, a review by another model, and CI.
- A question never stops the loop. It waits in an inbox while the agent goes on with other work.

**Non-goals**

- Replacing flows, which stay the way to build one reviewed spec.
- Two missions on one repository at a time, parallel phases, or one mission across repositories.
- Releases, publishes and deploys.

**Anti-goals**

- A weakened check reaches the default branch without the reviewer having ruled on it.
- A mission spends money without making progress.
- A change to CI, deploy or gate configuration reaches the default branch without a person.

## 2. The loop

```
start -> PHASE job: agent works -> protected paths -> gates -> push
            ^                                                   |
            |            no                                     v
            +-------------------------------------------- checkpoint due?
            |                                                   | yes
            |  open findings                                    v
            +------------------ pull request, review job, CI (one round)
            |                                                   |
            +------------------ clean and green: merge ---------+
```

A phase is one job with a fresh agent session. What it needs is in the repository, on the branch `mission/<name>`:

| File | Content |
|---|---|
| the plan | named at the start, for example `docs/MASTER-PLAN.md` |
| `docs/mission/<name>/ledger.md` | one line per phase, open findings, answers from people |
| `docs/mission/<name>/phase-<n>.md` | what changed, the evidence, calls the agent made, what it could not verify |

koda writes findings and answers into the task of the next phase, and the agent records them in the ledger. So koda never commits to the branch itself, and only a runner writes to it.

## 3. Approaches for the phase job

| | How | Trade-off |
|---|---|---|
| **A. A new job kind `PHASE` (chosen)** | `nax agents run` as in an AGENT job, on a branch as in a RUN job, then gates and push by the runner. | New steps in the runner. Each step exists already or is small. |
| B. An AGENT job with more options | Reuse the kind | An AGENT job is read-only by contract: detached checkout, read token, nothing pushed. Flows rely on that. |
| C. A RUN job per phase | nax plans and gates | Needs a PRD per phase. This is the per-feature pace that missions exist to avoid. |

## 4. A phase, step by step

The runner does all of this; the agent does step 3 only.

1. **Checkout.** Fetch, and check out `mission/<name>` in the repository's clone, as RUN does. The first phase cuts it from the default branch.
2. **Merge the default branch in.** On a conflict the merge is undone and the task tells the agent to do it first. Note the commit as the phase's start.
3. **Agent.** `nax agents run` with koda's fixed task text, the job's profile and a time limit.
4. **End every process of the job**: its process group, what nax registered, and any process that still works inside the clone. A process that left all three is outside the trust model.
5. **Protected paths** (section 6). On a violation nothing is pushed: the branch goes back to the phase's start and the diff becomes a "needs a person" item.
6. **Gates.** `nax gates run --json`. Exit 0 is green. Exit 2 is red. Exit 1 means nax could not answer: the mission stops with that reason, because a phase cannot repair it.
7. **End every process again**, then ask for the write token and push. Red phases are pushed too and marked red.

**The write token comes last.** On GitHub a token with contents write can also merge a pull request through the API, so "the agent cannot merge" does not follow from leaving out pull request rights. Steps 1 to 6 therefore run with a read token. The write token is minted for step 7, when no code of the repository runs any more.

**Any runner can take the next phase**, because each one starts from the pushed branch. A mission is not tied to a runner, and a runner that goes away costs at most one phase.

**The result.** The agent ends with a fenced JSON block, read like a flow's review verdict:

```json
{ "status": "done | blocked | plan_complete", "summary": "...", "questions": ["..."], "unverified": ["..."] }
```

Without a readable block the phase still goes through steps 4 to 7. It is shown as "no report" and counts as a phase without progress.

## 5. A checkpoint

Due after five green phases, or when the agent reports `plan_complete`, and never while the last phase is red.

1. koda opens the pull request, or finds the open one.
2. koda lists the changes that can weaken a check: deleted or skipped tests, and edits to package scripts and to lint, type and test configuration.
3. A review job (an AGENT job, so read-only) runs with another model than the phases. It must rule on each item of that list, and returns findings as blocker, major or minor. A verdict without a ruling for each item is unreadable, and an unreadable verdict is retried once.
4. koda waits for CI on the head commit. A repository whose CI reports nothing within 30 minutes counts as having none.
5. Blockers, majors and red CI go into the next phase's task. That is one round. After three rounds without a clean result the mission stops.
6. Clean and green: koda merges, if the repository allows it. If not, it notifies, and phases go on while the pull request grows.

**Merging** needs all of: the repository's setting on (off by default), a protected default branch at that moment, green CI and a clean review, both for exactly the head commit that is merged. The merge call names that commit, so a push in between makes it fail. The API mints the merge token and never hands it to a runner. The merge method is a merge commit.

Unlike a flow's start check, a forge that cannot answer counts as **not** protected here: the flow check guards convenience, this one guards the default branch.

## 6. Protected paths

Defaults, editable per repository by a person: `.github/workflows/**`, `.github/actions/**`, `.gitlab-ci.yml`, `.gitlab/**`, `.nax/config.json`, `.nax/mono/**/config.json`, and what the repository names as deploy or secret paths.

A phase passes when every protected path has the same content as at the phase's start or as on the default branch. The second half matters: merging the default branch brings other people's CI changes in, and those are not the agent's.

The API checks the same rule again before a merge, against the default branch.

## 7. Stop rules

| Reason | When |
|---|---|
| `plan_complete` | reported, and the last checkpoint is merged, or is clean and green where koda may not merge |
| `budget` | the cap is reached; a warning goes out at 80% |
| `red_phases` | three red phases in a row |
| `review_rounds` | three rounds without a clean result |
| `no_progress` | three phases in a row that change nothing outside `docs/mission/<name>` |
| `waiting_for_answers` | a phase ends `blocked` with nothing else to do. A pause, not a stop (owner, 2026-12-28): the person answers and resumes |
| `gates_unavailable` | step 6 cannot run the gates |
| `phase_failed` | a phase job fails or stalls, and so does its one retry |
| `stopped_by_person` | |

`nax agents run` has no cost cap, so koda checks the budget between phases, and one phase can overshoot it. Each phase therefore has a time limit (60 minutes by default), and each mission a maximum number of phases (50 by default). The start form says this.

## 8. How it fits in koda

- **Tables.** `FleetMission` (repository, name, plan path, agent and model for phases and for review, caps, state, stop reason, counters) with a partial unique index for one live mission per repository. `FleetMissionPhase` and `FleetMissionCheckpoint`, one row each, linked to their jobs. `FleetMissionItem` for questions and "needs a person" items.
- **States.** `PENDING`, `RUNNING`, `CHECKPOINT`, `PAUSED`, `STOPPED`, `COMPLETED`. Pause lets the running phase finish.
- **Engine.** A ticker and an advance service like those of flows: single flight, five failures in a row stop the mission. Each step is claimed in the database before its job is created, so a restart cannot start a phase twice.
- **Approval.** `fleet.mission.start` goes through the approval gate as `fleet.flow.start` does and is critical. The approval names the plan, both models and every cap. It covers all jobs of the mission; raising a cap needs a new one.
- **Runner.** Reports a `missions` capability. Older runners never get a `PHASE` job.
- **Secrets.** A `PHASE` job gets job variables and masked variables like a RUN job.
- **CLI.** `koda mission start | list | show | pause | resume | stop | answer`.

**Build order.** Each slice can be released on its own.

| Slice | Content | What works after it |
|---|---|---|
| 1 | tables, start with approval, `PHASE` job, stop rules, API and CLI | a mission builds and pushes a branch; a person opens the pull request |
| 2 | checkpoint: pull request, review, CI, rounds | reviewed pull requests |
| 3 | merging | the full loop |
| 4 | mission page, inbox, notifications | steering from the web |
| 5 | phases with an external agent such as Codex | the agent choice of threads |

Slice 1 takes native agents only. External agents have their own shell outside nax's sandbox and report no cost, so they need their own answer to section 4, step 4, and to the budget.

## 9. For the owner

1. **Trust model.** Safe against an agent that is mistaken or was tricked, at the default branch. The mission branch is not protected: the agent can write tests there that prove nothing, and the review is what catches that. **Accepted 2026-12-27.**
2. **Limits.** Gates run on the host, outside the sandbox, with the runner's user, as in every nax run today. Agent-written tests can therefore reach what that user can reach. This holds for missions too, which run them unattended. **Accepted 2026-12-27.**
3. **Merging.** Which repositories may be merged by koda (needed for slice 3).
4. **First repository.** A low-stakes one with working gates and a protected default branch.
5. **Defaults.** Five phases per checkpoint, 60 minutes per phase, 50 phases per mission, three for each "in a row" rule.

## 10. Tests

- Unit: each stop rule at its limit and one below; the protected path rule with a merge from the default branch, a rename out of a protected path and a deleted file; result and verdict parsing.
- Integration (PostgreSQL): one live mission per repository under two concurrent starts; a restart between claim and dispatch; pause during a phase; approval of a changed cap.
- Runner, with real git and a stand-in for nax: a conflict, a violation that leaves the pushed branch untouched, a red phase, a background process that outlives the agent, and no write token before step 7.
- Live, billed, on a sandbox repository: three phases with a small plan, one of which must hit a protected path. Asked for at the time.
