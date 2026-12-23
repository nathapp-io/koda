---
"@nathapp/koda-api": patch
"@nathapp/koda-web": patch
---

Admins can now choose whether signing in with a passkey requires a PIN or biometrics, in Admin > Security. It is required by default. When it is turned off, some browsers skip that step, so one tap signs in even on accounts with two-factor authentication. Turning it off asks the admin to confirm their identity with a passkey, a two-factor code or their password. Adding a passkey always asks for the PIN. This adds a database migration.
