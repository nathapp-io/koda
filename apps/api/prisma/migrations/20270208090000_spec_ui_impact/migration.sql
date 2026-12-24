-- mock-flow-checks: what a spec draft's `UI impact:` line declares (`none` | `changes`), on the draft and mirrored on
-- its worktree. Drafts stored before this stay null.
-- AlterTable
ALTER TABLE "ThreadWorktree" ADD COLUMN     "latestSpecUiImpact" TEXT;

-- AlterTable
ALTER TABLE "ThreadSpecVersion" ADD COLUMN     "uiImpact" TEXT;
