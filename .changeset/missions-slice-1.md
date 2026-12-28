---
"@nathapp/koda-api": minor
"@nathapp/koda-runner": minor
"@nathapp/koda-web": minor
"@nathapp/koda-cli": minor
---

**Missions**: hand koda a repository, a plan file on its default branch and a budget, and after one approval it builds the plan phase after phase on the branch `mission/<name>`, pushing after each phase whose agent completes. A phase that changed a protected path pushes nothing; when the gates could not run, the commits are pushed unchecked and the mission stops. Start and follow one with `koda fleet mission start | list | show | pause | resume | stop | answer`. A person opens and merges the pull request: this version has no review, merge, web page or notification. It works with GitHub repositories and native agents, needs nax 0.96.26 or newer on the runner, and adds database migrations. Upgrade the API first, then the runners. See `docs/guides/missions.md`.

- **Know before using:** the gates of a phase run on the runner's host as its user, outside the sandbox, unattended. The cost cap is checked between phases, so one phase can overshoot it.
