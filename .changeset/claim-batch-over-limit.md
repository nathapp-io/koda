---
"@nathapp/koda-api": patch
---

Outbox and email schedule claims now stay within their batch limit. With planner statistics from a nearly empty table, Postgres could re-run the claim's `LIMIT` subquery for every row and claim every due row at once.
