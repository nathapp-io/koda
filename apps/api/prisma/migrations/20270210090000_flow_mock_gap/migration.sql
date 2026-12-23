-- mock-flow-checks: the missing-mock notice a flow was created with, and the mock files committed for each feature.
ALTER TABLE "FleetFlow" ADD COLUMN "uiMockGap" TEXT;
ALTER TABLE "FleetFlow" ADD COLUMN "uiMockGapAcked" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "FleetFlowFeature" ADD COLUMN "mockPaths" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
