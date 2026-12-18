import type { Prisma } from '../../../generated/prisma/client';
import type { ChatThreadHandoff, ThreadWriteResult } from './chat-thread.domain';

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
  /**
   * thread-spec-panel-flow US-003: the SHA-256 of the spec the last publish committed, as the runner reported it on
   * its `published` line, or null when that publish had no committed spec.
   */
  publishedSpecSha256: string | null;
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
  publishedSpecSha256: string | null;
  createdAt: Date;
  updatedAt: Date;
  repo?: { owner: string; name: string } | null;
}

/**
 * One stored worktree as the API answers it. Synchronous by design: every thread read loads its worktrees in the
 * same query (`THREAD_WITH_WORKTREES`), so mapping a thread never issues another read and the list is not N+1.
 */
export function mapThreadWorktree(row: ThreadWorktreeRow): ThreadWorktreeRecord {
  const { repo, lastWrite, ...rest } = row;
  return {
    ...rest,
    repo: repo ? `${repo.owner}/${repo.name}` : null,
    lastWrite: (lastWrite as ThreadWriteResult | null) ?? null,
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
