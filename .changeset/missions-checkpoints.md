---
"@nathapp/koda-api": minor
"@nathapp/koda-runner": minor
"@nathapp/koda-cli": minor
---

**Mission checkpoints**: after five green phases, after a fix, and when the plan is complete, koda opens the mission's pull request, has a second model review it and reads its CI. Blockers, majors and red CI go to the next phase as its first task. A mission now completes only after a clean checkpoint, stops after three checkpoints in a row with findings (`review_rounds`), and pauses when a checkpoint cannot finish (`checkpoint_failed`). `koda fleet mission show` lists the checkpoints and their findings. A person still merges the pull request. See `docs/guides/missions.md`.

- **Starting a mission now needs a review model:** `koda fleet mission start --review-model <provider/model>`, a different model from `--model`. In the API, `reviewModel` is required. A v0.6.0 CLI can no longer start a mission.
- **Upgrade the API first** (it adds a database migration), then the runners and the CLI. A v0.6.0 runner gets phases but no reviews. A mission created before the upgrade goes on without checkpoints.
- **Costs:** reviews count against the mission's cap. A finished plan whose review can no longer be paid for stops with `budget`.
