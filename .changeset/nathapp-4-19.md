---
"@nathapp/koda-api": patch
"@nathapp/koda-web": patch
---

Upgrade Nathapp NestJS core to 4.19.0 and Notify, Notify Prisma and Tenant to 2.2.0. Repository lookups in Notify Prisma now filter by tenant, and `findOne` / `count` on a core repository throw on a field they cannot filter by instead of ignoring it. No API or database schema changes.
