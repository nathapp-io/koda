-- One row per (job, secret, version) hand-out. No foreign keys: the record outlives the job and the secret.
CREATE TABLE "SecretIssue" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "secretId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SecretIssue_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SecretIssue_jobId_secretId_version_key" ON "SecretIssue"("jobId", "secretId", "version");
