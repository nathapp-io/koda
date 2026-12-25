/**
 * The API refuses a job-variable secret whose name the runner treats as a credential variable, and both
 * apps hold the same reserved-name rule and limits. The lists live in different apps, so this reads the
 * runner's source to keep them from drifting.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ALLOWED_JOB_VARIABLE_NAMES,
  JOB_VARIABLE_LIMITS,
  jobVariableNameProblem,
  RESERVED_JOB_VARIABLE_NAMES,
  RESERVED_JOB_VARIABLE_PREFIXES,
  RESERVED_JOB_VARIABLE_SUFFIXES,
  SECRET_NAME_MAX_LENGTH,
} from '../../../src/fleet/secrets/secret.domain';

const API_NAMES_SOURCE = join(__dirname, '../../../src/fleet/secrets/secret.domain.ts');
const RUNNER_SOURCE = join(__dirname, '../../../../runner/src/credentials/credential-env.ts');
const RUNNER_NAMES_SOURCE = join(__dirname, '../../../../runner/src/credentials/job-variable-names.ts');

function stringList(path: string, constant: string): string[] {
  const source = readFileSync(path, 'utf8');
  const list = new RegExp(`const ${constant}[^=]*=\\s*\\[([^\\]]*)\\]`).exec(source)?.[1] ?? '';
  return [...list.matchAll(/'([^']+)'/g)].map((match) => match[1]);
}

function runnerCredentialVars(): string[] {
  return stringList(RUNNER_SOURCE, 'CREDENTIAL_ENV_VARS');
}

function runnerJobVariableLimits(): Record<string, number> {
  const source = readFileSync(RUNNER_NAMES_SOURCE, 'utf8');
  const body = /const JOB_VARIABLE_LIMITS\s*=\s*\{([^}]*)\}/.exec(source)?.[1] ?? '';
  return Object.fromEntries([...body.matchAll(/(\w+):\s*([\d_]+)/g)].map((match) => [match[1], Number(match[2].replaceAll('_', ''))]));
}

/** The right-hand side of a one-line constant, as written. */
function literal(path: string, constant: string): string | undefined {
  return new RegExp(`const ${constant}\\s*=\\s*(.+);$`, 'm').exec(readFileSync(path, 'utf8'))?.[1];
}

describe('reserved job variable names', () => {
  it('refuses every credential variable the runner strips', () => {
    const names = runnerCredentialVars();

    expect(names).toEqual(expect.arrayContaining(['GH_TOKEN', 'KODA_PROVIDER_CRED_SOCKET']));
    expect(names.filter((name) => jobVariableNameProblem(name) !== 'reserved')).toEqual([]);
  });

  it.each([
    ['RESERVED_JOB_VARIABLE_NAMES', RESERVED_JOB_VARIABLE_NAMES],
    ['RESERVED_JOB_VARIABLE_PREFIXES', RESERVED_JOB_VARIABLE_PREFIXES],
    ['RESERVED_JOB_VARIABLE_SUFFIXES', RESERVED_JOB_VARIABLE_SUFFIXES],
    ['ALLOWED_JOB_VARIABLE_NAMES', ALLOWED_JOB_VARIABLE_NAMES],
  ])('the runner holds the same %s', (constant, apiList) => {
    expect(new Set(stringList(RUNNER_NAMES_SOURCE, constant))).toEqual(new Set(apiList));
  });

  it('the runner holds the same name shape and length limit', () => {
    const shape = literal(API_NAMES_SOURCE, 'SECRET_NAME_PATTERN');

    expect(shape).toBeDefined();
    expect(literal(RUNNER_NAMES_SOURCE, 'NAME_PATTERN')).toBe(shape);
    expect(Number(literal(RUNNER_NAMES_SOURCE, 'NAME_MAX_LENGTH'))).toBe(SECRET_NAME_MAX_LENGTH);
  });

  it('the runner holds the same job variable limits', () => {
    expect(runnerJobVariableLimits()).toEqual({ ...JOB_VARIABLE_LIMITS });
  });
});
