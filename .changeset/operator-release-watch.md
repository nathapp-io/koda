---
"@nathapp/koda-api": minor
"@nathapp/koda-web": minor
"@nathapp/koda-cli": minor
---

**The operator reports work that waits for a release or a deployment.** For the repositories you choose, koda finds commits that waited too long for a stable release, and environments that run an older version than the latest one. It never releases or deploys. See `docs/guides/operator.md`.

- **Off for every repository after the upgrade.** Switch on *Report unreleased work* for a repository and set the days to wait, 7 at first. It takes the new global permission `fleet.repo.release.watch`. The GitHub App needs no new permission.
- **Environments** are a new section of the *Operator* page: give the address that answers the running version as JSON. The new global permissions are `fleet.environment.read`, `.create`, `.update` and `.delete`. A private address, or one with `http`, needs an entry in `WEBHOOK_ALLOWED_HOSTS`.
- **Two new checks**, *Unreleased work* and *Undeployed releases*. The daily digest lists them under *Waiting on you*, and `koda fleet status` shows them.
- **`/api/health` and `/api/health/live` now answer koda's `version`**, also to people who are not signed in.
- **GitHub only**, and only stable version tags such as `v1.2.3`. `FLEET_RELEASE_POLL_SEC` sets how often koda looks, every 900 seconds by default.
- The API adds one database migration. The runners need no upgrade for this.
