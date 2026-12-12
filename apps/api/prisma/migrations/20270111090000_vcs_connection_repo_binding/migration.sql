DROP INDEX "VcsConnection_projectId_key";
CREATE INDEX "VcsConnection_projectId_idx" ON "VcsConnection" ("projectId");

ALTER TABLE "VcsConnection" ALTER COLUMN "encryptedToken" DROP NOT NULL;
ALTER TABLE "VcsConnection" ADD COLUMN "fleetRepoId" TEXT;
CREATE UNIQUE INDEX "VcsConnection_fleetRepoId_key" ON "VcsConnection" ("fleetRepoId");
ALTER TABLE "VcsConnection" ADD CONSTRAINT "VcsConnection_fleetRepoId_fkey" FOREIGN KEY ("fleetRepoId") REFERENCES "FleetRepo" ("id") ON DELETE CASCADE ON UPDATE CASCADE;

WITH matches AS (
  SELECT c."id", (
    SELECT r."id"
    FROM "FleetRepo" r
    WHERE r."projectId" = c."projectId"
      AND LOWER(r."provider") = LOWER(c."provider")
      AND (
        (LOWER(c."provider") = 'github'
          AND LOWER(r."owner") = LOWER(c."repoOwner")
          AND LOWER(r."name") = LOWER(c."repoName"))
        OR (LOWER(c."provider") = 'gitlab'
          AND r."owner" = c."repoOwner"
          AND r."name" = c."repoName")
      )
    ORDER BY r."createdAt", r."id"
    LIMIT 1
  ) AS "repoId"
  FROM "VcsConnection" c
  WHERE c."fleetRepoId" IS NULL
)
UPDATE "VcsConnection" c
SET "fleetRepoId" = m."repoId",
    "encryptedToken" = NULL,
    "webhookSecret" = NULL,
    "syncMode" = CASE WHEN c."syncMode" = 'webhook' THEN 'polling' ELSE c."syncMode" END
FROM matches m
WHERE c."id" = m."id" AND m."repoId" IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "VcsConnection_legacy_project_key" ON "VcsConnection" ("projectId") WHERE "fleetRepoId" IS NULL;
