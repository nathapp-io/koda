---
"@nathapp/koda-api": minor
"@nathapp/koda-web": minor
"@nathapp/koda-cli": minor
---

The ticket board now says what happens to each ticket and what waits for you.

- Four lanes that fit the page replace the six scrolling columns: To do, In progress, Check fix and Done. Done opens on request and shows the last seven days first.
- A card says what the work on its ticket does: which step runs, how many questions wait for an answer, what it waits for, or that the last run failed. It links to the flow or the job.
- "Needs you" shows only the fixes to check, the open questions and the failed work.
- Approve or send back a fix on the card itself. Both still ask for a comment.
- New move "Stop work" (`koda ticket stop`, `POST /projects/:slug/tickets/:ref/stop`, permission `ticket.transition.stop`) puts a ticket in progress back to confirmed. It is refused while a job or a flow works on the ticket.
- `GET /projects/:slug/tickets?include=work` adds `work` and `allowedActions` to each ticket.
- Clearer words: Created is now New, Verified is Confirmed, Verify fix is Check fix. The status values in the API and the CLI do not change.
- Running a failed job again takes its stopped tickets back to work.
