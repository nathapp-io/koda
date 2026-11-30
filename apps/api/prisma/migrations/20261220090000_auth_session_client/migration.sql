-- auth-sessions US-001: record the client on each new session.
--
-- `userAgent` is the first 512 characters of the User-Agent the sign-in presented and `ip` the address
-- the trusted-proxy resolver reported. Both are nullable: a client may present neither, and rows written
-- before this migration are never backfilled (they read "Unknown device" / "Unknown IP" until they end).
--
-- `lastActiveAt` starts at the sign-in's own time and moves only on a refresh rotation. It is NOT NULL
-- with a default so the new column needs no backfill to be added; the UPDATE then puts existing rows at
-- their `createdAt` — the sign-in time — rather than at the moment the deploy ran.

-- AlterTable
ALTER TABLE "AuthSession" ADD COLUMN     "userAgent" TEXT,
ADD COLUMN     "ip" TEXT,
ADD COLUMN     "lastActiveAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- Backfill: a session created before this feature was last active when it was signed in.
UPDATE "AuthSession" SET "lastActiveAt" = "createdAt";
