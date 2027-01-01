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

export interface ReleaseRepoPage {
  afterId: string | null;
  take: number;
}

/** Module-private store. The caller holds a transaction across lockWatchedRepo and storeRelease. */
export interface IReleaseWatchRepository {
  listWatchedRepos(page: ReleaseRepoPage): Promise<WatchedReleaseRepo[]>;
  lockWatchedRepo(repoId: string): Promise<WatchedReleaseRepo | null>;
  storeRelease(record: RepoReleaseRecord): Promise<void>;
}
