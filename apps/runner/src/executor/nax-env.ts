// apps/runner/src/executor/nax-env.ts
import { withoutCredentialVars } from '../credentials/credential-env';

/**
 * The environment of a nax child: the daemon's own without its credential variables, then the job's variables, then
 * what koda sets for this start. The order is the rule: a job variable never replaces one of koda's entries.
 */
export function composeNaxEnv(
  variables: Readonly<Record<string, string>>,
  own: Readonly<Record<string, string>>,
): Record<string, string | undefined> {
  return { ...withoutCredentialVars(process.env), ...variables, ...own };
}
