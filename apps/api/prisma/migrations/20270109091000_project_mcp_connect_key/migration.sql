-- US-003: make interactive MCP OAuth sign-in available to existing project administrators.
-- Preserve explicit grants and denials, and keep the update safe to re-run.
UPDATE "Role"
SET "permissions" = "permissions" || jsonb_build_array('project.mcp.connect'),
    "updatedAt" = NOW()
WHERE "permissions" @> jsonb_build_array('project.update')
  AND NOT "permissions" @> jsonb_build_array('project.mcp.connect')
  AND NOT "permissions" @> jsonb_build_array('!project.mcp.connect');
