import { isBehind, parseVersion } from './release-version';

export const RELEASE_WATCH_REPOSITORY = Symbol('RELEASE_WATCH_REPOSITORY');

/** A repository in the watch period this pass read, before any forge request. */
export interface WatchedReleaseRepo {
  id: string;
  owner: string;
  name: string;
  defaultBranch: string;
  githubInstallationId: bigint;
  enabledAt: Date | null;
}

/** The last complete observation of one repository, including a repository with no stable tag. */
export interface RepoReleaseRecord {
  repoId: string;
  tag: string | null;
  taggedAt: Date | null;
  unreleasedCommits: number;
  oldestUnreleasedAt: Date | null;
  checkedAt: Date;
}

/** What the stored release of a repository says about being behind; null when koda has stored none. */
export interface StoredRelease {
  tag: string | null;
  taggedAt: Date | null;
}

/** One environment of a watched repository, as the pass listed it before its address was read. */
export interface WatchedEnvironment {
  id: string;
  /** The address as the pass read it: a change during the read fences the write. */
  url: string;
  versionField: string;
}

/** The environment row as the write transaction reads it back, behind a row lock. */
export interface StoredEnvironment {
  id: string;
  url: string;
  versionField: string;
  behindSince: Date | null;
}

/** What one successful read of an environment's address stores. */
export interface EnvironmentVersion {
  version: string;
  readAt: Date;
  behindSince: Date | null;
}

export interface ReleaseRepoPage {
  afterId: string | null;
  take: number;
}

/** US-008: why an environment of a watched repository is reported. */
export const UNDEPLOYED_STATES = ['behind', 'unread'] as const;
export type UndeployedState = (typeof UNDEPLOYED_STATES)[number];

/** US-008: one watched repository whose work has waited `releaseWatchDays` for a stable release. */
export interface UnreleasedWork {
  repoId: string;
  owner: string;
  name: string;
  defaultBranch: string;
  projectSlug: string;
  /** The stable tag of the repository; never null here. */
  tag: string;
  /** Commits the release does not carry; never zero here. */
  commits: number;
  /** The oldest commit the release does not carry: the `since` of the item. */
  oldestUnreleasedAt: Date;
}

/** US-008: one environment of a watched repository that is behind or whose version was not read. */
export interface UndeployedRelease {
  environmentId: string;
  environmentName: string;
  repoId: string;
  owner: string;
  name: string;
  projectSlug: string;
  state: UndeployedState;
  version: string | null;
  /** The release koda last stored for the repository; null when it stored none. */
  tag: string | null;
  /** `behindSince` while behind, the time the unread rule counts from while unread. */
  since: Date;
}

/**
 * Since when an environment is behind the release koda last stored.
 *
 * Null while the environment is level with the release, or when there is no stable release to
 * compare with: a repository whose tags are all prereleases never reports an environment behind.
 * A version that is still behind after a newer release keeps the day it fell behind, so a second
 * release does not start the days again; only catching up clears it.
 */
export function behindSinceOf(
  version: string,
  release: StoredRelease | null,
  stored: Date | null,
  now: Date,
): Date | null {
  const seen = parseVersion(version);
  if (seen === null || release === null) return null;
  const latest = release.tag === null ? null : parseVersion(release.tag);
  if (latest === null || latest.prerelease !== null) return null;
  if (!isBehind(seen, latest)) return null;
  if (stored !== null) return stored;
  const taggedAt = release.taggedAt;
  // The earlier of the tag's date and now: a release tagged after this pass's clock cannot start a
  // wait in the future.
  return taggedAt !== null && taggedAt.getTime() < now.getTime() ? taggedAt : now;
}

/** Module-private store. The caller holds a transaction across lockWatchedRepo and storeRelease. */
export interface IReleaseWatchRepository {
  listWatchedRepos(page: ReleaseRepoPage): Promise<WatchedReleaseRepo[]>;
  lockWatchedRepo(repoId: string): Promise<WatchedReleaseRepo | null>;
  /**
   * The watch of one repository as it stands now, read without a row lock, or null when the
   * repository is no longer watched. It decides whether the pass may still call an environment's
   * address: a watch that ended while GitHub was read sends no request to any of them.
   */
  readWatchedRepo(repoId: string): Promise<WatchedReleaseRepo | null>;
  storeRelease(record: RepoReleaseRecord): Promise<void>;
  /** The environments of one repository, by name, read after its release was stored. */
  listEnvironments(repoId: string): Promise<WatchedEnvironment[]>;
  /**
   * The environment row behind a row lock, or null when the row is gone. Call inside
   * `txManager.run`, after `lockWatchedRepo`.
   */
  readEnvironment(id: string): Promise<StoredEnvironment | null>;
  /** The release koda last stored for the repository, or null when it has stored none. */
  readRelease(repoId: string): Promise<StoredRelease | null>;
  /** The version one read answered, with the date it is behind since. The row must exist. */
  storeEnvironmentVersion(id: string, version: EnvironmentVersion): Promise<void>;
  /**
   * US-008: the watched repositories whose unreleased work waited their `releaseWatchDays`, oldest
   * first, at most `limit`. `projectId: null` is the whole fleet.
   */
  listUnreleased(projectId: string | null, now: Date, limit: number): Promise<UnreleasedWork[]>;
  /** US-008: the environments of watched repositories that are behind or unread, oldest first, at most `limit`. */
  listUndeployed(projectId: string | null, now: Date, limit: number): Promise<UndeployedRelease[]>;
  /** US-008: whether a watched repository went `staleBefore` without a check of its release. */
  staleWatchedRepoExists(projectId: string | null, staleBefore: Date): Promise<boolean>;
}
