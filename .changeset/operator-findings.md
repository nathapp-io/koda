---
"@nathapp/koda-api": minor
"@nathapp/koda-web": minor
---

**koda remembers what is wrong in the fleet.** Once a minute the operator runs twelve checks and stores what they find. The new page *Operator*, for global admins, lists open and closed findings and has a switch for each check. See `docs/guides/operator.md`.

- **A finding opens and closes by itself**, and closed ones are kept for 30 days, so you can see that a runner was down last night.
- **A check only reports.** What the operator does about a problem has switches of its own, under *Actions*. The fleet overview and today's notifications work as before.
- **Upgrade the API first:** it adds a database migration.
