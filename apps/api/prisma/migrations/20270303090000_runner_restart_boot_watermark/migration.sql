-- Operator actions (US-007, US-009):
--   * `restartRequestedBootId` binds an outstanding restart request to the daemon boot the operator saw, so a sync
--     that finds the runner on another boot discards the request instead of restarting the replacement daemon.
--   * `lastRestartAt` is the per-runner restart watermark: durable deduplication evidence that survives the purge of
--     the action log, so one ignored cancel is never restarted twice.
-- Additive: two nullable columns, no backfill.
ALTER TABLE "Runner" ADD COLUMN "restartRequestedBootId" TEXT;
ALTER TABLE "Runner" ADD COLUMN "lastRestartAt" TIMESTAMP(3);
