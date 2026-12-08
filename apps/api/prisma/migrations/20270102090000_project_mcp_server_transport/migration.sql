-- thread-mcp US-002: how a project MCP server's endpoint is spoken to — `http` (streamable HTTP) or
-- `sse`. The transport is part of the endpoint: the same URL speaks a different protocol, so changing it
-- invalidates the approvals, read-only tools and pending tools gathered against the old one.
--
-- Additive: the column is not null with a `http` default, so every existing row keeps the transport it
-- already speaks (streamable HTTP, the only one that existed) and no row needs rewriting.

-- AlterTable
ALTER TABLE "ProjectMcpServer" ADD COLUMN "transport" TEXT NOT NULL DEFAULT 'http';
