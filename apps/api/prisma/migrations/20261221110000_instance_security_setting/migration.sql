-- account-2fa US-007: the one instance-wide security setting.
--
-- The row is created by the first write, so this migration inserts nothing: a missing row reads as
-- `requireTwoFactor: false` (`InstanceSecurityService.requireTwoFactor`). Additive: no existing table
-- is rewritten.

-- CreateTable
CREATE TABLE "InstanceSecuritySetting" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "requireTwoFactor" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InstanceSecuritySetting_pkey" PRIMARY KEY ("id")
);
