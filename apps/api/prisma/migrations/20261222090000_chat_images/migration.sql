-- thread-images US-003: one row per uploaded thread image.
--
-- An upload writes it unattached: `threadId`, `messageId`, `position` and `attachedAt` stay null until
-- the send transaction attaches the row to a message of a thread (US-005). `uploaderId` is a User or an
-- Agent id with no foreign key (as on ChatThread), `projectId` is null for an image uploaded into a
-- workspace thread, and `storageKey` names the object in the artifact store.
--
-- Both relations cascade: an image of a deleted message or thread goes with it. Threads are archived,
-- not deleted, so the bytes of a live thread's images are removed by the retention pass (US-010) rather
-- than by this cascade.
--
-- Additive: a new table only, so no existing row is rewritten.
CREATE TABLE "ChatImage" (
    "id" TEXT NOT NULL,
    "uploaderId" TEXT NOT NULL,
    "projectId" TEXT,
    "threadId" TEXT,
    "messageId" TEXT,
    "position" INTEGER,
    "mime" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "width" INTEGER,
    "height" INTEGER,
    "storageKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attachedAt" TIMESTAMP(3),
    "expiredAt" TIMESTAMP(3),

    CONSTRAINT "ChatImage_pkey" PRIMARY KEY ("id")
);

-- A message's images, in send order, for every message read.
CREATE INDEX "ChatImage_messageId_idx" ON "ChatImage"("messageId");

-- The per-user unattached count (the upload quota) and the stale-upload sweep.
CREATE INDEX "ChatImage_uploaderId_attachedAt_idx" ON "ChatImage"("uploaderId", "attachedAt");

-- The attached-image retention scan: due images by attach time, unexpired only.
CREATE INDEX "ChatImage_attachedAt_expiredAt_idx" ON "ChatImage"("attachedAt", "expiredAt");

ALTER TABLE "ChatImage" ADD CONSTRAINT "ChatImage_threadId_fkey" FOREIGN KEY ("threadId") REFERENCES "ChatThread"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ChatImage" ADD CONSTRAINT "ChatImage_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "ChatMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE;
