-- Operator CI rerun (US-002): the repo switch that lets koda rerun a pull request's timed-out CI
-- runs, and the table of the runs it looked at (US-003 stores, US-004 reads them).
-- Additive: three nullable/defaulted columns on FleetRepo and one new table with its indexes.

-- AlterTable
ALTER TABLE "FleetRepo"
  ADD COLUMN "ciRerun" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "ciRerunEnabledAt" TIMESTAMP(3),
  ADD COLUMN "ciCheckedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "FleetCiRun" (
    "id" TEXT NOT NULL,
    "repoId" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "workflow" TEXT NOT NULL,
    "prNumber" INTEGER NOT NULL,
    "headSha" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "timedOutJobs" TEXT[] NOT NULL,
    "blockedBy" TEXT,
    "endedAt" TIMESTAMP(3) NOT NULL,
    "attempt" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "conclusion" TEXT,
    "rerunRequestedAt" TIMESTAMP(3),
    "clearedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FleetCiRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FleetCiRun_clearedAt_idx" ON "FleetCiRun"("clearedAt");

-- CreateIndex
CREATE UNIQUE INDEX "FleetCiRun_repoId_runId_key" ON "FleetCiRun"("repoId", "runId");

-- AddForeignKey
ALTER TABLE "FleetCiRun" ADD CONSTRAINT "FleetCiRun_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "FleetRepo"("id") ON DELETE CASCADE ON UPDATE CASCADE;
