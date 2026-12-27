/**
 * Whether a name may be a job variable, masked or not. The API decides and refuses (`secret.domain.ts`, whose
 * lists these are; a spec holds them equal). The web asks only to say why a refusal happened.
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
]
export const RESERVED_JOB_VARIABLE_PREFIXES: readonly string[] = [
  'KODA_', 'NAX_', 'LD_', 'DYLD_', 'GIT_', 'PYTHON', 'BASH_FUNC_', 'NPM_CONFIG_', 'BUN_', 'PIP_', 'GH_', 'GLAB_', 'GITLAB_',
  'XDG_', 'OPENSSL_', 'CLAUDE_', 'CODEX_', 'NODE_',
]
export const RESERVED_JOB_VARIABLE_SUFFIXES: readonly string[] = ['_BASE_URL', '_API_BASE', '_API_URL']
export const ALLOWED_JOB_VARIABLE_NAMES: readonly string[] = ['KODA_API_KEY', 'NODE_ENV', 'NODE_AUTH_TOKEN']

const NAME_SHAPE = /^[A-Za-z_][A-Za-z0-9_]*$/

export function mayBeJobVariable(name: string): boolean {
  if (!NAME_SHAPE.test(name)) return false
  if (ALLOWED_JOB_VARIABLE_NAMES.includes(name)) return true
  const upper = name.toUpperCase()
  return !RESERVED_JOB_VARIABLE_NAMES.includes(upper)
    && !RESERVED_JOB_VARIABLE_PREFIXES.some((prefix) => upper.startsWith(prefix))
    && !RESERVED_JOB_VARIABLE_SUFFIXES.some((suffix) => upper.endsWith(suffix))
}
