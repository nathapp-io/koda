import { describe, expect, it } from 'vitest';
import { mergeDecision, type MergeFacts } from './merge-rules';

const readyFacts = (): MergeFacts => ({
  checkpoint: { headSha: 'reviewed-sha', changes: [] },
  pullRequest: { state: 'open', merged: false, draft: false, headSha: 'reviewed-sha', mergeSha: null },
  targetsDefault: true, settingOn: true, treesTruncated: false, violations: [], ci: 'green', defaultProtected: true,
});
const blocked = (facts: Partial<MergeFacts>, reason: string) =>
  expect(mergeDecision({ ...readyFacts(), ...facts })).toEqual({ kind: 'blocked', reason });

describe('mergeDecision', () => {
  it('AC-1: returns ready for an eligible open pull request', () => {
    expect(mergeDecision(readyFacts())).toEqual({ kind: 'ready' });
  });
  it('AC-2: recognizes a merge at reviewed head even when merging is off', () => {
    expect(mergeDecision({ ...readyFacts(), settingOn: false, pullRequest: {
      state: 'closed', merged: true, draft: false, headSha: 'reviewed-sha', mergeSha: 'merge-sha',
    } })).toEqual({ kind: 'merged', sha: 'merge-sha' });
  });
  it('AC-3: blocks a merge at another head', () => blocked({ pullRequest: {
    state: 'closed', merged: true, draft: false, headSha: 'other-sha', mergeSha: 'merge-sha',
  } }, 'pull request merged at another commit'));
  it('AC-4: blocks a closed, unmerged pull request', () => blocked({ pullRequest: {
    state: 'closed', merged: false, draft: false, headSha: 'reviewed-sha', mergeSha: null,
  } }, 'pull request closed'));
  it('AC-5: blocks when the branch moved after review', () => blocked({ pullRequest: {
    state: 'open', merged: false, draft: false, headSha: 'other-sha', mergeSha: null,
  } }, 'the branch moved after the review'));
  it('AC-6: blocks when the pull request no longer targets default', () =>
    blocked({ targetsDefault: false }, 'the pull request no longer targets the default branch'));
  it('AC-7: blocks a draft pull request', () => blocked({ pullRequest: {
    state: 'open', merged: false, draft: true, headSha: 'reviewed-sha', mergeSha: null,
  } }, 'the pull request is a draft'));
  it('AC-8: blocks when merging is disabled', () =>
    blocked({ settingOn: false }, 'merging is off for this repository'));
  it.each(['protected_unchecked', 'incomplete_list'] as const)(
    'AC-9: blocks when changes include %s', (kind) => blocked({
      checkpoint: { headSha: 'reviewed-sha', changes: [{ id: 'change', kind, path: null }] },
    }, 'the changes could not be listed completely'),
  );
  it('AC-10: blocks when protected trees were truncated', () =>
    blocked({ treesTruncated: true }, 'protected paths could not be compared'));
  it('AC-11: reports the first protected path violation', () =>
    blocked({ violations: ['.gitlab/ci.yml', 'src/other.ts'] }, 'protected path differs: .gitlab/ci.yml'));
  it.each(['red', 'none'] as const)('AC-12: blocks when CI is %s', (ci) =>
    blocked({ ci }, 'CI is not green for the reviewed commit'));
  it('AC-13: blocks unprotected default before pending CI retry', () =>
    blocked({ ci: 'pending', defaultProtected: false }, 'the default branch is not protected'));
  it('AC-14: retries while CI is pending and protection is unknown', () => {
    expect(mergeDecision({ ...readyFacts(), ci: 'pending', defaultProtected: null })).toEqual({
      kind: 'retry', reason: 'CI is still running',
    });
  });
  it('AC-15: retries when branch protection could not be read', () => {
    expect(mergeDecision({ ...readyFacts(), defaultProtected: null })).toEqual({
      kind: 'retry', reason: 'branch protection could not be read',
    });
  });
});
