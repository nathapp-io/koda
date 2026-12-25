-- secret-store-core: the metadata of a secret. Additive: one new table and its indexes. It holds no
-- value and no ciphertext, only which store has the value and under what key.
-- Uniqueness is the computed "scopeKey" (`global`, `project:<id>`, `repo:<id>`) together with "name":
-- Postgres treats NULL columns as distinct, so a unique key over the nullable projectId/repoId columns
-- would accept duplicate GLOBAL rows.

CREATE TABLE "Secret" (
    "id" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "scopeKey" TEXT NOT NULL,
    "projectId" TEXT,
    "repoId" TEXT,
    "name" TEXT NOT NULL,
    "level" TEXT NOT NULL,
    "deliveries" JSONB NOT NULL DEFAULT '[]',
    "storeId" TEXT NOT NULL,
    "storeKey" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdById" TEXT NOT NULL,
    "updatedById" TEXT NOT NULL,
    "disabledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Secret_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Secret_scopeKey_name_key" ON "Secret"("scopeKey", "name");
CREATE INDEX "Secret_projectId_idx" ON "Secret"("projectId");
CREATE INDEX "Secret_repoId_idx" ON "Secret"("repoId");
CREATE INDEX "Secret_storeId_level_idx" ON "Secret"("storeId", "level");

ALTER TABLE "Secret" ADD CONSTRAINT "Secret_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Secret" ADD CONSTRAINT "Secret_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "FleetRepo"("id") ON DELETE CASCADE ON UPDATE CASCADE;
