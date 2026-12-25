# Retry a flow's failed step: design

Status: built on `feat/flow-retry-step`, not merged. Approved by the owner on 2026-12-25, with no new approval for a retry and the existing `fleet.job.requeue` permission. Asked for in #708 ("Retry step"), which shipped without it.

## 1. Intent

A flow stops for good when one of its steps fails: `STOPPED` is a final state. The only way on is "Start again", a new flow that pays for the spec review, the plan and the run a second time. Many of these failures have nothing to do with the work: a timeout, a missing agent, a repository setting.

**Retry step** runs the failed step again in the same flow, and the flow carries on from there.

Of 40 stopped flows on two installations, 7 stopped on a failed step. They hold $4.90 of the $7.16 spent on stopped flows. One of them failed at its last step, FIX, on an unprotected default branch, after $4.45.

**Goals**

- One press repeats the failed step, on the same branch and pull request, and keeps every earlier step.
- The flow's spending cap still holds.
- A second failure is reported as clearly as the first.

**Non-goals**

- Automatic retries. A person or an agent asks each time.
- Flows stopped for another reason: a person's stop, review findings or questions, the cost cap, a held pull request. "Start again" stays the way on.
- A run that ended `ESCALATED`. The flow already goes on to REVIEW from it.
- Checking the repository before a flow starts. That is a separate, small design.

**Anti-goal:** a retry must never spend past the cap, or build on a spec other than the approved one.

## 2. What the person sees

In the thread's flow strip, and on the flow page:

```
Stopped: FIX failed. git token: default_branch_unprotected
[Retry step]  [Start again]  Details                 $4.45 of $10.00
```

- After the press the strip shows the step running again. The thread gets a note: "FIX is being tried again", with a link to the job.
- When a retry is not possible the button is absent and one line says why (section 4).
- Without the permission the button is absent.

## 3. Approaches

| | How | Trade-off |
|---|---|---|
| **A. Requeue the failed job inside its flow (chosen)** | The job goes back to the queue, keeps its link to the flow, and the flow returns to `RUNNING`. | Reuses the job requeue, with its budget checks, cost carry-over and new lease. `STOPPED` gets one way out. |
| B. A new job for the same step | The flow returns to `RUNNING` and dispatches the step again. | A fresh job per try, but the decision code reads the newest job and would stop on the failed one again; it needs a marker and a migration. |
| C. A new flow that starts at a later step | Copy the plan, branch and pull request into a new flow. | `STOPPED` stays final, but it needs a new approval, splits the history and the cost over two flows, and repeats B's work. |

A is my call: the smallest change, and no migration. Today's requeue does the opposite on purpose: it detaches the job of a stopped flow (`detachFromStoppedFlow`), because the flow tick cancels live jobs of a stopped flow. That stays as it is for a requeue from the job page.

## 4. When a retry is allowed

All of these, read under the locks in section 5:

1. The flow is `STOPPED` with reason `step_failed`.
2. The flow's newest job is the failed one, in state `FAILED`, `CRASHED` or `CANCELLED`. A job requeued from the job page has left the flow, so the flow can no longer be retried.
3. The flow has one feature (section 6, trap 2).
4. No other live flow holds the thread's repository, or the same repository and branch.
5. Something is left of the cap: cap minus the cost of all the flow's jobs, earlier attempts included.
6. The creator of the flow may still dispatch.
7. The work has not moved:
   - SPEC_REVIEW, PLAN and RUN: the spec file is still the approved one. The file is compared, not the branch head, because a failed RUN may have pushed its own work in progress to the branch.
   - REVIEW, RULE and FIX: the pull request is still open. For FIX its head must also have been reviewed.
   - PRD_REVIEW: nothing to check. Its job is pinned to the commit the plan pushed.
8. A budget pause does not hold the project, repository or runner.

Each refusal has its own `409` code and sentence. A forge that cannot be reached is a `503`, and nothing changes. Rules 1 to 3 also decide whether the button is offered; the others are answered at the press.

**Approval.** No new one. The spec, the cap and the creator are those of the first approval, and rule 7 holds the retry to them.

**Permission.** `fleet.job.requeue`, which roles that dispatch jobs already hold. A policy that asks before a requeue then asks before a retry too. No new key, so no role migration.

## 5. How it works

`POST /projects/:slug/flows/:flowId/retry`, approval-gated like `stop`. Body: `{ jobId }`, the failed job on the caller's screen, so a second press or a stale page is refused and never retries a different step.

1. Outside any transaction: the forge reads for rule 7.
2. In one transaction, with the parent locked first, then the flow, then the job, as every other flow change does:
   - check section 4 again;
   - flow `STOPPED` to `RUNNING`; clear `stopReason`, `stopDetail` and `endedAt`; its feature back to `RUNNING`;
   - requeue the job without detaching it, with its own cap set to what is left of the flow's;
   - write the audit and activity entries (`flow.retried`: step, job, attempt) and the thread note.
3. After the commit: place the job and publish the live events.

From there nothing is new. The flow tick sees an active job and waits; when it ends, the usual decision goes on from it.

The state change and the requeue must commit together. Between them the tick would see either a live job in a stopped flow and cancel it, or a failed job in a running flow and stop it again.

## 6. Traps found in the code

1. **The second stop would be silent.** The stop event and the thread note use the id `<flow>:stopped`, which is delivered once. A retry that fails again would leave no note and wake nobody. The id must carry the job and its lease epoch. The in-app notification is stored once per flow, so it needs the same id. The ticket comment is skipped when its text already exists, so it says when the flow stopped.
2. **A stop overwrites the state of every feature.** In a flow with several features the ready, merged and pending ones all become `STOPPED`, and that cannot be undone. So the first version is for flows with one feature. All 7 flows in section 1 had one. Later: a stop that only marks the active feature.
3. **A requeued job keeps its old cap**, the amount left when it was first sent. It must be set again, or tries could add up past the flow's cap.
4. **Only one active job per repository and feature.** A thread or another flow may hold that place: the existing `409` with the active job's id is the answer.
5. **`STOPPED` is treated as final elsewhere**: the web's flow status, the thread's flow strip and the list of live flows. Each reader is to be checked for something it did once at the stop and must undo.

## 7. Tests

- Unit: each rule in section 4, alone; the cap after one and two tries.
- Integration (PostgreSQL): retry of each step kind; the tick running at the same moment; two presses at once; a second failure gives a second note and ticket comment; a requeue from the job page still detaches.
- Web: button shown, absent with its reason, held by an approval; English and Chinese.
- Live, on a test installation: fail FIX on an unprotected branch, protect it, retry, and see the flow complete. Costs a few cents.

## 8. Left to the builder

- Whether the assistant gets a tool for it. Not in the first version.
- Names of the error codes and the exact wording.
