-- Mission limits (US-003): the changes asked for on a mission's limits. Additive: one new table with
-- its index and foreign key. No partial index.
-- CreateTable
CREATE TABLE "FleetMissionChange" (
    "id" TEXT NOT NULL,
    "missionId" TEXT NOT NULL,
    "before" JSONB NOT NULL,
    "after" JSONB NOT NULL,
    "askedByType" TEXT NOT NULL,
    "askedById" TEXT NOT NULL,
    "approvalRequestId" TEXT,
    "approvedById" TEXT,
    "outcome" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "settledAt" TIMESTAMP(3),

    CONSTRAINT "FleetMissionChange_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FleetMissionChange_missionId_createdAt_idx" ON "FleetMissionChange"("missionId", "createdAt");

-- AddForeignKey
ALTER TABLE "FleetMissionChange" ADD CONSTRAINT "FleetMissionChange_missionId_fkey" FOREIGN KEY ("missionId") REFERENCES "FleetMission"("id") ON DELETE CASCADE ON UPDATE CASCADE;
