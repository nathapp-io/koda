import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FleetRepoRecord } from '../repos/domain/fleet-repo.domain';
import { PrCommandReplier } from './pr-command-replier';

const repoRecord = (over: Partial<FleetRepoRecord> = {}): FleetRepoRecord => ({
  id: 'r1', projectId: 'p1', provider: 'github', owner: 'o', name: 'n', defaultBranch: 'main',
  githubInstallationId: 1n, createdById: 'creator', createdAt: new Date(0),
  autoReview: false, autoReviewProfiles: [], autoReviewMaxCostUsd: '1.0000',
  autoReviewEnabledById: null, autoReviewEnabledByType: null, autoReviewEnabledAt: null,
  commentCommands: true, commentCommandsEnabledById: 'u1', commentCommandsEnabledByType: 'USER',
  commentCommandsEnabledAt: new Date(0),
  ...over,
});

const access = { token: 'gl-token', target: { apiBase: 'https://gitlab.test/api/v4', projectId: 9 } };

/**
 * US-006: where a refusal reply goes. The transport itself carries no text: the caller renders the
 * sentence (always in `en`) and this only puts it on the repo's own forge, with the credential kind
 * that forge needs.
 */
function make() {
  const commentOnPullRequest = vi.fn(async () => true);
  const github = { commentOnPullRequest };
  const commentOnMergeRequest = vi.fn(async () => true);
  const gitlab = { commentOnMergeRequest };
  const call = vi.fn(async (_repo: unknown, _kind: string, fn: (a: typeof access) => Promise<unknown>) => fn(access));
  const credentials = { call };

  return { replier: new PrCommandReplier(github as never, gitlab as never, credentials as never), commentOnPullRequest, commentOnMergeRequest, call };
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe('PrCommandReplier.post', () => {
  it('AC-R1: a GitHub repo posts the body as a PR comment with its installation token', async () => {
    const { replier, commentOnPullRequest } = make();

    await expect(replier.post(repoRecord(), 7, 'koda: hello')).resolves.toBe(true);

    expect(commentOnPullRequest).toHaveBeenCalledExactlyOnceWith(1n, 'o', 'n', 7, 'koda: hello');
  });

  it('AC-R2: a GitHub repo without an installation posts nothing and answers false', async () => {
    const { replier, commentOnPullRequest } = make();

    await expect(replier.post(repoRecord({ githubInstallationId: null }), 7, 'koda: hello')).resolves.toBe(false);

    expect(commentOnPullRequest).not.toHaveBeenCalled();
  });

  it('AC-R3: a refused GitHub comment answers false', async () => {
    const { replier, commentOnPullRequest } = make();
    commentOnPullRequest.mockResolvedValue(false);

    await expect(replier.post(repoRecord(), 7, 'koda: hello')).resolves.toBe(false);
  });

  it('AC-R4: a GitLab repo posts the body as an MR note with the repo write credential', async () => {
    const { replier, commentOnMergeRequest, call } = make();

    await expect(replier.post(repoRecord({ provider: 'gitlab', githubInstallationId: null }), 7, 'koda: hello')).resolves.toBe(true);

    expect(call).toHaveBeenCalledExactlyOnceWith(repoRecord({ provider: 'gitlab', githubInstallationId: null }), 'write', expect.any(Function));
    expect(commentOnMergeRequest).toHaveBeenCalledExactlyOnceWith(access, 7, 'koda: hello');
  });

  it('AC-R5: a refused GitLab note answers false', async () => {
    const { replier, commentOnMergeRequest } = make();
    commentOnMergeRequest.mockResolvedValue(false);

    await expect(replier.post(repoRecord({ provider: 'gitlab' }), 7, 'koda: hello')).resolves.toBe(false);
  });
});
