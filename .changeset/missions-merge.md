---
"@nathapp/koda-api": minor
"@nathapp/koda-web": minor
"@nathapp/koda-cli": minor
---

**koda can merge a mission's pull request**, for a repository where a person switches that on. After a clean checkpoint with green CI, koda merges exactly the commit that was reviewed, and only while the default branch is protected and no protected path has changed. When it may not merge, the checkpoint stays clean and says why, and the mission goes on. See `docs/guides/missions.md`.

- **Off by default.** The switch *Merge mission pull requests* is on the repositories pages and needs the new global permission `fleet.repo.mission.merge` (critical, so an agent's request always waits for a person). Switching it on affects only missions started later; switching it off stops merging at once.
- **A merge starts whatever the repository runs on its default branch, deploys included.**
- The approval of a mission shows whether koda may merge, and `koda fleet mission show` prints `merged as <commit>` or `not merged: <reason>` under each checkpoint.
- **Upgrade the API first:** it adds two database migrations.
