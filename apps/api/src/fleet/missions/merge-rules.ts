import type { CheckpointRecord } from './domain/mission.domain';

export interface MergeFacts {
  checkpoint: Pick<CheckpointRecord, 'headSha' | 'changes'>;
  pullRequest: {
    state: string;
    merged: boolean;
    draft: boolean;
    headSha: string | null;
    mergeSha: string | null;
  } | null;
  /** True when the open pull request from the mission branch to the default branch is still this one. */
  targetsDefault: boolean;
  settingOn: boolean;
  treesTruncated: boolean;
  violations: readonly string[];
  ci: 'none' | 'pending' | 'green' | 'red';
  /** Null when the forge could not say. */
  defaultProtected: boolean | null;
}

export type MergeDecision =
  | { kind: 'merged'; sha: string | null }
  | { kind: 'blocked'; reason: string }
  | { kind: 'retry'; reason: string }
  | { kind: 'ready' };

/** The first matching rule is decisive; keep checks in this order. */
export function mergeDecision(facts: MergeFacts): MergeDecision {
  const pullRequest = facts.pullRequest;
  if (!pullRequest) return { kind: 'blocked', reason: 'pull request not found' };
  if (pullRequest.merged && pullRequest.headSha === facts.checkpoint.headSha) {
    return { kind: 'merged', sha: pullRequest.mergeSha };
  }
  if (pullRequest.merged) return { kind: 'blocked', reason: 'pull request merged at another commit' };
  if (pullRequest.state !== 'open') return { kind: 'blocked', reason: 'pull request closed' };
  if (pullRequest.headSha !== facts.checkpoint.headSha) {
    return { kind: 'blocked', reason: 'the branch moved after the review' };
  }
  if (!facts.targetsDefault) {
    return { kind: 'blocked', reason: 'the pull request no longer targets the default branch' };
  }
  if (pullRequest.draft) return { kind: 'blocked', reason: 'the pull request is a draft' };
  if (!facts.settingOn) return { kind: 'blocked', reason: 'merging is off for this repository' };
  if (facts.checkpoint.changes.some((change) =>
    change.kind === 'protected_unchecked' || change.kind === 'incomplete_list')) {
    return { kind: 'blocked', reason: 'the changes could not be listed completely' };
  }
  if (facts.treesTruncated) return { kind: 'blocked', reason: 'protected paths could not be compared' };
  const violation = facts.violations[0];
  if (violation !== undefined) return { kind: 'blocked', reason: `protected path differs: ${violation}` };
  if (facts.ci === 'red' || facts.ci === 'none') {
    return { kind: 'blocked', reason: 'CI is not green for the reviewed commit' };
  }
  if (facts.defaultProtected === false) {
    return { kind: 'blocked', reason: 'the default branch is not protected' };
  }
  if (facts.ci === 'pending') return { kind: 'retry', reason: 'CI is still running' };
  if (facts.defaultProtected === null) {
    return { kind: 'retry', reason: 'branch protection could not be read' };
  }
  return { kind: 'ready' };
}
