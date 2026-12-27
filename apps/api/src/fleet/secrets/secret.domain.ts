import { randomBytes } from 'node:crypto';
import type { IPageResult } from '@nathapp/nestjs-data';
import type { IPageOption } from '@nathapp/nestjs-common';
import type { SecretLevel } from '../../config/secret-stores.config';

/**
 * Secret metadata domain. A row says which store holds a secret's value and under what key; koda's
 * database holds no value and no ciphertext. The Prisma mapping lives in `prisma-secret.repository.ts`.
 */
export const SECRET_REPOSITORY = Symbol('SECRET_REPOSITORY');

/** `Secret.scope` values. A String column: Prisma enums are not used (common/enums.ts rule). */
export const SECRET_SCOPES = ['GLOBAL', 'PROJECT', 'REPO'] as const;
export type SecretScope = (typeof SECRET_SCOPES)[number];

/** How a secret's value may reach a job; stored as a JSON array of these names. */
export const SECRET_DELIVERIES = ['JOB_VARIABLE', 'MASKED_VARIABLE', 'CI_SECRET'] as const;
export type SecretDelivery = (typeof SECRET_DELIVERIES)[number];

export const SECRET_NAME_MAX_LENGTH = 128;
export const SECRET_VALUE_MAX_LENGTH = 16384;

/** One shape for every secret, so adding a job-variable delivery later never needs a rename. */
export const SECRET_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The deliveries that can be chosen now. */
export const AVAILABLE_DELIVERIES: readonly SecretDelivery[] = SECRET_DELIVERIES;

const DELIVERIES_BY_LEVEL: Readonly<Record<SecretLevel, readonly SecretDelivery[]>> = {
  LOW: ['JOB_VARIABLE'],
  STANDARD: ['MASKED_VARIABLE', 'CI_SECRET'],
  HIGH: [],
};

export function deliveriesAllowedFor(level: SecretLevel): readonly SecretDelivery[] {
  return DELIVERIES_BY_LEVEL[level];
}

/**
 * Job variables a secret may not take, compared in upper case. A job variable is set on a process outside
 * the sandbox, so the well-known names that make a loader, shell, git or runtime run code, redirect traffic,
 * change which certificates are trusted or replace a tool's configuration are refused. This is not a complete
 * list of every variable some tool reads: a value is still only as trusted as the people allowed to create
 * secrets. The forge ones are the runner's credential variables
 * (`apps/runner/src/credentials/credential-env.ts`). The runner holds the same rule
 * (`apps/runner/src/credentials/job-variable-names.ts`).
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

/** `shape` for a name no secret may have; `reserved` for one a job variable may not use. */
export function jobVariableNameProblem(name: string): 'shape' | 'reserved' | null {
  if (name.length > SECRET_NAME_MAX_LENGTH || !SECRET_NAME_PATTERN.test(name)) return 'shape';
  if (ALLOWED_JOB_VARIABLE_NAMES.includes(name)) return null;
  const upper = name.toUpperCase();
  const reserved =
    RESERVED_JOB_VARIABLE_NAMES.includes(upper) ||
    RESERVED_JOB_VARIABLE_PREFIXES.some((prefix) => upper.startsWith(prefix)) ||
    RESERVED_JOB_VARIABLE_SUFFIXES.some((suffix) => upper.endsWith(suffix));
  return reserved ? 'reserved' : null;
}

/** The most one job may receive: variables, and the bytes of all of them together. */
export const JOB_VARIABLE_LIMITS = { perJob: 64, totalBytes: 262_144 } as const;

/**
 * The most rows one scope's read takes. A name is unique within each of the three scopes, so a read that
 * reaches this holds more names than one job may receive.
 */
export const DELIVERABLE_ROWS_MAX = JOB_VARIABLE_LIMITS.perJob * 3 + 1;

/** The most scopes one availability read takes. */
export const JOB_VARIABLE_SCOPES_MAX = 200;

/** What a job's variables are resolved for: its project, and its repo when it has one. */
export interface JobVariableScope {
  projectId: string;
  repoId: string | null;
}

/** A new store key for one version of a value; the random part keeps two writers apart. */
export function newStoreKey(level: SecretLevel, secretId: string, version: number): string {
  return `${level.toLowerCase()}/${secretId}/${version}-${randomBytes(4).toString('hex')}`;
}

/** How many of a deleted repo's values are read for clean-up. */
export const REPO_VALUE_REFS_MAX = 1000;

/** Where one value lives: what a best-effort delete needs, and nothing of the value. */
export interface SecretValueRef {
  secretId: string;
  storeId: string;
  storeKey: string;
}

/** Hard cap on one page of secrets (api-data rule: a management list is a bounded read). */
export const SECRET_PAGE_SIZE_MAX = 200;

export interface Secret {
  id: string;
  scope: SecretScope;
  /** Computed from `scope`: `global`, `project:<projectId>` or `repo:<repoId>`. */
  scopeKey: string;
  projectId: string | null;
  /** A REPO row carries its repo's project in `projectId` as well, which the project list reads. */
  repoId: string | null;
  name: string;
  /** Fixed at creation. */
  level: SecretLevel;
  deliveries: SecretDelivery[];
  /** Where a masked value may be sent; empty when the secret is not masked. */
  maskHosts: string[];
  /** The store that holds the current value. */
  storeId: string;
  /** Opaque key of the current value in that store. */
  storeKey: string;
  version: number;
  createdById: string;
  updatedById: string;
  disabledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface NewSecret {
  /** Supplied by the caller, so the store key can be built before the insert. */
  id: string;
  scope: SecretScope;
  projectId?: string | null;
  repoId?: string | null;
  name: string;
  level: SecretLevel;
  deliveries: SecretDelivery[];
  maskHosts: string[];
  storeId: string;
  storeKey: string;
  createdById: string;
}

export interface SecretPatch {
  scope?: SecretScope;
  projectId?: string | null;
  repoId?: string | null;
  deliveries?: SecretDelivery[];
  maskHosts?: string[];
  storeId?: string;
  storeKey?: string;
  version?: number;
  updatedById?: string;
  disabledAt?: Date | null;
}

export interface ISecretRepository {
  findById(id: string): Promise<Secret | null>;
  /** Locks the row for the lifetime of the caller's transaction, then returns its current version. */
  lockById(id: string): Promise<Secret | null>;
  /** The project a fleet repo belongs to, or null when there is no such repo. */
  findRepoProject(repoId: string): Promise<string | null>;
  /** One bounded page of GLOBAL rows. */
  listGlobal(page: IPageOption): Promise<IPageResult<Secret>>;
  /** One bounded page of a project's own scopes: its PROJECT rows and the REPO rows of its repos. */
  listForProject(projectId: string, page: IPageOption): Promise<IPageResult<Secret>>;
  /**
   * The enabled LOW job-variable and STANDARD masked-variable rows of the GLOBAL, project and repo scopes, by
   * name then id, at most `DELIVERABLE_ROWS_MAX` of them. Empty when the project is deleted or unknown.
   */
  listDeliverable(scope: JobVariableScope): Promise<Secret[]>;
  /**
   * The names of the enabled LOW job-variable rows of each scope (masked rows are not counted), read at once for at
   * most `JOB_VARIABLE_SCOPES_MAX` of them. A scope of a deleted or unknown project has no entry.
   */
  listDeliverableNames(
    scopes: ReadonlyArray<JobVariableScope>,
  ): Promise<Array<{ scope: JobVariableScope; names: string[] }>>;
  /** Throws P2002 on a duplicate (scopeKey, name). */
  insert(data: NewSecret): Promise<Secret>;
  /**
   * Answers the updated row, or null when the row no longer exists. A scope change recomputes
   * `scopeKey` and throws P2002 when the name is taken at the target scope.
   */
  patch(id: string, patch: SecretPatch): Promise<Secret | null>;
  /** Hard-deletes one row; true when a row was deleted. */
  remove(id: string): Promise<boolean>;
  /**
   * The values of a repo's REPO rows, at most `REPO_VALUE_REFS_MAX` of them. Locks those rows for the
   * lifetime of the caller's transaction.
   */
  listValueRefsOfRepoForUpdate(repoId: string): Promise<SecretValueRef[]>;
  /** How many rows of `level` are held by a store other than `boundStoreId`. */
  countOffBoundStore(level: SecretLevel, boundStoreId: string): Promise<number>;
}
