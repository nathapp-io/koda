-- Missions merge (US-002): the repo-level `missionMerge` switch. Additive: one boolean column with
-- the default false, so every repository already registered keeps mission merging off. No index and
-- no partial index: the column is only ever read through a row koda has already looked up.

-- AlterTable
ALTER TABLE "FleetRepo" ADD COLUMN "missionMerge" BOOLEAN NOT NULL DEFAULT false;
