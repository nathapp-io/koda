# Tickets of a fleet flow: design

Status: APPROVED by the owner 2027-01-02. Issue #849. The board and ticket page redesign is separate work.

## 1. Intent

The owner asks the thread agent to pick tickets and bundle them into one piece of work. The tickets must then follow
that work by themselves: in progress when it runs, a comment when it stops, the PR when there is one, and "Verify fix"
when the PR merges. Today the flow forgets which tickets it delivers, and leaves tickets of its own behind.

## 2. What happens today (checked in the code)

- `koda_dispatch_job` takes `ticketRefs`. `koda_start_flow`, which the agent is told to use for a drafted spec, does not.
  The agent can only write the refs into the spec text.
- A thread holds one ticket (`ChatThread.ticketId`). Thread Plan and Run pass it on; a flow does not.
- A PR link made by hand or by the agent (`koda ticket link`, `koda_link_tickets`) stores the URL only, without
  `prNumber` and `prState`. Nothing follows such a link, so a merge never moves its ticket.
- When several tickets link one PR, the merge webhook handles only the oldest link. Fleet links are caught later by the
  refresher.
- The merge step writes the status without a ticket event, so an open board does not update.
- Each stopped flow without a stop ticket creates a new "Fleet flow" ticket, and nothing resolves it.

## 3. Goals, non-goals, anti-goals

Goals
- The agent, the Start flow dialog and the API can all name the tickets of a flow.
- The owner sees the tickets on the approval card before approving.
- One merge moves every ticket of the flow.
- A PR linked by hand or by the agent is followed like a fleet PR.

Non-goals
- Closing a ticket on merge. A person confirms the fix, as today.
- New ticket statuses or transitions.
- Waiting for several PRs of one ticket. The first merge moves it, as today.

Anti-goals
- A ticket moves because a spec only mentions it.
- A ticket that someone closed while the flow runs stops the flow.

## 4. Approaches

| Approach | Trade-off | Verdict |
|---|---|---|
| **A. Tickets are named at the start, by the agent or a person** | needs a table and input on each start path | **Chosen by the owner** |
| B. koda reads refs from the spec | no input; a mention can move the wrong ticket | Rejected; used for a notice only |
| C. koda reads refs from the PR at merge | small; nothing shows while the work runs | Rejected |

## 5. Design

### 5.1 Naming the tickets

- `koda_start_flow`: each `repos[]` entry takes `tickets` (0 to 20 refs). A top-level `tickets` is accepted when the
  call covers exactly one repository. The description tells the agent to pass the tickets the user picked.
- The thread flow, flow bundle and nax flow bodies take `tickets` per feature or repository pin. The Start flow dialog
  uses the existing ticket picker.
- Without `tickets`, the thread's own ticket is used when it is open. An empty list means none.
- Refs are checked as in a dispatch: same project, not closed, rejected or deleted.
- The card lists the tickets, or "no tickets". When the published spec names refs that are not in the list, the card
  says so. It is a notice, never a gate.
- The approved list is frozen in the proposal, like the spec commit and the cap.

### 5.2 During the flow

- A new table joins a flow feature to its tickets.
- The PLAN and RUN jobs are linked to them. The RUN starts tickets that are `CREATED` or `VERIFIED`, as the flow's
  creator.
- A ticket that is closed, rejected or deleted by then is skipped.
- Stops and questions are commented on the feature's tickets. The separate job-failure comment is not written for flow
  jobs, because the stop comment already names the job.
- A draft PR ruling uses the linked ticket. That code exists, so no "Finish draft PR" ticket is created.

### 5.3 A flow without tickets

- The first stop creates one "Fleet flow: <feature>" ticket, as today.
- A later flow for the same repository and feature takes that ticket as its own while it is open.
- When the flow already has a RUN, the ticket is linked to that job and its PR. The merge then moves it to
  "Verify fix", so nothing is left in `CREATED`.

### 5.4 PR links and merge

- A `pr` link added by hand or by the agent, to a repository connected to the project, stores its PR number and is
  refreshed like a fleet link. A PR that is already merged moves an `IN_PROGRESS` ticket at the next refresh. Links to
  other repositories stay plain links.
- The merge webhook handles every link of the PR.
- A PR state change and the merge transition each record a ticket event, so open boards update.

## 6. Checks

- Two tickets, one flow started by `koda_start_flow`: both on the card, both started by the RUN, both linked to the PR,
  both in `VERIFY_FIX` after one merge, with one comment each.
- The same with a run that ends as a draft: no extra ticket.
- Three stopped flows without tickets for one feature: one ticket, in `VERIFY_FIX` after the merge.
- A ticket closed during the flow: the flow goes on and the ticket stays closed.
- A spec that mentions an unlisted ticket: notice on the card, ticket untouched.
- An agent-linked PR merges: the ticket moves. A PR of an unconnected repository: nothing happens.
- A board that is open during the merge updates without a reload.
- A flow start without `tickets` from an older client still works.

## 7. Settled while building

- A ticket event for a PR change is a `TICKET_UPDATED` event: boards refresh, and watchers are not notified.
- A RUN of a flow does not refuse a ticket that has an open PR, as a classic dispatch does. The flow was approved with
  that ticket, and a link added later must not stop paid work.
- A URL counts as a PR of a connected repository only when its host matches too.
- Links stored before this change have no PR number and stay plain. Removing and adding such a link makes it followed.
- The approval bar of a thread has the ticket picker too, because it also starts flows.
- A flow's own PLAN no longer makes the ticket page offer "Implement".
- Ticket titles on the approval card are reduced to one line, so a title cannot imitate other lines of the card.

## 8. Left to the builder

Table and field names, the wording of the card and its translations, how the refresher selects the new links, and the
order of the commits.
