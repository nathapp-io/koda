-- The hosts a masked secret may be sent to. Empty for every secret that is not masked.
ALTER TABLE "Secret" ADD COLUMN "maskHosts" JSONB NOT NULL DEFAULT '[]';
