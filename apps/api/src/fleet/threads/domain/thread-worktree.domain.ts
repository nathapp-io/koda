import type { Prisma } from '../../../generated/prisma/client';
import type { ThreadSpecRefusalReason } from '@nathapp/fleet-protocol';
import type { WorktreeRemovalReason } from '../../common/protocol';
import { mockCommitted, uiMockGapOf, type UiMockGap } from '../../flows/flow-mock-gap';
import { mocksAhead } from '../../mocks/mock-set';
import type { ChatThreadHandoff, ThreadWriteResult } from './chat-thread.domain';
import { toSpecUiImpact, type SpecUiImpact } from './spec-ui-impact';

/**
 * thread-grow-in-place US-002: one checkout of a thread — `feat/<feature>` of one repository of the thread's project.
 * A REPO thread has exactly one, its creation repository; a PROJECT thread has none until its agent opens one
 * (US-009); a WORKSPACE thread never has one.
 *
 * This is everything the thread row used to say about "the" checkout: the branch, the published spec, the written
 * paths, the publication and PR state, and whether the runner reported the checkout stale. `repo` is the repository
 * as `owner/name` — the shape every fleet surface names a repo by — and is null only for a row read without its
 * repository (the FK is required, so no stored row can lose it).
 */
export interface ThreadWorktreeRecord {
  /** Present on thread detail, scoped to this repository. */
  handoff?: ChatThreadHandoff;
  id: string;
  threadId: string;
  repoId: string;
  repo: string | null;
  feature: string;
  baseRef: string;
  specPath: string;
  /** Distinct paths write_doc touched in this checkout since the last publish. */
  writtenPaths: string[];
  publishedSha: string | null;
  specPublished: boolean;
  /** The last Publish or Discard result for this checkout (chat-thread.domain's `ThreadWriteResult`). */
  lastWrite: ThreadWriteResult | null;
  /** The runner reported this checkout stale: it was moved or its branch is no longer what the session had. */
  stale: boolean;
  prUrl: string | null;
  prNumber: number | null;
  prError: string | null;
  prRequestedById: string | null;
  prRequestedByType: string | null;
  prReviewJobId: string | null;
  prReviewError: string | null;
  /**
   * thread-spec-panel-flow US-002: the newest spec draft the runner uploaded for this checkout and its lowercase hex
   * SHA-256 — both null before the first upload.
   */
  latestSpecVersion: number | null;
  latestSpecSha256: string | null;
  /** What that draft's `UI impact:` line declares; null without one, and before the first upload. */
  latestSpecUiImpact: SpecUiImpact | null;
  /**
   * thread-spec-panel-flow US-003: the SHA-256 of the spec the last publish committed, as the runner reported it on
   * its `published` line, or null when that publish had no committed spec.
   */
  publishedSpecSha256: string | null;
  /**
   * worktree-cleanup US-002: the PR state the refresher last read for this checkout's PR (open | draft | merged |
   * closed), or null before a read.
   */
  prState: string | null;
  /**
   * worktree-cleanup US-004: when the runner reported this checkout removed, as an ISO instant — null while the
   * checkout is live. A removed row stays for history and is left out of every execution consumer.
   */
  removedAt: string | null;
  /** worktree-cleanup US-004: why it was removed (`pr_done` after a merged PR, `idle` after the TTL), null while live. */
  removedReason: WorktreeRemovalReason | null;
  /**
   * worktree-cleanup US-004: the checkout holds work the owner has not published — a live row with written paths,
   * a live row whose newest draft hash differs from the published spec hash, or (mock-publish) one whose mocks are
   * ahead. A removed row never counts.
   */
  unpublished: boolean;
  /**
   * mock-publish: the thread's approved mocks differ from what this live checkout last published or skipped. False
   * where the thread's set was not read (runner and ingest reads, which never answer a person).
   */
  mocksAhead: boolean;
  /**
   * mock-publish: why the last publish left the current mock set out; null once the set changes, or when that set is
   * already the published one.
   */
  mockSkipReason: string | null;
  /**
   * mock-flow-checks: the published spec may change UI and no mock is committed; null when there is no notice. Can be
   * wrong where the published draft's UI impact was not looked up (records mapped with the default): while the newest
   * draft is not the published one, such a read takes the published spec as undeclared.
   */
  uiMockGap: UiMockGap | null;
  /**
   * #765: the committed mock paths the published spec does not contain. A notice beside `uiMockGap`, never a gate.
   * Empty where the read did not look it up (every read but the thread detail) and for a removed worktree.
   */
  mockRefsUnnamed: string[];
  specRefusal: { reason: ThreadSpecRefusalReason; bytes: number | null; at: string } | null;
  createdAt: Date;
  updatedAt: Date;
}

/** The stored row `mapThreadWorktree` reads: the table's columns, plus the repository when the query joined it. */
export interface ThreadWorktreeRow {
  id: string;
  threadId: string;
  repoId: string;
  feature: string;
  baseRef: string;
  specPath: string;
  writtenPaths: string[];
  publishedSha: string | null;
  specPublished: boolean;
  lastWrite: unknown;
  stale: boolean;
  prUrl: string | null;
  prNumber: number | null;
  prError: string | null;
  prRequestedById: string | null;
  prRequestedByType: string | null;
  prReviewJobId: string | null;
  prReviewError: string | null;
  latestSpecVersion: number | null;
  latestSpecSha256: string | null;
  /** The column is a plain string; `mapThreadWorktree` narrows it. */
  latestSpecUiImpact: string | null;
  publishedSpecSha256: string | null;
  /** mock-publish: the mock set the last publish wrote, and the set a publish left out and why. */
  publishedMockSetSha256: string | null;
  mockSkipReason: string | null;
  mockSkipSetSha256: string | null;
  prState: string | null;
  removedAt: Date | null;
  /** The column is a plain string; `mapThreadWorktree` narrows it to the two reasons this API writes. */
  removedReason: string | null;
  specRefusalReason?: string | null;
  specRefusalBytes?: number | null;
  specRefusedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
  repo?: { owner: string; name: string } | null;
}

/** What a removed worktree row still says about the thread's mocks: where they go, and what its branch holds. */
export type RemovedWorktreeMockFacts = Pick<ThreadWorktreeRow, 'latestSpecUiImpact' | 'publishedMockSetSha256'>;

/**
 * worktree-cleanup US-005: the columns the unpublished-work rule reads — a stored row, or the same fields read
 * on their own by the archive check, which never loads the whole worktree list.
 */
export type WorktreeUnpublishedFields = Pick<
  ThreadWorktreeRow,
  'writtenPaths' | 'latestSpecSha256' | 'publishedSpecSha256' | 'removedAt' | 'publishedMockSetSha256' | 'mockSkipSetSha256'
>;

/**
 * worktree-cleanup US-005: the archive warning's rule (rule 2). A checkout holds *unpublished work* when it is still
 * live and the owner has written into it (`writtenPaths` is not empty) or its newest uploaded draft is not the
 * published spec (`latestSpecSha256` set and different from `publishedSpecSha256`), or (mock-publish) its mock set
 * is ahead of it. A removed row is history and never counts, so archiving a thread whose worktrees the
 * runner already cleaned up is never refused.
 *
 * The grouping is the rule itself: `removedAt is null AND (written paths OR a non-null differing latest hash OR mocks
 * ahead)`. `currentMockSet` is the digest of the worktree's mock set, or null where it was not read.
 */
export function worktreeHasUnpublishedWork(row: WorktreeUnpublishedFields, currentMockSet: string | null): boolean {
  if ((row.removedAt ?? null) !== null) return false;
  const writtenPaths = row.writtenPaths ?? [];
  const latestSpecSha256 = row.latestSpecSha256 ?? null;
  const publishedSpecSha256 = row.publishedSpecSha256 ?? null;
  return writtenPaths.length > 0
    || (latestSpecSha256 !== null && latestSpecSha256 !== publishedSpecSha256)
    || (currentMockSet !== null && mocksAhead(currentMockSet, row));
}

/** The columns that say which spec was published and which draft is newest. */
type PublishedSpecFields = Pick<
  ThreadWorktreeRow,
  'specPublished' | 'publishedSpecSha256' | 'latestSpecSha256' | 'removedAt'
>;

/**
 * mock-flow-checks: whether the published spec's UI impact is on a stored draft other than the newest one, so the
 * worktree columns cannot answer it and the caller has to look that draft up.
 */
export function needsPublishedSpecLookup(row: PublishedSpecFields): boolean {
  return !row.removedAt && row.specPublished
    && (row.publishedSpecSha256 ?? null) !== null && row.publishedSpecSha256 !== row.latestSpecSha256;
}

/** mock-flow-checks: the notice for a flow started on this worktree now; null without a published spec. */
function uiMockGapFor(row: ThreadWorktreeRow, lookedUp: SpecUiImpact | null): UiMockGap | null {
  if (row.removedAt || !row.specPublished) return null;
  const sha = row.publishedSpecSha256 ?? null;
  const uiImpact = sha !== null && sha === row.latestSpecSha256 ? toSpecUiImpact(row.latestSpecUiImpact) : lookedUp;
  return uiMockGapOf({ uiImpact, mockCommitted: mockCommitted(row) });
}

/**
 * One stored worktree as the API answers it. Synchronous by design: every thread read loads its worktrees in the
 * same query (`THREAD_WITH_WORKTREES`), so mapping a thread never issues another read and the list is not N+1.
 */
export function mapThreadWorktree(
  row: ThreadWorktreeRow,
  currentMockSet: string | null,
  publishedUiImpact: SpecUiImpact | null = null,
  mockRefsUnnamed: readonly string[] = [],
): ThreadWorktreeRecord {
  const {
    repo, lastWrite, removedAt: storedRemovedAt, removedReason: storedRemovedReason,
    specRefusalReason: storedSpecRefusalReason, specRefusalBytes: storedSpecRefusalBytes,
    specRefusedAt: storedSpecRefusedAt,
    publishedMockSetSha256, mockSkipReason, mockSkipSetSha256, ...rest
  } = row;
  const removedAt = storedRemovedAt ?? null;
  const removedReason: WorktreeRemovalReason | null =
    storedRemovedReason === 'pr_done' || storedRemovedReason === 'idle' ? storedRemovedReason : null;
  const refusalReasons: readonly string[] = ['too_large', 'not_text', 'unreadable', 'hash_mismatch'];
  const specRefusal =
    refusalReasons.includes(storedSpecRefusalReason ?? '') && storedSpecRefusedAt
      ? {
          reason: storedSpecRefusalReason as ThreadSpecRefusalReason,
          bytes: storedSpecRefusalBytes ?? null,
          at: storedSpecRefusedAt.toISOString(),
        }
      : null;
  return {
    ...rest,
    // A reopened row starts with its predecessor's value, which only the mock target rule reads (from the stored row).
    latestSpecUiImpact: rest.latestSpecVersion === null ? null : toSpecUiImpact(rest.latestSpecUiImpact),
    repo: repo ? `${repo.owner}/${repo.name}` : null,
    lastWrite: (lastWrite as ThreadWriteResult | null) ?? null,
    removedReason,
    specRefusal,
    // worktree-cleanup US-004: the persistence instant as an ISO string; null while the checkout is live.
    removedAt: removedAt === null ? null : removedAt.toISOString(),
    // Unpublished work: the same rule the archive route refuses on (US-005).
    unpublished: worktreeHasUnpublishedWork({ ...row, removedAt }, currentMockSet),
    mocksAhead: removedAt === null && currentMockSet !== null
      && mocksAhead(currentMockSet, { publishedMockSetSha256, mockSkipSetSha256 }),
    // A skip counts only while the current set was skipped and is still not the published one.
    mockSkipReason: removedAt === null && currentMockSet !== null && mockSkipSetSha256 === currentMockSet
      && mocksAhead(currentMockSet, { publishedMockSetSha256, mockSkipSetSha256: null })
      ? mockSkipReason : null,
    uiMockGap: uiMockGapFor(row, publishedUiImpact),
    mockRefsUnnamed: removedAt === null ? [...mockRefsUnnamed] : [],
  };
}

/**
 * thread-grow-in-place US-002: the one include every thread read that maps to a `ChatThreadRecord` spreads, so a
 * thread's worktrees arrive with it — oldest first, with the repository's `owner`/`name` — and `mapThread` stays
 * synchronous. A row read without it maps to no worktrees (`mapThread` maps `row.worktrees ?? []`).
 */
export const THREAD_WITH_WORKTREES = {
  worktrees: {
    include: { repo: { select: { owner: true, name: true } } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  },
} satisfies Prisma.ChatThreadInclude;
