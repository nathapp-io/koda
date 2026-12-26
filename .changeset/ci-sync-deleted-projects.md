---
"@nathapp/koda-api": patch
"@nathapp/koda-web": patch
"@nathapp/koda-cli": patch
---

Koda no longer writes CI copies into the repositories of a deleted project. A target there fails with that reason the next time it would have been written, and no new target can be added. Disabling or deleting a secret, or removing the target, still removes the copy.
