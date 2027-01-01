/**
 * Operator release watch (US-004): an environment is a place where a repository's release runs, with
 * an address that answers its version. Koda reads the version at `versionField` and remembers what
 * it saw (`version`, `readAt`) and since when it is behind the latest stable release (`behindSince`).
 *
 * `watchedFrom` is when the environment was added (or the address or the field changed), so an
 * environment that was just pointed somewhere else has no unread history behind it. The repository's
 * own `releaseWatchDays` holds for its environments too.
 *
 * The Prisma mapping lives in `prisma-fleet-environment.repository.ts`.
 */
export const FLEET_ENVIRONMENT_REPOSITORY = Symbol('FLEET_ENVIRONMENT_REPOSITORY');

/** The most environments one installation keeps: the 101st create answers 409. */
export const FLEET_ENVIRONMENTS_MAX = 100;

/** `name` is 1 to 80 characters after trimming. */
export const ENVIRONMENT_NAME_MAX = 80;
/** `url` is 1 to 500 characters after trimming. */
export const ENVIRONMENT_URL_MAX = 500;
/** `versionField` is at most 100 characters. */
export const VERSION_FIELD_MAX = 100;
/** The field an environment answers its version at when the body names none. */
export const VERSION_FIELD_DEFAULT = 'version';
/** At most five dotted names in a field path. */
export const VERSION_FIELD_NAMES_MAX = 5;

/**
 * The shape of a `versionField`, as the OpenAPI schema documents it: one to five names of letters,
 * digits, hyphens and underscores, with dots between them (`version`, `build.version`).
 */
export const VERSION_FIELD_PATTERN = '^[A-Za-z0-9_-]+(\\.[A-Za-z0-9_-]+){0,4}$';

/** The characters one name of a field path may hold. */
const FIELD_NAME_CHARS: ReadonlySet<string> = new Set(
  'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_',
);

/** One name of a field path: letters, digits, hyphens and underscores, at least one character. */
function isFieldName(name: string): boolean {
  if (name.length === 0) return false;
  return [...name].every((char) => FIELD_NAME_CHARS.has(char));
}

/**
 * Whether a `versionField` the body sent may be stored: one to five dotted names, each of letters,
 * digits, hyphens and underscores, at most `VERSION_FIELD_MAX` characters, so `a..b` and a path of
 * six names are both refused. The route refuses the rest with 400 before the approval gate.
 */
export function isValidVersionField(value: string): boolean {
  if (value.length < 1 || value.length > VERSION_FIELD_MAX) return false;
  const names = value.split('.');
  if (names.length > VERSION_FIELD_NAMES_MAX) return false;
  return names.every(isFieldName);
}

/** One environment as the store keeps it. */
export interface FleetEnvironmentRecord {
  id: string;
  repoId: string;
  name: string;
  url: string;
  versionField: string;
  /** When the environment was added, or when its address or field last changed. */
  watchedFrom: Date;
  /** The last version koda read at the address; null before the first read. */
  version: string | null;
  readAt: Date | null;
  /** Since when the stored version is behind the latest stable release; null while it is not. */
  behindSince: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * One environment with the repository facts every answer carries: its `<owner>/<name>`, the project
 * that owns the repository (for the audit entry), the release-watch switch and the tag koda last saw.
 */
export interface FleetEnvironmentEntry extends FleetEnvironmentRecord {
  repoOwner: string;
  repoName: string;
  projectId: string;
  /** The repository's `releaseWatch` switch: whether koda watches this environment at all. */
  watching: boolean;
  /** The tag of the repository's stored release; null when koda has not read one. */
  releaseTag: string | null;
}

/** The repository facts a create needs before it writes: is it GitHub with an App installation? */
export interface FleetEnvironmentRepo {
  id: string;
  projectId: string;
  owner: string;
  name: string;
  provider: string;
  githubInstallationId: bigint | null;
  releaseWatch: boolean;
  releaseTag: string | null;
}

/** What `create` needs; the row's id and timestamps are the database's. */
export interface NewFleetEnvironment {
  repoId: string;
  name: string;
  url: string;
  versionField: string;
  watchedFrom: Date;
}

/**
 * What `update` changes. A change of `url` or `versionField` also clears `version`, `readAt` and
 * `behindSince` and moves `watchedFrom`, so the caller computes both and the store writes the patch
 * whole.
 */
export type FleetEnvironmentPatch = Partial<Pick<FleetEnvironmentRecord,
  'name' | 'url' | 'versionField' | 'watchedFrom' | 'version' | 'readAt' | 'behindSince'
>>;

export interface IFleetEnvironmentRepository {
  /** Every environment of a live project, by repository and then by name, at most the quota. */
  list(): Promise<FleetEnvironmentEntry[]>;
  /** One environment with its repository facts; null when no row has the id. */
  find(id: string): Promise<FleetEnvironmentEntry | null>;
  /**
   * The same row behind a row lock, or null when it is gone. Call only inside `txManager.run`: the
   * release-watch pass locks this same row before it stores a version, so a change of the address
   * and a read of it serialize.
   */
  lock(id: string): Promise<FleetEnvironmentEntry | null>;
  /** The repository a create names, with the two facts the refusal and the audit need. */
  findRepo(repoId: string): Promise<FleetEnvironmentRepo | null>;
  /** Every environment of the installation, so a create knows whether the quota is spent. */
  count(): Promise<number>;
  /**
   * Serializes the `FLEET_ENVIRONMENTS_MAX` quota. A create counts and inserts inside one
   * transaction that takes this lock first, so two concurrent creates cannot both read 99 and leave
   * 101 rows. Call only inside `txManager.run`.
   */
  lockQuota(): Promise<void>;
  /** Throws P2002 on a name the repository already has. */
  create(data: NewFleetEnvironment): Promise<FleetEnvironmentEntry>;
  /** Answers the updated row, or null when the row no longer exists. */
  update(id: string, patch: FleetEnvironmentPatch): Promise<FleetEnvironmentEntry | null>;
  /** Hard-deletes one row; true when a row was deleted. */
  delete(id: string): Promise<boolean>;
}
