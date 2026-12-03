-- thread-mcp US-002: the instance MCP host allowlist.
--
-- `mcpPrivateHosts` is the canonical list the admin security page replaces (`PATCH
-- /admin/security/mcp-hosts`): a JSON array of at most 50 entries, each a host, host:port, [ipv6] or
-- [ipv6]:port, already lowercased and IPv6-compressed by `normalizeMcpHostEntry`. A missing row and an
-- absent column both read as no allowlist, so this migration inserts nothing — the row is still created
-- by the first write, exactly as the account-2fa migration left it.
--
-- Additive: one column with a default, so no existing row is rewritten.

-- AlterTable
ALTER TABLE "InstanceSecuritySetting" ADD COLUMN "mcpPrivateHosts" JSONB NOT NULL DEFAULT '[]';
