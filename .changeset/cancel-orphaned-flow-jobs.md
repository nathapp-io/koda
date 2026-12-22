---
"@nathapp/koda-api": patch
---

The flow tick now cancels live step jobs whose flow has stopped (#730). Such a job could keep running to its cost cap when the API died, or a database write failed, right after the flow dispatched it.
