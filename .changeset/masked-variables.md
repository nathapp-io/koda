---
"@nathapp/koda-api": minor
"@nathapp/koda-runner": minor
"@nathapp/koda-web": minor
"@nathapp/koda-cli": minor
---

A `standard` secret can now be a masked variable: turn on **Let agents use it without seeing it** and list the hosts. Commands of RUN and AGENT jobs, and of the fix step of a FIX job, get a stand-in, and the real value is added only to HTTPS requests to those hosts. It needs nax 0.96.22 or newer, `koda-runner vault enable` on the runner, and a repository whose nax sandbox limits the network; otherwise the job runs without the variable and says why. Threads and external agents do not get it, and a masked secret hides a `low` one of the same name from a wider scope. An agent can still use the key at the listed hosts, so give it few rights: see the secret store guide. This release adds a database migration. Upgrade the API first, then the runners: an older runner leaves masked variables out without a notice.

- **Check before upgrading:** a runner no longer starts a job, with or without masked variables, when the repository's `execution.sandbox.filesystem.allowWrite` reaches the runner's private files, the nax home or other jobs' folders, or leaves the repository by a relative path. The job ends with `sandbox rules not applied`. Look for entries such as `/tmp` or the home folder, which are above the runner's private files. Name only the folder that is needed; see the runner page.
