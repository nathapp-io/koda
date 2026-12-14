---
description: "Running API integration and e2e specs through nax with host PostgreSQL"
paths:
  - "apps/api/*"
priority: 95
---

# API database tests

Use the named `RunCommand` command `testScoped` in the `apps/api` workspace with the target spec paths.
Check that the intended tests ran and passed. Skips and zero matches do not verify database behaviour.
Bash and raw `RunCommand` argv run inside the sandbox.

The host supplies PostgreSQL 16. Never start a database or background server (including PGlite)
in an agent session. Keep `NAX_SANDBOXED` intact and database locking enabled. Do not override
the database URL to work around a failure.

If the named command cannot reach PostgreSQL, report an infrastructure failure with the spec paths
and redacted error. The host operator can restore Compose with `bun run test:db:up` in `apps/api`
or correct the host's `KODA_TEST_DATABASE_URL`.
