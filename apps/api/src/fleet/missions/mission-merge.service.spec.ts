import { describe, expect, it, vi } from 'vitest';
import type { VcsPrStatus } from '../../vcs/types';
import type { ForgeTreeEntry } from '../git-broker/forge-tree';
import { RepoCheckException, type RepoCheckReason } from '../git-broker/repo-check.exception';
import type { MissionRepo } from '../repos/fleet-repos.service';
import type { CheckpointRecord, MissionRecord } from './domain/mission.domain';
import { MissionMergeService } from './mission-merge.service';

const NOW = new Date('2026-12-28T00:00:00Z');
const PR_URL = 'https://github.com/o/r/pull/7';

const missionRecord = (over: Partial<MissionRecord> = {}): MissionRecord => ({
  id: 'm1', projectId: 'p1', repoId: 'r1', name: 'demo', branch: 'mission/demo', planPath: 'docs/plan.md', planThreadId: null, planThreadVersion: null, planSha256: null, planBaseSha: null, branchReadyAt: null,
  model: 'x/y', reviewModel: 'x/reviewer', mergeAllowed: true, costCapUsd: '5.0000', maxPhases: 50,
  phaseTimeoutSec: 3600, protectedPaths: ['.gitlab/**'], state: 'RUNNING', stopReason: null, stopDetail: null,
  spentUsd: '0.0000', createdByType: 'USER', createdById: 'u1', approvalRequestId: 'a1', ...over,
});

const reviewedCheckpoint = (over: Partial<CheckpointRecord> = {}): CheckpointRecord => ({
  id: 'cp1', missionId: 'm1', number: 1, phaseNumber: 5,
  headSha: 'head1', baseSha: 'mb1', prNumber: 7, prUrl: PR_URL, changes: [], violations: [],
  reviewAttempt: 1, reviewJobId: null, reviewed: true, findings: [], ciState: 'green',
  preparedAt: NOW, ciReadAt: NOW, waitSince: null, outcome: 'clean', detail: null, createdAt: NOW,
  finishedAt: NOW, mergeOutcome: null, mergeSha: null, ...over,
});

const repoFacts = (over: Partial<MissionRepo> = {}): MissionRepo => ({
  id: 'r1', projectId: 'p1', owner: 'o', name: 'r', defaultBranch: 'main',
  githubInstallationId: 42n, provider: 'github', missionMerge: true, projectDeleted: false, ...over,
});

const prStatus = (over: Partial<VcsPrStatus> = {}): VcsPrStatus => ({
  number: 7, state: 'open', draft: false, merged: false, mergedAt: null, mergedBy: null, mergeSha: null,
  url: PR_URL, title: 'Mission demo', headSha: 'head1', ...over,
});

type MergeAnswer = { kind: 'merged'; sha: string } | { kind: 'refused'; message: string | null } | { kind: 'head_moved' };

function harness() {
  let stored = missionRecord();

  const repo = {
    findById: vi.fn(async (_id: string): Promise<MissionRecord | null> => stored),
  };
  const repos = {
    findMissionRepo: vi.fn(async (_id: string): Promise<MissionRepo | null> => repoFacts()),
  };
  const forge = {
    mintReviewToken: vi.fn(async (_id: bigint, _name: string) => ({ token: 'review-token', expiresAt: NOW })),
    mintPushToken: vi.fn(async (_id: bigint, _name: string) => ({ token: 'push-token', expiresAt: NOW })),
    mintMergeToken: vi.fn(async (_id: bigint, _name: string) => ({ token: 'merge-token', expiresAt: NOW })),
    getPullRequest: vi.fn(async (
      _token: string, _owner: string, _name: string, _number: number,
    ): Promise<VcsPrStatus | null> => prStatus()),
    findOpenPullRequest: vi.fn(async (
      _token: string, _owner: string, _name: string, _query: { head: string; base: string },
    ): Promise<{ number: number; url: string; headSha: string } | null> => (
      { number: 7, url: PR_URL, headSha: 'head1' }
    )),
    getBranchHead: vi.fn(async (_token: string, _owner: string, _name: string, _branch: string) => 'base1'),
    compareCommits: vi.fn(async (
      _token: string, _owner: string, _name: string, _base: string, _head: string,
    ): Promise<{ mergeBaseSha: string; aheadBy: number }> => ({ mergeBaseSha: 'mb1', aheadBy: 3 })),
    getTree: vi.fn(async (
      _token: string, _owner: string, _name: string, _treeish: string, _recursive: boolean,
    ): Promise<{ entries: ForgeTreeEntry[]; truncated: boolean }> => ({
      entries: [{ path: '.gitlab/ci.yml', type: 'blob', sha: 'old', size: 1 }],
      truncated: false,
    })),
    readCommitCi: vi.fn(async (
      _token: string, _owner: string, _name: string, _sha: string,
    ): Promise<{ state: 'none' | 'pending' | 'green' | 'red'; failed: string[] }> => (
      { state: 'green', failed: [] }
    )),
    isBranchProtected: vi.fn(async (_token: string, _owner: string, _name: string, _branch: string) => true),
    mergePullRequest: vi.fn(async (
      _token: string, _owner: string, _name: string, _number: number, _input: { sha: string; title: string },
    ): Promise<MergeAnswer> => ({ kind: 'merged', sha: 'merge1' })),
  };

  const service = new MissionMergeService(repo as never, repos as never, forge as never);

  return {
    service, repo, repos, forge,
    /** The attempt, with a mission and a reviewed checkpoint that every fact of is in order. */
    run: (checkpoint: Partial<CheckpointRecord> = {}, mission: Partial<MissionRecord> = {}) =>
      service.attempt(missionRecord(mission), reviewedCheckpoint(checkpoint)),
    setMission: (patch: Partial<MissionRecord>) => { stored = { ...stored, ...patch }; },
    fail: (reason: RepoCheckReason) => new RepoCheckException(reason),
  };
}

describe('MissionMergeService.attempt', () => {
  it('AC-1: merges with a merge token, the reviewed commit and the naming title', async () => {
    const h = harness();
    await h.run();
    expect(h.forge.mintMergeToken).toHaveBeenCalledWith(42n, 'r');
    // The runner's push token grants contents write only: the merge mints its own token.
    expect(h.forge.mintPushToken).not.toHaveBeenCalled();
    expect(h.forge.mergePullRequest).toHaveBeenCalledWith('merge-token', 'o', 'r', 7, {
      sha: 'head1', title: 'Merge mission demo, checkpoint 1 (#7)',
    });
  });

  it('AC-2: answers merged with the commit the forge merged', async () => {
    const h = harness();
    h.forge.mergePullRequest.mockResolvedValue({ kind: 'merged', sha: 'merge9' });
    await expect(h.run()).resolves.toEqual({ kind: 'merged', sha: 'merge9' });
  });

  it('AC-3: blocks when the pull request is not found', async () => {
    const h = harness();
    h.forge.getPullRequest.mockResolvedValue(null);
    await expect(h.run()).resolves.toEqual({ kind: 'blocked', reason: 'pull request not found' });
    expect(h.forge.mergePullRequest).not.toHaveBeenCalled();
  });

  it('AC-4: answers merged at once for one already merged at the reviewed commit', async () => {
    const h = harness();
    h.forge.getPullRequest.mockResolvedValue(prStatus({ state: 'closed', merged: true, mergeSha: 'merge1' }));
    h.forge.readCommitCi.mockRejectedValue(h.fail('provider_error'));
    await expect(h.run()).resolves.toEqual({ kind: 'merged', sha: 'merge1' });
    expect(h.forge.readCommitCi).not.toHaveBeenCalled();
    expect(h.forge.mergePullRequest).not.toHaveBeenCalled();
  });

  it('AC-5: blocks when only the second open pull request answers another number', async () => {
    const h = harness();
    h.forge.findOpenPullRequest
      .mockResolvedValueOnce({ number: 7, url: PR_URL, headSha: 'head1' })
      .mockResolvedValueOnce({ number: 9, url: PR_URL, headSha: 'head1' });
    await expect(h.run()).resolves.toEqual({
      kind: 'blocked', reason: 'the pull request no longer targets the default branch',
    });
    expect(h.forge.mergePullRequest).not.toHaveBeenCalled();
  });

  it('AC-6: blocks on a protected path that differs on the reviewed commit', async () => {
    const h = harness();
    h.forge.getTree.mockImplementation(async (_token: string, _owner: string, _name: string, treeish: string) => ({
      entries: [{ path: '.gitlab/ci.yml', type: 'blob', sha: treeish === 'head1' ? 'new' : 'old', size: 1 }] as ForgeTreeEntry[],
      truncated: false,
    }));
    await expect(h.run()).resolves.toEqual({
      kind: 'blocked', reason: 'protected path differs: .gitlab/ci.yml',
    });
    expect(h.forge.mergePullRequest).not.toHaveBeenCalled();
  });

  it('AC-7: retries when the branch protection cannot be read', async () => {
    const h = harness();
    h.forge.isBranchProtected.mockRejectedValue(h.fail('provider_error'));
    await expect(h.run()).resolves.toEqual({ kind: 'retry', reason: 'branch protection could not be read' });
    expect(h.forge.mergePullRequest).not.toHaveBeenCalled();
  });

  it('AC-8: holds the merge when the mission was paused while the facts were gathered', async () => {
    const h = harness();
    h.forge.readCommitCi.mockImplementation(async () => {
      h.setMission({ state: 'PAUSED' });
      return { state: 'green', failed: [] };
    });
    await expect(h.run()).resolves.toEqual({ kind: 'held' });
    expect(h.forge.mergePullRequest).not.toHaveBeenCalled();
    expect(h.forge.mintMergeToken).not.toHaveBeenCalled();
  });

  it('AC-9: blocks when only the second repository read answers merging off', async () => {
    const h = harness();
    h.repos.findMissionRepo
      .mockResolvedValueOnce(repoFacts())
      .mockResolvedValueOnce(repoFacts({ missionMerge: false }));
    await expect(h.run()).resolves.toEqual({
      kind: 'blocked', reason: 'merging is off for this repository',
    });
    expect(h.forge.mergePullRequest).not.toHaveBeenCalled();
  });

  it('AC-10: retries with the forge refusal message', async () => {
    const h = harness();
    h.forge.mergePullRequest.mockResolvedValue({ kind: 'refused', message: 'Merge commits are not allowed' });
    await expect(h.run()).resolves.toEqual({
      kind: 'retry', reason: 'GitHub refused the merge: Merge commits are not allowed',
    });
  });

  it('AC-11: blocks when the project was deleted', async () => {
    const h = harness();
    h.repos.findMissionRepo.mockResolvedValue(repoFacts({ projectDeleted: true }));
    await expect(h.run()).resolves.toEqual({ kind: 'blocked', reason: 'the project was deleted' });
    expect(h.forge.mintReviewToken).not.toHaveBeenCalled();
  });

  it('AC-12: blocks when the forge says the branch head moved', async () => {
    const h = harness();
    h.forge.mergePullRequest.mockResolvedValue({ kind: 'head_moved' });
    await expect(h.run()).resolves.toEqual({ kind: 'blocked', reason: 'the branch moved after the review' });
  });

  it.each(['app_permissions_insufficient', 'app_not_installed'] as const)(
    'AC-13: blocks with forge: %s when the merge token is refused', async (reason) => {
      const h = harness();
      h.forge.mintMergeToken.mockRejectedValue(h.fail(reason));
      await expect(h.run()).resolves.toEqual({ kind: 'blocked', reason: `forge: ${reason}` });
      expect(h.forge.mergePullRequest).not.toHaveBeenCalled();
    },
  );

  it('AC-14: blocks with forge: repo_not_found when the repository is not found', async () => {
    const h = harness();
    h.repos.findMissionRepo.mockResolvedValue(null);
    await expect(h.run()).resolves.toEqual({ kind: 'blocked', reason: 'forge: repo_not_found' });
    expect(h.forge.mintReviewToken).not.toHaveBeenCalled();
  });

  it('AC-15: rethrows a forge it could not reach', async () => {
    const h = harness();
    h.forge.mergePullRequest.mockRejectedValue(h.fail('provider_unreachable'));
    await expect(h.run()).rejects.toMatchObject({ reason: 'provider_unreachable' });
  });

  it('blocks a mission whose own term does not allow merging, even when the repository does', async () => {
    const h = harness();
    await expect(h.run({}, { mergeAllowed: false })).resolves.toEqual({
      kind: 'blocked', reason: 'merging is off for this repository',
    });
    expect(h.forge.mintPushToken).not.toHaveBeenCalled();
    expect(h.forge.mintMergeToken).not.toHaveBeenCalled();
    expect(h.forge.mergePullRequest).not.toHaveBeenCalled();
  });

  it('blocks a mission whose term does not allow merging when the setting is switched on later', async () => {
    const h = harness();
    h.repos.findMissionRepo.mockResolvedValue(repoFacts({ missionMerge: true }));
    await expect(h.run({}, { mergeAllowed: false })).resolves.toEqual({
      kind: 'blocked', reason: 'merging is off for this repository',
    });
    expect(h.forge.findOpenPullRequest).not.toHaveBeenCalled();
  });

  it('blocks with forge: repo_not_found when the repository has no installation', async () => {
    const h = harness();
    h.repos.findMissionRepo.mockResolvedValue(repoFacts({ githubInstallationId: null }));
    await expect(h.run()).resolves.toEqual({ kind: 'blocked', reason: 'forge: repo_not_found' });
  });

  it('answers merged when a person merged it while the facts were read', async () => {
    const h = harness();
    h.forge.findOpenPullRequest
      .mockResolvedValueOnce({ number: 7, url: PR_URL, headSha: 'head1' })
      .mockResolvedValueOnce(null);
    h.forge.getPullRequest
      .mockResolvedValueOnce(prStatus())
      .mockResolvedValueOnce(prStatus({ state: 'closed', merged: true, mergeSha: 'merge7' }));
    await expect(h.run()).resolves.toEqual({ kind: 'merged', sha: 'merge7' });
    expect(h.forge.mergePullRequest).not.toHaveBeenCalled();
  });

  it('blocks when no open pull request is found again and it is not merged at the reviewed commit', async () => {
    const h = harness();
    h.forge.findOpenPullRequest
      .mockResolvedValueOnce({ number: 7, url: PR_URL, headSha: 'head1' })
      .mockResolvedValueOnce(null);
    h.forge.getPullRequest
      .mockResolvedValueOnce(prStatus())
      .mockResolvedValueOnce(prStatus({ state: 'closed', merged: true, headSha: 'other', mergeSha: 'merge7' }));
    await expect(h.run()).resolves.toEqual({
      kind: 'blocked', reason: 'the pull request no longer targets the default branch',
    });
  });

  it('blocks when the open pull request moved to another head before the merge call', async () => {
    const h = harness();
    h.forge.findOpenPullRequest
      .mockResolvedValueOnce({ number: 7, url: PR_URL, headSha: 'head1' })
      .mockResolvedValueOnce({ number: 7, url: PR_URL, headSha: 'later' });
    await expect(h.run()).resolves.toEqual({ kind: 'blocked', reason: 'the branch moved after the review' });
    expect(h.forge.mergePullRequest).not.toHaveBeenCalled();
  });

  it('blocks when the repository read the second time is gone', async () => {
    const h = harness();
    h.repos.findMissionRepo.mockResolvedValueOnce(repoFacts()).mockResolvedValueOnce(null);
    await expect(h.run()).resolves.toEqual({ kind: 'blocked', reason: 'forge: repo_not_found' });
    expect(h.forge.mergePullRequest).not.toHaveBeenCalled();
  });

  it('holds when the mission is no longer found at all', async () => {
    const h = harness();
    h.repo.findById.mockResolvedValue(null);
    await expect(h.run()).resolves.toEqual({ kind: 'held' });
    expect(h.forge.mergePullRequest).not.toHaveBeenCalled();
  });
});
