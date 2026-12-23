-- mock-flow-checks: the repositories of its thread a mock is aimed at. Empty, which every existing mock gets, means
-- the default rule. Additive.
ALTER TABLE "Mock" ADD COLUMN "targetRepoIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
