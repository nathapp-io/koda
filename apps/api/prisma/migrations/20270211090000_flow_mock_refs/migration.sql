-- mock-flow-checks: the committed mocks the spec names that the PRD dropped, as found after the PRD review.
ALTER TABLE "FleetFlowFeature" ADD COLUMN "mockRefsMissing" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
