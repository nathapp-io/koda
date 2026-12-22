---
"@nathapp/koda-api": patch
---

`GET /api/health` now checks that the API can reach its database and answers 503 when it cannot (#735). The compose healthchecks, `deploy.sh` and other probes of this path need no change, and now fail when the database is unreachable or does not answer within 2 seconds. The new `GET /api/health/live` answers whether the process is up and never uses the database: point a probe that restarts the API at it.

The API's in-process keyed lock is now the one from `@nathapp/nestjs-common`.
