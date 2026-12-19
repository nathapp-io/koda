---
"@nathapp/koda-api": patch
"@nathapp/koda-web": patch
"@nathapp/koda-runner": patch
---

Thread agents get a `delete_doc` tool for the same allowlisted Markdown paths `write_doc` writes (rename = write the new path, then delete the old one), and Publish commits a deleted allowlisted doc as a removal (#693). `write_doc`, `koda_open_worktree` and the PROJECT session instructions now name `.nax/features/<feature>/spec.md` as the only spec file koda reads (#692). The spec panel and its approval bar leave out worktrees the cleanup pass removed, so a flow bundle never names one (#695).
