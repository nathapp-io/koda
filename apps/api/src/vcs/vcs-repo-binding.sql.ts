/** The migration ships this exact, single statement. Preserve the imported issue identity casing. */
export const VCS_REPO_BINDING_SQL = `WITH matches AS (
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
WHERE c."id" = m."id" AND m."repoId" IS NOT NULL`;
