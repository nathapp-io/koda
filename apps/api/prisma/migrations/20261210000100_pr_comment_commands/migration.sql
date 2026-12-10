-- PR comment commands US-001: repo opt-in attribution and an idempotency ledger for accepted comments.
ALTER TABLE "FleetRepo"
  ADD COLUMN "commentCommands" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "commentCommandsEnabledById" TEXT,
  ADD COLUMN "commentCommandsEnabledByType" TEXT,
  ADD COLUMN "commentCommandsEnabledAt" TIMESTAMP(3);

CREATE TABLE "FleetPrCommand" (
  "id" TEXT NOT NULL,
  "repoId" TEXT NOT NULL,
  "prNumber" INTEGER NOT NULL,
  "commentId" TEXT NOT NULL,
  "command" TEXT NOT NULL,
  "authorLogin" TEXT NOT NULL,
  "outcome" TEXT,
  "jobId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "FleetPrCommand_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "FleetPrCommand_repoId_commentId_key" ON "FleetPrCommand"("repoId", "commentId");
CREATE INDEX "FleetPrCommand_repoId_createdAt_idx" ON "FleetPrCommand"("repoId", "createdAt");

ALTER TABLE "FleetPrCommand" ADD CONSTRAINT "FleetPrCommand_repoId_fkey"
  FOREIGN KEY ("repoId") REFERENCES "FleetRepo"("id") ON DELETE CASCADE ON UPDATE CASCADE;
