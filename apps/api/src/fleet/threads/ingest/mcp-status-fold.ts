import type { PendingMcpToolEntry } from '../../../projects/mcp/project-mcp.domain';
import type { ThreadMcpStatus } from '../domain/chat-thread.domain';
import type { McpStatusThreadLine } from './thread-line';

/**
 * thread-mcp US-008: the one seam the fold writes a project server's pending tools through. `ProjectMcpService`
 * satisfies it; declaring the shape here keeps this module independent of the project MCP module graph.
 */
export interface ProjectMcpPendingToolsWriter {
  replacePendingTools(
    projectId: string,
    serverId: string,
    entries: readonly PendingMcpToolEntry[],
    configuredAt: Date | null,
  ): Promise<void>;
}

export interface McpStatusFoldContext {
  /** The project whose servers the line may name (the thread's project). */
  projectId: string;
  /** The instant stamped on each pending entry: the line's own `at`, else the fold's time. */
  at: string;
  /**
   * Pre-release review R6: when the reporting job was assigned, which is when placement read the project's MCP
   * servers into its configuration. A server whose endpoint changed later is not refilled from this session.
   */
  configuredAt: Date | null;
  projectMcp: ProjectMcpPendingToolsWriter;
}

/** One project server and the tools this session could not offer for it. */
export interface PendingToolsReplacement {
  serverId: string;
  entries: PendingMcpToolEntry[];
}

/**
 * The pending-tool replacements one status line implies (spec §"API: mcp_status ingest"): every `source: 'project'`
 * withheld entry names a project server, grouped per `serverId`, one entry per tool name with the last one winning.
 * A `source: 'repo'` entry names a repository server, which koda does not own, so it changes nothing here. The
 * approval filter is the repository's (it drops names the row already approved, inside the same statement).
 */
export function pendingToolsByServer(line: McpStatusThreadLine, at: string): PendingToolsReplacement[] {
  const byServer = new Map<string, Map<string, PendingMcpToolEntry>>();
  for (const entry of line.withheld) {
    if (entry.source !== 'project') continue;
    let tools = byServer.get(entry.serverId);
    if (tools === undefined) {
      tools = new Map();
      byServer.set(entry.serverId, tools);
    }
    tools.set(entry.name, {
      name: entry.name, reason: entry.reason, schemaHash: entry.schemaHash, description: entry.description, at,
    });
  }
  return [...byServer].map(([serverId, tools]) => ({ serverId, entries: [...tools.values()] }));
}

/** The status as the session stores it: the parsed line's lists, and `withheldOmitted` only when it carried one. */
export function mcpStatusOf(line: McpStatusThreadLine): ThreadMcpStatus {
  return {
    servers: line.servers,
    withheld: line.withheld,
    ...(line.withheldOmitted === undefined ? {} : { withheldOmitted: line.withheldOmitted }),
  };
}

/**
 * Folds one `mcp_status` line's withheld tools into the project servers it names. Each named server's `pendingTools`
 * is replaced wholesale — the session's listing is the whole answer, and nothing is merged across sessions — so a
 * server the project does not have ends quietly inside `ProjectMcpService`.
 */
export async function foldMcpStatusLine(line: McpStatusThreadLine, context: McpStatusFoldContext): Promise<void> {
  for (const { serverId, entries } of pendingToolsByServer(line, context.at)) {
    await context.projectMcp.replacePendingTools(context.projectId, serverId, entries, context.configuredAt);
  }
}
