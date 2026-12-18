---
"@nathapp/koda-api": patch
"@nathapp/koda-web": patch
---

The Approvals inbox now shows a flow-bundle summary above the frozen input (one row per repository with its branch, short spec sha and cap, the total cap, and a link to the thread) for both the REST bundle request and the `koda_start_flow` request (#684). `koda_start_flow` called in the same turn the specs were drafted now answers `unpublished`, naming every worktree, instead of `no_worktree`, and its description tells the assistant to call it in a later turn after the owner has published (#685).
