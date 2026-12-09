import type { ThreadMcpAssign, ThreadMcpServerAssign } from '@nathapp/fleet-protocol';
import type { RunnerCapabilities } from '../common/protocol';
import type { ThreadAssign } from '../common/thread-jobs';
import type { ProjectMcpForAssign } from './domain/fleet-job.domain';

/** The no-I/O gate: only native SESSION assignments on runners that advertise MCP are eligible. */
export function canAttachThreadMcp(
  thread: ThreadAssign | undefined,
  capabilities: RunnerCapabilities,
): thread is ThreadAssign {
  return thread !== undefined && thread.action === 'SESSION' && thread.backend.kind === 'native'
    && capabilities.threadMcp === true;
}

/**
 * Add the settings block when the project has something to say to a thread: an enabled server, or — for a REPO
 * thread only — the instance's private-host allowlist.
 *
 * Review B6 (this round): a REPO thread's own HTTP servers come from the repository's `.nax/config.json`, and the
 * runner applies the allowlist to every HTTP connection it opens, repository servers included. Dropping the block
 * because the project happens to have no project server of its own would leave a repository endpoint on an
 * allowlisted private host refused — it would work only if an admin also configured an unrelated project server.
 * So an allowlist-only block goes to a REPO thread.
 *
 * A PROJECT or WORKSPACE thread reads no repository configuration at all (`readRepoMcp` runs for REPO only), so
 * without a project server that block would carry an allowlist nothing on that runner can use. Its repository
 * servers, if it had any, are not the kind of configuration it reads, so the block is left off — which is what the
 * feature spec says ("returns the thread unchanged when the project has no enabled server") for those kinds.
 */
export function withThreadMcp(
  thread: ThreadAssign,
  projectMcp: ProjectMcpForAssign,
  capabilities: RunnerCapabilities = { threadMcpComposer: true, threadMcpOAuth: true } as RunnerCapabilities,
  warn: (serverId: string, reason: 'sse' | 'oauth') => void = () => undefined,
): ThreadAssign {
  const servers: ThreadMcpServerAssign[] = projectMcp.servers.filter((server) => {
    if (server.transport === 'sse' && capabilities.threadMcpComposer !== true) {
      warn(server.id, 'sse');
      return false;
    }
    if (server.auth === 'oauth' && capabilities.threadMcpOAuth !== true) {
      warn(server.id, 'oauth');
      return false;
    }
    return true;
  });
  const hasServers = servers.length > 0;
  const allowlistOnly = !hasServers && projectMcp.privateHosts.length > 0 && readsRepositoryMcp(thread);
  if (!hasServers && !allowlistOnly) return thread;
  const mcp: ThreadMcpAssign = { servers, privateHosts: projectMcp.privateHosts };
  return { ...thread, mcp };
}

/**
 * Whether this thread reads the repository's own MCP configuration, which is the only half an allowlist-only
 * block serves. `kind` is absent on assignments an older API wrote, and absent means `REPO` (protocol note on
 * `ThreadAssign.kind`).
 */
function readsRepositoryMcp(thread: ThreadAssign): boolean {
  return thread.kind === undefined || thread.kind === 'REPO';
}
