-- Branch fix B3/B4: two bookkeeping timestamps on a thread worktree that let the API's two bounded worktree reads rotate
-- instead of selecting the same first rows forever.
--
-- `ThreadWorktree.prRefreshedAt` is when `FleetPrStateRefresher` last attempted to read the worktree's PR. It is written
-- even when the PR state did not change (and when the read failed), and the batch query orders least-recently-attempted
-- first, so a stable prefix of open PRs can no longer fill every batch and starve the PRs behind it. It is null until the
-- first attempt and reset with `prState` when a publish line names a different PR number.
--
-- `ThreadWorktree.doneOfferedAt` is when a sync last listed a done worktree to its runner. The done list orders
-- least-recently-offered first, so the worktrees the runner could not clean up (a dirty worktree, an active thread) move
-- behind the ones it has not seen yet, and later merged worktrees still reach cleanup.
--
-- Both are nullable with no default: every row written before this migration was never refreshed and never offered.

-- AlterTable
ALTER TABLE "ThreadWorktree"
  ADD COLUMN "prRefreshedAt" TIMESTAMP(3),
  ADD COLUMN "doneOfferedAt" TIMESTAMP(3);
