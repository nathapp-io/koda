---
"@nathapp/koda-api": patch
---

A runner with every thread slot busy no longer walks the queued-thread list on each sync: the API looks for a queued turn to release a session for only when the runner reports an idle session, reads at most one page doing so, and no longer sends the release hint (and short poll) to runners that do not report an idle count.
