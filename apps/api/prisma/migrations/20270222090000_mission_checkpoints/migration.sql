-- Missions, checkpoints (slice 2): the checkpoint table, the mission's review model and the key a
-- checkpoint review job is dispatched under. Additive: one new table with its index and foreign key,
-- two nullable columns. No partial index.

-- AlterTable
ALTER TABLE "FleetMission" ADD COLUMN     "reviewModel" TEXT;

-- AlterTable
ALTER TABLE "FleetJob" ADD COLUMN     "missionReviewKey" TEXT;

-- CreateTable
CREATE TABLE "FleetMissionCheckpoint" (
    "id" TEXT NOT NULL,
    "missionId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "phaseNumber" INTEGER NOT NULL,
    "headSha" TEXT,
    "baseSha" TEXT,
    "prNumber" INTEGER,
    "prUrl" TEXT,
    "preparedAt" TIMESTAMP(3),
    "changes" JSONB NOT NULL DEFAULT '[]',
    "violations" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "reviewAttempt" INTEGER NOT NULL DEFAULT 1,
    "reviewJobId" TEXT,
    "reviewed" BOOLEAN NOT NULL DEFAULT false,
    "findings" JSONB NOT NULL DEFAULT '[]',
    "ciState" TEXT,
    "ciReadAt" TIMESTAMP(3),
    "waitSince" TIMESTAMP(3),
    "outcome" TEXT,
    "detail" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "FleetMissionCheckpoint_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "FleetJob_missionReviewKey_key" ON "FleetJob"("missionReviewKey");

-- CreateIndex
CREATE UNIQUE INDEX "FleetMissionCheckpoint_missionId_number_key" ON "FleetMissionCheckpoint"("missionId", "number");

-- AddForeignKey
ALTER TABLE "FleetMissionCheckpoint" ADD CONSTRAINT "FleetMissionCheckpoint_missionId_fkey" FOREIGN KEY ("missionId") REFERENCES "FleetMission"("id") ON DELETE CASCADE ON UPDATE CASCADE;
