-- Missions: the answered items the task of a phase job holds.
ALTER TABLE "FleetMissionPhase" ADD COLUMN "givenItemIds" TEXT[] DEFAULT ARRAY[]::TEXT[];
