import type { ThreadSpecRefusalReason } from '@nathapp/fleet-protocol';
import type { SpecUiImpact } from './spec-ui-impact';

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

/**
 * worktree-cleanup US-005 (review finding A-L4): how many uploaded drafts one worktree keeps. After a new draft is
 * stored, everything older than the newest `SPEC_VERSION_KEEP` goes — except the draft whose hash is the worktree's
 * published spec, which is kept however old it is. A worktree therefore holds at most `SPEC_VERSION_KEEP + 1` rows,
 * which is what bounds the (unchanged) version list route: a fixed retention, never configurable per project or
 * runner (out of scope of this story).
 */
export const SPEC_VERSION_KEEP = 50;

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
  /** What the draft's `UI impact:` line declares; null without one, and on a draft stored before it was read. */
  uiImpact: SpecUiImpact | null;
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
  /**
   * #702 A-L3: the worktree's published spec digest, read under the same lock, so retention spares the draft a
   * publish folded in just before this upload took the lock. Absent from a caller that did not read it.
   */
  publishedSpecSha256?: string | null;
}

/**
 * One stored draft without its text, as the version list answers it (US-003). The list is what the panel's tabs read,
 * so it carries only what a tab needs to name and compare a draft; the text comes from the single-version read.
 */
export type ThreadSpecVersionSummary = Pick<ThreadSpecVersionRecord, 'version' | 'sha256' | 'bytes' | 'createdAt'>;

/** The columns a version insert writes; the id and the timestamp are the table's defaults. */
export type NewThreadSpecVersion = Pick<
  ThreadSpecVersionRecord,
  'worktreeId' | 'version' | 'content' | 'sha256' | 'bytes' | 'uiImpact' | 'jobId'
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
  /**
   * Sets the worktree's `latestSpecVersion`/`latestSpecSha256`/`latestSpecUiImpact` mirror. The caller holds
   * `lockLatest`'s lock.
   */
  setLatest(worktreeId: string, latest: { version: number; sha256: string; uiImpact: SpecUiImpact | null }): Promise<void>;
  /**
   * spec-upload-refusal US-002: the worktree's one stored spec-upload refusal, or the clearing of it (`null`). Writes
   * `specRefusalReason`, `specRefusalBytes` and `specRefusedAt`, the timestamp taken here; all three columns are null
   * when `refusal` is null. Only the last refusal is kept. The caller holds `lockLatest`'s lock, so the refusal and
   * the draft it belongs to serialize on the same worktree row.
   */
  setRefusal(
    worktreeId: string,
    refusal: { reason: ThreadSpecRefusalReason; bytes: number | null } | null,
  ): Promise<void>;
  /**
   * thread-spec-panel-flow US-003: a worktree's stored drafts, newest first (by version), each without its text. The
   * whole history: the panel's purpose is reading older drafts too, so the implementation walks it in pages and no
   * stored draft is left out.
   */
  listVersions(worktreeId: string): Promise<ThreadSpecVersionSummary[]>;
  /** One stored draft of a worktree, its text included, or null when that version is not stored. */
  findVersion(worktreeId: string, version: number): Promise<ThreadSpecVersionRecord | null>;
  /**
   * worktree-cleanup US-005: retention. Deletes the worktree's drafts older than its newest `keep` versions, keeping
   * one published version beside them: the newest deleted-range row whose `sha256` is `keepSha256` (when a row of
   * that range carries the published hash). Every other old row goes, including other rows with the same hash, so a
   * worktree always holds at most `keep + 1` rows. Answers how many rows were deleted. The caller holds the worktree
   * row lock (`lockLatest`), so no concurrent upload can number a version the deletion would then take.
   */
  pruneVersions(worktreeId: string, keep: number, keepSha256: string | null): Promise<number>;
}
