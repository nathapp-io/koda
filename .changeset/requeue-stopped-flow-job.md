---
"@nathapp/koda-api": patch
---

A job requeued after its flow stopped now leaves that flow and runs on its own, so the cleanup of jobs a stopped flow left behind (#730) does not cancel it. It shows in the Jobs list, no longer in that flow's job list. Passkey routes answer a malformed id like an unknown one instead of with a 500.
