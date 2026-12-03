-- Pre-release review (v0.5.5): read and purge paths whose cost grew with table size.
--
-- 1. Thread image expiry: `findExpirable` filters `expiredAt IS NULL AND attachedAt < before`. The existing
--    ("attachedAt", "expiredAt") index ranges over every row ever expired; leading with "expiredAt" seeks the
--    unexpired rows only.
-- 2. 2FA retention (R7): every TOTP claim now deletes the expired replay claims, and every challenge insert
--    deletes challenges expired over an hour ago; both delete by "expiresAt".
-- 3. Code-intel status: `DISTINCT ON ("repoId") ... WHERE "projectId" = $1 ORDER BY "repoId", "updatedAt" DESC`
--    sorted every symbol of the project; this index serves the order directly.
--
-- Additive: four indexes, no data change.

-- CreateIndex
CREATE INDEX "ChatImage_expiredAt_attachedAt_idx" ON "ChatImage"("expiredAt", "attachedAt");

-- CreateIndex
CREATE INDEX "Symbol_projectId_repoId_updatedAt_idx" ON "Symbol"("projectId", "repoId", "updatedAt" DESC);

-- CreateIndex
CREATE INDEX "TwoFactorChallenge_expiresAt_idx" ON "TwoFactorChallenge"("expiresAt");

-- CreateIndex
CREATE INDEX "TotpReplayClaim_expiresAt_idx" ON "TotpReplayClaim"("expiresAt");
