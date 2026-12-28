-- Missions: the engine sums and lists the jobs of a mission on every tick.
CREATE INDEX "FleetJob_missionId_idx" ON "FleetJob"("missionId");
