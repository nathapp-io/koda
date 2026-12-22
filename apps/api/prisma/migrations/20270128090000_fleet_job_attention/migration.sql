-- attention-resolved-failures US-001: a failed fleet job needs attention only while it is the newest attempt of its
-- kind, its pull request is still open and nobody dismissed it (#736).
--
-- `prState` is the pull request state the fleet PR-state refresher last read (`open` | `draft` | `merged` | `closed`,
-- the same values a ticket link stores) and `prRefreshedAt` when it read it. Both are nullable with no default: every
-- row written before this migration holds a job whose pull request was never read, and the refresher fills them on
-- its next passes (no backfill here).
--
-- `attentionDismissedAt` is when someone dismissed the job's failure, and `attentionDismissedById` /
-- `attentionDismissedByType` who did it (a User or an Agent id, like `requestedById` / `requestedByType`). A dismissal
-- applies to everyone in the project and does not change the job's state; a requeue clears all three.
--
-- The index covers the attempt-key lookup of the unresolved-failure query: a job is hidden by a newer job of the same
-- `(repoId, command, feature)`.

-- AlterTable
ALTER TABLE "FleetJob"
  ADD COLUMN "prState" TEXT,
  ADD COLUMN "prRefreshedAt" TIMESTAMP(3),
  ADD COLUMN "attentionDismissedAt" TIMESTAMP(3),
  ADD COLUMN "attentionDismissedById" TEXT,
  ADD COLUMN "attentionDismissedByType" TEXT;

-- CreateIndex
CREATE INDEX "FleetJob_repoId_command_feature_idx" ON "FleetJob"("repoId", "command", "feature");
