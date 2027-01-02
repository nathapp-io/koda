---
"@nathapp/koda-api": minor
"@nathapp/koda-web": minor
"@nathapp/koda-cli": minor
"@nathapp/koda-runner": minor
---

**The operator stops processes that a finished job left running**, such as a server that an agent started in the background. The runner marks what a job starts, koda reports what is left after the job ended, and asks the runner to stop it after 10 minutes. See `docs/guides/operator.md`.

- **On after the upgrade.** Switch it off under *Actions* on the *Operator* page. `FLEET_LEFTOVER_STOP_SEC` sets the time, 600 seconds by default.
- **A service that a job starts on purpose is stopped too**, for example a database or a build daemon. Start it outside koda when it should outlive the job.
- **Two runners on one host must not share a `workspaceRoot`.** A runner cannot tell whether a job of the other still runs, and could stop its processes.
- **A new check**, *Leftover processes*, which `koda fleet status` shows too. The daily digest counts the jobs that were cleaned up, and the global admins are told when processes could not be stopped.
- **Not covered:** containers, chat threads, and on macOS the programs of the system itself.
- **Upgrade the API first**, then the runners. The API adds one database migration. A `capabilities` block in `runner.json` needs `"leftovers": true`.
