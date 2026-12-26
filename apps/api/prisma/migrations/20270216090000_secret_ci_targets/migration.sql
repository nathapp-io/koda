-- Where a stored secret is copied to on a forge. No value: the sync state of each copy only.
-- A deleted secret leaves its targets (secretId null) until the forge copy is removed.
CREATE TABLE "SecretCiTarget" (
    "id" TEXT NOT NULL,
    "secretId" TEXT,
    "repoId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "environment" TEXT NOT NULL DEFAULT '',
    "environmentLookup" TEXT NOT NULL DEFAULT '',
    "name" TEXT NOT NULL,
    "nameLookup" TEXT NOT NULL,
    "protected" BOOLEAN NOT NULL DEFAULT false,
    "replaceExisting" BOOLEAN NOT NULL DEFAULT false,
    "managed" BOOLEAN NOT NULL DEFAULT false,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "removing" BOOLEAN NOT NULL DEFAULT false,
    "syncedVersion" INTEGER,
    "syncedRevision" INTEGER,
    "syncedAt" TIMESTAMP(3),
    "forgeUpdatedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "lastErrorAt" TIMESTAMP(3),
    "failedRevision" INTEGER,
    "failingSince" TIMESTAMP(3),
    "globalSecret" BOOLEAN NOT NULL DEFAULT false,
    "leaseUntil" TIMESTAMP(3),
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SecretCiTarget_pkey" PRIMARY KEY ("id")
);

-- A repo's GitLab sync token as metadata; the token is in the standard store.
CREATE TABLE "FleetRepoCiCredential" (
    "repoId" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "storeKey" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3),
    "invalidAt" TIMESTAMP(3),
    "savedAt" TIMESTAMP(3) NOT NULL,
    "updatedById" TEXT NOT NULL,

    CONSTRAINT "FleetRepoCiCredential_pkey" PRIMARY KEY ("repoId")
);

CREATE UNIQUE INDEX "SecretCiTarget_repoId_kind_environmentLookup_nameLookup_key" ON "SecretCiTarget"("repoId", "kind", "environmentLookup", "nameLookup");
CREATE INDEX "SecretCiTarget_secretId_idx" ON "SecretCiTarget"("secretId");
CREATE INDEX "SecretCiTarget_lastErrorAt_idx" ON "SecretCiTarget"("lastErrorAt");

ALTER TABLE "SecretCiTarget" ADD CONSTRAINT "SecretCiTarget_secretId_fkey" FOREIGN KEY ("secretId") REFERENCES "Secret"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "SecretCiTarget" ADD CONSTRAINT "SecretCiTarget_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "FleetRepo"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FleetRepoCiCredential" ADD CONSTRAINT "FleetRepoCiCredential_repoId_fkey" FOREIGN KEY ("repoId") REFERENCES "FleetRepo"("id") ON DELETE CASCADE ON UPDATE CASCADE;
