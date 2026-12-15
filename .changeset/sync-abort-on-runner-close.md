---
"@nathapp/koda-api": patch
---

End a runner's long poll as soon as the runner closes the request, so a stale handler no longer hands a re-probe request (or post-wait command delivery) to a response nobody reads.
