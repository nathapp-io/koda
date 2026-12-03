-- Pre-release review R6: when a project MCP server's endpoint (url, headers, token header or scheme) last
-- changed. An approval captured before it, or a session configured before it, no longer speaks for the
-- endpoint, so neither may install approvals or refill pending tools on it. Null means never changed.
--
-- Additive: one nullable column, no existing row rewritten.

-- AlterTable
ALTER TABLE "ProjectMcpServer" ADD COLUMN "endpointChangedAt" TIMESTAMP(3);
