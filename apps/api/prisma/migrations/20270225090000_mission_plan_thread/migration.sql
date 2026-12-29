ALTER TABLE "FleetMission" ADD COLUMN "planThreadId" TEXT;
ALTER TABLE "FleetMission" ADD COLUMN "planThreadVersion" INTEGER;
ALTER TABLE "FleetMission" ADD COLUMN "planSha256" TEXT;
ALTER TABLE "FleetMission" ADD COLUMN "planText" TEXT;
ALTER TABLE "FleetMission" ADD COLUMN "planBaseSha" TEXT;
ALTER TABLE "FleetMission" ADD COLUMN "branchReadyAt" TIMESTAMP(3);
CREATE INDEX "FleetMission_planThreadId_idx" ON "FleetMission"("planThreadId");
