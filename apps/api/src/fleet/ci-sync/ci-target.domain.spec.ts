import {
  environmentLookupFor,
  isTemporary,
  nameLookupFor,
  gitlabValueProblem,
  forgeValueProblem,
  targetNameProblem,
  type CiSyncFailure,
  type CiTargetKind,
} from './ci-target.domain';

describe('isTemporary', () => {
  it.each([
    ['store_unavailable', true],
    ['provider_unreachable', true],
    ['provider_error', true],
    ['permission_missing', false],
    ['token_missing', false],
    ['token_invalid', false],
    ['destination_missing', false],
    ['already_exists', false],
    ['value_not_maskable', false],
    ['value_too_long', false],
    ['value_refused', false],
    ['name_reserved', false],
    ['hiding_unsupported', false],
  ] satisfies Array<[CiSyncFailure, boolean]>)('%s -> %s', (failure, expected) => {
    expect(isTemporary(failure)).toBe(expected);
  });
});

describe('targetNameProblem', () => {
  it.each([
    ['GITHUB_REPO', 'GITHUB_TOKEN', 'reserved'],
    ['GITHUB_REPO', 'github_value', 'reserved'],
    ['GITHUB_ENVIRONMENT', 'GitHub_Value', 'reserved'],
    ['GITHUB_REPO', 'GITHUB', null],
    ['GITHUB_REPO', 'MY_GITHUB_VALUE', null],
    ['GITHUB_ENVIRONMENT', 'DEPLOY_VALUE', null],
    ['GITLAB_PROJECT', 'GITHUB_TOKEN', null],
  ] satisfies Array<[CiTargetKind, string, 'reserved' | null]>)('%s %s -> %s', (kind, name, expected) => {
    expect(targetNameProblem(kind, name)).toBe(expected);
  });
});

describe('targetNameProblem on GitLab', () => {
  it.each([
    'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'BASH_FUNC_DEPLOY', 'CI_JOB_TOKEN', 'NPM_CONFIG_REGISTRY', 'PYTHONPATH',
    'GIT_CONFIG_GLOBAL', 'OPENSSL_CONF', 'GIT_SSL_NO_VERIFY',
  ])('refuses %s by its prefix, in either case', (name) => {
    expect(targetNameProblem('GITLAB_PROJECT', name)).toBe('reserved');
    expect(targetNameProblem('GITLAB_PROJECT', name.toLowerCase())).toBe('reserved');
  });

  it.each([
    // loader and shell
    'CI', 'PATH', 'HOME', 'SHELL', 'IFS', 'ENV', 'BASH_ENV', 'SHELLOPTS', 'BASHOPTS', 'PS4', 'PROMPT_COMMAND',
    'ZDOTDIR', 'GCONV_PATH', 'HOSTALIASES',
    // runtimes and build tools
    'NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED', 'PERL5OPT', 'PERL5LIB',
    'PERLLIB', 'PERL5DB', 'RUBYOPT', 'RUBYLIB', 'BUNDLE_GEMFILE', 'JAVA_TOOL_OPTIONS', 'JDK_JAVA_OPTIONS',
    '_JAVA_OPTIONS', 'CLASSPATH', 'MAVEN_OPTS', 'GRADLE_OPTS', 'GOFLAGS', 'RUSTFLAGS', 'RUSTC_WRAPPER',
    // git and ssh
    'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_ASKPASS', 'GIT_EXEC_PATH', 'GIT_PROXY_COMMAND', 'GIT_EXTERNAL_DIFF',
    'GIT_EDITOR', 'GIT_PAGER', 'GIT_TEMPLATE_DIR', 'GIT_DIR', 'GIT_WORK_TREE', 'SSH_ASKPASS', 'SSH_AUTH_SOCK',
    // network and trust
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE',
    'CURL_CA_BUNDLE', 'CURL_HOME', 'WGETRC', 'NETRC', 'DOCKER_HOST',
    // programs other tools start
    'PAGER', 'EDITOR', 'VISUAL', 'LESSOPEN', 'LESSCLOSE',
    // flags, config and hooks that run code
    'GIT_CLONE_EXTRA_FLAGS', 'GIT_FETCH_EXTRA_FLAGS', 'GIT_SUBMODULE_UPDATE_FLAGS', 'XDG_CONFIG_HOME', 'TAR_OPTIONS',
    'MAKEFILES', 'CARGO_BUILD_RUSTC_WRAPPER', 'DOTNET_STARTUP_HOOKS', 'PHPRC',
  ])('refuses %s, in either case', (name) => {
    expect(targetNameProblem('GITLAB_PROJECT', name)).toBe('reserved');
    expect(targetNameProblem('GITLAB_PROJECT', name.toLowerCase())).toBe('reserved');
  });

  it.each([
    'KUBECONFIG', 'GITLAB_TOKEN', 'DOCKER_AUTH_CONFIG', 'PIP_INDEX_URL', 'GIT_TOKEN', 'DEPLOY_VALUE', 'CIRCLE_VALUE',
    'MY_PATH', 'PATH_TO_APP', 'NODE_AUTH_TOKEN',
  ])('allows %s', (name) => {
    expect(targetNameProblem('GITLAB_PROJECT', name)).toBeNull();
  });

  it.each(['GITHUB_REPO', 'GITHUB_ENVIRONMENT'] satisfies CiTargetKind[])('%s accepts NODE_OPTIONS', (kind) => {
    expect(targetNameProblem(kind, 'NODE_OPTIONS')).toBeNull();
  });
});

describe('nameLookupFor', () => {
  it.each([
    ['GITHUB_REPO', 'Foo', 'FOO'],
    ['GITHUB_ENVIRONMENT', 'Foo', 'FOO'],
    ['GITLAB_PROJECT', 'Foo', 'Foo'],
  ] satisfies Array<[CiTargetKind, string, string]>)('%s %s -> %s', (kind, name, expected) => {
    expect(nameLookupFor(kind, name)).toBe(expected);
  });
});

describe('environmentLookupFor', () => {
  it.each([
    ['GITHUB_ENVIRONMENT', 'Prod', 'prod'],
    ['GITHUB_REPO', '', ''],
    ['GITHUB_REPO', 'Prod', ''],
    ['GITLAB_PROJECT', '*', '*'],
    ['GITLAB_PROJECT', 'Prod', 'Prod'],
  ] satisfies Array<[CiTargetKind, string, string]>)('%s "%s" -> "%s"', (kind, environment, expected) => {
    expect(environmentLookupFor(kind, environment)).toBe(expected);
  });
});

describe('gitlabValueProblem', () => {
  it.each([
    ['eight characters', 'a'.repeat(8), null],
    ['the longest value', 'a'.repeat(10_000), null],
    ['punctuation', 'p@ss:w.rd~+/=', null],
    ['seven characters', 'a'.repeat(7), 'value_not_maskable'],
    ['empty', '', 'value_not_maskable'],
    ['a space', 'abcd efgh', 'value_not_maskable'],
    ['a tab', 'abcd\tefgh', 'value_not_maskable'],
    ['a line break', 'abcdefgh\nijklmnop', 'value_not_maskable'],
    ['a trailing line break', 'abcdefgh\n', 'value_not_maskable'],
    ['a carriage return', 'abcdefgh\r', 'value_not_maskable'],
    ['too long', 'a'.repeat(10_001), 'value_too_long'],
  ] as const)('%s', (_label, value, expected) => {
    expect(gitlabValueProblem(value)).toBe(expected);
  });
});

describe('forgeValueProblem', () => {
  const LIMIT = 48 * 1024;

  it.each([
    ['48 KB', 'a'.repeat(LIMIT), null],
    ['one byte over', 'a'.repeat(LIMIT + 1), 'value_too_long'],
    ['over in bytes, not in characters', '\u00e9'.repeat(LIMIT / 2 + 1), 'value_too_long'],
    ['short, with line breaks', 'a\nb', null],
  ] as const)('on GitHub: %s', (_label, value, expected) => {
    expect(forgeValueProblem('GITHUB_REPO', value)).toBe(expected);
    expect(forgeValueProblem('GITHUB_ENVIRONMENT', value)).toBe(expected);
  });

  it('keeps the GitLab rules for a GitLab variable', () => {
    expect(forgeValueProblem('GITLAB_PROJECT', 'short')).toBe('value_not_maskable');
    expect(forgeValueProblem('GITLAB_PROJECT', 'a'.repeat(10_001))).toBe('value_too_long');
  });
});
