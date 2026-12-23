-- AlterTable
ALTER TABLE "MockComment" ADD COLUMN "pendingSendId" TEXT;

-- CreateIndex
CREATE INDEX "MockComment_pendingSendId_idx" ON "MockComment"("pendingSendId");
