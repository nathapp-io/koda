-- ticket-spec-step US-001: the ticket a REPO thread was created for, stored once at create time.
--
-- Nullable with no default, because null means "no ticket": every existing thread was created before a
-- thread could name one, and a PROJECT or WORKSPACE thread never takes one. Nothing backfills it — the
-- link is create-time only and cannot be inferred afterwards.
--
-- The foreign key is ON DELETE SET NULL rather than NO ACTION: tickets are soft-deleted (the link then
-- survives and the read reports no ticket), but a hard delete must take the link with the row instead of
-- failing on the constraint.
--
-- The index is what the ticket page's reverse read (a ticket's threads) and the create-time uniqueness
-- check by ticketId walk; without it either is a full scan of every thread.

-- AlterTable
ALTER TABLE "ChatThread" ADD COLUMN "ticketId" TEXT;

-- CreateIndex
CREATE INDEX "ChatThread_ticketId_idx" ON "ChatThread"("ticketId");

-- AddForeignKey
ALTER TABLE "ChatThread" ADD CONSTRAINT "ChatThread_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "Ticket"("id") ON DELETE SET NULL ON UPDATE CASCADE;
