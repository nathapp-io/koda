import { foldMcpStatusLine, mcpStatusOf, pendingToolsByServer } from './mcp-status-fold';
import type { McpStatusThreadLine, McpStatusThreadWithheldEntry } from './thread-line';
import type { ProjectMcpPendingToolsWriter } from './mcp-status-fold';

const AT = '2026-10-14T01:00:00.000Z';
const HASH = '0123456789abcdef';
const OTHER_HASH = 'fedcba9876543210';

const withheld = (over: Partial<McpStatusThreadWithheldEntry> = {}): McpStatusThreadWithheldEntry => ({
  serverId: 'docs', source: 'project', name: 'search', reason: 'absent-from-lock', schemaHash: HASH, description: 'Search the docs', ...over,
});

const line = (over: Partial<McpStatusThreadLine> = {}): McpStatusThreadLine => ({
  type: 'mcp_status', at: AT, servers: [], withheld: [], ...over,
});

describe('mcp status fold (US-008)', () => {
  it('groups the withheld project tools by server and stamps each entry with the fold time', () => {
    const replacements = pendingToolsByServer(line({
      withheld: [
        withheld({ serverId: 'docs', name: 'search' }),
        withheld({ serverId: 'docs', name: 'write', reason: 'schema-changed', schemaHash: OTHER_HASH }),
        withheld({ serverId: 'issues', name: 'create' }),
      ],
    }), AT);

    expect(replacements).toEqual([
      { serverId: 'docs', entries: [
        { name: 'search', reason: 'absent-from-lock', schemaHash: HASH, description: 'Search the docs', at: AT },
        { name: 'write', reason: 'schema-changed', schemaHash: OTHER_HASH, description: 'Search the docs', at: AT },
      ] },
      { serverId: 'issues', entries: [
        { name: 'create', reason: 'absent-from-lock', schemaHash: HASH, description: 'Search the docs', at: AT },
      ] },
    ]);
  });

  it('keeps one entry per tool name with the last one winning', () => {
    const [replacement, ...rest] = pendingToolsByServer(line({
      withheld: [withheld({ name: 'search' }), withheld({ name: 'search', schemaHash: OTHER_HASH })],
    }), AT);

    expect(rest).toEqual([]);
    expect(replacement?.entries).toEqual([
      { name: 'search', reason: 'absent-from-lock', schemaHash: OTHER_HASH, description: 'Search the docs', at: AT },
    ]);
  });

  it('names no server for repo-only withheld entries', () => {
    expect(pendingToolsByServer(line({ withheld: [withheld({ source: 'repo' })] }), AT)).toEqual([]);
  });

  it('replaces each named server through the project MCP service, and nothing else', async () => {
    const replacePendingTools = vi.fn(async (..._args: Parameters<ProjectMcpPendingToolsWriter['replacePendingTools']>) => undefined);
    await foldMcpStatusLine(line({ withheld: [withheld({ serverId: 'docs' }), withheld({ serverId: 'other', name: 'x' })] }), {
      projectId: 'P', at: AT, projectMcp: { replacePendingTools }, configuredAt: null,
    });

    expect(replacePendingTools.mock.calls.map(([projectId, serverId]) => [projectId, serverId])).toEqual([['P', 'docs'], ['P', 'other']]);
  });

  it('does not call the project MCP service when the line withholds nothing for a project server', async () => {
    const replacePendingTools = vi.fn(async (..._args: Parameters<ProjectMcpPendingToolsWriter['replacePendingTools']>) => undefined);
    await foldMcpStatusLine(line({ withheld: [withheld({ source: 'repo' })] }), { projectId: 'P', at: AT, projectMcp: { replacePendingTools }, configuredAt: null });

    expect(replacePendingTools).not.toHaveBeenCalled();
  });

  it('maps the line onto the session status, keeping withheldOmitted only when the line carries it', () => {
    const servers = [{ id: 'docs', source: 'project' as const, transport: 'http' as const, state: 'attached' as const }];

    expect(mcpStatusOf(line({ servers, withheld: [withheld()], withheldOmitted: 3 }))).toEqual({ servers, withheld: [withheld()], withheldOmitted: 3 });
    expect(mcpStatusOf(line({ servers }))).toEqual({ servers, withheld: [] });
  });
});
