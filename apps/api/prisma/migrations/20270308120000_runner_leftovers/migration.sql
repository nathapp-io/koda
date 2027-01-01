-- operator-leftovers US-009: what a runner last reported it left behind, and the columns a stop request uses.
-- Additive: two nullable columns, a text array with an empty default and a nullable timestamp; no backfill.
ALTER TABLE "Runner" ADD COLUMN "leftovers" JSONB;
ALTER TABLE "Runner" ADD COLUMN "leftoversAt" TIMESTAMP(3);
ALTER TABLE "Runner" ADD COLUMN "leftoverStopJobIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "Runner" ADD COLUMN "leftoverStopRequestedAt" TIMESTAMP(3);
