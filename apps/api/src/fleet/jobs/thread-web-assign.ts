import type { RunnerCapabilities } from '../common/protocol';
import { THREAD_WEB_SEARCH_BACKENDS, type ThreadAssign } from '../common/thread-jobs';
import type { ProjectWebSettings } from './domain/fleet-job.domain';

/** The no-I/O placement gate, shared so settings are not read for ineligible assignments. */
export function canAttachThreadWeb(thread: ThreadAssign | undefined, capabilities: RunnerCapabilities): thread is ThreadAssign {
  return thread !== undefined && thread.action === 'SESSION' && thread.backend.kind === 'native'
    && (thread.kind === undefined || thread.kind === 'REPO' || thread.kind === 'PROJECT')
    && capabilities.threadWeb === true;
}

/** Add only non-secret web configuration to eligible native project thread assignments. */
function isThreadWebSearchBackend(value: string): value is (typeof THREAD_WEB_SEARCH_BACKENDS)[number] {
  return (THREAD_WEB_SEARCH_BACKENDS as readonly string[]).includes(value);
}

export function withThreadWeb(
  thread: ThreadAssign | undefined,
  capabilities: RunnerCapabilities,
  projectWeb: ProjectWebSettings | null,
): ThreadAssign | undefined {
  if (!canAttachThreadWeb(thread, capabilities) || projectWeb?.webEnabled !== true) return thread;

  const backend = projectWeb.webSearchBackend;
  let web: NonNullable<ThreadAssign['web']> = {};
  if (backend !== null && isThreadWebSearchBackend(backend)) {
    if (backend === 'searxng') {
      if (projectWeb.webSearchBaseUrl !== null) web = { search: { backend, baseUrl: projectWeb.webSearchBaseUrl } };
    } else {
      web = { search: { backend } };
    }
  }
  return { ...thread, web };
}
