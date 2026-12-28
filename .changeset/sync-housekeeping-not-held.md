---
"@nathapp/koda-api": patch
---

A runner sync that carries a housekeeping report is now answered at once. Before, the API could hold it as an idle poll that the runner does not interrupt, so a job that asked for a git token, a key, a variable or a masked value just after a runner restart could wait up to 25 seconds for it (#800).
