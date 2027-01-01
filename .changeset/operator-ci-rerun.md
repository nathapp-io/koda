---
"@nathapp/koda-api": minor
"@nathapp/koda-web": minor
"@nathapp/koda-cli": minor
---

**The operator can rerun CI that ran out of time.** When a GitHub Actions run of a pull request failed only because a job hit its time limit, koda reruns the failed jobs once and follows the result. See `docs/guides/operator.md`.

- **Off for every repository after the upgrade.** Give the GitHub App the permission *Actions: Read and write*, then switch on *Rerun CI after a timeout* for the repository. It takes the new global permission `fleet.repo.ci.rerun`. Reruns use CI minutes.
- **CI that really failed is never rerun**, nor a run that a person cancelled. The new check *CI time limits* reports a timed-out run and says why it was not rerun.
- **Global admins are told** when CI failed again or GitHub did not take the rerun. The action log and the daily digest show the rest, and `koda fleet status` lists the open ones.
- **GitHub Actions only**, and only pull requests from a branch of the repository itself. `FLEET_CI_POLL_SEC` sets how often koda asks GitHub, every 300 seconds by default.
- The API adds one database migration. The runners need no upgrade for this.
