-- thread-grow-in-place US-002: the per-thread worktrees table, the REPO backfill and FleetThreadTurn.repoId.
--
-- A worktree is one checkout of `feat/<feature>` of one repository of the thread's project. A REPO thread keeps
-- exactly one (its creation repository, opened on the first turn as today); a PROJECT thread starts with none and
-- grows one per repository its agent opens. Everything the thread row carries for its single checkout (the eleven
-- per-worktree columns) is copied here by the backfill and mirrored here by US-003, and the thread columns stay
-- readable until the terminal migration 20270121090000_drop_thread_worktree_columns drops them.
--
-- The backfill gives every REPO thread that has a repository, a feature, a base ref and a spec path one row whose id
-- is `tw` followed by the thread id. A REPO thread missing any of those four has nothing a checkout could be opened
-- from, so it gets no row; a PROJECT or WORKSPACE thread never had one. `stale` is true exactly when the stored
-- session said `stale: true` (a row with no session, or a session without the flag, is not stale).
--
-- The unique index on (threadId, repoId) is one worktree per repository per thread; the index on (repoId, feature)
-- serves the active-holder lookup the feature-uniqueness rule makes under the FleetRepo row lock.

-- AlterTable
ALTER TABLE "FleetThreadTurn" ADD COLUMN "repoId" TEXT;

-- CreateTable
CREATE TABLE "ThreadWorktree" (
    "id" TEXT NOT NULL,
    "threadId" TEXT NOT NULL,
    "repoId" TEXT NOT NULL,
    "feature" TEXT NOT NULL,
    "baseRef" TEXT NOT NULL,
    "specPath" TEXT NOT NULL,
    "writtenPaths" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "publishedSha" TEXT,
    "specPublished" BOOLEAN NOT NULL DEFAULT false,
    "lastWrite" JSONB,
    "stale" BOOLEAN NOT NULL DEFAULT false,
    "prUrl" TEXT,
    "prNumber" INTEGER,
    "prError" TEXT,
    "prRequestedById" TEXT,
    "prRequestedByType" TEXT,
    "prReviewJobId" TEXT,
    "prReviewError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ThreadWorktree_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ThreadWorktree_threadId_repoId_key" ON "ThreadWorktree"("threadId", "repoId");

-- CreateIndex
CREATE INDEX "ThreadWorktree_repoId_feature_idx" ON "ThreadWorktree"("repoId", "feature");

-- AddForeignKey
ALTER TABLE "ThreadWorktree" ADD CONSTRAINT "ThreadWorktree_threadId_fkey" FOREIGN KEY ("threadId") REFERENCES "ChatThread"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ThreadWorktree" ADD CONSTRAINT "ThreadWorktree_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "FleetRepo"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill: one worktree per existing REPO thread that has everything a checkout needs.
INSERT INTO "ThreadWorktree" ("id", "threadId", "repoId", "feature", "baseRef", "specPath", "writtenPaths", "publishedSha", "specPublished", "lastWrite", "stale", "prUrl", "prNumber", "prError", "prRequestedById", "prRequestedByType", "prReviewJobId", "prReviewError", "createdAt", "updatedAt")
SELECT 'tw' || "id", "id", "repoId", "feature", "baseRef", "specPath", "writtenPaths", "publishedSha", "specPublished", "lastWrite", COALESCE(("session" ->> 'stale') = 'true', false), "prUrl", "prNumber", "prError", "prRequestedById", "prRequestedByType", "prReviewJobId", "prReviewError", "createdAt", "createdAt"
FROM "ChatThread"
WHERE "kind" = 'REPO' AND "repoId" IS NOT NULL AND "feature" IS NOT NULL AND "baseRef" IS NOT NULL AND "specPath" IS NOT NULL;
