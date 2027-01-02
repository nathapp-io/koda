# Ticket board and ticket status: design

Status: the board, the wording and the new move were APPROVED by the owner 2027-01-02 on a clickable mock. Follows
#850 (tickets of a flow) and #852 (open tickets first).

## 1. Intent

The board must show what each ticket needs, and what needs a person. Today six columns show statuses only, a ticket
whose run failed days ago looks active, and there is no way back from "In progress".

## 2. Decisions of the owner

1. Four lanes: To do (`CREATED`, `VERIFIED`), In progress, Check fix (`VERIFY_FIX`), Done (`CLOSED`, `REJECTED`). A
   verified ticket has a "Confirmed" mark.
2. Wording: "Check fix" for Verify fix, "Confirm report" for Verify. Stored statuses, API names and CLI names stay.
3. A fix can be approved or sent back on its card. A comment is still required.
4. "Stop work" moves a ticket from `IN_PROGRESS` back to `VERIFIED`.
5. Done shows the last 7 days and is collapsed at first. Older tickets stay one click away.

## 3. Non-goals and anti-goals

Non-goals: new statuses, drag and drop, a board per person, changes for agents and the CLI beyond the new move.

Anti-goals
- A card says that work runs when nothing does.
- "Stop work" leaves a job running that changes the ticket again later.
- The board gets one request per card.

## 4. Approaches for the state on a card

| Approach | Trade-off | Verdict |
|---|---|---|
| **The ticket list answers a `work` summary with `include=work`** | one extra query per page; the server decides what it means | **Chosen** |
| The page reads jobs and flows itself | no API change; a request per ticket, and the rules live in the web app | Rejected |
| Store the summary on the ticket | fastest read; a second truth that can go stale | Rejected |

## 5. Design

### 5.1 `work`

`work` is null or `{ kind, step, count, at, jobId, flowId }`. The first rule that matches wins:

1. `questions`: the flow feature that delivers the ticket waits for answers. `count` is the number of its questions.
2. `running`: a linked job is active, or a flow that delivers the ticket is approved or runs this feature. A `REVIEW`
   or `FIX` of a PR of the ticket counts as a linked job.
3. `waiting`: such a flow waits for an approval or a merge, or this feature waits for its turn in the flow.
4. `failed`: the newest linked job failed, crashed or escalated, or the newest flow stopped, and no PR of the ticket
   merged after that, nobody stopped the work after that, and nobody dismissed the failure.
5. `merge`: the ticket is in progress, the newest flow, `RUN` or `FIX` ended well, a PR of the ticket is open and none is
   a draft, and nobody stopped the work or sent the fix back after that. The card links to the PR.

It is read only for open tickets, and only for a caller who may read the jobs of a ticket and the flows. Any other
caller gets null, and the card stays small.

### 5.2 Needs you

A filter with a count: every ticket in Check fix, and every open ticket with `questions`, `merge` or `failed`.

### 5.3 Moves

- New edge `IN_PROGRESS` to `VERIFIED` with the key `ticket.transition.stop`, route `POST /tickets/:ref/stop`, action
  `stop` in `allowedActions`, and `koda ticket stop`. The comment is optional.
- It is refused with 409 while a job of the ticket is active or a flow delivers it. The message names what to stop first.
- A dispatch locks its tickets, so a stop and a dispatch never pass each other. A requeued `RUN` starts its tickets again.
- Roles that hold `ticket.transition.*` have the key. The roles that may start a ticket get it too.
- `close` is offered for a `CREATED` ticket as well, so a duplicate does not have to be "rejected".
- The list answers `allowedActions` with `include=work`, so a card offers only what its viewer may do.

### 5.4 Ticket page

The status box shows the four lanes as a path, one main action, and the others beside it, as in the mock.

## 6. Checks

- Each rule of 5.1, and their order, against the database; a page of 100 tickets uses a fixed number of queries.
- A viewer without the keys sees no `work` and no buttons.
- Approve on the card needs a comment, moves the ticket, and can end in an approval request.
- Stop is refused while a job runs, and works after it ended.
- Board on a phone, in Chinese, in both themes, with the keyboard.
- An older CLI and the default list answer are unchanged.
