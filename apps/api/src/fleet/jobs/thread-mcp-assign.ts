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

/** Add the settings block only when there is at least one enabled project server. */
export function withThreadMcp(thread: ThreadAssign, projectMcp: ProjectMcpForAssign): ThreadAssign {
  if (projectMcp.servers.length === 0) return thread;
  const servers: ThreadMcpServerAssign[] = projectMcp.servers;
  const mcp: ThreadMcpAssign = { servers, privateHosts: projectMcp.privateHosts };
  return { ...thread, mcp };
}
