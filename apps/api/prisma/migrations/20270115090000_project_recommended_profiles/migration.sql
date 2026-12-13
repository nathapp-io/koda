ALTER TABLE "Project" ADD COLUMN "recommendedProfiles" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
