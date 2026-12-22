---
"@nathapp/koda-web": patch
---

The web Docker image builds again: the versioned `glob` overrides are now one plain override, because `turbo prune` dropped `glob` from the web lockfile and the image's frozen install failed.
