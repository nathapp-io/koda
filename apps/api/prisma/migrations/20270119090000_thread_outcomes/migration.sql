-- thread-pipeline-awareness US-003: jobs remember the thread that started them, and a thread has an outcome ledger.
--
-- Everything here is additive and nullable, so every existing row stays valid and nothing backfills:
--   * FleetJob.originThreadId — the thread whose turn or buttons started the job. No foreign key, exactly like
--     `requestedById`: the job is deliberately never bound to the thread (no idle-thread lock, unlike `threadId`),
--     so a deleted thread must not take or block the job's row. Null means the job came from somewhere with no
--     thread (the dispatch page, a schedule, a PR command, auto-review) or predates this column.
--   * ChatMessage.origin — what wrote a user message the person did not type: `wake` for the message a thread
--     outcome's wake inserted. Null for every message a person or an agent sent, and for every older row.
--   * ThreadOutcome — one outcome a thread has to hear about. The delivery columns mirror
--     AssistantActionRequest's: `deliveredAt` and `deliveredMessageId` are null until a delivery message takes the
--     note, and no historical row is reconstructed. `eventId` is unique so a redelivered event stores nothing twice.
--
-- The index on (threadId, deliveredAt) serves the undelivered read (a thread's rows, oldest first); the index on
-- deliveredMessageId serves the transcript rebuild that reads the rows one delivery message carried.

-- AlterTable
ALTER TABLE "FleetJob" ADD COLUMN "originThreadId" TEXT;

-- AlterTable
ALTER TABLE "ChatMessage" ADD COLUMN "origin" TEXT;

-- CreateTable
CREATE TABLE "ThreadOutcome" (
    "id" TEXT NOT NULL,
    "threadId" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "wake" BOOLEAN NOT NULL,
    "noteMessageId" TEXT,
    "deliveredAt" TIMESTAMP(3),
    "deliveredMessageId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ThreadOutcome_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ThreadOutcome_eventId_key" ON "ThreadOutcome"("eventId");

-- CreateIndex
CREATE INDEX "ThreadOutcome_threadId_deliveredAt_idx" ON "ThreadOutcome"("threadId", "deliveredAt");

-- CreateIndex
CREATE INDEX "ThreadOutcome_deliveredMessageId_idx" ON "ThreadOutcome"("deliveredMessageId");

-- AddForeignKey
ALTER TABLE "ThreadOutcome" ADD CONSTRAINT "ThreadOutcome_threadId_fkey" FOREIGN KEY ("threadId") REFERENCES "ChatThread"("id") ON DELETE CASCADE ON UPDATE CASCADE;
