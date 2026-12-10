import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FleetRepoRecord } from '../repos/domain/fleet-repo.domain';
import { GITLAB_DEVELOPER_ACCESS } from '../git-broker/gitlab-access-checker';
import { PrCommandAuthorizer } from './pr-command-authorizer';

const repo = (provider: 'github' | 'gitlab' = 'github'): FleetRepoRecord => ({
  id: 'repo-1', projectId: 'project-1', provider, owner: 'owner', name: 'name', defaultBranch: 'main',
  host: provider === 'gitlab' ? 'https://gitlab.com' : undefined,
  githubInstallationId: 77n, createdById: 'user-1', createdAt: new Date(0), autoReview: false,
  autoReviewProfiles: [], autoReviewMaxCostUsd: '1', autoReviewEnabledById: null,
  autoReviewEnabledByType: null, autoReviewEnabledAt: null,
});

const mocks = vi.hoisted(() => ({
  mintInstallationToken: vi.fn(),
  getRepoRole: vi.fn(),
  getMemberAccessLevel: vi.fn(),
  listOpenPullRequests: vi.fn(),
  listOpenMergeRequests: vi.fn(),
  call: vi.fn(),
}));

const make = () => new PrCommandAuthorizer(
  {
    mintInstallationToken: mocks.mintInstallationToken,
    getRepoRole: mocks.getRepoRole,
    listOpenPullRequests: mocks.listOpenPullRequests,
  } as never,
  {
    getMemberAccessLevel: mocks.getMemberAccessLevel,
    listOpenMergeRequests: mocks.listOpenMergeRequests,
  } as never,
  { call: mocks.call } as never,
);

beforeEach(() => {
  vi.resetAllMocks();
  mocks.mintInstallationToken.mockResolvedValue({ token: 'gh-token', expiresAt: new Date(0) });
  mocks.getRepoRole.mockResolvedValue('write');
  mocks.getMemberAccessLevel.mockResolvedValue(GITLAB_DEVELOPER_ACCESS);
  mocks.listOpenPullRequests.mockResolvedValue([]);
  mocks.listOpenMergeRequests.mockResolvedValue([]);
  mocks.call.mockImplementation(async (_repo, _kind, fn) => fn({ token: 'gl-token', target: { apiBase: 'https://gitlab.com/api/v4', projectId: 7 } }));
});

describe('PrCommandAuthorizer.isWriter', () => {
  it('AC-8: accepts GitHub write access', async () => {
    mocks.getRepoRole.mockResolvedValue('write');
    await expect(make().isWriter(repo(), 'writer')).resolves.toBe(true);
    expect(mocks.getRepoRole).toHaveBeenCalledWith('gh-token', 'owner', 'name', 'writer');
  });

  it('AC-9: rejects GitHub triage access', async () => {
    mocks.getRepoRole.mockResolvedValue('triage');
    await expect(make().isWriter(repo(), 'triager')).resolves.toBe(false);
  });

  it('AC-10: checks GitLab access through the repo read credential', async () => {
    mocks.getMemberAccessLevel.mockResolvedValue(30);
    await expect(make().isWriter(repo('gitlab'), 'writer')).resolves.toBe(true);
    expect(mocks.call).toHaveBeenCalledWith(expect.objectContaining({ id: 'repo-1' }), 'read', expect.any(Function));
  });

  it('AC-11: rejects GitLab access below Developer', async () => {
    mocks.getMemberAccessLevel.mockResolvedValue(20);
    await expect(make().isWriter(repo('gitlab'), 'reporter')).resolves.toBe(false);
    expect(mocks.call).toHaveBeenCalledWith(expect.objectContaining({ id: 'repo-1' }), 'read', expect.any(Function));
  });
});

describe('PrCommandAuthorizer.openPr', () => {
  it('AC-12: returns the matching same-repo open PR case-insensitively', async () => {
    const pr = { number: 7, headSha: 'sha', draft: true, headRepoFullName: 'OWNER/NAME', updatedAt: new Date(0) };
    mocks.listOpenPullRequests.mockResolvedValue([pr]);
    await expect(make().openPr(repo(), 7)).resolves.toEqual({ kind: 'open', pr });
  });

  it('AC-13: refuses a PR whose head belongs to a fork', async () => {
    mocks.listOpenPullRequests.mockResolvedValue([{ number: 7, headSha: 'sha', draft: false, headRepoFullName: 'someone/name', updatedAt: new Date(0) }]);
    await expect(make().openPr(repo(), 7)).resolves.toEqual({ kind: 'fork' });
  });

  it('AC-14: reports a PR absent from the open list', async () => {
    await expect(make().openPr(repo(), 7)).resolves.toEqual({ kind: 'not_open' });
  });

  it('AC-15: lists GitHub PRs with the token minted for this installation and repo', async () => {
    await make().openPr(repo(), 7);
    expect(mocks.mintInstallationToken).toHaveBeenCalledWith(77n, 'name');
    expect(mocks.listOpenPullRequests).toHaveBeenCalledWith('gh-token', 'owner', 'name');
  });

  it('lists GitLab merge requests through the repo read credential', async () => {
    const pr = { number: 7, headSha: 'sha', draft: false, headRepoFullName: 'owner/name', updatedAt: new Date(0) };
    mocks.listOpenMergeRequests.mockResolvedValue([pr]);
    await expect(make().openPr(repo('gitlab'), 7)).resolves.toEqual({ kind: 'open', pr });
    expect(mocks.call).toHaveBeenCalledWith(expect.objectContaining({ id: 'repo-1' }), 'read', expect.any(Function));
  });
});
