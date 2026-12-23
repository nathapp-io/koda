import { draftAhead } from './thread-spec-panel'
import type { ThreadWorktreeDto } from './thread-types'

export type BundleBarStep = 'publish' | 'start'

/**
 * Branch fix B4: how long the approval bar waits for one worktree's publish outcome before reporting a timeout.
 * Publish runs on the runner, so the POST answering only means the job was dispatched.
 */
export const PUBLISH_CONFIRM_TIMEOUT_MS = 120_000

/**
 * The identity of a worktree's latest publish outcome: a completed publish or a failed one writes a new `lastWrite`,
 * and that write names its kind, job and time. The approval bar snapshots this before asking for a publish and waits
 * until the thread it is given reports a different one for that worktree.
 *
 * Branch fix B4: `writtenPaths` and `publishedSha` are deliberately not part of the identity — they move on their
 * own (a `write_doc`, a discard) and would otherwise let an *older* `published` write look like this publish's
 * outcome before this publish has finished.
 */
export function publishOutcomeKey(worktree: Pick<ThreadWorktreeDto, 'lastWrite'>): string {
  const write = worktree.lastWrite
  return write === null ? 'none' : `${write.kind}|${write.jobId}|${write.at}`
}

/** What the bar remembers about one worktree before it asks for that worktree's publish (branch fix B4). */
export interface PublishDispatch {
  /** The `publishOutcomeKey` the worktree carried at dispatch: only a different one can be this publish's outcome. */
  readonly before: string
  /** The standalone PUBLISH job the route dispatched; null when the publish was steered into a live session. */
  readonly jobId: string | null
}

export type PublishOutcomeCheck = 'wait' | 'done' | 'failed'

/**
 * Branch fix B4: what a worktree's latest write says about the publish the bar dispatched. Only a `published` write
 * that is new since the dispatch and — when the route named one — written by the job it dispatched confirms the
 * publish; a new write of any other kind stops the sequence; the write the bar saw before dispatching is not an
 * outcome yet.
 */
export function publishOutcomeCheck(
  worktree: Pick<ThreadWorktreeDto, 'lastWrite'>,
  dispatch: PublishDispatch,
): PublishOutcomeCheck {
  const write = worktree.lastWrite
  if (write === null || publishOutcomeKey(worktree) === dispatch.before) return 'wait'
  if (dispatch.jobId !== null && write.jobId !== dispatch.jobId) return 'wait'
  return write.kind === 'published' ? 'done' : 'failed'
}

/**
 * Branch fix B4: the standalone PUBLISH job this bar dispatched is still the thread's active job, so the next POST
 * would be refused `threads.busy`. A publish steered into a live session dispatches no job of its own (`jobId`
 * null), and its own active session is not one this bar has to wait out.
 */
export function publishJobActive(
  thread: { readonly activeJob?: { id: string } | null },
  dispatch: PublishDispatch,
): boolean {
  return dispatch.jobId !== null && thread.activeJob?.id === dispatch.jobId
}

/** mock-publish: the skip reasons another publish can clear (`unsupported` once the runner is updated). */
const RETRYABLE_MOCK_SKIPS: readonly string[] = ['unsupported', 'fetch_failed', 'checksum_mismatch', 'too_many_paths']
/** mock-publish: the skip reasons that publishing again would only repeat. */
const FINAL_MOCK_SKIPS: readonly string[] = ['unsafe_path', 'not_committed', 'write_failed']

/**
 * mock-publish: whether the bar keeps Publish available beside a skip line. The API reports `mocksAhead` false for a
 * skipped set, so without this a person could not try the same set again.
 */
export function mockSkipOffersRetry(reason: string | null): boolean {
  return reason !== null && RETRYABLE_MOCK_SKIPS.includes(reason)
}

/** mock-publish: the i18n key of a skip line; a reason from a newer API gets the generic one. */
export function mockSkipMessageKey(reason: string): string {
  const known = RETRYABLE_MOCK_SKIPS.includes(reason) || FINAL_MOCK_SKIPS.includes(reason)
  return `fleet.threads.bar.mockSkip.${known ? reason : 'other'}`
}

/** Whether the bar's publish step includes this worktree. */
export function worktreeNeedsPublish(worktree: ThreadWorktreeDto): boolean {
  return worktree.writtenPaths.length > 0 || worktree.publishedSha === null || draftAhead(worktree)
    || worktree.mocksAhead || mockSkipOffersRetry(worktree.mockSkipReason)
}

export function bundleBarState(worktrees: readonly ThreadWorktreeDto[]): BundleBarStep {
  return worktrees.some(worktreeNeedsPublish) ? 'publish' : 'start'
}

/** The most one flow's cost cap may be, in USD (the API's `isValidCostCapUsd` bound). */
export const BUNDLE_MAX_CAP_USD = 1000

/**
 * W-L3: the API's cap rule — a finite number above 0 and at most 1000 USD with at most four decimal places — so the
 * bar can say what is wrong before the request, instead of a generic API error after it.
 */
export function isValidBundleCap(value: number): boolean {
  return Number.isFinite(value) && value > 0 && value <= BUNDLE_MAX_CAP_USD && /^\d+(?:\.\d{1,4})?$/.test(String(value))
}

export function bundleTotal(caps: readonly number[]): string {
  return caps.reduce((sum, cap) => sum + cap, 0).toFixed(2)
}

export function bundleBody(
  worktrees: readonly ThreadWorktreeDto[],
  caps: Record<string, number>,
  roles: { reviewer: string; supervisor: string },
): { repos: Array<{ repoId: string; specSha: string; costCapUsd: number }>; roles: { reviewer: string; supervisor: string } } {
  return {
    repos: worktrees.map(worktree => ({
      repoId: worktree.repoId,
      specSha: worktree.publishedSha ?? '',
      costCapUsd: caps[worktree.repoId] ?? 10,
    })),
    roles,
  }
}
