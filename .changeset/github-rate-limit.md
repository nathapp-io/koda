---
"@nathapp/koda-api": patch
---

**A GitHub rate limit is no longer read as a missing permission** when koda asks for a token. Flows and missions that only had to wait could stop with the advice to change the GitHub App.

The compose files now pass `WEBHOOK_ALLOWED_HOSTS` to the API. If you keep a compose file of your own, add the variable to its `api` service before you use it.
