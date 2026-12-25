---
"@nathapp/koda-api": minor
"@nathapp/koda-web": minor
---

A flow that stopped because a step failed now has **Retry step**, in the thread and on the flow page. It runs that step again in the same flow, on the same branch and pull request, and the flow goes on from there. It spends only what is left of the flow's cap. It is refused when the spec changed after the approval, the pull request was closed or has commits nobody reviewed, or another flow took over. A flow with several features cannot retry a step yet. Whoever may requeue a job (`fleet.job.requeue`) may retry, and a policy that asks before a requeue asks here too.

A flow that stops a second time now says so again: a note in the thread, a notification and a ticket comment, which names the time.
