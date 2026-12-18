---
"@nathapp/koda-runner": patch
---

A PROJECT thread's Publish and Discard now run as jobs on the runner. The runner had refused every PROJECT thread action other than a session (`assign rejected: invalid thread action`), so publishing after a session ended and discarding from the stale banner failed (#675).
