---
"@nathapp/koda-api": patch
---

A malformed entry in a runner's native model catalog or Cursor effort map is now dropped on its own, with a warning naming it, instead of discarding the whole catalog or every agent's efforts (which also skipped the 409 for a keyed model sent without an effort).
