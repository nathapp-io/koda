ALTER TABLE "ChatThread"
  ADD COLUMN "movedAt" TIMESTAMP(3),
  ADD COLUMN "movedFromRunnerId" TEXT,
  ADD COLUMN "movedAfterSeq" INTEGER;
