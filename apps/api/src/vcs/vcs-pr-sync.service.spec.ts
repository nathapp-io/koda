import type { Mock, Mocked } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import { VcsPrSyncService } from './vcs-pr-sync.service';
import { IVcsRepository, TicketLinkData, VCS_REPOSITORY } from './domain/vcs.repository';
import { NotFoundAppException } from '@nathapp/nestjs-common';
import type { VcsConnectionDomain } from './domain/vcs.domain';
import { VcsPrStatus } from './types';
import { AuditRecorder } from '../audit/audit-recorder.service';
import { currentContext, runWithActor } from '../action-context/action-context';
import type { IVcsConfig } from '../config/vcs.config';
import type { GitHubAppClient } from '../fleet/git-broker/github-app-client';
import type { GitLabRepoCredentials } from '../fleet/git-broker/gitlab-repo-credentials';
import { VcsCredentialResolver } from './vcs-credential.resolver';

vi.mock('./factory', () => ({
  createVcsProvider: vi.fn(),
}));

vi.mock('../common/utils/encryption.util', () => ({
  decryptToken: vi.fn().mockReturnValue('plain-token'),
}));

import { createVcsProvider } from './factory';

/**
 * US-004: the PR sync resolves its forge client through the resolver. These records are legacy ones, so the
 * resolver opens their PAT with the configured key and builds the provider through the mocked factory.
 */
const credentials = (): VcsCredentialResolver => new VcsCredentialResolver(
  { mintIssueReadToken: vi.fn(), mintInstallationToken: vi.fn() } as unknown as GitHubAppClient,
  { resolve: vi.fn() } as unknown as GitLabRepoCredentials,
  {
    encryptionKey: 'ab'.repeat(32),
    defaultPollingIntervalMs: 600000,
    githubApiUrl: 'https://api.github.com',
    gitlabApiUrl: 'https://gitlab.com/api/v4',
  } as IVcsConfig,
);

function makeProject(overrides?: Partial<{ id: string; key: string }>): { id: string; key: string } {
  return {
    id: 'proj-1',
    key: 'TEST',
    ...overrides,
  };
}

function makeConnection(overrides?: Partial<VcsConnectionDomain>): VcsConnectionDomain {
  return {
    fleetRepoId: null, fleetRepo: null,
    id: 'conn-1',
    projectId: 'proj-1',
    provider: 'github',
    repoOwner: 'owner',
    repoName: 'repo',
    encryptedToken: 'enc-token',
    syncMode: 'polling',
    allowedAuthors: '[]',
    pollingIntervalMs: 600000,
    webhookSecret: null,
    lastSyncedAt: null,
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeTicketLink(overrides?: Partial<TicketLinkData>): TicketLinkData {
  return {
    id: 'link-1',
    ticketId: 'ticket-1',
    prNumber: 7,
    prState: 'open',
    url: 'https://github.com/owner/repo/pull/7',
    externalRef: null,
    ticket: {
      id: 'ticket-1',
      status: 'IN_PROGRESS',
      projectId: 'proj-1',
      number: 42,
      externalVcsId: null,
    },
    ...overrides,
  };
}

function makePrStatus(overrides?: Partial<VcsPrStatus>): VcsPrStatus {
  return {
    number: 7,
    state: 'open',
    draft: false,
    merged: false,
    mergedAt: null,
    mergedBy: null,
    mergeSha: null,
    url: 'https://github.com/owner/repo/pull/7',
    title: 'Fix the bug',
    branchName: 'feature/fix',
    ...overrides,
  };
}

function createMockRepo(): Mocked<IVcsRepository> {
  return {
    findActiveTicketLinksWithPrs: vi.fn().mockResolvedValue([]),
    findTicketLinkForConnectionPr: vi.fn().mockResolvedValue(null),
    updateTicketLinkWithPrState: vi.fn().mockResolvedValue({ result: 'updated', previousState: null }),
    applyMergedPrTransition: vi.fn().mockResolvedValue(true),
    findTicketWithProject: vi.fn().mockResolvedValue(null),
    findProjectById: vi.fn().mockResolvedValue(null),
    findVcsConnectionByProjectId: vi.fn().mockResolvedValue(null),
    findVcsConnectionByRepoId: vi.fn().mockResolvedValue(null),
    findVcsConnectionsByProjectId: vi.fn().mockResolvedValue([]),
    findVcsConnectionForRepo: vi.fn().mockResolvedValue(null),
    findProjectRepo: vi.fn().mockResolvedValue(null),
    findVcsConnectionById: vi.fn().mockResolvedValue(null),
    findVcsConnectionByProjectSlug: vi.fn().mockResolvedValue(null),
    findPollingConnections: vi.fn().mockResolvedValue([]),
    createVcsConnection: vi.fn(),
    updateVcsConnection: vi.fn(),
    updateVcsConnectionLastSynced: vi.fn().mockResolvedValue(undefined),
    deleteVcsConnection: vi.fn().mockResolvedValue(undefined),
    createVcsSyncLog: vi.fn().mockResolvedValue({} as never),
    findLatestSyncLogs: vi.fn().mockResolvedValue([]),
    deleteVcsConnectionById: vi.fn().mockResolvedValue(false),
    findExistingTicketByExternalId: vi.fn().mockResolvedValue(null),
    createTicketFromIssue: vi.fn(),
    deactivateConnectionsForProject: vi.fn().mockResolvedValue([]),
    updateVcsConnectionById: vi.fn(),
    findPendingOutboxEvents: vi.fn().mockResolvedValue([]),
  } as Mocked<IVcsRepository>;
}

describe('VcsPrSyncService', () => {
  let service: VcsPrSyncService;
  let module: TestingModule;
  let mockRepo: Mocked<IVcsRepository>;
  let mockAuditRecorder: { audited: Mock; record: Mock };
  let mockProvider: {
    getPullRequestStatus: Mock;
    listPrCommits: Mock;
    fetchIssues: Mock;
    fetchIssue: Mock;
    testConnection: Mock;
  };

  const project = makeProject();
  const connection = makeConnection();

  beforeEach(async () => {
    mockRepo = createMockRepo();
    mockAuditRecorder = {
      audited: vi.fn(async (fn: () => Promise<unknown>, entriesOf: (result: unknown) => unknown) => {
        const result = await fn();
        const entries = entriesOf(result);
        for (const entry of Array.isArray(entries) ? entries : entries ? [entries] : []) {
          mockAuditRecorder.record(entry);
        }
        return result;
      }),
      record: vi.fn(),
    };

    mockProvider = {
      getPullRequestStatus: vi.fn().mockResolvedValue(makePrStatus()),
      listPrCommits: vi.fn().mockResolvedValue([]),
      fetchIssues: vi.fn(),
      fetchIssue: vi.fn(),
      testConnection: vi.fn(),
    };

    (createVcsProvider as Mock).mockReturnValue(mockProvider);

    module = await Test.createTestingModule({
      providers: [
        VcsPrSyncService,
        { provide: VCS_REPOSITORY, useValue: mockRepo },
        { provide: AuditRecorder, useValue: mockAuditRecorder },
        { provide: VcsCredentialResolver, useValue: credentials() },
      ],
    }).compile();

    service = module.get<VcsPrSyncService>(VcsPrSyncService);
  });

  afterEach(async () => {
    await module.close();
    vi.clearAllMocks();
  });

  describe('split PR sync', () => {
    it('F2: does not audit a transition skipped by the current-ticket guard', async () => {
      mockRepo.applyMergedPrTransition.mockResolvedValue(false);
      await service.handleMergedPrAutoTransition(makeTicketLink(), makePrStatus({ merged: true }), { rethrow: true });
      expect(mockRepo.applyMergedPrTransition).toHaveBeenCalledOnce();
      expect(mockAuditRecorder.record).not.toHaveBeenCalled();
    });
    it('PR AC-8: strict apply rethrows the first write error', async () => {
      mockRepo.findActiveTicketLinksWithPrs.mockResolvedValue([makeTicketLink()]);
      mockProvider.getPullRequestStatus.mockResolvedValue(makePrStatus({ state: 'closed' }));
      const fetched = await service.fetchPrStatuses(project, connection);
      expect(mockRepo.updateTicketLinkWithPrState).not.toHaveBeenCalled();
      mockRepo.updateTicketLinkWithPrState.mockRejectedValue(new Error('write failed'));
      await expect(service.applyPrStatuses(project, connection, fetched, 'vcs.sync.pr', { isolate: false })).rejects.toThrow('write failed');
      expect(mockRepo.updateTicketLinkWithPrState).toHaveBeenCalledOnce();
    });
    it.each(['fetch', '404 write', 'merge transition'])('strict apply propagates %s failure', async (failure) => {
      mockRepo.findActiveTicketLinksWithPrs.mockResolvedValue([makeTicketLink()]);
      if (failure === 'fetch') mockProvider.getPullRequestStatus.mockRejectedValue(new Error('fetch failed'));
      if (failure === '404 write') {
        mockProvider.getPullRequestStatus.mockRejectedValue(new NotFoundAppException({}, 'vcs'));
        mockRepo.updateTicketLinkWithPrState.mockRejectedValue(new Error('close failed'));
      }
      if (failure === 'merge transition') {
        mockProvider.getPullRequestStatus.mockResolvedValue(makePrStatus({ merged: true }));
        mockRepo.applyMergedPrTransition.mockRejectedValue(new Error('transition failed'));
      }
      const fetched = await service.fetchPrStatuses(project, connection);
      await expect(service.applyPrStatuses(project, connection, fetched, 'vcs.sync.pr', { isolate: false })).rejects.toThrow('failed');
    });
    it('PR AC-9: immediate sync skips failed fetch and updates the other link', async () => {
      mockRepo.findActiveTicketLinksWithPrs.mockResolvedValue([makeTicketLink(), makeTicketLink({ id: 'link-2', prNumber: 8 })]);
      mockProvider.getPullRequestStatus.mockRejectedValueOnce(new Error('fetch failed')).mockResolvedValueOnce(makePrStatus({ number: 8, state: 'closed' }));
      expect(await service.syncPrStatus(project, connection, 'vcs.sync.pr')).toEqual({ updated: 1, skipped: 1 });
      expect(mockRepo.updateTicketLinkWithPrState).toHaveBeenCalledExactlyOnceWith('link-2', 'closed', { expectedState: 'open' });
    });
  });

  describe('syncPrStatus', () => {
    it('should return updated=0 and skipped=0 when there are no active PR ticket links', async () => {
      mockRepo.findActiveTicketLinksWithPrs.mockResolvedValue([]);

      const result = await service.syncPrStatus(project, connection, 'vcs.sync.pr');

      expect(result.updated).toBe(0);
      expect(result.skipped).toBe(0);
    });

    it('should update prState when it has changed', async () => {
      const link = makeTicketLink({ prState: 'open' });
      mockRepo.findActiveTicketLinksWithPrs.mockResolvedValue([link]);
      mockProvider.getPullRequestStatus.mockResolvedValue(makePrStatus({ state: 'closed', merged: false }));

      const result = await service.syncPrStatus(project, connection, 'vcs.sync.pr');

      expect(mockRepo.updateTicketLinkWithPrState).toHaveBeenCalledWith(link.id, 'closed', { expectedState: 'open' });
      expect(result.updated).toBe(1);
      expect(result.skipped).toBe(0);
    });

    it('AC-19: records no audit entry when the PR-state write returns already-merged', async () => {
      const link = makeTicketLink({ prState: 'open' });
      mockRepo.findActiveTicketLinksWithPrs.mockResolvedValue([link]);
      mockProvider.getPullRequestStatus.mockResolvedValue(makePrStatus({ state: 'closed', merged: false }));
      mockRepo.updateTicketLinkWithPrState.mockResolvedValueOnce({ result: 'already-merged', previousState: 'merged' });

      const result = await service.syncPrStatus(project, connection, 'vcs.sync.pr');

      expect(result).toEqual({ updated: 0, skipped: 0 });
      expect(mockRepo.updateTicketLinkWithPrState).toHaveBeenCalledWith(link.id, 'closed', { expectedState: 'open' });
      expect(mockAuditRecorder.audited).toHaveBeenCalledTimes(1);
      expect(mockAuditRecorder.record).not.toHaveBeenCalled();
    });

    it('should not update prState when it has not changed', async () => {
      const link = makeTicketLink({ prState: 'open' });
      mockRepo.findActiveTicketLinksWithPrs.mockResolvedValue([link]);
      mockProvider.getPullRequestStatus.mockResolvedValue(makePrStatus({ state: 'open', merged: false }));

      const result = await service.syncPrStatus(project, connection, 'vcs.sync.pr');

      expect(mockRepo.updateTicketLinkWithPrState).not.toHaveBeenCalled();
      expect(result.updated).toBe(0);
    });

    it('should mark prState as closed when the provider returns NotFoundAppException (PR not found)', async () => {
      const link = makeTicketLink({ prState: 'open' });
      mockRepo.findActiveTicketLinksWithPrs.mockResolvedValue([link]);
      mockProvider.getPullRequestStatus.mockRejectedValue(new NotFoundAppException({}, 'vcs'));

      const result = await service.syncPrStatus(project, connection, 'vcs.sync.pr');

      expect(mockRepo.updateTicketLinkWithPrState).toHaveBeenCalledWith(link.id, 'closed', { expectedState: 'open' });
      expect(result.updated).toBe(1);
    });

    it('should skip the PR and increment skipped counter on general API error', async () => {
      const link = makeTicketLink({ prState: 'open' });
      mockRepo.findActiveTicketLinksWithPrs.mockResolvedValue([link]);
      mockProvider.getPullRequestStatus.mockRejectedValue(new Error('API rate limit'));

      const result = await service.syncPrStatus(project, connection, 'vcs.sync.pr');

      expect(mockRepo.updateTicketLinkWithPrState).not.toHaveBeenCalled();
      expect(result.skipped).toBe(1);
      expect(result.updated).toBe(0);
    });

    it('should apply merged PR auto-transition when ticket is IN_PROGRESS and PR merges', async () => {
      const link = makeTicketLink({
        prState: 'open',
        ticket: {
          id: 'ticket-1',
          status: 'IN_PROGRESS',
          projectId: 'proj-1',
          number: 42,
          externalVcsId: null,
        },
      });
      mockRepo.findActiveTicketLinksWithPrs.mockResolvedValue([link]);
      mockProvider.getPullRequestStatus.mockResolvedValue(
        makePrStatus({ merged: true, mergedBy: 'alice', mergeSha: 'sha123' }),
      );

      await service.syncPrStatus(project, connection, 'vcs.sync.pr');

      expect(mockRepo.applyMergedPrTransition).toHaveBeenCalledWith(
        expect.objectContaining({ ticketId: 'ticket-1' }),
      );
      expect(mockRepo.updateTicketLinkWithPrState).toHaveBeenCalledWith(link.id, 'merged', { expectedState: 'open' });
    });

    it('should still update prState to merged even when auto-transition fails', async () => {
      const link = makeTicketLink({
        prState: 'open',
        ticket: {
          id: 'ticket-1',
          status: 'IN_PROGRESS',
          projectId: 'proj-1',
          number: 42,
          externalVcsId: null,
        },
      });
      mockRepo.findActiveTicketLinksWithPrs.mockResolvedValue([link]);
      mockProvider.getPullRequestStatus.mockResolvedValue(makePrStatus({ merged: true }));
      mockRepo.applyMergedPrTransition.mockRejectedValue(new Error('DB error'));

      const result = await service.syncPrStatus(project, connection, 'vcs.sync.pr');

      expect(mockRepo.updateTicketLinkWithPrState).toHaveBeenCalledWith(link.id, 'merged', { expectedState: 'open' });
      expect(result.updated).toBe(1);
    });

    it('should map open PR with draft=true to draft prState', async () => {
      const link = makeTicketLink({ prState: 'open' });
      mockRepo.findActiveTicketLinksWithPrs.mockResolvedValue([link]);
      mockProvider.getPullRequestStatus.mockResolvedValue(
        makePrStatus({ state: 'open', draft: true, merged: false }),
      );

      await service.syncPrStatus(project, connection, 'vcs.sync.pr');

      expect(mockRepo.updateTicketLinkWithPrState).toHaveBeenCalledWith(link.id, 'draft', { expectedState: 'open' });
    });

    it('should process remaining links even when one link fails', async () => {
      const link1 = makeTicketLink({ id: 'link-1', prNumber: 7, prState: 'open' });
      const link2 = makeTicketLink({ id: 'link-2', prNumber: 8, prState: 'open' });
      mockRepo.findActiveTicketLinksWithPrs.mockResolvedValue([link1, link2]);
      mockProvider.getPullRequestStatus
        .mockRejectedValueOnce(new Error('API error for PR 7'))
        .mockResolvedValueOnce(makePrStatus({ number: 8, state: 'closed' }));

      const result = await service.syncPrStatus(project, connection, 'vcs.sync.pr');

      expect(result.skipped).toBe(1);
      expect(result.updated).toBe(1);
      expect(mockRepo.updateTicketLinkWithPrState).toHaveBeenCalledWith('link-2', 'closed', { expectedState: 'open' });
    });
  });

  describe('handleMergedPrAutoTransition', () => {
    it('should apply the transition when ticket is IN_PROGRESS', async () => {
      const link = makeTicketLink({
        ticket: { id: 'ticket-1', status: 'IN_PROGRESS', projectId: 'proj-1', number: 42, externalVcsId: null },
      });
      const prStatus = makePrStatus({ merged: true, mergedBy: 'alice', mergeSha: 'abc' });

      await service.handleMergedPrAutoTransition(link, prStatus);

      expect(mockRepo.applyMergedPrTransition).toHaveBeenCalledWith({
        ticketId: 'ticket-1',
        externalRef: link.externalRef,
        prUrl: prStatus.url,
        mergedBy: 'alice',
        mergeSha: 'abc',
      });
    });

    it('delegates eligibility to the live conditional transition when the candidate snapshot is stale', async () => {
      const link = makeTicketLink({
        ticket: { id: 'ticket-1', status: 'VERIFIED', projectId: 'proj-1', number: 42, externalVcsId: null },
      });
      const prStatus = makePrStatus({ merged: true });

      await service.handleMergedPrAutoTransition(link, prStatus);

      expect(mockRepo.applyMergedPrTransition).toHaveBeenCalledWith({
        ticketId: 'ticket-1',
        externalRef: link.externalRef,
        prUrl: prStatus.url,
        mergedBy: null,
        mergeSha: null,
      });
    });

    it('should skip transition when link has no ticket', async () => {
      const link = makeTicketLink({ ticket: undefined });
      const prStatus = makePrStatus({ merged: true });

      await service.handleMergedPrAutoTransition(link, prStatus);

      expect(mockRepo.applyMergedPrTransition).not.toHaveBeenCalled();
    });

    it('should not throw when applyMergedPrTransition fails', async () => {
      const link = makeTicketLink({
        ticket: { id: 'ticket-1', status: 'IN_PROGRESS', projectId: 'proj-1', number: 42, externalVcsId: null },
      });
      const prStatus = makePrStatus({ merged: true });
      mockRepo.applyMergedPrTransition.mockRejectedValue(new Error('DB error'));

      await expect(service.handleMergedPrAutoTransition(link, prStatus)).resolves.not.toThrow();
    });
  });

  describe('applyMergedPr (C9 §3.5, D457)', () => {
    const merged: VcsPrStatus = {
      number: 7, state: 'closed', draft: false, merged: true, mergedAt: new Date('2026-10-06T00:00:00Z'),
      mergedBy: 'dev', mergeSha: 'abc', url: 'https://github.com/owner/repo/pull/7', title: 'PR',
    };

    it('writes merged first, then transitions an IN_PROGRESS ticket', async () => {
      const link = makeTicketLink();
      await expect(service.applyMergedPr(link, merged)).resolves.toBe('updated');
      expect(mockRepo.updateTicketLinkWithPrState).toHaveBeenCalledWith('link-1', 'merged');
      expect(mockRepo.applyMergedPrTransition).toHaveBeenCalledTimes(1);
      expect(mockRepo.updateTicketLinkWithPrState.mock.invocationCallOrder[0])
        .toBeLessThan(mockRepo.applyMergedPrTransition.mock.invocationCallOrder[0]);
    });

    it.each(['already-merged', 'not-found'] as const)('does not transition when the write returned %s', async (outcome) => {
      mockRepo.updateTicketLinkWithPrState.mockResolvedValueOnce({ result: outcome, previousState: null });
      await expect(service.applyMergedPr(makeTicketLink(), merged)).resolves.toBe(outcome);
      expect(mockRepo.applyMergedPrTransition).not.toHaveBeenCalled();
    });

    it('delegates eligibility to the live repository condition even when the ticket snapshot is not IN_PROGRESS', async () => {
      const link = makeTicketLink({ ticket: { id: 'ticket-1', status: 'CREATED', projectId: 'proj-1', number: 42, externalVcsId: null } });
      mockRepo.applyMergedPrTransition.mockResolvedValue(false);
      await expect(service.applyMergedPr(link, merged)).resolves.toBe('updated');
      expect(mockRepo.applyMergedPrTransition).toHaveBeenCalledOnce();
      expect(mockAuditRecorder.record).toHaveBeenCalledTimes(1);
    });

    it('AC-22: both audited calls run as SYSTEM/vcs, whoever the merge was seen by', async () => {
      const captured: unknown[] = [];
      mockAuditRecorder.audited.mockImplementation(async (
        fn: () => Promise<unknown>,
        entriesOf: (result: unknown) => unknown,
      ) => {
        captured.push(currentContext()?.actor);
        const result = await fn();
        const entries = entriesOf(result);
        for (const entry of Array.isArray(entries) ? entries : entries ? [entries] : []) mockAuditRecorder.record(entry);
        return result;
      });

      await runWithActor({ type: 'USER', id: 'u-1' }, async () => {
        await service.applyMergedPr(makeTicketLink(), merged);
      });

      expect(captured).toEqual([{ type: 'SYSTEM', id: 'vcs' }, { type: 'SYSTEM', id: 'vcs' }]);
      expect(mockAuditRecorder.audited).toHaveBeenCalledTimes(2);
    });
  });
});
