/**
 * thread-spec-panel-flow US-002: the `ThreadSpecVersion` repository contract.
 *
 * One row is one uploaded draft of a worktree's `.nax/features/<feature>/spec.md`: the text, its UTF-8 length, its
 * lowercase hex SHA-256, and the job whose turn uploaded it. Versions are numbered per worktree from 1 and never
 * reused — the table's `(worktreeId, version)` unique index holds that, so a retry of the same draft is answered with
 * `created: false` against the worktree's `latestSpecSha256` instead of inserting a second row.
 *
 * The newest version is mirrored on the worktree row (`ThreadWorktree.latestSpecVersion` / `latestSpecSha256`), which
 * is what the upload compares against before it numbers the next one. Both writes (the row and the mirror) happen in
 * one transaction, and the worktree row is taken `FOR UPDATE` first so two uploads of the same worktree serialize and
 * the second numbers the version after the first.
 *
 * `THREAD_SPEC_VERSION_REPOSITORY` is provided by `ThreadsModule` only and never exported: the repository is
 * module-internal (`api-data.md`), and the reads the panel makes (US-003) are served by its service.
 */

/** The token the repository is provided under, inside `ThreadsModule`. */
export const THREAD_SPEC_VERSION_REPOSITORY = Symbol('THREAD_SPEC_VERSION_REPOSITORY');

/** One stored draft, as every read path answers it. */
export interface ThreadSpecVersionRecord {
  id: string;
  worktreeId: string;
  /** 1 for the first draft of a worktree, +1 for each stored change after it. */
  version: number;
  /** The spec file's text, exactly as the runner uploaded it. */
  content: string;
  /** Lowercase hex SHA-256 of `content`'s UTF-8 bytes. */
  sha256: string;
  /** `content`'s UTF-8 length in bytes. */
  bytes: number;
  /** The job whose turn uploaded the draft; null on a row written without one. */
  jobId: string | null;
  createdAt: Date;
}

/** The worktree's newest-version mirror, read under its row lock before one more version is numbered. */
export interface ThreadSpecVersionLatest {
  /** Null before the worktree's first draft. */
  version: number | null;
  /** Null before the worktree's first draft. */
  sha256: string | null;
}

/** The columns a version insert writes; the id and the timestamp are the table's defaults. */
export type NewThreadSpecVersion = Pick<
  ThreadSpecVersionRecord,
  'worktreeId' | 'version' | 'content' | 'sha256' | 'bytes' | 'jobId'
>;

export interface ThreadSpecVersionRepository {
  /**
   * `SELECT … FOR UPDATE` on the worktree row, inside the caller's transaction, then its latest-version columns. Null
   * when the worktree row is gone (deleted while the request waited on the lock), which the caller answers as
   * `no_worktree`.
   */
  lockLatest(worktreeId: string): Promise<ThreadSpecVersionLatest | null>;
  /** Stores one draft and answers it as stored. The caller holds `lockLatest`'s lock. */
  insert(row: NewThreadSpecVersion): Promise<ThreadSpecVersionRecord>;
  /** Sets the worktree's `latestSpecVersion`/`latestSpecSha256` mirror. The caller holds `lockLatest`'s lock. */
  setLatest(worktreeId: string, latest: { version: number; sha256: string }): Promise<void>;
}
