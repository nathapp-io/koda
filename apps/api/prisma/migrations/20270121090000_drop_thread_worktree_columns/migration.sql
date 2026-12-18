-- thread-grow-in-place US-016: the terminal step of the worktree move.
--
-- A checkout's write state, its PR and its review live on the thread's `ThreadWorktree` rows since US-002/US-003 and
-- have been read from there since US-004/US-005. US-016 stops the mirrored writes, so the eleven per-worktree columns
-- the thread row still carried hold nothing anyone reads: they are dropped here. The REPO backfill of
-- `20270120090000_thread_worktrees` already copied every value to the thread's worktree row.
--
-- `ChatThread.repoId`, `baseRef`, `feature`, `specPath`, `session`, `mode` and `todos` stay: the first four are the
-- thread's REPO creation inputs, and the rest is the thread's own.

ALTER TABLE "ChatThread" DROP COLUMN "writtenPaths";
ALTER TABLE "ChatThread" DROP COLUMN "publishedSha";
ALTER TABLE "ChatThread" DROP COLUMN "specPublished";
ALTER TABLE "ChatThread" DROP COLUMN "lastWrite";
ALTER TABLE "ChatThread" DROP COLUMN "prUrl";
ALTER TABLE "ChatThread" DROP COLUMN "prNumber";
ALTER TABLE "ChatThread" DROP COLUMN "prError";
ALTER TABLE "ChatThread" DROP COLUMN "prRequestedById";
ALTER TABLE "ChatThread" DROP COLUMN "prRequestedByType";
ALTER TABLE "ChatThread" DROP COLUMN "prReviewJobId";
ALTER TABLE "ChatThread" DROP COLUMN "prReviewError";
