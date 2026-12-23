import type { ThreadWriteResult } from '../domain/chat-thread.domain';
import type { ThreadLine } from './thread-line';

/** Distinct paths the thread keeps since the last publish (fleet S5a §4). Further paths are not recorded. */
export const WRITTEN_PATHS_MAX = 200;

/** The write-path lines the fold applies: the five C1 types. */
export type WriteLine = Extract<ThreadLine, { type: 'write_doc' | 'published' | 'publish_failed' | 'discarded' | 'discard_failed' }>;

/** The `ThreadWorktree` fields a write-path line reads. */
export interface WriteFoldState {
  writtenPaths: string[];
  /**
   * pr-commands US-011 (PUBLISH-ENH-2): the turn asked for a draft PR (`FleetThreadTurn.openPr`). A `published` line
   * with no `pr` on such a turn came from a runner that cannot open one, so the worktree reports it. Absent means the
   * turn asked for nothing, which leaves `prError` alone.
   */
  openPr?: boolean;
  /**
   * worktree-cleanup US-002: the PR number the worktree row holds now, or null when it holds none. A `published` line
   * naming a different number starts a new PR, so the stored PR state and head are reset with it.
   */
  prNumber?: number | null;
  /** mock-publish: what the publish this `published` line answers did with the thread's mocks. */
  mockSet?: PublishedMockSet;
}

/**
 * mock-publish: the digests the API sent that the line may name, and the digest of a set it could not send. Both are
 * empty when nothing was planned, or when the publish the line answers is not known.
 */
export interface PublishedMockSet {
  sent?: readonly string[];
  unsent?: string;
}

/**
 * pr-commands US-011 (PUBLISH-ENH-2): what a worktree's `prError` says when the turn asked for a draft PR and the
 * runner's `published` line carried none. A runner that knows `openPr` always reports `pr` (a PR or an error), so no
 * `pr` at all means the runner predates thread publish; the API never rejects the publish up front because a runner's
 * capabilities are advisory and can go stale between the publish and the turn.
 */
export const RUNNER_OUTDATED_PR_ERROR = 'runner_outdated';

/**
 * The `ThreadWorktree` fields one write-path line changes; keys it does not change are absent.
 *
 * thread-grow-in-place US-016: the patch is the worktree's own. It carries no `session` key — the session is the
 * thread's, not a checkout's — and a `discarded` line says `stale: false` because the checkout is clean again.
 */
export interface WriteFoldPatch {
  writtenPaths?: string[];
  publishedSha?: string;
  prUrl?: string;
  prNumber?: number;
  prError?: string | null;
  /**
   * worktree-cleanup US-002: set to null only when this line names a different PR number than the row held, clearing
   * the previous PR's refreshed state (`prState`/`prHeadSha`) so the new PR is never judged by it. Branch fix B3: the
   * refresh attempt goes with them, so the new PR sorts with the worktrees never attempted.
   */
  prState?: string | null;
  prHeadSha?: string | null;
  prRefreshedAt?: null;
  specPublished?: boolean;
  /**
   * thread-spec-panel-flow US-003: the SHA-256 of the spec the last publish committed, as the runner reported it, or
   * null when the line carried none (a publish with no committed spec, or a legacy runner) — the publish never
   * pushes, so the forge cannot serve one and this is the panel's only link to the published text.
   */
  publishedSpecSha256?: string | null;
  /** mock-publish: the three move together, or not at all. */
  publishedMockSetSha256?: string;
  mockSkipReason?: string | null;
  mockSkipSetSha256?: string | null;
  lastWrite?: ThreadWriteResult;
  stale?: boolean;
}

/** mock-publish: only a digest the API sent is recorded, whether the runner committed that set or skipped it. */
function mockSetPatch(line: Extract<WriteLine, { type: 'published' }>, mockSet: PublishedMockSet = {}): WriteFoldPatch {
  const { mockSetSha256: named, mockSkip } = line;
  if (named !== undefined) {
    if (!mockSet.sent?.includes(named)) return {};
    return mockSkip === undefined
      ? { publishedMockSetSha256: named, mockSkipReason: null, mockSkipSetSha256: null }
      : { mockSkipReason: mockSkip, mockSkipSetSha256: named };
  }
  // A runner without the capability says nothing about mocks, so the API records the skip itself.
  return mockSet.unsent ? { mockSkipReason: 'unsupported', mockSkipSetSha256: mockSet.unsent } : {};
}

/**
 * Pure: the `ThreadWorktree` patch one write-path line implies. `at` is the line's own `at` when it has one, else the
 * fold's clock (`ctx.at`); `jobId` is the batch's job.
 */
export function writeLinePatch(state: WriteFoldState, line: WriteLine, ctx: { jobId: string; at: string }): WriteFoldPatch {
  const at = line.at ?? ctx.at;
  const jobId = ctx.jobId;
  switch (line.type) {
    case 'write_doc': {
      if (state.writtenPaths.includes(line.path) || state.writtenPaths.length >= WRITTEN_PATHS_MAX) return {};
      return { writtenPaths: [...state.writtenPaths, line.path] };
    }
    case 'published':
      return {
        publishedSha: line.sha,
        ...(line.pr && 'url' in line.pr ? { prUrl: line.pr.url, prNumber: line.pr.number, prError: null } : {}),
        // worktree-cleanup US-002: a new PR number resets the refreshed state and head with the number itself.
        ...(line.pr && 'url' in line.pr && line.pr.number !== (state.prNumber ?? null) ? { prState: null, prHeadSha: null, prRefreshedAt: null } : {}),
        ...(line.pr && 'error' in line.pr ? { prError: line.pr.error } : {}),
        // US-011 (PUBLISH-ENH-2): no `pr` at all on a turn that asked for one, so the runner could not try.
        ...(!line.pr && state.openPr ? { prError: RUNNER_OUTDATED_PR_ERROR } : {}),
        specPublished: line.specPresent,
        // US-003: an absent hash clears it, so a publish that carried no committed spec leaves no stale identity.
        publishedSpecSha256: line.specSha256 ?? null,
        ...mockSetPatch(line, state.mockSet),
        writtenPaths: [],
        lastWrite: {
          kind: 'published', jobId, at, sha: line.sha, paths: line.paths, ignored: line.ignored,
          ...(line.pr && 'error' in line.pr ? { pr: line.pr } : {}),
        },
      };
    case 'publish_failed':
      return { lastWrite: { kind: 'publish_failed', jobId, at, reason: line.reason } };
    case 'discarded':
      return {
        writtenPaths: [],
        lastWrite: { kind: 'discarded', jobId, at, sha: line.tipSha },
        // The Discard reset the checkout, so whatever made it stale is gone with the changes it held.
        stale: false,
      };
    case 'discard_failed':
      return { lastWrite: { kind: 'discard_failed', jobId, at, reason: line.reason } };
  }
}
