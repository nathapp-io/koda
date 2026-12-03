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
 * Add the settings block when the project has anything to say to a thread: an enabled server, or the instance's
 * private-host allowlist.
 *
 * Review B6: the allowlist is not project-server configuration. A REPO thread's own HTTP servers come from the
 * repository's `.nax/config.json`, and the runner applies the allowlist to every HTTP connection it opens,
 * repository servers included. Dropping the block because the project happens to have no project server would
 * leave a repository endpoint on an allowlisted private host refused — it would work only if an admin also
 * configured an unrelated project server. So the block is carried whenever either half is non-empty.
 */
export function withThreadMcp(thread: ThreadAssign, projectMcp: ProjectMcpForAssign): ThreadAssign {
  if (projectMcp.servers.length === 0 && projectMcp.privateHosts.length === 0) return thread;
  const servers: ThreadMcpServerAssign[] = projectMcp.servers;
  const mcp: ThreadMcpAssign = { servers, privateHosts: projectMcp.privateHosts };
  return { ...thread, mcp };
}
