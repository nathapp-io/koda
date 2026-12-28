-- Missions: a plan built phase after phase on a branch. Additive: three new tables, their indexes and
-- foreign keys, and four nullable FleetJob columns for PHASE jobs.

-- AlterTable
ALTER TABLE "FleetJob" ADD COLUMN     "missionId" TEXT,
ADD COLUMN     "missionPhaseId" TEXT,
ADD COLUMN     "phaseInput" JSONB,
ADD COLUMN     "phaseResult" JSONB;

-- CreateTable
CREATE TABLE "FleetMission" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "repoId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "branch" TEXT NOT NULL,
    "planPath" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "costCapUsd" DECIMAL(12,4) NOT NULL,
    "spentUsd" DECIMAL(12,4) NOT NULL DEFAULT 0,
    "maxPhases" INTEGER NOT NULL DEFAULT 50,
    "phaseTimeoutSec" INTEGER NOT NULL DEFAULT 3600,
    "protectedPaths" TEXT[],
    "state" TEXT NOT NULL DEFAULT 'PENDING',
    "stopReason" TEXT,
    "stopDetail" TEXT,
    "createdByType" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "approvalRequestId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FleetMission_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FleetMissionPhase" (
    "id" TEXT NOT NULL,
    "missionId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "attempt" INTEGER NOT NULL,
    "jobId" TEXT,
    "outcome" TEXT,
    "status" TEXT,
    "summary" TEXT,
    "unverified" TEXT[],
    "progressed" BOOLEAN NOT NULL DEFAULT false,
    "headSha" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FleetMissionPhase_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FleetMissionItem" (
    "id" TEXT NOT NULL,
    "missionId" TEXT NOT NULL,
    "phaseId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "answer" TEXT,
    "answeredById" TEXT,
    "deliveredPhase" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FleetMissionItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "FleetJob_missionPhaseId_key" ON "FleetJob"("missionPhaseId");

-- CreateIndex
CREATE INDEX "FleetMission_projectId_createdAt_idx" ON "FleetMission"("projectId", "createdAt");

-- CreateIndex
CREATE INDEX "FleetMission_state_id_idx" ON "FleetMission"("state", "id");

-- CreateIndex
CREATE UNIQUE INDEX "FleetMission_repoId_name_key" ON "FleetMission"("repoId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "FleetMissionPhase_jobId_key" ON "FleetMissionPhase"("jobId");

-- CreateIndex
CREATE UNIQUE INDEX "FleetMissionPhase_missionId_number_attempt_key" ON "FleetMissionPhase"("missionId", "number", "attempt");

-- CreateIndex
CREATE INDEX "FleetMissionItem_missionId_createdAt_idx" ON "FleetMissionItem"("missionId", "createdAt");

-- CreateIndex
CREATE INDEX "FleetMissionItem_phaseId_idx" ON "FleetMissionItem"("phaseId");

-- AddForeignKey
ALTER TABLE "FleetMission" ADD CONSTRAINT "FleetMission_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FleetMission" ADD CONSTRAINT "FleetMission_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "FleetRepo"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FleetMissionPhase" ADD CONSTRAINT "FleetMissionPhase_missionId_fkey" FOREIGN KEY ("missionId") REFERENCES "FleetMission"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FleetMissionPhase" ADD CONSTRAINT "FleetMissionPhase_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "FleetJob"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FleetMissionItem" ADD CONSTRAINT "FleetMissionItem_missionId_fkey" FOREIGN KEY ("missionId") REFERENCES "FleetMission"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FleetMissionItem" ADD CONSTRAINT "FleetMissionItem_phaseId_fkey" FOREIGN KEY ("phaseId") REFERENCES "FleetMissionPhase"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- One live mission per repository. Prisma cannot express a partial index; test/helpers/partial-indexes.ts
-- replays this statement after `db push`.
CREATE UNIQUE INDEX IF NOT EXISTS "FleetMission_live_repo_key" ON "FleetMission" ("repoId") WHERE "state" IN ('PENDING', 'RUNNING', 'PAUSED');
