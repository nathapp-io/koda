/**
 * CI targets: the places a stored secret is copied to, and a repo's GitLab sync credential. No row holds
 * a value or a token. The Prisma mapping lives in `prisma-ci-target.repository.ts`.
 */
export const CI_TARGET_REPOSITORY = Symbol('CI_TARGET_REPOSITORY');

/** `SecretCiTarget.kind` values. A String column: Prisma enums are not used (common/enums.ts rule). */
export const CI_TARGET_KINDS = ['GITHUB_REPO', 'GITHUB_ENVIRONMENT', 'GITLAB_PROJECT'] as const;
export type CiTargetKind = (typeof CI_TARGET_KINDS)[number];

/** Where one copy lives on a forge, with what a client needs to reach it. */
export type CiDestination =
  | {
      kind: 'GITHUB_REPO' | 'GITHUB_ENVIRONMENT';
      installationId: bigint;
      owner: string;
      repo: string;
      /** Empty for a repository secret. */
      environment: string;
      name: string;
    }
  | {
      kind: 'GITLAB_PROJECT';
      apiBase: string;
      projectId: number;
      /** The repo's GitLab sync token, supplied by the caller. */
      token: string;
      name: string;
      protected: boolean;
    };

/** Why a copy could not be brought up to date: a fixed word, never text from a forge. */
export const CI_SYNC_FAILURES = [
  // temporary: retried
  'store_unavailable', 'provider_unreachable', 'provider_error',
  // permanent: wait for a person
  'permission_missing', 'token_missing', 'token_invalid', 'destination_missing',
  'already_exists', 'value_not_maskable', 'value_too_long', 'hiding_unsupported',
  // GitLab refused a write and did not say why
  'value_refused',
  // the name can change how CI jobs run, so nothing is written under it
  'name_reserved',
  // the repo's project was deleted, so nothing more is written there; removals go on
  'project_deleted',
  // answered only when a GitLab sync token is saved, never by a sync
  'token_scope_missing',
] as const;
export type CiSyncFailure = (typeof CI_SYNC_FAILURES)[number];

export const TEMPORARY_FAILURES: readonly CiSyncFailure[] = [
  'store_unavailable', 'provider_unreachable', 'provider_error',
];

/**
 * Permanent words that only a write ends in, never a removal. One on a row says nothing about whether its copy
 * can be taken back, so the sweep still does that. A word a removal can end in does not belong here: the sweep
 * would then try a refused removal for ever.
 */
export const WRITE_ONLY_FAILURES: readonly CiSyncFailure[] = [
  'already_exists', 'value_not_maskable', 'value_too_long', 'hiding_unsupported', 'value_refused',
  'name_reserved', 'project_deleted',
];

/** A temporary failure is told to people once it has lasted this long. */
export const CI_SYNC_TEMPORARY_GRACE_MS = 15 * 60_000;
/** The most failed targets one dashboard load reads. */
export const CI_FAILED_TARGETS_MAX = 200;

export function isTemporary(failure: CiSyncFailure): boolean {
  return TEMPORARY_FAILURES.includes(failure);
}

const GITLAB_RESERVED_PREFIXES = [
  'LD_', 'DYLD_', 'BASH_FUNC_', 'CI_', 'NPM_CONFIG_', 'PYTHON', 'GIT_CONFIG', 'GIT_SSL_', 'OPENSSL_',
] as const;

const GITLAB_RESERVED_NAMES: ReadonlySet<string> = new Set([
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
]);

/**
 * Names koda does not write, compared in upper case. GitHub refuses a secret whose name starts with `GITHUB_`.
 * GitLab puts every variable into the environment of each job that may read it, so some names change how the job
 * runs. That list is not every variable some tool reads: a value is only as trusted as the people who may change
 * the project's secrets.
 */
export function targetNameProblem(kind: CiTargetKind, name: string): 'reserved' | null {
  const upper = name.toUpperCase();
  if (kind !== 'GITLAB_PROJECT') return upper.startsWith('GITHUB_') ? 'reserved' : null;
  const reserved = GITLAB_RESERVED_NAMES.has(upper)
    || GITLAB_RESERVED_PREFIXES.some((prefix) => upper.startsWith(prefix));
  return reserved ? 'reserved' : null;
}

/** GitHub secret names are case-insensitive; GitLab variable keys are not. */
export function nameLookupFor(kind: CiTargetKind, name: string): string {
  return kind === 'GITLAB_PROJECT' ? name : name.toUpperCase();
}

/** GitHub environment names are case-insensitive; a repository secret has no environment. */
export function environmentLookupFor(kind: CiTargetKind, environment: string): string {
  if (kind === 'GITHUB_REPO') return '';
  return kind === 'GITHUB_ENVIRONMENT' ? environment.toLowerCase() : environment;
}

const GITLAB_MASKED_MIN_LENGTH = 8;
const GITLAB_VALUE_MAX_LENGTH = 10_000;

/** A GitLab variable is masked: one unbroken run of at least 8 characters, within GitLab's size limit. */
export function gitlabValueProblem(value: string): 'value_not_maskable' | 'value_too_long' | null {
  if (value.length < GITLAB_MASKED_MIN_LENGTH || /\s/.test(value)) return 'value_not_maskable';
  return value.length > GITLAB_VALUE_MAX_LENGTH ? 'value_too_long' : null;
}

/** GitHub's limit on a secret, in UTF-8 bytes. */
const GITHUB_VALUE_MAX_BYTES = 48 * 1024;

/** What can be said of a value for a kind of target before any request. */
export function forgeValueProblem(kind: CiTargetKind, value: string): 'value_not_maskable' | 'value_too_long' | null {
  if (kind === 'GITLAB_PROJECT') return gitlabValueProblem(value);
  return Buffer.byteLength(value, 'utf8') > GITHUB_VALUE_MAX_BYTES ? 'value_too_long' : null;
}

/** The most targets one read of a secret's targets takes. */
export const CI_TARGET_LIST_MAX = 200;

/** A GitHub environment name may not be longer. */
export const CI_ENVIRONMENT_MAX_LENGTH = 255;
/** The most targets of one secret that are not being removed. */
export const CI_TARGETS_PER_SECRET_MAX = 50;

/**
 * The project an activity or audit entry about a target is filed under: the repo's, except for a GLOBAL
 * secret, of which a member of that project must not learn.
 */
export function recordProjectOf(target: Pick<CiTarget, 'globalSecret'>, repo: { projectId: string }): string | null {
  return target.globalSecret ? null : repo.projectId;
}

/** What a person is told about one copy. */
export const CI_TARGET_STATES = ['removing', 'failed', 'off', 'synced', 'pending'] as const;
export type CiTargetState = (typeof CI_TARGET_STATES)[number];

/** The forge holds the secret's current value, confirmed, and nothing failed since. */
export function isUpToDate(
  target: Pick<CiTarget, 'syncedRevision' | 'revision' | 'syncedVersion' | 'lastError'>,
  version: number,
): boolean {
  return target.syncedRevision === target.revision && target.syncedVersion === version && target.lastError === null;
}

export type CiTargetCounts = Record<CiTargetState, number>;
export const NO_CI_TARGETS: Readonly<CiTargetCounts> = Object.freeze({
  synced: 0, pending: 0, failed: 0, off: 0, removing: 0,
});

/** What of a target decides its state. */
export type CiTargetStateFields = Pick<
  CiTarget,
  'removing' | 'lastError' | 'managed' | 'revision' | 'syncedRevision' | 'syncedVersion'
>;

/** Targets of one secret that agree in everything that decides their state. */
export type CiTargetStateGroup = CiTargetStateFields & { secretId: string; count: number };

/** The order of the checks is the rule: the first that holds names the state. */
export function ciTargetState(target: CiTargetStateFields, secret: { version: number; disabledAt: Date | null }): CiTargetState {
  if (target.removing) return 'removing';
  if (target.lastError !== null) return 'failed';
  // Disabled and no copy of koda's left on the forge.
  if (secret.disabledAt !== null && !target.managed) return 'off';
  return isUpToDate(target, secret.version) ? 'synced' : 'pending';
}

export interface CiTarget {
  id: string;
  /** Null once the secret is deleted and the forge copy is still to be removed. */
  secretId: string | null;
  repoId: string;
  kind: CiTargetKind;
  /** GitHub environment name; `*` for GitLab; empty for a repository secret. */
  environment: string;
  /** `environmentLookupFor(kind, environment)`: part of what makes a destination unique. */
  environmentLookup: string;
  /** As sent to the forge. */
  name: string;
  /** `nameLookupFor(kind, name)`: part of what makes a destination unique. */
  nameLookup: string;
  /** GitLab only. */
  protected: boolean;
  /** Cleared after the first successful push. */
  replaceExisting: boolean;
  /** koda owns this copy; set just before its first push. */
  managed: boolean;
  /** Raised by every change to what the forge should hold. */
  revision: number;
  removing: boolean;
  /**
   * With `syncedRevision`, what the last confirmed forge write held. Both are cleared before any forge write,
   * so a row never reads as synced while one is unconfirmed.
   */
  syncedVersion: number | null;
  syncedRevision: number | null;
  syncedAt: Date | null;
  /** GitHub only. */
  forgeUpdatedAt: Date | null;
  lastError: CiSyncFailure | null;
  lastErrorAt: Date | null;
  /** The revision `lastError` was recorded for. */
  failedRevision: number | null;
  /** When the copy went from no error to an error. Kept while it stays failed, whatever the word. */
  failingSince: Date | null;
  /**
   * The secret is a GLOBAL one (a scope never changes to or from GLOBAL). Kept here for once the secret is
   * deleted: decides who may learn of the copy.
   */
  globalSecret: boolean;
  /** One reconciler at a time per target. */
  leaseUntil: Date | null;
  createdById: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface NewCiTarget {
  secretId: string;
  repoId: string;
  kind: CiTargetKind;
  environment: string;
  name: string;
  protected?: boolean;
  replaceExisting?: boolean;
  globalSecret?: boolean;
  createdById: string;
}

/** What a new request takes over from a row whose removal it overtakes; the destination stays the same one. */
export type CiTargetReuse = Omit<NewCiTarget, 'repoId' | 'kind'> & { protected: boolean; replaceExisting: boolean };

/** The destination columns are fixed at creation; the lease has its own two methods. */
export type CiTargetPatch = Partial<
  Pick<
    CiTarget,
    | 'protected' | 'replaceExisting' | 'managed' | 'revision' | 'removing'
    | 'syncedVersion' | 'syncedRevision' | 'syncedAt' | 'forgeUpdatedAt' | 'lastError' | 'lastErrorAt'
    | 'failedRevision' | 'failingSince'
  >
>;

/** A target whose copy could not be brought up to date, with what says who may be told. No value. */
export interface CiFailedTarget {
  id: string;
  /** Null once the secret is deleted. */
  secretId: string | null;
  targetName: string;
  secretName: string | null;
  /** Null for a GLOBAL secret, and once the secret is deleted. */
  secretProjectId: string | null;
  secretProjectSlug: string | null;
  globalSecret: boolean;
  /** `owner/name`. */
  repo: string;
  repoProjectId: string;
  repoProjectSlug: string;
  failure: CiSyncFailure;
  failingSince: Date | null;
}

export interface CiFailedTargetQuery {
  /** Null reads every project's; a project reads its own secrets, and the copies left behind in its repos. */
  projectId: string | null;
  /** A temporary failure counts only when it began no later than this. */
  temporarySince: Date;
  limit: number;
}

/** A repo's GitLab sync token, as metadata: the token itself is in the standard store. */
export interface CiCredential {
  repoId: string;
  storeId: string;
  storeKey: string;
  username: string;
  expiresAt: Date | null;
  invalidAt: Date | null;
  /** When the token was last saved. */
  savedAt: Date;
  updatedById: string;
}

/** The repos a count of targets looks outside of: one repo, or all of a project's. */
export type CiTargetRepos = { repoId: string } | { projectId: string };

export interface ICiTargetRepository {
  findById(id: string): Promise<CiTarget | null>;
  /** Locks the row for the lifetime of the caller's transaction, then returns its current version. */
  lockById(id: string): Promise<CiTarget | null>;
  /** A secret's targets, those being removed last and each group oldest first, at most `CI_TARGET_LIST_MAX`. */
  listBySecret(secretId: string): Promise<CiTarget[]>;
  /** The target at a destination, with `environment` and `name` as written: their case rules apply here. */
  findByDestination(repoId: string, kind: CiTargetKind, environment: string, name: string): Promise<CiTarget | null>;
  /**
   * Hands a row whose removal is pending to a new request: no longer `removing`, no failure, nothing synced,
   * the revision raised. `managed` stays: a copy of koda's may still be there. Call it with the row locked.
   */
  reuse(id: string, data: CiTargetReuse): Promise<CiTarget>;
  /**
   * A repo's targets whose last failure is one of these, in id order: at most `CI_TARGET_LIST_MAX` of them,
   * those after `afterId` when given.
   */
  listByRepoFailed(
    repoId: string,
    failures: readonly CiSyncFailure[],
    afterId?: string,
  ): Promise<Array<Pick<CiTarget, 'id' | 'repoId'>>>;
  /** How many of a secret's targets that are not `removing` point at a repo other than these. */
  countLiveBySecret(secretId: string, outside?: CiTargetRepos): Promise<number>;
  /**
   * Raises the revision of every target of the secret that is not `removing`, applying `patch` to it, and
   * answers those rows. Locks them in id order for the lifetime of the caller's transaction.
   */
  reviseLiveBySecret(secretId: string, patch: Pick<CiTargetPatch, 'removing'>): Promise<Array<Pick<CiTarget, 'id' | 'repoId'>>>;
  /** These secrets' targets, counted by everything that decides their state; in one query. */
  groupStatesBySecrets(secretIds: readonly string[]): Promise<CiTargetStateGroup[]>;
  /** The failed targets a dashboard may show, the longest failing first, at most `query.limit`. */
  listFailing(query: CiFailedTargetQuery): Promise<CiFailedTarget[]>;
  /** Deletes every target of the secret that is not `removing`, locked in id order; answers how many. */
  removeLiveBySecret(secretId: string): Promise<number>;
  /** Throws P2002 on a destination that already has a target. */
  insert(data: NewCiTarget): Promise<CiTarget>;
  /** Answers the updated row, or null when the row no longer exists. */
  patch(id: string, patch: CiTargetPatch): Promise<CiTarget | null>;
  /** Hard-deletes one row; true when a row was deleted. */
  remove(id: string): Promise<boolean>;
  /** The project a fleet repo belongs to, or null when there is no such repo. */
  findRepoProject(repoId: string): Promise<string | null>;
  /**
   * The targets left behind since `before`, the longest untouched first: a temporary failure that old, a
   * removal not finished, a target of a secret still delivered to CI that is not up to date and has no permanent
   * failure, and a copy of a secret no longer delivered that is still koda's, unless its failure is one a
   * removal can end in.
   */
  listSweepable(before: Date, limit: number): Promise<Array<Pick<CiTarget, 'id' | 'repoId'>>>;
  /** Takes the lease until `until`; false when the row is gone or another lease has not passed at `now`. */
  claimLease(id: string, now: Date, until: Date): Promise<boolean>;
  /** Gives back the lease taken until `until`; a lease taken since by another holder stays. */
  releaseLease(id: string, until: Date): Promise<void>;
  findCredential(repoId: string): Promise<CiCredential | null>;
  /** How many repos' sync tokens are held by a store other than `storeId`. */
  countCredentialsOutsideStore(storeId: string): Promise<number>;
  /**
   * Waits until no other transaction is writing this repo's credential, and holds that until the caller's
   * transaction ends. It covers the first save, when there is no row to lock.
   */
  serializeCredentialWrites(repoId: string): Promise<void>;
  /** Locks the row for the lifetime of the caller's transaction, then returns its current version. */
  lockCredential(repoId: string): Promise<CiCredential | null>;
  upsertCredential(data: CiCredential): Promise<CiCredential>;
  /** Marks the row only while it still holds `storeKey`: a token saved since is left as it is. */
  markCredentialInvalid(repoId: string, storeKey: string, at: Date): Promise<void>;
  /** True when a row was deleted. */
  removeCredential(repoId: string): Promise<boolean>;
}
