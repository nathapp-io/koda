---
"@nathapp/koda-api": patch
"@nathapp/koda-web": patch
---

The home page and the Jobs page "Needs attention" filter now show only unresolved job failures (#736). A failed job leaves the list once a newer attempt of the same kind exists, its pull request is merged or closed, or someone dismisses it. Dismiss is on the home page and the job page, applies to everyone in the project, and can be undone on the job page. It uses the new permission `fleet.job.dismiss`, which the Developer role already includes.
