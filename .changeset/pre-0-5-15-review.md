---
"@nathapp/koda-api": patch
"@nathapp/koda-runner": patch
"@nathapp/koda-web": patch
---

Pre-0.5.15 review fixes:
- A PROJECT thread with a GitLab subgroup repository starts again. Only that worktree is refused, as in 0.5.14.
- The runner no longer waits for its startup cleanup pass before it syncs.
- A worktree whose PR the forge cannot find (404) is no longer treated as closed and removed.
- The idle cleanup re-checks that the thread is still inactive right before removing a worktree.
- Removed worktrees are ignored by the single-worktree fallbacks.
- An unchanged spec upload writes nothing when no refusal is stored.
- The archive dialog reopened after an unpublished-work refusal always offers "Archive anyway".
- A refusal notice never shows "NaN KiB".
- Runner housekeeping: stopping aborts a cleanup pass in flight, a refused disk measurement is not resent, `git worktree prune` runs under the clone lock, and a failed refusal report logs its cause.
- API: spec retention spares the draft published just before an upload, and `diskUsage.measuredAt` must be an ISO date-time.
- Web: refusal and removed notices are status lines, the spec panel says "Updating…" while a newer draft loads, the Disk warning has text and not only colour, an agent's live session gets its own reason, and an archived thread's cap and role inputs are disabled.
