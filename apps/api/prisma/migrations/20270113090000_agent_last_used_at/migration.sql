-- US-001: when an agent's key last authenticated. Nullable with no default, because null means
-- "never used" and an existing row must not claim a use it never had. Nothing decides auth from it:
-- the auth guard rewrites it at most once per AGENT_LAST_USED_WRITE_INTERVAL_MS.
ALTER TABLE "Agent" ADD COLUMN "lastUsedAt" TIMESTAMP(3);
