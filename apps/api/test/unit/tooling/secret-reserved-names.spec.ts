/**
 * The API refuses a job-variable secret whose name the runner treats as a credential variable. The two
 * lists live in different apps, so this reads the runner's source to keep them from drifting.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { jobVariableNameProblem } from '../../../src/fleet/secrets/secret.domain';

const RUNNER_SOURCE = join(__dirname, '../../../../runner/src/credentials/credential-env.ts');

function runnerCredentialVars(): string[] {
  const source = readFileSync(RUNNER_SOURCE, 'utf8');
  const list = /const CREDENTIAL_ENV_VARS[^=]*=\s*\[([^\]]*)\]/.exec(source)?.[1] ?? '';
  return [...list.matchAll(/'([^']+)'/g)].map((match) => match[1]);
}

describe('reserved job variable names', () => {
  it('refuses every credential variable the runner strips', () => {
    const names = runnerCredentialVars();

    expect(names).toEqual(expect.arrayContaining(['GH_TOKEN', 'KODA_PROVIDER_CRED_SOCKET']));
    expect(names.filter((name) => jobVariableNameProblem(name) !== 'reserved')).toEqual([]);
  });
});
