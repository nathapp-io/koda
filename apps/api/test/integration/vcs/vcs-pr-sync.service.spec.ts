import type { Mocked } from 'vitest';
/**
 * VcsPrSyncService.syncPrStatus Unit/Integration Tests
 *
 * Tests for the VcsPrSyncService that syncs PR status from VCS provider
 * to TicketLink records. Covers:
 * - Querying TicketLink entries with active PRs (prNumber IS NOT NULL, prState NOT IN ('merged', 'closed'))
 * - Fetching current PR status from VCS provider
 * - Updating TicketLink.prState and prUpdatedAt when state differs
 * - Per-PR error handling (skip on general API error, mark 'closed' on 404)
 * - Return summary of updated and skipped counts
 *
 * Run: npx jest test/integration/vcs/vcs-pr-sync.service.spec.ts --forceExit
 */

import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundAppException } from '@nathapp/nestjs-common';
import { VcsPrStatus } from '../../../src/vcs/types';

// Mock the decryptToken utility
vi.mock('../../../src/common/utils/encryption.util', () => ({
  decryptToken: vi.fn((token: string) => {
    // Mock decryption - just return a dummy token
    return 'decrypted-token';
  }),
}));

// Mock the VCS factory
vi.mock('../../../src/vcs/factory', () => ({
  createVcsProvider: vi.fn(),
}));

// Import the service - will fail to compile if service doesn't exist yet
import { VcsPrSyncService, SyncPrStatusResult } from '../../../src/vcs/vcs-pr-sync.service';
import { AuditRecorder } from '../../../src/audit/audit-recorder.service';
import { mockAuditRecorder } from '../../../src/common/test-helpers/global-stubs.module';
import { VCS_REPOSITORY } from '../../../src/vcs/domain/vcs.repository';
import { PrismaVcsRepository } from '../../../src/vcs/prisma-vcs.repository';
import { VCS_CFG, type IVcsConfig } from '../../../src/config/vcs.config';
import { VcsCredentialResolver } from '../../../src/vcs/vcs-credential.resolver';
import type { GitHubAppClient } from '../../../src/fleet/git-broker/github-app-client';
import type { GitLabRepoCredentials } from '../../../src/fleet/git-broker/gitlab-repo-credentials';

/** US-004: the record below is a legacy one, so the resolver opens its PAT with this key. */
const TEST_KEY = 'aa'.repeat(32);

describe('VcsPrSyncService.syncPrStatus', () => {
  let service: VcsPrSyncService;
  let vcsRepo: Mocked<PrismaVcsRepository>;
  let module: TestingModule;

  const projectId = 'project-123';

  const mockProject = {
    id: projectId,
    name: 'Test Project',
    slug: 'test-project',
    key: 'TEST',
    description: null,
    gitRemoteUrl: null,
    autoIndexOnClose: true,
    autoAssign: 'OFF',
    deletedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ciWebhookToken: null,
  };

  const mockVcsConnection = {
    id: 'vcs-conn-1',
    projectId,
    provider: 'github',
    repoOwner: 'owner',
    repoName: 'repo',
    encryptedToken: 'encrypted-token',
    syncMode: 'manual',
    allowedAuthors: '[]',
    pollingIntervalMs: 60000,
    webhookSecret: null,
    lastSyncedAt: null,
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  // Mock TicketLink entries with active PRs
  const mockTicketLinks = [
    {
      id: 'link-1',
      ticketId: 'ticket-1',
      url: 'https://github.com/owner/repo/pull/101',
      provider: 'github',
      externalRef: 'owner/repo#101',
      prState: 'open',
      prNumber: 101,
      prUpdatedAt: new Date('2024-01-01'),
      createdAt: new Date(),
    },
    {
      id: 'link-2',
      ticketId: 'ticket-2',
      url: 'https://github.com/owner/repo/pull/102',
      provider: 'github',
      externalRef: 'owner/repo#102',
      prState: 'draft',
      prNumber: 102,
      prUpdatedAt: new Date('2024-01-02'),
      createdAt: new Date(),
    },
    {
      id: 'link-3',
      ticketId: 'ticket-3',
      url: 'https://github.com/owner/repo/repo/pull/103',
      provider: 'github',
      externalRef: 'owner/repo#103',
      prState: 'open',
      prNumber: 103,
      prUpdatedAt: new Date('2024-01-03'),
      createdAt: new Date(),
    },
  ];

  const mockVcsProvider = {
    getPullRequestStatus: vi.fn(),
    fetchIssues: vi.fn(),
    fetchIssue: vi.fn(),
    testConnection: vi.fn(),
    getDefaultBranch: vi.fn(),
    createPullRequest: vi.fn(),
    listPullRequests: vi.fn(),
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.restoreAllMocks();

    // Set up factory mock to return mockVcsProvider
    const { createVcsProvider } = await import('../../../src/vcs/factory');
    vi.mocked(createVcsProvider).mockReturnValue(mockVcsProvider as unknown as ReturnType<typeof createVcsProvider>);

    module = await Test.createTestingModule({
      providers: [
        VcsPrSyncService,
        { provide: AuditRecorder, useValue: mockAuditRecorder },
        {
          provide: VCS_CFG,
          useValue: { encryptionKey: TEST_KEY, defaultPollingIntervalMs: 300000, githubApiUrl: 'https://api.github.com', gitlabApiUrl: 'https://gitlab.com/api/v4' } as IVcsConfig,
        },
        {
          provide: VcsCredentialResolver,
          useValue: new VcsCredentialResolver(
            { mintIssueReadToken: vi.fn(), mintInstallationToken: vi.fn() } as unknown as GitHubAppClient,
            { resolve: vi.fn() } as unknown as GitLabRepoCredentials,
            { encryptionKey: TEST_KEY, defaultPollingIntervalMs: 300000, githubApiUrl: 'https://api.github.com', gitlabApiUrl: 'https://gitlab.com/api/v4' } as IVcsConfig,
          ),
        },
        {
          provide: VCS_REPOSITORY,
          useValue: {
            findExistingTicketByExternalId: vi.fn(),
            createTicketFromIssue: vi.fn(),
            findActiveTicketLinksWithPrs: vi.fn(),
            updateTicketLinkWithPrState: vi.fn().mockResolvedValue({ result: 'updated', previousState: null }),
            applyMergedPrTransition: vi.fn().mockResolvedValue(true),
          },
        },
      ],
    }).compile();

    service = module.get<VcsPrSyncService>(VcsPrSyncService);
    vcsRepo = module.get(VCS_REPOSITORY);
  });

  afterEach(async () => {
    await module.close();
  });

  describe('AC1: ActivityType enum includes VCS_PR_MERGED', () => {
    it('should have VCS_PR_MERGED in ActivityType', async () => {
      const { ActivityType } = await import('../../../src/common/enums');
      expect(ActivityType.VCS_PR_MERGED).toBe('VCS_PR_MERGED');
    });

    it('should have VCS_PR_CREATED from previous work', async () => {
      const { ActivityType } = await import('../../../src/common/enums');
      expect(ActivityType.VCS_PR_CREATED).toBe('VCS_PR_CREATED');
    });
  });

  describe('AC2: Queries TicketLink entries with active PRs', () => {
    it('should query active ticket links via repository for the given project', async () => {
      vcsRepo.findActiveTicketLinksWithPrs.mockResolvedValueOnce([]);

      await service.syncPrStatus(mockProject as any, mockVcsConnection as any, 'vcs.sync.pr');

      expect(vcsRepo.findActiveTicketLinksWithPrs).toHaveBeenCalledWith(projectId, mockVcsConnection);
    });

    it('should return empty array when no active PRs found', async () => {
      vcsRepo.findActiveTicketLinksWithPrs.mockResolvedValueOnce([]);

      const result = await service.syncPrStatus(mockProject as any, mockVcsConnection as any, 'vcs.sync.pr');

      expect(result.updated).toBe(0);
      expect(result.skipped).toBe(0);
    });
  });

  describe('AC3: Calls VCS provider to fetch current PR status', () => {
    it('should call getPullRequestStatus for each matching TicketLink', async () => {
      vcsRepo.findActiveTicketLinksWithPrs.mockResolvedValueOnce(mockTicketLinks as any);

      mockVcsProvider.getPullRequestStatus.mockResolvedValueOnce({
        number: 101,
        state: 'open',
        draft: false,
        merged: false,
        mergedAt: null,
        mergedBy: null,
        mergeSha: null,
        url: 'https://github.com/owner/repo/pull/101',
        title: 'PR 101',
      });

      await service.syncPrStatus(mockProject as any, mockVcsConnection as any, 'vcs.sync.pr');

      expect(mockVcsProvider.getPullRequestStatus).toHaveBeenCalledWith(101);
      expect(mockVcsProvider.getPullRequestStatus).toHaveBeenCalledWith(102);
      expect(mockVcsProvider.getPullRequestStatus).toHaveBeenCalledWith(103);
    });

    it('should decrypt the VCS connection token before creating provider', async () => {
      vcsRepo.findActiveTicketLinksWithPrs.mockResolvedValueOnce([]);
      const { decryptToken } = await import('../../../src/common/utils/encryption.util');
      vi.mocked(decryptToken).mockReturnValueOnce('decrypted-token');

      await service.syncPrStatus(mockProject as any, mockVcsConnection as any, 'vcs.sync.pr');

      expect(decryptToken).toHaveBeenCalledWith(mockVcsConnection.encryptedToken, TEST_KEY);
    });
  });

  describe('AC4: Updates TicketLink when state differs', () => {
    it('should map open draft PRs to prState="draft"', async () => {
      const draftPrStatus: VcsPrStatus = {
        number: 102,
        state: 'open',
        draft: true,
        merged: false,
        mergedAt: null,
        mergedBy: null,
        mergeSha: null,
        url: 'https://github.com/owner/repo/pull/102',
        title: 'PR 102',
      };

      vcsRepo.findActiveTicketLinksWithPrs.mockResolvedValueOnce([mockTicketLinks[1]] as any);
      mockVcsProvider.getPullRequestStatus.mockResolvedValueOnce(draftPrStatus);

      const result = await service.syncPrStatus(mockProject as any, mockVcsConnection as any, 'vcs.sync.pr');

      expect(vcsRepo.updateTicketLinkWithPrState).not.toHaveBeenCalled();
      expect(result.updated).toBe(0);
    });

    it('should update prState when fetched state differs from stored', async () => {
      // PR 101 changed from 'open' to 'merged'
      const mergedPrStatus: VcsPrStatus = {
        number: 101,
        state: 'closed',
        draft: false,
        merged: true,
        mergedAt: new Date('2024-02-01'),
        mergedBy: 'octocat',
        mergeSha: 'abc123',
        url: 'https://github.com/owner/repo/pull/101',
        title: 'PR 101',
      };

      vcsRepo.findActiveTicketLinksWithPrs.mockResolvedValueOnce([mockTicketLinks[0]] as any);
      mockVcsProvider.getPullRequestStatus.mockResolvedValueOnce(mergedPrStatus);
      vcsRepo.updateTicketLinkWithPrState.mockResolvedValueOnce({ result: 'updated', previousState: null });

      const result = await service.syncPrStatus(mockProject as any, mockVcsConnection as any, 'vcs.sync.pr');

      expect(vcsRepo.updateTicketLinkWithPrState).toHaveBeenCalledWith('link-1', 'merged', { expectedState: 'open' });
      expect(result.updated).toBe(1);
    });

    it('should NOT update if fetched state is the same as stored', async () => {
      // PR 101 still 'open'
      const openPrStatus: VcsPrStatus = {
        number: 101,
        state: 'open',
        draft: false,
        merged: false,
        mergedAt: null,
        mergedBy: null,
        mergeSha: null,
        url: 'https://github.com/owner/repo/pull/101',
        title: 'PR 101',
      };

      vcsRepo.findActiveTicketLinksWithPrs.mockResolvedValueOnce([mockTicketLinks[0]] as any);
      mockVcsProvider.getPullRequestStatus.mockResolvedValueOnce(openPrStatus);

      const result = await service.syncPrStatus(mockProject as any, mockVcsConnection as any, 'vcs.sync.pr');

      expect(vcsRepo.updateTicketLinkWithPrState).not.toHaveBeenCalled();
      expect(result.updated).toBe(0);
    });

    it('should set prState to "merged" when PR is merged', async () => {
      const mergedPrStatus: VcsPrStatus = {
        number: 101,
        state: 'closed',
        draft: false,
        merged: true,
        mergedAt: new Date('2024-02-01'),
        mergedBy: 'octocat',
        mergeSha: 'abc123',
        url: 'https://github.com/owner/repo/pull/101',
        title: 'PR 101',
      };

      vcsRepo.findActiveTicketLinksWithPrs.mockResolvedValueOnce([mockTicketLinks[0]] as any);
      mockVcsProvider.getPullRequestStatus.mockResolvedValueOnce(mergedPrStatus);
      vcsRepo.updateTicketLinkWithPrState.mockResolvedValueOnce({ result: 'updated', previousState: null });

      await service.syncPrStatus(mockProject as any, mockVcsConnection as any, 'vcs.sync.pr');

      expect(vcsRepo.updateTicketLinkWithPrState).toHaveBeenCalledWith('link-1', 'merged', { expectedState: 'open' });
    });

    it('should map VcsPrStatus.merged=true to prState="merged"', async () => {
      const mergedPrStatus: VcsPrStatus = {
        number: 101,
        state: 'closed',
        draft: false,
        merged: true,
        mergedAt: new Date(),
        mergedBy: 'user',
        mergeSha: 'sha123',
        url: 'https://github.com/owner/repo/pull/101',
        title: 'Title',
      };

      vcsRepo.findActiveTicketLinksWithPrs.mockResolvedValueOnce([mockTicketLinks[0]] as any);
      mockVcsProvider.getPullRequestStatus.mockResolvedValueOnce(mergedPrStatus);
      vcsRepo.updateTicketLinkWithPrState.mockResolvedValueOnce({ result: 'updated', previousState: null });

      await service.syncPrStatus(mockProject as any, mockVcsConnection as any, 'vcs.sync.pr');

      expect(vcsRepo.updateTicketLinkWithPrState).toHaveBeenCalledWith(
        'link-1',
        'merged',
        { expectedState: 'open' },
      );
    });
  });

  describe('AC5: Skip on general API error', () => {
    it('should skip PR and continue with remaining PRs when getPullRequestStatus throws general API error', async () => {
      vcsRepo.findActiveTicketLinksWithPrs.mockResolvedValueOnce(mockTicketLinks as any);

      // PR 101 throws a general API error (not 404)
      mockVcsProvider.getPullRequestStatus
        .mockRejectedValueOnce(new Error('GitHub API rate limit exceeded'))
        .mockResolvedValueOnce({
          number: 102,
          state: 'open',
          draft: false,
          merged: false,
          mergedAt: null,
          mergedBy: null,
          mergeSha: null,
          url: 'https://github.com/owner/repo/pull/102',
          title: 'PR 102',
        })
        .mockResolvedValueOnce({
          number: 103,
          state: 'closed',
          draft: false,
          merged: true,
          mergedAt: new Date(),
          mergedBy: 'user',
          mergeSha: 'sha103',
          url: 'https://github.com/owner/repo/pull/103',
          title: 'PR 103',
        });

      vcsRepo.updateTicketLinkWithPrState.mockResolvedValue({ result: 'updated', previousState: null });

      const result = await service.syncPrStatus(mockProject as any, mockVcsConnection as any, 'vcs.sync.pr');

      // PR 101 was skipped, PR 102 and 103 were processed
      expect(result.skipped).toBe(1);
      expect(result.updated).toBe(2);
      expect(mockVcsProvider.getPullRequestStatus).toHaveBeenCalledTimes(3);
    });

    it('should count skipped PRs in result summary', async () => {
      vcsRepo.findActiveTicketLinksWithPrs.mockResolvedValueOnce([mockTicketLinks[0]] as any);

      mockVcsProvider.getPullRequestStatus.mockRejectedValueOnce(
        new Error('Server error'),
      );

      const result = await service.syncPrStatus(mockProject as any, mockVcsConnection as any, 'vcs.sync.pr');

      expect(result.skipped).toBe(1);
      expect(result.updated).toBe(0);
    });

    it('should NOT throw when a PR errors - should continue processing remaining PRs', async () => {
      vcsRepo.findActiveTicketLinksWithPrs.mockResolvedValueOnce(mockTicketLinks as any);

      mockVcsProvider.getPullRequestStatus.mockRejectedValueOnce(new Error('API Error'));

      // The service should NOT throw - it should skip and continue
      await expect(
        service.syncPrStatus(mockProject as any, mockVcsConnection as any, 'vcs.sync.pr'),
      ).resolves.not.toThrow();
    });
  });

  describe('AC6: Mark as closed on 404', () => {
    it('should set prState to "closed" when getPullRequestStatus throws NotFoundAppException (404)', async () => {
      vcsRepo.findActiveTicketLinksWithPrs.mockResolvedValueOnce([mockTicketLinks[0]] as any);

      mockVcsProvider.getPullRequestStatus.mockRejectedValueOnce(
        new NotFoundAppException('PR not found'),
      );

      vcsRepo.updateTicketLinkWithPrState.mockResolvedValueOnce({ result: 'updated', previousState: null });

      await service.syncPrStatus(mockProject as any, mockVcsConnection as any, 'vcs.sync.pr');

      expect(vcsRepo.updateTicketLinkWithPrState).toHaveBeenCalledWith('link-1', 'closed', { expectedState: 'open' });
    });

    it('should count 404 PRs as updated (state changed to closed), not skipped', async () => {
      vcsRepo.findActiveTicketLinksWithPrs.mockResolvedValueOnce([mockTicketLinks[0]] as any);

      mockVcsProvider.getPullRequestStatus.mockRejectedValueOnce(
        new NotFoundAppException('PR not found'),
      );

      vcsRepo.updateTicketLinkWithPrState.mockResolvedValueOnce({ result: 'updated', previousState: null });

      const result = await service.syncPrStatus(mockProject as any, mockVcsConnection as any, 'vcs.sync.pr');

      // 404 should be counted as updated, not skipped
      expect(result.updated).toBe(1);
      expect(result.skipped).toBe(0);
    });
  });

  describe('AC7: Returns summary of updated and skipped counts', () => {
    it('should return { updated: number, skipped: number }', async () => {
      vcsRepo.findActiveTicketLinksWithPrs.mockResolvedValueOnce([]);

      const result = await service.syncPrStatus(mockProject as any, mockVcsConnection as any, 'vcs.sync.pr');

      expect(result).toHaveProperty('updated');
      expect(result).toHaveProperty('skipped');
      expect(typeof result.updated).toBe('number');
      expect(typeof result.skipped).toBe('number');
    });

    it('should correctly count multiple PRs with mixed results', async () => {
      // PR 101: updated (state changed)
      // PR 102: skipped (API error)
      // PR 103: updated (state changed)
      vcsRepo.findActiveTicketLinksWithPrs.mockResolvedValueOnce(mockTicketLinks as any);

      mockVcsProvider.getPullRequestStatus
        .mockResolvedValueOnce({
          number: 101,
          state: 'merged',
          draft: false,
          merged: true,
          mergedAt: new Date(),
          mergedBy: 'user',
          mergeSha: 'sha1',
          url: 'https://github.com/owner/repo/pull/101',
          title: 'PR 101',
        })
        .mockRejectedValueOnce(new Error('API Error'))
        .mockResolvedValueOnce({
          number: 103,
          state: 'merged',
          draft: false,
          merged: true,
          mergedAt: new Date(),
          mergedBy: 'user',
          mergeSha: 'sha3',
          url: 'https://github.com/owner/repo/pull/103',
          title: 'PR 103',
        });

      vcsRepo.updateTicketLinkWithPrState.mockResolvedValue({ result: 'updated', previousState: null });

      const result = await service.syncPrStatus(mockProject as any, mockVcsConnection as any, 'vcs.sync.pr');

      expect(result.updated).toBe(2);
      expect(result.skipped).toBe(1);
    });

    it('should return zeros when no active PRs exist', async () => {
      vcsRepo.findActiveTicketLinksWithPrs.mockResolvedValueOnce([]);

      const result = await service.syncPrStatus(mockProject as any, mockVcsConnection as any, 'vcs.sync.pr');

      expect(result.updated).toBe(0);
      expect(result.skipped).toBe(0);
    });

    it('should process all PRs even if some fail to update in DB', async () => {
      vcsRepo.findActiveTicketLinksWithPrs.mockResolvedValueOnce([mockTicketLinks[0], mockTicketLinks[1]] as any);

      // First PR - fetched state differs, needs update
      mockVcsProvider.getPullRequestStatus
        .mockResolvedValueOnce({
          number: 101,
          state: 'merged',
          draft: false,
          merged: true,
          mergedAt: new Date(),
          mergedBy: 'user',
          mergeSha: 'sha1',
          url: 'https://github.com/owner/repo/pull/101',
          title: 'PR 101',
        })
        .mockResolvedValueOnce({
          number: 102,
          state: 'open',
          draft: false,
          merged: false,
          mergedAt: null,
          mergedBy: null,
          mergeSha: null,
          url: 'https://github.com/owner/repo/pull/102',
          title: 'PR 102',
        });

      // First update fails DB; second succeeds
      vcsRepo.updateTicketLinkWithPrState
        .mockRejectedValueOnce(new Error('DB error'))
        .mockResolvedValueOnce({ result: 'updated', previousState: null });

      const result = await service.syncPrStatus(mockProject as any, mockVcsConnection as any, 'vcs.sync.pr');

      // Should have processed both PRs (one updated, one skipped due to DB error)
      expect(result.updated).toBe(1);
      expect(result.skipped).toBe(1);
    });
  });

  describe('Error handling edge cases', () => {
    it('should handle NotFoundAppException vs general errors differently', async () => {
      vcsRepo.findActiveTicketLinksWithPrs.mockResolvedValueOnce([mockTicketLinks[0]] as any);

      // NotFoundAppException should result in prState='closed', not skipped
      mockVcsProvider.getPullRequestStatus.mockRejectedValueOnce(
        new NotFoundAppException('PR not found'),
      );

      vcsRepo.updateTicketLinkWithPrState.mockResolvedValueOnce({ result: 'updated', previousState: null });

      const result = await service.syncPrStatus(mockProject as any, mockVcsConnection as any, 'vcs.sync.pr');

      expect(result.updated).toBe(1);
      expect(vcsRepo.updateTicketLinkWithPrState).toHaveBeenCalledWith('link-1', 'closed', { expectedState: 'open' });
    });

    it('should map fetched state correctly regardless of VCS provider', async () => {
      // When VcsPrStatus.merged is false and state is 'closed', prState should be 'closed'
      vcsRepo.findActiveTicketLinksWithPrs.mockResolvedValueOnce([mockTicketLinks[0]] as any);

      const closedPrStatus: VcsPrStatus = {
        number: 101,
        state: 'closed',
        draft: false,
        merged: false,
        mergedAt: null,
        mergedBy: null,
        mergeSha: null,
        url: 'https://github.com/owner/repo/pull/101',
        title: 'PR 101',
      };

      mockVcsProvider.getPullRequestStatus.mockResolvedValueOnce(closedPrStatus);
      vcsRepo.updateTicketLinkWithPrState.mockResolvedValueOnce({ result: 'updated', previousState: null });

      await service.syncPrStatus(mockProject as any, mockVcsConnection as any, 'vcs.sync.pr');

      // When merged=false and state='closed', prState should be 'closed'
      expect(vcsRepo.updateTicketLinkWithPrState).toHaveBeenCalledWith('link-1', 'closed', { expectedState: 'open' });
    });
  });
});
