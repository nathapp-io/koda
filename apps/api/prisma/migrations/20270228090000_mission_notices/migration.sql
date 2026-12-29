-- Mission attention (US-003): the notices of a mission that ask something of a person and clear when that
-- is over. Additive: one new table with its index and foreign key. No partial index.
-- CreateTable
CREATE TABLE "FleetMissionNotice" (
    "id" TEXT NOT NULL,
    "missionId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "itemIds" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedAt" TIMESTAMP(3),

    CONSTRAINT "FleetMissionNotice_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FleetMissionNotice_missionId_closedAt_idx" ON "FleetMissionNotice"("missionId", "closedAt");

-- AddForeignKey
ALTER TABLE "FleetMissionNotice" ADD CONSTRAINT "FleetMissionNotice_missionId_fkey" FOREIGN KEY ("missionId") REFERENCES "FleetMission"("id") ON DELETE CASCADE ON UPDATE CASCADE;
