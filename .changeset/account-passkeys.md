---
"@nathapp/koda-api": patch
"@nathapp/koda-web": patch
---

You can now sign in with a passkey (#734). One passkey prompt replaces both the password and the two-factor code, from a button on the login page or from the browser's autofill. Add and remove passkeys in Account > Passkeys; both ask for your password and, when 2FA is on, a code. An admin can remove all passkeys of a user from the Users page. Passkeys need `WEB_PUBLIC_URL` set to the address people open: `https://`, or `http://localhost` for local use. Without it the login page shows no passkey button. This release adds a database migration.
