-- Keep closed health notifications as read, resolved history.
ALTER TABLE "Notification" ADD COLUMN "resolvedAt" TIMESTAMP(3);
CREATE INDEX "Notification_sourceType_sourceId_idx" ON "Notification"("sourceType", "sourceId");
