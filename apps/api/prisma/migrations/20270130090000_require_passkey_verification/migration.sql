-- Whether a passkey sign-in must verify the person (PIN, biometrics or device password). On by default:
-- a passkey replaces the password and the second factor. A missing row reads as on too.
-- Additive: one column with a default, so no existing row is rewritten.

-- AlterTable
ALTER TABLE "InstanceSecuritySetting" ADD COLUMN "requirePasskeyVerification" BOOLEAN NOT NULL DEFAULT true;
