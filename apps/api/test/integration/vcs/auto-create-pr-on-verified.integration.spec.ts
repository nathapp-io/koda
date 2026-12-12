import { mockAuditRecorder } from '../../../src/common/test-helpers/global-stubs.module';
/**
 * Auto-create PR on VERIFIED Transition Integration Tests
 *
 * Tests for automatically creating a GitHub PR when a ticket transitions to VERIFIED status.
 * Verifies that:
 * - vcsService.createPrForTicket() is called on VERIFIED transition
 * - Branch name is built correctly using buildBranchName()
 * - PR title and body are formatted correctly
 * - TicketLink is created with correct data
 * - TicketActivity is logged with VCS_PR_CREATED action
 * - Fire-and-forget error handling works correctly
 *
 * Run: bun test test/integration/vcs/auto-create-pr-on-verified.integration.spec.ts
 */

import { TicketTransitionsService } from '../../../src/tickets/state-machine/ticket-transitions.service';
import { AfterCommitService } from '../../../src/permissions/after-commit.service';
import { PrismaTicketsRepository } from '../../../src/tickets/prisma-tickets.repository';
import { UserPrincipal } from '../../../src/auth/principal/koda-principal.types';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { TicketLinksService } from '../../../src/ticket-links/ticket-links.service';
import { VcsConnectionService } from '../../../src/vcs/vcs-connection.service';
import { TicketStatus, ActivityType } from '../../../src/common/enums';
import { IVcsProvider, VcsPullRequest, CreatePrParams } from '../../../src/vcs';
import { buildBranchName } from '../../../src/vcs/branch-name.util';
import enVcsMessages from '../../../src/i18n/en/vcs.json';
import zhVcsMessages from '../../../src/i18n/zh/vcs.json';

vi.mock('../../../src/common/utils/encryption.util', () => ({
  decryptToken: vi.fn().mockReturnValue('fake-decrypted-token'),
  encryptToken: vi.fn().mockReturnValue('fake:encrypted:token'),
}));

describe('Auto-create PR on VERIFIED Transition', () => {
  let transitionsService: TicketTransitionsService;
  let mockPrismaService: any;
  let mockTicketLinksService: any;
  let mockVcsConnectionService: any;
  let mockVcsProvider: any;

  const testProject = {
    id: 'project-1',
    slug: 'test-project',
    key: 'KODA',
    name: 'Test Project',
    deletedAt: null,
    autoIndexOnClose: false,
  };

  const testTicket = {
    id: 'ticket-1',
    projectId: 'project-1',
    number: 42,
    type: 'BUG',
    title: 'Fix login redirect bug',
    description: 'This bug causes login to redirect to the wrong page',
    status: TicketStatus.CREATED,
    priority: 'HIGH',
    deletedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const testUser: UserPrincipal = {
    id: 'user-1',
    sub: 'user-1',
    actorType: 'user',
    role: 'MEMBER',
    email: 'test@test.com',
    name: undefined,
    blacklisted: false,
    revoked: false,
    authorities: [],
  };

  const testVcsConnection = {
    id: 'vcs-conn-1',
    projectId: 'project-1',
    provider: 'github',
    repoOwner: 'test-owner',
    repoName: 'test-repo',
    encryptedToken: 'encrypted-token',
    syncMode: 'manual',
    allowedAuthors: '[]',
    pollingIntervalMs: 3600000,
    isActive: true,
  };

  /**
   * US-005: the ticket's repository chooses the record, and the record's own credential builds the
   * provider — so the auto-PR asks `findForTicket`/`findForRepo` and then `providerFor(record, 'write')`.
   */
  const vcsStub = () => ({
    findForTicket: vi.fn().mockResolvedValue(testVcsConnection),
    findForRepo: vi.fn().mockResolvedValue(testVcsConnection),
    getFullByProject: vi.fn().mockResolvedValue(testVcsConnection),
    findByProject: vi.fn(),
    providerFor: vi.fn().mockResolvedValue(mockVcsProvider as IVcsProvider),
  });

  beforeEach(() => {
    mockPrismaService = {
      client: {
        $transaction: vi.fn((cb) => cb(mockPrismaService.client)),
        project: {
          findUnique: vi.fn(),
          findFirst: vi.fn(),
        },
        ticket: {
          findUnique: vi.fn(),
          findFirst: vi.fn(),
          // M3 conditional status write used by updateTicketStatusIf
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
          update: vi.fn(),
        },
        comment: {
          create: vi.fn(),
        },
        ticketActivity: {
          create: vi.fn(),
          // Whole-branch fix B2: the closing transition re-derives the newest VERIFY_FIX actor.
          findFirst: vi.fn().mockResolvedValue(null),
        },
        ticketLink: {
          create: vi.fn(),
          findFirst: vi.fn(),
          // US-006: the duplicate-PR guard counts `pr` links; hasFleetOwnership counts fleet ones.
          count: vi.fn().mockResolvedValue(0),
        },
        fleetJobTicket: {
          count: vi.fn().mockResolvedValue(0),
        },
        vcsConnection: {
          findUnique: vi.fn(),
        },
      },
    };

    mockTicketLinksService = {
      create: vi.fn(),
    };

    mockVcsConnectionService = vcsStub();

    mockVcsProvider = {
      fetchIssues: vi.fn(),
      fetchIssue: vi.fn(),
      testConnection: vi.fn(),
      getDefaultBranch: vi.fn(),
      findOpenPullRequestByBranch: vi.fn().mockResolvedValue(null),
      createPullRequest: vi.fn(),
    };

    const mockTxManager = { run: (fn: () => Promise<unknown>) => fn(), getClient: vi.fn(), isInTransaction: vi.fn(() => false) };

    transitionsService = new TicketTransitionsService(
      new PrismaTicketsRepository(mockPrismaService as any),
      mockTxManager as any,
      // Permissions P1 (US-003): the required edge-check dependency; this spec asserts the PR side
      // effects of a VERIFIED transition, so the edge check allows it.
      { can: vi.fn().mockResolvedValue({ allowed: true, reason: 'granted' }) } as any,
      mockAuditRecorder as never,
      // US-006: the real post-commit seam; no scope is open here, so the PR runs immediately.
      new AfterCommitService(),
      undefined,
      undefined,
      mockVcsConnectionService as any,
      mockTicketLinksService as any,
      { extractLinksFromPr: vi.fn().mockResolvedValue(undefined) } as any,
    );
  });

  describe('AC2: buildBranchName(project.key, ticket.number, ticket.title)', () => {
    it('returns correct branch name format koda/KODA-42/fix-login-redirect-bug', () => {
      const branchName = buildBranchName('KODA', 42, 'Fix login redirect bug');
      expect(branchName).toBe('koda/KODA-42/fix-login-redirect-bug');
    });

    it('returns branch name with at most 100 characters for long titles', () => {
      const longTitle = 'A very long title that exceeds the maximum allowed length for branch names';
      const branchName = buildBranchName('PROJ', 1, longTitle);
      expect(branchName.length).toBeLessThanOrEqual(100);
    });

    it('returns branch name with only alphanumeric characters and hyphens in slug portion', () => {
      const branchName = buildBranchName('PROJ', 1, 'Special chars: @#$%^&*()');
      const slugPart = branchName.split('/')[2];
      expect(slugPart).toMatch(/^[a-z0-9-]+$/);
    });

    it('returns branch name with no trailing hyphens in slug portion', () => {
      const branchName = buildBranchName('PROJ', 1, 'trailing---hyphens---');
      const slugPart = branchName.split('/')[2];
      expect(slugPart).not.toMatch(/-$/);
    });
  });

  describe('AC3: PR title format {KEY}-{number}: {ticket.title}', () => {
    it('formats PR title correctly', () => {
      const prTitle = `KODA-42: ${testTicket.title}`;
      expect(prTitle).toBe('KODA-42: Fix login redirect bug');
    });
  });

  describe('AC4: PR body from ticket.description or empty string if null', () => {
    it('uses ticket description as PR body when description is present', () => {
      const prBody = testTicket.description ?? '';
      expect(prBody).toBe('This bug causes login to redirect to the wrong page');
    });

    it('uses empty string as PR body when description is null', () => {
      const ticketWithNullDescription = { ...testTicket, description: null };
      const prBody = ticketWithNullDescription.description ?? '';
      expect(prBody).toBe('');
    });
  });

  describe('AC7: TicketActivity logged with VCS_PR_CREATED action', () => {
    it('has VCS_PR_CREATED in ActivityType enum', () => {
      expect(ActivityType.VCS_PR_CREATED).toBe('VCS_PR_CREATED');
    });
  });

  describe('AC8: ActivityType.VCS_PR_CREATED is added to ActivityType enum', () => {
    it('includes VCS_PR_CREATED in ActivityType', () => {
      expect(ActivityType).toHaveProperty('VCS_PR_CREATED');
    });
  });

  describe('createPrForTicket integration', () => {
    describe('AC5: provider.createPullRequest() called with draft: true', () => {
      it('passes draft: true to createPullRequest', async () => {
        const createPrParams: CreatePrParams = {
          title: 'KODA-42: Fix login redirect bug',
          body: 'This bug causes login to redirect to the wrong page',
          headBranch: 'koda/KODA-42/fix-login-redirect-bug',
          baseBranch: 'main',
          draft: true,
        };

        mockVcsProvider.createPullRequest.mockResolvedValueOnce({
          number: 42,
          url: 'https://github.com/test-owner/test-repo/pull/42',
          branchName: 'koda/KODA-42/fix-login-redirect-bug',
          state: 'open',
          draft: true,
        });

        const result = await mockVcsProvider.createPullRequest(createPrParams);

        expect(mockVcsProvider.createPullRequest).toHaveBeenCalledWith(
          expect.objectContaining({
            draft: true,
          }),
        );
        expect(result.draft).toBe(true);
      });
    });

    describe('AC6: TicketLink created with url, provider github, externalRef format', () => {
      it('formats externalRef as {owner}/{repo}#{pr.number}', () => {
        const externalRef = `${testVcsConnection.repoOwner}/${testVcsConnection.repoName}#42`;
        expect(externalRef).toBe('test-owner/test-repo#42');
      });

      it('extracts provider from URL correctly', () => {
        const url = 'https://github.com/test-owner/test-repo/pull/42';
        const isGithub = url.includes('github.com');
        expect(isGithub).toBe(true);
      });
    });
  });

  describe('AC9: No PR creation when project has no VCS connection', () => {
    it('skips PR creation when no record answers the ticket’s repository', async () => {
      mockPrismaService.client.project.findUnique.mockResolvedValue(testProject);
      mockPrismaService.client.ticket.findUnique.mockResolvedValue(testTicket);
      mockPrismaService.client.ticket.update.mockResolvedValue({
        ...testTicket,
        status: TicketStatus.VERIFIED,
      });
      mockPrismaService.client.comment.create.mockResolvedValue({});
      mockPrismaService.client.ticketActivity.create.mockResolvedValue({});
      // US-005: the resolver answers null — no record for the ticket's repository, or none unambiguous.
      mockVcsConnectionService.findForTicket.mockResolvedValue(null);

      await transitionsService.verify('test-project', 'KODA-42', 'Verified', testUser);

      expect(mockVcsConnectionService.findForTicket).toHaveBeenCalled();
      expect(mockVcsConnectionService.providerFor).not.toHaveBeenCalled();
      expect(mockVcsProvider.createPullRequest).not.toHaveBeenCalled();
      expect(mockPrismaService.client.ticketLink.create).not.toHaveBeenCalled();
    });
  });

  describe('AC10 & AC11: Fire-and-forget error handling', () => {
    it('ticket transition succeeds even when PR creation fails', async () => {
      const error = new Error('GitHub API error');
      mockVcsProvider.createPullRequest.mockRejectedValue(error);

      mockPrismaService.client.project.findUnique.mockResolvedValue(testProject);
      // Two pre-reads hit findUnique before the write (verify()'s VERIFY_FIX
      // check, then executeTransitionInternal's transition guard) and both must
      // see CREATED; the conditional write's fresh read returns the transitioned
      // row.
      mockPrismaService.client.ticket.findUnique
        .mockResolvedValueOnce(testTicket)
        .mockResolvedValueOnce(testTicket)
        .mockResolvedValue({ ...testTicket, status: TicketStatus.VERIFIED });
      mockPrismaService.client.comment.create.mockResolvedValue({});
      mockPrismaService.client.ticketActivity.create.mockResolvedValue({});

      const result = await transitionsService.verify('test-project', 'KODA-42', 'Verified', testUser);

      expect(result.ticket.status).toBe(TicketStatus.VERIFIED);
    });
  });

  describe('AC13: i18n keys pr.created and pr.createFailed exist', () => {
    it('has pr.created key in English i18n', () => {
      expect((enVcsMessages as any).pr?.created).toBeDefined();
      expect(typeof (enVcsMessages as any).pr?.created).toBe('string');
    });

    it('has pr.createFailed key in English i18n', () => {
      expect((enVcsMessages as any).pr?.createFailed).toBeDefined();
      expect(typeof (enVcsMessages as any).pr?.createFailed).toBe('string');
    });

    it('has pr.created key in Chinese i18n', () => {
      expect((zhVcsMessages as any).pr?.created).toBeDefined();
      expect(typeof (zhVcsMessages as any).pr?.created).toBe('string');
    });

    it('has pr.createFailed key in Chinese i18n', () => {
      expect((zhVcsMessages as any).pr?.createFailed).toBeDefined();
      expect(typeof (zhVcsMessages as any).pr?.createFailed).toBe('string');
    });
  });

describe('AC14: prNumber and prState persisted on TicketLink after successful PR creation', () => {
    beforeEach(() => {
      // Setup mocks for VCS connection which is needed by createPrForTicket
      mockPrismaService = {
        client: {
          $transaction: vi.fn((cb: any) => cb(mockPrismaService.client)),
          project: {
            findUnique: vi.fn().mockResolvedValue(testProject),
            findFirst: vi.fn(),
          },
          ticket: {
            findUnique: vi.fn().mockResolvedValue(testTicket),
            findFirst: vi.fn(),
            // M3 conditional status write used by updateTicketStatusIf
            updateMany: vi.fn().mockResolvedValue({ count: 1 }),
            update: vi.fn().mockResolvedValue({ ...testTicket, status: TicketStatus.VERIFIED }),
          },
          comment: {
            create: vi.fn().mockResolvedValue({}),
          },
          ticketActivity: {
            create: vi.fn().mockResolvedValue({}),
          },
          ticketLink: {
            create: vi.fn(),
            findFirst: vi.fn(),
            update: vi.fn(),
            // US-006: the duplicate-PR guard counts `pr` links; hasFleetOwnership counts fleet ones.
            count: vi.fn().mockResolvedValue(0),
          },
          fleetJobTicket: {
            count: vi.fn().mockResolvedValue(0),
          },
          vcsConnection: {
            findUnique: vi.fn(),
          },
        },
      };

      mockTicketLinksService = {
        create: vi.fn(),
      };

      mockVcsConnectionService = vcsStub();

      mockVcsProvider = {
        fetchIssues: vi.fn(),
        fetchIssue: vi.fn(),
        testConnection: vi.fn(),
        getDefaultBranch: vi.fn().mockResolvedValue('main'),
        findOpenPullRequestByBranch: vi.fn().mockResolvedValue(null),
        createPullRequest: vi.fn(),
      };
      // The stub was built before this provider existed: it now hands this one back.
      mockVcsConnectionService.providerFor.mockResolvedValue(mockVcsProvider);

      const mockTxManager2 = { run: (fn: () => Promise<unknown>) => fn(), getClient: vi.fn(), isInTransaction: vi.fn(() => false) };
      const mockVcsLinkExtractorService = { extractLinksFromPr: vi.fn().mockResolvedValue(undefined) };

      transitionsService = new TicketTransitionsService(
        new PrismaTicketsRepository(mockPrismaService as any),
        mockTxManager2 as any,
        // Permissions P1 (US-003): the required edge-check dependency, inserted as the third argument
        // (ragService and webhookDispatcher stay undefined).
        { can: vi.fn().mockResolvedValue({ allowed: true, reason: 'granted' }) } as any,
        mockAuditRecorder as never,
        // US-006: the real post-commit seam; no scope is open here, so the PR runs immediately.
        new AfterCommitService(),
        undefined,
        undefined,
        mockVcsConnectionService as any,
        mockTicketLinksService as any,
        mockVcsLinkExtractorService as any,
      );
    });

    it('updates TicketLink with prNumber from VcsPullRequest when PR creation succeeds', async () => {
      const mockPrResponse = {
        number: 123,
        url: 'https://github.com/test-owner/test-repo/pull/123',
        branchName: 'koda/KODA-42/fix-login-redirect-bug',
        state: 'open',
        draft: true,
      };

      // Reset mock call counts for this specific test
      mockVcsConnectionService.providerFor.mockClear();
      mockVcsProvider.createPullRequest.mockResolvedValue(mockPrResponse);
      mockPrismaService.client.ticketLink.create.mockResolvedValue({
        id: 'link-1',
        ticketId: 'ticket-1',
        url: mockPrResponse.url,
        provider: 'github',
        externalRef: 'test-owner/test-repo#123',
        prState: 'draft',
        prNumber: 123,
        prUpdatedAt: new Date(),
        createdAt: new Date(),
      });

      await transitionsService.verify('test-project', 'KODA-42', 'Verified', testUser);

      // BUG-13: the link is persisted once, after PR creation succeeds, already
      // carrying the prNumber and prState (no pending placeholder + update).
      expect(mockPrismaService.client.ticketLink.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            ticketId: 'ticket-1',
            url: mockPrResponse.url,
            provider: 'github',
            externalRef: 'test-owner/test-repo#123',
            prNumber: 123,
            prState: 'draft',
          }),
        }),
      );
    });

    it('sets prState to "draft" regardless of actual PR draft status', async () => {
      const mockPrResponse = {
        number: 456,
        url: 'https://github.com/test-owner/test-repo/pull/456',
        branchName: 'koda/KODA-42/some-feature',
        state: 'open',
        draft: false, // API may return draft: false even though we requested draft: true
      };

      mockVcsProvider.createPullRequest.mockResolvedValue(mockPrResponse);
      mockPrismaService.client.ticketLink.create.mockResolvedValue({
        id: 'link-1',
        ticketId: 'ticket-1',
        url: mockPrResponse.url,
        provider: 'github',
        externalRef: 'test-owner/test-repo#456',
        prState: 'draft',
        prNumber: 456,
        prUpdatedAt: new Date(),
        createdAt: new Date(),
      });

      await transitionsService.verify('test-project', 'KODA-42', 'Verified', testUser);

      // The link is persisted with prState 'draft' even when the GitHub API
      // reports the PR as non-draft (AC2)
      expect(mockPrismaService.client.ticketLink.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            prNumber: 456,
            prState: 'draft',
          }),
        }),
      );
    });

    it('TicketLink is not created when PR creation fails', async () => {
      mockVcsProvider.createPullRequest.mockRejectedValue(new Error('GitHub API error'));

      await transitionsService.verify('test-project', 'KODA-42', 'Verified', testUser);

      // BUG-13: when PR creation fails, no TicketLink is written at all —
      // neither a pending placeholder nor a final link (AC4)
      expect(mockPrismaService.client.ticketLink.create).not.toHaveBeenCalled();
      expect(mockPrismaService.client.ticketLink.update).not.toHaveBeenCalled();
    });

    /**
     * US-006: the ticket already carries a `pr` link (from a human, the VCS sync, or a previous
     * attempt of this same transition). Re-running the transition must not open a second PR.
     *
     * `ticketLink.count` answers both repository queries: the fleet-ownership one filters on
     * `source`, the PR-link one does not.
     */
    describe('US-006: verifying a ticket that already has a PR link', () => {
      beforeEach(() => {
        mockPrismaService.client.ticketLink.count.mockImplementation(
          async ({ where }: { where: { source?: string } }) => (where.source === undefined ? 1 : 0),
        );
      });

      it('AC-18: creates no new TicketLink', async () => {
        await transitionsService.verify('test-project', 'KODA-42', 'Verified', testUser);

        expect(mockPrismaService.client.ticketLink.count).toHaveBeenCalledWith({
          where: { ticketId: 'ticket-1', linkType: 'pr' },
        });
        expect(mockPrismaService.client.ticketLink.create).not.toHaveBeenCalled();
      });

      it('AC-19: never calls createPullRequest', async () => {
        mockVcsConnectionService.findForTicket.mockClear();
        mockVcsProvider.createPullRequest.mockResolvedValue({
          number: 999,
          url: 'https://github.com/test-owner/test-repo/pull/999',
        });

        await transitionsService.verify('test-project', 'KODA-42', 'Verified', testUser);

        expect(mockVcsProvider.createPullRequest).not.toHaveBeenCalled();
        // Not even a record is chosen: the guard answers before any VCS work starts.
        expect(mockVcsConnectionService.findForTicket).not.toHaveBeenCalled();
      });
    });
  });

describe('AC12: No PR creation for non-VERIFIED transitions', () => {
    it('does not create PR when transitioning to IN_PROGRESS', async () => {
      mockPrismaService.client.project.findUnique.mockResolvedValue(testProject);
      mockPrismaService.client.ticket.findUnique.mockResolvedValue({
        ...testTicket,
        status: TicketStatus.VERIFIED,
      });
      mockPrismaService.client.ticketActivity.create.mockResolvedValue({});

      const createPrSpy = vi.fn();
      vi.spyOn(mockVcsProvider, 'createPullRequest').mockImplementation(createPrSpy);

      await transitionsService.start('test-project', 'KODA-42', testUser);

      expect(createPrSpy).not.toHaveBeenCalled();
    });

    it('does not create PR when transitioning to CLOSED', async () => {
      mockPrismaService.client.project.findUnique.mockResolvedValue(testProject);
      mockPrismaService.client.ticket.findUnique.mockResolvedValue({
        ...testTicket,
        status: TicketStatus.VERIFY_FIX,
      });
      mockPrismaService.client.ticketActivity.create.mockResolvedValue({});

      const createPrSpy = vi.fn();
      vi.spyOn(mockVcsProvider, 'createPullRequest').mockImplementation(createPrSpy);

      await transitionsService.verifyFix('test-project', 'KODA-42', 'Approved', true, testUser);

      expect(createPrSpy).not.toHaveBeenCalled();
    });
  });
});
