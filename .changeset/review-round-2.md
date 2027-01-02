---
"@nathapp/koda-api": patch
"@nathapp/koda-web": patch
"@nathapp/koda-runner": patch
---

**Fixes from a second review of v0.8.0.**

- **After a pause:** when the computer that runs koda slept, koda first gives runners and heartbeats time to report. Before, it could mark jobs as lost and send false warnings right after it woke up.
- **Notifications:** a fleet health message or an approval request that waited is no longer sent to someone who lost the right to see it meanwhile.
- **Daily digest:** digests that could not go out are replaced by one that covers their time, for the last 7 days at most, and a long title no longer fills the message.
- **CI rerun:** koda waits when GitHub limits its requests while it reads pull requests, and gives up on a rerun whose repository it could not read for a day.
- **Custom roles:** a permission that this version does not know is left out of a custom role, and the rest of the role stays. Before, the whole role gave nothing. An unknown permission in the exclusions still blocks the role, and nobody can give a role to someone without holding the permissions it still grants.
- **Runner:** on macOS, leftover processes of a job with non-ASCII text in its environment are read correctly, and a change of the system clock no longer affects how long the runner waits for them to stop.
- **Operator page:** a page that became empty goes back to the last page with rows, a quick second click no longer skips a page, and a failed filter change no longer shows the old list.
- **Dispatch form:** the link to write a spec in a chat thread is not shown when chat threads are switched off.
- **Heartbeats:** a name with characters that the database cannot store is refused with a clear message, and the lateness is shown in the same words as elsewhere.
