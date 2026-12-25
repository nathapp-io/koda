# Check the default branch before a flow starts: design

Status: approved by the owner on 2026-12-25, built.

## 1. Intent

Every flow that reaches its review goes on to FIX, and FIX is refused when the repository's default branch is not protected. Today the flow finds that out at its last step. The owner wants to hear it before the flow starts.

**Goals**

- Starting a flow on such a repository is refused at once, with the reason and what to do.
- The same answer from every way to start a flow: the thread, the approval bar (one or several repositories), the assistant, nax, and a hand-over from nax chat.

**Non-goals**

- **A second check just before the first step.** An approval can come days later and the branch can lose its protection meanwhile. Since #779 that costs little: FIX stops, the person protects the branch and presses Retry step.
- **A warning about missing check commands**, which was part of the first idea. It stopped none of the 40 flows looked at, a retry now covers it too, and koda cannot be sure: nax may read the commands out of `AGENTS.md` with a model.
- **A status on the repository page.** It goes stale and does not replace the check at the start.

**Anti-goal:** the check must never stop a flow that would have worked. When koda cannot tell, the flow starts.

## 2. What the person sees

Pressing Start answers, where refusals already show, and creates nothing:

> `main` of acme/app is not protected, so this flow could not finish: its FIX step would be refused. Protect the branch, or allow fixes on an unprotected branch in the repository's settings.

With several repositories the message names each one that fails, and none of the flows starts.

## 3. Approaches

| | How | Trade-off |
|---|---|---|
| **A. Ask the forge when Start is pressed (chosen)** | One service, called by each start path before anything is written. | A second or so longer. Does not see a change made after the start. |
| B. Ask just before the first step | One place in the flow tick covers every path and a late approval. | The person learns it from a stopped flow and a new ticket, not from the button. |
| C. Both | | Covers everything, for a gap that Retry step already makes cheap. |

## 4. How it works

- A new `FlowRepoReadiness.assertReady(repos)` in the flows module answers for one or more repositories.
- It uses the rule FIX uses, not a copy: the check in `GitTokenBroker` moves to a shared function that both call. On GitHub, the default branch has a rule or protection that requires a pull request. On GitLab, it is protected and the stored credential cannot push to it.
- A repository with "allow fixes on an unprotected branch" on is ready without asking the forge.
- A forge that cannot be reached, a missing permission or any other error counts as ready, with a warning in the log.
- It is called before the approval gate, as the checks of the nax form are, so nobody is asked to approve a flow that is refused. The assistant's `koda_start_flow` calls it in its preview.
- The answer is `409 fleet.flows.branchUnprotected`, in English and Chinese.

No migration, no new permission, no new screen.

## 5. Tests

- Unit: protected, unprotected, override on, forge error, GitLab credential that can push; several repositories with one failing.
- Integration: each of the five start paths is refused and leaves no flow, approval request or ticket behind; a protected repository starts as before.
- The FIX token tests stay unchanged, which shows the shared rule did not move.
- Live: start a flow in a sandbox whose recorded default branch is a throwaway unprotected one. No paid turn is needed: the start is refused.
