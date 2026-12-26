---
"@nathapp/koda-runner": patch
---

Sandboxed commands cannot read the runner's private files, and nax starts without the Bun settings of the clone. Upgrade while no job runs; the runner page lists the steps.

- A job does not start when its repository holds a `.nax/profiles` entry named `koda-job-*` or links `.nax` or
  `.nax/profiles` (`reserved nax profile name in the repository`), or when nax does not resolve the job's sandbox
  rules (`sandbox rules not applied`).
- Sandboxed commands cannot read the nax home's `profiles` folder.
- An agent's own `gh`, `glab` and `git push` in a sandboxed command have no job login. nax's pushes and pull requests keep it.
- nax no longer reads the repository's `.env` and `bunfig.toml`. Use a job variable or a wrapper's credentials file; a wrapper must start nax with `bun --config=/dev/null --no-env-file`.
- If you ran `koda-runner vault enable`, run it again.
- Thread records move to `thread-records` in the runner home at the first start. After a rollback, threads start without their earlier session history and web-reading mark, and archiving leaves their git worktrees registered. The next upgrade keeps the newer record of each thread.
