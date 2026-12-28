ALTER TABLE "FleetMission" ADD COLUMN "mergeAllowed" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "FleetMissionCheckpoint" ADD COLUMN "mergeOutcome" TEXT;
ALTER TABLE "FleetMissionCheckpoint" ADD COLUMN "mergeSha" TEXT;
