---
"@nathapp/koda-api": patch
"@nathapp/koda-runner": patch
"@nathapp/koda-web": patch
---

#702 follow-ups:
- Runner: a worktree directory its clone no longer registers is kept and not reported removed. The next session moves it aside (`<dir>.orphaned-<ms>`) instead of deleting it.
- API: partial index `ThreadWorktree_live_prState_idx` for the done-worktree query.
- Web: on a narrow screen the hidden side spec panel is no longer mounted, and the spec sheet keeps its worktree and tab between opens.
- Design note: gitignored files never keep a worktree from automatic removal.
