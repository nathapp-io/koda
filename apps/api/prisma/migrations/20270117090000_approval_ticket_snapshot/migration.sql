-- SPEC approval-previews US-001: the opening-time values of the fields a pending ticket edit submits.
--
-- One row per request at most: `requestId` is the primary key, so a request either has the snapshot its
-- comparison needs or has none. `before` is sparse — only the submitted keys, holding the ticket's own
-- value at opening time (a JSON null when the column is null) — and text in it is masked before the write.
--
-- `projectId` and `ticketId` deliberately carry no foreign key: the snapshot is a point-in-time read, so a
-- soft-deleted ticket (or a hard-deleted project) must not change or remove it. Nothing backfills this
-- table; requests opened before the capture existed keep no snapshot, and the detail route omits it.
--
-- `before` is JSONB like every other JSON column in this schema. No index beyond the primary key: the only
-- read is by `requestId` (the detail route), and nothing filters on `projectId` or `ticketId`.

-- CreateTable
CREATE TABLE "ApprovalTicketSnapshot" (
    "requestId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "before" JSONB NOT NULL,

    CONSTRAINT "ApprovalTicketSnapshot_pkey" PRIMARY KEY ("requestId")
);

-- AddForeignKey
ALTER TABLE "ApprovalTicketSnapshot" ADD CONSTRAINT "ApprovalTicketSnapshot_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "ApprovalRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;
