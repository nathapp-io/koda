---
"@nathapp/koda-api": patch
"@nathapp/koda-web": patch
---

Admins can now choose whether signing in with a passkey requires a PIN or biometrics, in Admin > Security. It is required by default. When it is turned off, some browsers skip that step, so one tap signs in even on accounts with two-factor authentication. Adding a passkey always asks. This adds a database migration.
