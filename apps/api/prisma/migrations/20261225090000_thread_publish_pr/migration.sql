ALTER TABLE "ChatThread"
  ADD COLUMN "prUrl" TEXT,
  ADD COLUMN "prNumber" INTEGER,
  ADD COLUMN "prError" TEXT,
  ADD COLUMN "prRequestedById" TEXT,
  ADD COLUMN "prRequestedByType" TEXT,
  ADD COLUMN "prReviewJobId" TEXT,
  ADD COLUMN "prReviewError" TEXT;

ALTER TABLE "FleetThreadTurn"
  ADD COLUMN "openPr" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "prBody" TEXT;
