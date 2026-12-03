-- thread-mcp US-003: the HTTP MCP servers one project's native threads may reach.
--
-- `serverId` is the project's own name for a server and is unique inside the project (the route's 409);
-- it is what the runner block, the vault provider id (`mcp-<serverId>`) and the thread's MCP status
-- all key on, so it never changes after creation. `web` and `koda` are reserved for koda's own tool
-- providers — the rule lives in the API (`project-mcp.domain.ts`), because the ids a future provider
-- takes belong beside the code that adds it, not in a table constraint.
--
-- The endpoint fields are the connection: `headers` carries no secret (a token belongs in the vault,
-- named by `tokenHeader` and sent as `tokenScheme` says), and `allowedTools` null means every tool the
-- server lists. The remaining JSON columns are the tool approval state: `approvedTools` maps a tool
-- name to the schema hash a human approved, `readOnlyTools` are the approved names a read-only thread
-- may use, and `pendingTools` are the withheld discoveries the ingest records.
--
-- The project relation cascades: a project hard-deleted from persistence takes its MCP servers with
-- it. The projects API stays soft-delete, so this only fires for a row removed out of band.
--
-- Additive: a new table only, so no existing row is rewritten.
CREATE TABLE "ProjectMcpServer" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "serverId" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "headers" JSONB NOT NULL DEFAULT '{}',
    "tokenHeader" TEXT,
    "tokenScheme" TEXT NOT NULL DEFAULT 'bearer',
    "allowedTools" JSONB,
    "timeoutMs" INTEGER NOT NULL DEFAULT 60000,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "instructions" TEXT,
    "approvedTools" JSONB NOT NULL DEFAULT '{}',
    "readOnlyTools" JSONB NOT NULL DEFAULT '[]',
    "pendingTools" JSONB NOT NULL DEFAULT '[]',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProjectMcpServer_pkey" PRIMARY KEY ("id")
);

-- One server id per project: the create route's duplicate answer, and the lookup every write and the
-- ingest's pending-tools replacement use.
CREATE UNIQUE INDEX "ProjectMcpServer_projectId_serverId_key" ON "ProjectMcpServer"("projectId", "serverId");

ALTER TABLE "ProjectMcpServer" ADD CONSTRAINT "ProjectMcpServer_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;
