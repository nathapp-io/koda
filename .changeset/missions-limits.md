---
"@nathapp/koda-api": minor
"@nathapp/koda-web": minor
---

**The limits of a running mission can change, and a mission pauses at them.** A mission that reaches its budget or its last allowed phase now pauses instead of stopping for good. On the mission's page, *Change limits* changes the budget, the number of phases and the two models. See `docs/guides/missions.md`.

- **A lower limit applies at once.** A higher one, or another model, waits for an approval that shows the old and the new values. It takes the new project permission `fleet.mission.extend` (critical, so an agent's request always waits for a person), which the developer role gets.
- **Raising a limit does not resume the mission.** *Resume* stays blocked until the limit is raised; then a person resumes it.
- A new model or budget holds from the next phase or review. The page keeps the history of changes.
- A mission that stopped at a limit before the upgrade stays stopped.
- **Upgrade the API first:** it adds two database migrations.
