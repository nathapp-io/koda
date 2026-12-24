---
"@nathapp/koda-runner": patch
---

Ending a thread session while a publish is running no longer commits the work without its approved mocks: the publish gets up to a minute to finish reading them. A cancel still stops the reads at once.
