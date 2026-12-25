import { describe, expect, test } from 'bun:test';
import {
  JOB_VARIABLE_LIMITS,
  jobVariableNameProblem,
  RESERVED_JOB_VARIABLE_NAMES,
  RESERVED_JOB_VARIABLE_PREFIXES,
  RESERVED_JOB_VARIABLE_SUFFIXES,
} from './job-variable-names';

describe('jobVariableNameProblem', () => {
  test.each(['API_KEY', 'a', '_private', 'KODA_API_KEY', 'MY_KODA_X', 'MY_APP_KEY', 'DATABASE_URL', 'STRIPE_TEST_KEY'])('accepts %s', (name) => {
    expect(jobVariableNameProblem(name)).toBeNull();
  });

  test.each(['1BAD', 'A-B', '', 'A B', 'A.B', 'x'.repeat(129)])('refuses the shape of %j', (name) => {
    expect(jobVariableNameProblem(name)).toBe('shape');
  });

  test('accepts a name of the maximum length', () => {
    expect(jobVariableNameProblem('x'.repeat(128))).toBeNull();
  });

  test.each(['KODA_X', 'NAX_HOME', 'PATH', 'HOME', 'NODE_OPTIONS', 'GITHUB_TOKEN', 'KODA_PROVIDER_CRED_SOCKET'])(
    'reserves %s',
    (name) => {
      expect(jobVariableNameProblem(name)).toBe('reserved');
    },
  );

  test.each([
    'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'BASH_ENV', 'GIT_SSH_COMMAND', 'PYTHONPATH', 'http_proxy', 'HTTPS_PROXY',
    'npm_config_registry', 'BUN_OPTIONS', 'koda_api_key', 'Path', 'ld_preload', 'BASH_FUNC_x', 'SHELL',
    'NODE_EXTRA_CA_CERTS', 'JAVA_TOOL_OPTIONS', 'SSH_ASKPASS', 'XDG_CONFIG_HOME',
  ])('reserves %s, whatever its case', (name) => {
    expect(jobVariableNameProblem(name)).toBe('reserved');
  });

  test.each(['GH_HOST', 'GH_CONFIG_DIR', 'GITLAB_HOST', 'GLAB_CONFIG_DIR', 'GL_HOST', 'gh_repo', 'JDK_JAVA_OPTIONS', '_JAVA_OPTIONS', 'ZDOTDIR'])(
    'reserves %s, which redirects a forge CLI or makes a runtime or shell run code',
    (name) => {
      expect(jobVariableNameProblem(name)).toBe('reserved');
    },
  );

  test.each(['GHOST_URL', 'GLOBAL_FLAG'])('accepts %s, which only starts like a forge variable', (name) => {
    expect(jobVariableNameProblem(name)).toBeNull();
  });

  test('reserves every prefix of the list', () => {
    expect(RESERVED_JOB_VARIABLE_PREFIXES).toEqual(
      ['KODA_', 'NAX_', 'LD_', 'DYLD_', 'GIT_', 'PYTHON', 'BASH_FUNC_', 'NPM_CONFIG_', 'BUN_', 'PIP_', 'GH_', 'GLAB_', 'GITLAB_'],
    );
    expect(RESERVED_JOB_VARIABLE_PREFIXES.map((prefix) => jobVariableNameProblem(`${prefix}X`))).toEqual(
      RESERVED_JOB_VARIABLE_PREFIXES.map(() => 'reserved'),
    );
  });

  test.each([
    'OPENAI_BASE_URL', 'ANTHROPIC_API_BASE', 'STRIPE_API_URL', 'openai_base_url', 'Some_Api_Base', 'my_api_url',
    'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE', 'ssl_cert_file', 'Curl_Ca_Bundle',
    'PIP_INDEX_URL', 'pip_config_file',
  ])('reserves %s, which redirects traffic or changes trust', (name) => {
    expect(jobVariableNameProblem(name)).toBe('reserved');
  });

  test.each(['BASE_URL_OVERRIDE', 'API_URL', 'API_BASE', 'BASE_URL', 'MY_APIURL', 'SSL_CERT', 'PIPELINE_ID'])(
    'accepts %s, which is only near a reserved name',
    (name) => {
      expect(jobVariableNameProblem(name)).toBeNull();
    },
  );

  test('reserves every suffix of the list', () => {
    expect(RESERVED_JOB_VARIABLE_SUFFIXES).toEqual(['_BASE_URL', '_API_BASE', '_API_URL']);
    expect(RESERVED_JOB_VARIABLE_SUFFIXES.map((suffix) => jobVariableNameProblem(`X${suffix}`))).toEqual(
      RESERVED_JOB_VARIABLE_SUFFIXES.map(() => 'reserved'),
    );
  });

  test('limits a job to 64 variables of 256 KiB in total', () => {
    expect(JOB_VARIABLE_LIMITS).toEqual({ perJob: 64, totalBytes: 262_144 });
  });

  test('reserves every name of the list', () => {
    expect(RESERVED_JOB_VARIABLE_NAMES.map(jobVariableNameProblem)).toEqual(
      RESERVED_JOB_VARIABLE_NAMES.map(() => 'reserved'),
    );
  });
});
