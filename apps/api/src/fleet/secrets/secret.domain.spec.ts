import { SECRET_STORE_KEY_PATTERN } from './store/secret-value-store';
import {
  ALLOWED_JOB_VARIABLE_NAMES,
  AVAILABLE_DELIVERIES,
  deliveriesAllowedFor,
  JOB_VARIABLE_LIMITS,
  jobVariableNameProblem,
  newStoreKey,
  RESERVED_JOB_VARIABLE_NAMES,
  RESERVED_JOB_VARIABLE_PREFIXES,
  RESERVED_JOB_VARIABLE_SUFFIXES,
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

  it.each(['GH_HOST', 'GH_CONFIG_DIR', 'GITLAB_HOST', 'GLAB_CONFIG_DIR', 'GL_HOST', 'gh_repo', 'JDK_JAVA_OPTIONS', '_JAVA_OPTIONS', 'ZDOTDIR'])(
    'reserves %s, which redirects a forge CLI or makes a runtime or shell run code',
    (name) => {
      expect(jobVariableNameProblem(name)).toBe('reserved');
    },
  );

  it.each(['GHOST_URL', 'GLOBAL_FLAG'])('accepts %s, which only starts like a forge variable', (name) => {
    expect(jobVariableNameProblem(name)).toBeNull();
  });

  it.each([
    'OPENSSL_CONF', 'openssl_modules', 'SSLKEYLOGFILE', 'EDITOR', 'PAGER', 'LESSOPEN', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME',
    'XDG_DATA_HOME', 'NODE_REPL_EXTERNAL_MODULE', 'NODE_V8_COVERAGE', 'TMP', 'DOCKER_HOST', 'KUBECONFIG', 'JAVA_HOME',
  ])('reserves %s, which a tool reads to run code, redirect or replace its configuration', (name) => {
    expect(jobVariableNameProblem(name)).toBe('reserved');
  });

  it.each(['NODE_ENV', 'NODE_AUTH_TOKEN', 'DATABASE_URL', 'STRIPE_TEST_KEY', 'APP_EDITOR_MODE', 'LESSON_ID'])(
    'accepts %s, which no family covers',
    (name) => {
      expect(jobVariableNameProblem(name)).toBeNull();
    },
  );

  it('allows exactly the listed exceptions, as written', () => {
    expect(ALLOWED_JOB_VARIABLE_NAMES).toEqual(['KODA_API_KEY', 'NODE_ENV', 'NODE_AUTH_TOKEN']);
    expect(ALLOWED_JOB_VARIABLE_NAMES.map((name) => jobVariableNameProblem(name.toLowerCase()))).toEqual(ALLOWED_JOB_VARIABLE_NAMES.map(() => 'reserved'));
  });

  it('reserves every prefix of the list', () => {
    expect(RESERVED_JOB_VARIABLE_PREFIXES).toEqual(
      ['KODA_', 'NAX_', 'LD_', 'DYLD_', 'GIT_', 'PYTHON', 'BASH_FUNC_', 'NPM_CONFIG_', 'BUN_', 'PIP_', 'GH_', 'GLAB_', 'GITLAB_',
      'XDG_', 'OPENSSL_', 'CLAUDE_', 'CODEX_', 'NODE_'],
    );
    expect(RESERVED_JOB_VARIABLE_PREFIXES.map((prefix) => jobVariableNameProblem(`${prefix}X`))).toEqual(
      RESERVED_JOB_VARIABLE_PREFIXES.map(() => 'reserved'),
    );
  });

  it.each([
    'OPENAI_BASE_URL', 'ANTHROPIC_API_BASE', 'STRIPE_API_URL', 'openai_base_url', 'Some_Api_Base', 'my_api_url',
    'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE', 'ssl_cert_file', 'Curl_Ca_Bundle',
    'PIP_INDEX_URL', 'pip_config_file',
  ])('reserves %s, which redirects traffic or changes trust', (name) => {
    expect(jobVariableNameProblem(name)).toBe('reserved');
  });

  it.each(['BASE_URL_OVERRIDE', 'API_URL', 'API_BASE', 'BASE_URL', 'MY_APIURL', 'SSL_CERT', 'PIPELINE_ID'])(
    'accepts %s, which is only near a reserved name',
    (name) => {
      expect(jobVariableNameProblem(name)).toBeNull();
    },
  );

  it('reserves every suffix of the list', () => {
    expect(RESERVED_JOB_VARIABLE_SUFFIXES).toEqual(['_BASE_URL', '_API_BASE', '_API_URL']);
    expect(RESERVED_JOB_VARIABLE_SUFFIXES.map((suffix) => jobVariableNameProblem(`X${suffix}`))).toEqual(
      RESERVED_JOB_VARIABLE_SUFFIXES.map(() => 'reserved'),
    );
  });

  it('limits a job to 64 variables of 256 KiB in total', () => {
    expect(JOB_VARIABLE_LIMITS).toEqual({ perJob: 64, totalBytes: 262_144 });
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

  it('every delivery can be chosen now', () => {
    expect(AVAILABLE_DELIVERIES).toEqual(['JOB_VARIABLE', 'MASKED_VARIABLE', 'CI_SECRET']);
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
