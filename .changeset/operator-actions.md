---
"@nathapp/koda-api": minor
"@nathapp/koda-web": minor
"@nathapp/koda-cli": minor
"@nathapp/koda-runner": minor
---

**The operator acts on problems by itself.** It stops a run that gave no sign of life for 30 minutes, and restarts a runner that is connected but ignores a cancel. See `docs/guides/operator.md`.

- **Both are on after the upgrade.** Switch them off under *Actions* on the *Operator* page. The page also has a log of what was done, and the daily digest counts it.
- **Runs of a flow or a mission are never stopped**, and the operator never starts a stopped run again. The person who started it is told.
- **Silent jobs no longer reports healthy jobs.** Agent, plan, review and fix jobs send no signs of life; the new check *Long jobs* reports them after an hour.
- **Upgrade the API first**, then the runners. The API adds two database migrations. On Linux, uninstall and install the runner service once to let koda restart it; see `docs/deployment/runner.md`. A `capabilities` block in `runner.json` needs `"restart": true`.
