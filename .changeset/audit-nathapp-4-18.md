---
"@nathapp/koda-api": patch
"@nathapp/koda-web": patch
---

Upgrade Nathapp NestJS core to 4.18.0 and Notify, Notify Prisma and Tenant to 2.1.1. Access and refresh tokens are signed with `signAsync()` (the deprecated sync `sign()` warns once and is removed in 5.0), and `JWT_EXPIRES_IN` / `JWT_REFRESH_EXPIRES_IN` now reject unitless and millisecond durations at startup because `signAsync()` cannot sign them. The web app moves to Zod 4.6.7 with a local vee-validate `toTypedSchema` adapter (dropping `@vee-validate/zod`, whose peer range and internals are Zod 3 only); root overrides also clear the remaining `bun audit` findings (glob 7.2.3 and Zod 3.25.76).
