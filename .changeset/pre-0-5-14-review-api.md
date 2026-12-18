---
"@nathapp/koda-api": patch
---

Pre-0.5.14 review fixes: the spec-version upload route admits the final draft while a THREAD_CLOSE is pending and unapplied (R-M3), the flow bundle approval card and details carry the reviewer and supervisor roles (A-M1), and a negative `JWT_EXPIRES_IN` or `JWT_REFRESH_EXPIRES_IN` is refused at startup (W-L4).
