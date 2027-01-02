-- #849: the tickets a flow feature delivers. Additive: a new table, no backfill.
CREATE TABLE "FleetFlowFeatureTicket" (
    "featureId" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FleetFlowFeatureTicket_pkey" PRIMARY KEY ("featureId","ticketId")
);

CREATE INDEX "FleetFlowFeatureTicket_ticketId_idx" ON "FleetFlowFeatureTicket"("ticketId");

ALTER TABLE "FleetFlowFeatureTicket" ADD CONSTRAINT "FleetFlowFeatureTicket_featureId_fkey" FOREIGN KEY ("featureId") REFERENCES "FleetFlowFeature"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FleetFlowFeatureTicket" ADD CONSTRAINT "FleetFlowFeatureTicket_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "Ticket"("id") ON DELETE CASCADE ON UPDATE CASCADE;
