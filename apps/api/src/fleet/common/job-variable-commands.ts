import { FleetJobKind } from '../../common/enums';
import type { PlacementThread } from '../jobs/placement-rules';
import { providerScopeLookupKey } from '../provider-credentials/provider-credential.domain';
import type { JobVariableScope } from '../secrets/secret.domain';
import type { RunnerCapabilities } from './protocol';
import { isThreadKind } from './thread-jobs';
import { threadTakesVariables } from './thread-variables';

const VARIABLE_COMMANDS: readonly string[] = [FleetJobKind.RUN, FleetJobKind.FIX, FleetJobKind.AGENT, FleetJobKind.PHASE];

/** Whether a job of this command receives its scope's job variables (for FIX, the runner sets them on the fix step only). */
export const takesJobVariables = (command: string): boolean => VARIABLE_COMMANDS.includes(command);

export interface VariableJob {
  command: string;
  projectId: string;
  repoId: string;
  thread?: PlacementThread;
}

/** An absent kind is REPO and an absent mode is read, as `PlacementThread` says; a turn with no action takes nothing. */
function threadScopeOf({ projectId, repoId, thread }: VariableJob): JobVariableScope | null {
  if (!thread?.action) return null;
  const { action, kind = 'REPO', mode = 'read', backend } = thread;
  if (!threadTakesVariables({ action, kind, mode, backendKind: backend.kind })) return null;
  return { projectId, repoId: kind === 'PROJECT' ? null : repoId };
}

/** The scope this job's variables come from, or null when it takes none. */
export function variableScopeOf(job: VariableJob): JobVariableScope | null {
  if (isThreadKind(job.command)) return threadScopeOf(job);
  return takesJobVariables(job.command) ? { projectId: job.projectId, repoId: job.repoId } : null;
}

/** The capability a runner needs to deliver them. */
export function variableCapabilityOf(command: string): 'jobVariables' | 'threadVariables' {
  return isThreadKind(command) ? 'threadVariables' : 'jobVariables';
}

/**
 * Whether every runner can deliver the variables of every job that takes them, so asking which scopes hold one could
 * not change a verdict. A runner whose capabilities cannot be read is no candidate and does not ask for the read.
 */
export function everyRunnerDelivers(jobs: readonly VariableJob[], runners: readonly { capabilities: RunnerCapabilities | null }[]): boolean {
  const needed = [...new Set(jobs.filter((job) => variableScopeOf(job) !== null).map((job) => variableCapabilityOf(job.command)))];
  return runners.every(({ capabilities }) => capabilities === null || needed.every((capability) => capabilities[capability] === true));
}

/** The distinct scopes of the jobs that take variables, keyed as `JobVariableReader.hasAny` answers them. */
export function jobVariableScopesOf(jobs: readonly VariableJob[]): Map<string, JobVariableScope> {
  return new Map(
    jobs
      .map(variableScopeOf)
      .filter((scope): scope is JobVariableScope => scope !== null)
      .map((scope) => [providerScopeLookupKey(scope), scope] as const),
  );
}
