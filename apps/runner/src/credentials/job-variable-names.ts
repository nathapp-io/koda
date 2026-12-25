/**
 * Which names a job variable may use. The API refuses the same names when a secret is saved
 * (`apps/api/src/fleet/secrets/secret.domain.ts`); the runner holds its own copy because it is the process
 * that sets them, outside the sandbox. The well-known names that make a loader, shell, git or runtime run code,
 * redirect traffic, change which certificates are trusted or replace a tool's configuration are refused. This is
 * not a complete list of every variable some tool reads: a value is still only as trusted as the people allowed
 * to create secrets. Names are compared in upper case.
 */
export const RESERVED_JOB_VARIABLE_NAMES: readonly string[] = [
  'PATH', 'HOME', 'SHELL', 'USER', 'TMPDIR', 'IFS',
  'ENV', 'BASH_ENV', 'SHELLOPTS', 'BASHOPTS', 'PS4', 'PROMPT_COMMAND',
  'GCONV_PATH', 'NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED',
  'PERL5OPT', 'PERL5LIB', 'RUBYOPT', 'RUBYLIB', 'JAVA_TOOL_OPTIONS',
  'SSH_ASKPASS', 'SSH_AUTH_SOCK', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'XDG_CONFIG_HOME',
  'GH_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_TOKEN', 'GITLAB_TOKEN', 'GL_TOKEN',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
  'GL_HOST', 'JDK_JAVA_OPTIONS', '_JAVA_OPTIONS', 'ZDOTDIR',
  'LESS', 'LESSOPEN', 'LESSCLOSE', 'LESSKEY', 'LESSKEYIN', 'LESSSECURE', 'SSLKEYLOGFILE',
  'EDITOR', 'VISUAL', 'PAGER', 'MANPAGER', 'BROWSER', 'CURL_HOME', 'WGETRC', 'NETRC', 'PERL5DB', 'PERLLIB',
  'TMP', 'TEMP', 'LOGNAME', 'PWD', 'OLDPWD', 'CDPATH', 'HOSTALIASES', 'LOCALDOMAIN', 'RES_OPTIONS', 'TZDIR',
  'NLSPATH', 'TERMINFO', 'TERMCAP', 'INPUTRC', 'MAIL', 'MAILPATH', 'HISTFILE', 'FPATH',
  'DOCKER_HOST', 'DOCKER_CONFIG', 'KUBECONFIG', 'AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE',
  'GOFLAGS', 'GOPATH', 'GOROOT', 'CARGO_HOME', 'RUSTUP_HOME', 'RUSTFLAGS', 'RUSTC_WRAPPER',
  'MAVEN_OPTS', 'GRADLE_OPTS', 'GRADLE_USER_HOME', 'JAVA_HOME', 'CLASSPATH', 'COMPOSER_HOME', 'GEM_HOME', 'GEM_PATH',
  'BUNDLE_GEMFILE', 'YARN_RC_FILENAME', 'COREPACK_HOME', 'PNPM_HOME', 'DENO_DIR',
];
export const RESERVED_JOB_VARIABLE_PREFIXES: readonly string[] = [
  'KODA_', 'NAX_', 'LD_', 'DYLD_', 'GIT_', 'PYTHON', 'BASH_FUNC_', 'NPM_CONFIG_', 'BUN_', 'PIP_', 'GH_', 'GLAB_', 'GITLAB_',
  'XDG_', 'OPENSSL_', 'CLAUDE_', 'CODEX_', 'NODE_',
];
/** A name ending in one of these points a client at another server. */
export const RESERVED_JOB_VARIABLE_SUFFIXES: readonly string[] = ['_BASE_URL', '_API_BASE', '_API_URL'];
/** The reserved-looking names a job is meant to receive from a secret; matched as written. */
export const ALLOWED_JOB_VARIABLE_NAMES: readonly string[] = ['KODA_API_KEY', 'NODE_ENV', 'NODE_AUTH_TOKEN'];

const NAME_MAX_LENGTH = 128;
const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The most one job may receive: variables, and the bytes of all of them together. */
export const JOB_VARIABLE_LIMITS = { perJob: 64, totalBytes: 262_144 } as const;

/** `shape` for a name no variable may have; `reserved` for one a job variable may not use. */
export function jobVariableNameProblem(name: string): 'shape' | 'reserved' | null {
  if (name.length > NAME_MAX_LENGTH || !NAME_PATTERN.test(name)) return 'shape';
  if (ALLOWED_JOB_VARIABLE_NAMES.includes(name)) return null;
  const upper = name.toUpperCase();
  const reserved =
    RESERVED_JOB_VARIABLE_NAMES.includes(upper) ||
    RESERVED_JOB_VARIABLE_PREFIXES.some((prefix) => upper.startsWith(prefix)) ||
    RESERVED_JOB_VARIABLE_SUFFIXES.some((suffix) => upper.endsWith(suffix));
  return reserved ? 'reserved' : null;
}
