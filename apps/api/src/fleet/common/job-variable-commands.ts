import { FleetJobKind } from '../../common/enums';
import { providerScopeLookupKey } from '../provider-credentials/provider-credential.domain';

const VARIABLE_COMMANDS: readonly string[] = [FleetJobKind.RUN, FleetJobKind.FIX, FleetJobKind.AGENT];

/** Whether a job of this command receives its scope's job variables (for FIX, the runner sets them on the fix step only). */
export const takesJobVariables = (command: string): boolean => VARIABLE_COMMANDS.includes(command);

interface ScopedCommand {
  command: string;
  projectId: string;
  repoId: string;
}

/** The distinct scopes of the jobs that take variables, keyed as `JobVariableReader.hasAny` answers them. */
export function jobVariableScopesOf(jobs: readonly ScopedCommand[]): Map<string, { projectId: string; repoId: string }> {
  return new Map(
    jobs
      .filter((job) => takesJobVariables(job.command))
      .map(({ projectId, repoId }) => [providerScopeLookupKey({ projectId, repoId }), { projectId, repoId }] as const),
  );
}
