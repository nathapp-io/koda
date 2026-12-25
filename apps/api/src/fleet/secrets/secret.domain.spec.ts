import { SECRET_STORE_KEY_PATTERN } from './store/secret-value-store';
import {
  AVAILABLE_DELIVERIES,
  deliveriesAllowedFor,
  jobVariableNameProblem,
  newStoreKey,
  RESERVED_JOB_VARIABLE_NAMES,
  RESERVED_JOB_VARIABLE_PREFIXES,
} from './secret.domain';

describe('jobVariableNameProblem', () => {
  it.each(['API_KEY', 'a', '_private', 'KODA_API_KEY', 'MY_KODA_X', 'MY_APP_KEY', 'DATABASE_URL', 'STRIPE_TEST_KEY'])('accepts %s', (name) => {
    expect(jobVariableNameProblem(name)).toBeNull();
  });

  it.each(['1BAD', 'A-B', '', 'A B', 'A.B', 'x'.repeat(129)])('refuses the shape of %j', (name) => {
    expect(jobVariableNameProblem(name)).toBe('shape');
  });

  it('accepts a name of the maximum length', () => {
    expect(jobVariableNameProblem('x'.repeat(128))).toBeNull();
  });

  it.each(['KODA_X', 'NAX_HOME', 'PATH', 'HOME', 'NODE_OPTIONS', 'GITHUB_TOKEN', 'KODA_PROVIDER_CRED_SOCKET'])(
    'reserves %s',
    (name) => {
      expect(jobVariableNameProblem(name)).toBe('reserved');
    },
  );

  it.each([
    'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'BASH_ENV', 'GIT_SSH_COMMAND', 'PYTHONPATH', 'http_proxy', 'HTTPS_PROXY',
    'npm_config_registry', 'BUN_OPTIONS', 'koda_api_key', 'Path', 'ld_preload', 'BASH_FUNC_x', 'SHELL',
    'NODE_EXTRA_CA_CERTS', 'JAVA_TOOL_OPTIONS', 'SSH_ASKPASS', 'XDG_CONFIG_HOME',
  ])('reserves %s, whatever its case', (name) => {
    expect(jobVariableNameProblem(name)).toBe('reserved');
  });

  it('reserves every prefix of the list', () => {
    expect(RESERVED_JOB_VARIABLE_PREFIXES).toEqual(
      ['KODA_', 'NAX_', 'LD_', 'DYLD_', 'GIT_', 'PYTHON', 'BASH_FUNC_', 'NPM_CONFIG_', 'BUN_'],
    );
    expect(RESERVED_JOB_VARIABLE_PREFIXES.map((prefix) => jobVariableNameProblem(`${prefix}X`))).toEqual(
      RESERVED_JOB_VARIABLE_PREFIXES.map(() => 'reserved'),
    );
  });

  it('reserves every name of the list', () => {
    expect(RESERVED_JOB_VARIABLE_NAMES.map(jobVariableNameProblem)).toEqual(
      RESERVED_JOB_VARIABLE_NAMES.map(() => 'reserved'),
    );
  });
});

describe('deliveriesAllowedFor', () => {
  it.each([
    ['LOW', ['JOB_VARIABLE']],
    ['STANDARD', ['MASKED_VARIABLE', 'CI_SECRET']],
    ['HIGH', []],
  ] as const)('%s allows %j', (level, expected) => {
    expect(deliveriesAllowedFor(level)).toEqual(expected);
  });

  it('only JOB_VARIABLE can be chosen now', () => {
    expect(AVAILABLE_DELIVERIES).toEqual(['JOB_VARIABLE']);
  });
});

describe('newStoreKey', () => {
  const id = '0b6f0f5e-3a0a-4c57-9d1e-1f2a3b4c5d6e';

  it('is level, secret id, version and eight random hex characters', () => {
    const key = newStoreKey('STANDARD', id, 3);

    expect(key).toMatch(new RegExp(`^standard/${id}/3-[0-9a-f]{8}$`));
    expect(key).toMatch(SECRET_STORE_KEY_PATTERN);
  });

  it('differs between two calls', () => {
    expect(newStoreKey('LOW', id, 1)).not.toBe(newStoreKey('LOW', id, 1));
  });
});
