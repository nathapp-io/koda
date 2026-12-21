---
"@nathapp/koda-api": patch
"@nathapp/koda-web": patch
---

Flow stop and gate fixes: stopping a flow now cancels its live step jobs (server-side while queued, a runner cancel once started), the built-in explore review gate checks only the runners that can take the job so a flow review no longer queues forever, the thread shows a flow start that is waiting for approval instead of "nothing needed from you", and Publish defaults to opening a PR only when the worktree already has one.
