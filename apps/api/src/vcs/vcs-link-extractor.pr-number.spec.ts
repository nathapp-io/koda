import type { Mock } from 'vitest';
vi.mock('./factory', () => ({ createVcsProvider: vi.fn() }));
vi.mock('../common/utils/encryption.util', () => ({ decryptToken: vi.fn().mockReturnValue('plain') }));

import { createVcsProvider } from './factory';
import { VcsLinkExtractorService } from './vcs-link-extractor.service';
import { mockAuditRecorder } from '../common/test-helpers/global-stubs.module';
import type { PrismaVcsRepository } from './prisma-vcs.repository';
import type { VcsConnectionDomain } from './domain/vcs.domain';
import type { IVcsConfig } from '../config/vcs.config';
import type { GitHubAppClient } from '../fleet/git-broker/github-app-client';
import type { GitLabRepoCredentials } from '../fleet/git-broker/gitlab-repo-credentials';
import { VcsCredentialResolver } from './vcs-credential.resolver';

describe('VcsLinkExtractorService PR number (VCS LOW)', () => {
  it('asks the provider for the PR it was given, never /pulls/0', async () => {
    const getPullRequestStatus = vi.fn().mockResolvedValue({ number: 12 });
    (createVcsProvider as Mock).mockReturnValue({ getPullRequestStatus, listPrCommits: vi.fn().mockResolvedValue([]) });
    const service = new VcsLinkExtractorService(
      { upsertTicketLink: vi.fn() } as unknown as PrismaVcsRepository,
      mockAuditRecorder,
      new VcsCredentialResolver(
        { mintIssueReadToken: vi.fn(), mintInstallationToken: vi.fn() } as unknown as GitHubAppClient,
        { resolve: vi.fn() } as unknown as GitLabRepoCredentials,
        { encryptionKey: 'ab'.repeat(32), defaultPollingIntervalMs: 600000, githubApiUrl: 'https://api.github.com', gitlabApiUrl: 'https://gitlab.com/api/v4' } as IVcsConfig,
      ),
    );

    await service.extractLinksFromPr(
      { id: 'p1', key: 'P' },
      { id: 't1', number: 3, externalVcsId: 'acme/widgets#99' },
      { provider: 'github', repoOwner: 'acme', repoName: 'widgets', encryptedToken: 'enc' } as VcsConnectionDomain,
      'feat/p-3',
      12,
    );

    expect(getPullRequestStatus).toHaveBeenCalledWith(12);
  });
});
