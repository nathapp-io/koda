---
"@nathapp/koda-api": minor
"@nathapp/koda-web": minor
---

**Start a mission on the web**, from a plan file of the default branch or from the spec of a koda thread. *Start mission* is on a project's *Missions* page and on a thread's page. See `docs/guides/missions.md`.

- **From a thread**, the plan needs no pull request first: koda creates the mission's branch and commits the chosen version of the spec there. The version is fixed and is part of what the approver sees. Code of the thread does not come along.
- **A start is now refused when the branch `mission/<name>` already exists**, also in the CLI. Before, the mission silently continued on that branch. A branch that appears after the start and before the first phase stops the mission with `branch_exists`.
- **Upgrade the API first:** it adds a database migration.
