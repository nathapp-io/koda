---
"@nathapp/koda-runner": patch
---

Pre-0.5.14 review fixes: a cancel or halt skips queued live publishes while a close still finishes the running one (R-M1), the spec upload close pass no longer spends the session close budget (R-M2), a missing spec logs at debug and an oversized or unstorable one warns once (R-L1), the committed spec hash matches the uploaded text including a BOM and `git show` is size capped (R-L2), a PROJECT PUBLISH or DISCARD naming a repository outside its worktrees is refused (R-L3), and project code reads open files non-blocking, no-follow, regular-only and byte-capped (R-L6).
