/** mock-publish: what one publish does about the thread's mocks. Pure (no I/O). */
import type { ThreadMockRef, ThreadMockSet } from '@nathapp/fleet-protocol';
import { EMPTY_MOCK_SET_SHA256, mockSetOf } from './mock-set';

export interface PublishMockPlan {
  /** The digest of the worktree's set at the moment the publish was built. */
  sha256: string;
  /** The set the publish carries, or null when the runner cannot take mocks. */
  mocks: ThreadMockSet | null;
}

/**
 * Null when there is nothing to send and nothing to record: the worktree's set is empty and the worktree never published
 * any, or the runner takes no mocks and the worktree already holds this set. An empty set is otherwise carried, so the
 * runner removes the files an earlier publish wrote.
 */
export function planPublishMocks(input: {
  approved: readonly ThreadMockRef[];
  publishedMockSetSha256: string | null;
  supported: boolean;
}): PublishMockPlan | null {
  if (input.approved.length === 0 && input.publishedMockSetSha256 === null) return null;
  const set = mockSetOf(input.approved);
  if (input.supported) return { sha256: set.sha256, mocks: set };
  return set.sha256 === (input.publishedMockSetSha256 ?? EMPTY_MOCK_SET_SHA256) ? null : { sha256: set.sha256, mocks: null };
}
