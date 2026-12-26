---
"@nathapp/koda-api": minor
"@nathapp/koda-web": minor
"@nathapp/koda-cli": minor
---

A stored secret can now be copied to CI: a GitHub repository or environment secret, or a GitLab project variable. Turn on **Copy to CI as a secret** for a standard secret, then add targets from **CI targets** in its menu. Koda keeps each copy equal to the stored value, removes it when the secret is disabled or deleted, and shows failed copies on the fleet dashboard and in `koda fleet status`. `koda secret sync <name>` writes the copies again. GitHub needs two optional App permissions, Secrets and Environments (read and write), accepted by each installation's owner. GitLab needs version 17.4 or later and a CI sync token per repository, with the `api` scope and at least the Maintainer role. CI sync needs a configured secret store. This release adds a database migration.
