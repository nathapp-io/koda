---
'@nathapp/koda-api': patch
'@nathapp/koda-web': patch
---

Spec panel follow-ups (#679, #680, #681, #682). `koda_start_flow` keeps a refused approval's reason and repository in the stored result and the thread note, names every unpublished repository at once, and its inbox card shows the same flow bundle summary as the REST bundle. The spec panel's Ask covers `AC-<n>` bullet criteria, its Flow tab lists only the selected repository's flows, and the approval bar drops a stale error once the thread's worktrees change.
