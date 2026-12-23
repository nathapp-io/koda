-- mock-publish: the mock set a publish carried. The job path records it on the turn, under the lease of the assignment
-- that sent it; the live path's command payload holds what was sent, and the command records a set it could not send.
ALTER TABLE "FleetThreadTurn" ADD COLUMN     "mockSetSha256" TEXT,
ADD COLUMN     "mockSetSent" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "mockSetLeaseEpoch" INTEGER;

ALTER TABLE "FleetCommand" ADD COLUMN     "mockSetUnsentSha256" TEXT;
