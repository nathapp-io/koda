/**
 * mock-flow-checks: whether a flow starts for a spec that may change UI with no committed mock. Pure (no I/O).
 * The gap is a notice and a record, never a reason to refuse a start.
 */
import type { SpecUiImpact } from '../threads/domain/spec-ui-impact';
import { EMPTY_MOCK_SET_SHA256 } from '../mocks/mock-set';

export type UiMockGap = 'changes' | 'undeclared';

/** The notice for each gap, as `koda_start_flow` words it. */
export const UI_MOCK_GAP_SENTENCE: Record<UiMockGap, string> = {
  changes: 'This spec changes UI, and no approved mock is committed with it.',
  undeclared: 'This spec does not say whether it changes UI, and no approved mock is committed with it.',
};

/** `uiImpact` is the published spec's; null when it has no `UI impact:` line. */
export function uiMockGapOf(input: { uiImpact: SpecUiImpact | null; mockCommitted: boolean }): UiMockGap | null {
  if (input.mockCommitted || input.uiImpact === 'none') return null;
  return input.uiImpact === 'changes' ? 'changes' : 'undeclared';
}

/** A worktree has a committed mock when its last publish wrote a set that is not the empty one. */
export function mockCommitted(worktree: { publishedMockSetSha256: string | null }): boolean {
  return (worktree.publishedMockSetSha256 ?? EMPTY_MOCK_SET_SHA256) !== EMPTY_MOCK_SET_SHA256;
}

/**
 * Where a publish writes a mock (`threadMockPath` of the protocol package, which the API may only import types
 * from).
 */
export function flowMockPath(feature: string, slug: string): string {
  return `.nax/features/${feature}/mocks/${slug}.html`;
}

/** #765: the notice for a committed mock the published spec does not name, as `koda_start_flow` words it. */
export const MOCK_UNNAMED_SENTENCE = 'An approved mock is committed, and the published spec does not name its path.';

/**
 * #765: the committed mock paths the published spec does not name, sorted. A plain substring test, the one the PRD
 * check uses. Empty when the spec text is not known: nothing can be said about a spec that was not read. A notice,
 * never a reason to refuse a start.
 */
export function unnamedMockPaths(spec: string | null, feature: string, slugs: readonly string[]): string[] {
  if (spec === null) return [];
  return slugs.map((slug) => flowMockPath(feature, slug)).filter((path) => !spec.includes(path)).sort();
}
