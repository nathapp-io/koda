-- Operator actions (US-003): what the operator did and the switch of each action.
-- Additive: two new tables, their indexes, the project foreign key, and the runner's restart request stamp.
-- CreateTable
CREATE TABLE "OperatorAction" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "subjectId" TEXT NOT NULL,
    "subjectName" TEXT NOT NULL,
    "projectId" TEXT,
    "evidence" JSONB NOT NULL,
    "outcome" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "OperatorAction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OperatorActionSwitch" (
    "id" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "OperatorActionSwitch_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "OperatorAction_key_key" ON "OperatorAction"("key");

-- CreateIndex
CREATE INDEX "OperatorAction_finishedAt_idx" ON "OperatorAction"("finishedAt");

-- CreateIndex
CREATE INDEX "OperatorAction_projectId_startedAt_idx" ON "OperatorAction"("projectId", "startedAt");

-- CreateIndex
CREATE INDEX "OperatorAction_startedAt_idx" ON "OperatorAction"("startedAt");

-- AddForeignKey
ALTER TABLE "OperatorAction" ADD CONSTRAINT "OperatorAction_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AlterTable
ALTER TABLE "Runner" ADD COLUMN "restartRequestedAt" TIMESTAMP(3);
