-- worktree-cleanup US-002: the PR state and removal columns of a thread worktree, and a runner's reported disk usage.
--
-- `ThreadWorktree.prState` and `prHeadSha` are the PR's last read state (`open` | `draft` | `merged` | `closed`, the
-- same values a ticket link stores) and its head commit. The fleet PR-state refresher fills them through the worktree's
-- repository reader for every worktree whose `prNumber` is set, that is not removed and whose state is not already
-- `merged` or `closed`; a publish line naming a different PR number resets both so a new PR is never judged by the
-- previous PR's state. `removedAt` and `removedReason` (`pr_done` | `idle`) record a checkout the runner removed on its
-- housekeeping report. All four are nullable with no default: every row written before this migration holds a checkout
-- whose PR state was never read and was never removed.
--
-- `Runner.diskUsage` is the object the runner last reported (threadsBytes, workspaceBytes, measuredAt), null for a
-- runner that has never reported one.

-- AlterTable
ALTER TABLE "ThreadWorktree"
  ADD COLUMN "prState" TEXT,
  ADD COLUMN "prHeadSha" TEXT,
  ADD COLUMN "removedAt" TIMESTAMP(3),
  ADD COLUMN "removedReason" TEXT;

-- AlterTable
ALTER TABLE "Runner"
  ADD COLUMN "diskUsage" JSONB;
