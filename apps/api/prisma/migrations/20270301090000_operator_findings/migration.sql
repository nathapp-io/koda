-- Operator findings (US-002): the check switches with their last run, and the findings the checks keep.
-- Additive: two new tables, their indexes and the project foreign key. The partial unique index that
-- holds one open finding per key is not expressible in Prisma; test/global-setup.ts replays it.
-- CreateTable
CREATE TABLE "OperatorCheck" (
    "id" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "lastRunAt" TIMESTAMP(3),
    "lastOutcome" TEXT,

    CONSTRAINT "OperatorCheck_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OperatorFinding" (
    "id" TEXT NOT NULL,
    "checkId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "severity" TEXT NOT NULL,
    "projectId" TEXT,
    "evidence" JSONB NOT NULL,
    "openedAt" TIMESTAMP(3) NOT NULL,
    "lastSeenAt" TIMESTAMP(3) NOT NULL,
    "closedAt" TIMESTAMP(3),
    "closeReason" TEXT,

    CONSTRAINT "OperatorFinding_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OperatorFinding_checkId_closedAt_idx" ON "OperatorFinding"("checkId", "closedAt");

-- CreateIndex
CREATE INDEX "OperatorFinding_closedAt_idx" ON "OperatorFinding"("closedAt");

-- CreateIndex
CREATE INDEX "OperatorFinding_projectId_closedAt_idx" ON "OperatorFinding"("projectId", "closedAt");

-- AddForeignKey
ALTER TABLE "OperatorFinding" ADD CONSTRAINT "OperatorFinding_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "OperatorFinding_open_key" ON "OperatorFinding" ("key") WHERE "closedAt" IS NULL;
