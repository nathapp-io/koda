import type { Mock, Mocked } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import { VcsSyncService, VcsTargetDriftError } from './vcs-sync.service';
import { IVcsRepository, VCS_REPOSITORY } from './domain/vcs.repository';
import { VcsIssue } from './types';
import type { VcsConnectionDomain } from './domain/vcs.domain';
import { AuditRecorder } from '../audit/audit-recorder.service';
import { mockAuditRecorder } from '../common/test-helpers/global-stubs.module';
import type { IVcsConfig } from '../config/vcs.config';
import type { GitHubAppClient } from '../fleet/git-broker/github-app-client';
import type { GitLabRepoCredentials } from '../fleet/git-broker/gitlab-repo-credentials';
import { VcsCredentialResolver } from './vcs-credential.resolver';

vi.mock('./factory', () => ({
  createVcsProvider: vi.fn(),
}));

vi.mock('../common/utils/encryption.util', () => ({
  decryptToken: vi.fn().mockReturnValue('decrypted-token'),
}));

import { createVcsProvider } from './factory';

/**
 * US-004: the service resolves its forge client through the resolver. These records are legacy ones, so the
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

function makeIssue(overrides?: Partial<VcsIssue>): VcsIssue {
  return {
    number: 1,
    title: 'Test issue',
    body: 'Body text',
    authorLogin: 'alice',
    url: 'https://github.com/owner/repo/issues/1',
    labels: [],
    createdAt: new Date(),
    ...overrides,
  };
}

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

function createMockRepo(): Mocked<IVcsRepository> {
  return {
    findExistingTicketByExternalId: vi.fn().mockResolvedValue(null),
    createTicketFromIssue: vi.fn().mockResolvedValue({ id: 't-1', number: 1, title: 'Test issue' }),
    findActiveTicketLinksWithPrs: vi.fn().mockResolvedValue([]),
    findTicketLinkForConnectionPr: vi.fn().mockResolvedValue(null),
    updateTicketLinkWithPrState: vi.fn().mockResolvedValue({ result: 'updated', previousState: null }),
    applyMergedPrTransition: vi.fn().mockResolvedValue(undefined),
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
    deactivateConnectionsForProject: vi.fn().mockResolvedValue([]),
    updateVcsConnectionById: vi.fn(),
    findPendingOutboxEvents: vi.fn().mockResolvedValue([]),
  } as Mocked<IVcsRepository>;
}

describe('VcsSyncService', () => {
  let service: VcsSyncService;
  let mockRepo: Mocked<IVcsRepository>;
  const auditRecord = vi.mocked(mockAuditRecorder.record);

  it('AC-10: strict syncIssues propagates the first write error and stops', async () => {
    const error = new Error('write failed');
    mockRepo.createTicketFromIssue.mockRejectedValue(error);
    await expect(service.syncIssues(makeProject(), [makeIssue(), makeIssue({ number: 2 })], makeConnection(), 'vcs.sync.all', { isolate: false })).rejects.toBe(error);
    expect(mockRepo.createTicketFromIssue).toHaveBeenCalledOnce();
  });

  beforeEach(async () => {
    mockRepo = createMockRepo();
    auditRecord.mockClear();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VcsSyncService,
        { provide: VCS_REPOSITORY, useValue: mockRepo },
        { provide: AuditRecorder, useValue: mockAuditRecorder },
        { provide: VcsCredentialResolver, useValue: credentials() },
      ],
    }).compile();

    service = module.get<VcsSyncService>(VcsSyncService);
  });

  describe('syncIssue', () => {
    it('should create a ticket when the issue does not already exist', async () => {
      const project = makeProject();
      const issue = makeIssue();

      mockRepo.findExistingTicketByExternalId.mockResolvedValue(null);
      mockRepo.createTicketFromIssue.mockResolvedValue({ id: 't-1', number: 5, title: issue.title });

      const result = await service.syncIssue(project, issue, 'manual', makeConnection(), 'vcs.sync.issue');

      expect(result.action).toBe('created');
      expect(result.ticketId).toBe('t-1');
      expect(result.ticketNumber).toBe(5);
      expect(mockRepo.createTicketFromIssue).toHaveBeenCalledWith(
        project,
        expect.objectContaining({ number: issue.number }),
        'owner/repo#1',
        null,
        expect.any(Function),
        undefined,
      );
    });

    it('should skip when a ticket with the same external VCS ID already exists', async () => {
      const project = makeProject();
      const issue = makeIssue({ number: 42 });

      mockRepo.findExistingTicketByExternalId.mockResolvedValue({ id: 'existing-t' } as any);

      const result = await service.syncIssue(project, issue, 'polling', makeConnection(), 'system.vcs.poll-issues');

      expect(result.action).toBe('skipped');
      expect(mockRepo.createTicketFromIssue).not.toHaveBeenCalled();
    });

    it('should look up the external ID using the string form of the issue number', async () => {
      const project = makeProject();
      const issue = makeIssue({ number: 99 });

      await service.syncIssue(project, issue, 'webhook', makeConnection(), 'system.vcs.webhook-intake');

      expect(mockRepo.findExistingTicketByExternalId)
        .toHaveBeenCalledWith(project.id, 'owner/repo#99', { externalVcsRepo: null, legacyFallback: true });
    });

    it('AC-21: records the import on the new ticket with the caller key and the issue number', async () => {
      const project = makeProject();
      const issue = makeIssue({ number: 7 });
      mockRepo.findExistingTicketByExternalId.mockResolvedValue(null);
      mockRepo.createTicketFromIssue.mockImplementation(async (_project, _issue, _externalVcsId, _externalVcsRepo, onCreated) => {
        await onCreated?.({ id: 't-1', number: 3 });
        return { id: 't-1', number: 3, title: 'Test issue' };
      });

      await service.syncIssue(project, issue, 'manual', makeConnection(), 'vcs.sync.issue');

      expect(auditRecord).toHaveBeenCalledTimes(1);
      expect(auditRecord).toHaveBeenCalledWith({
        key: 'vcs.sync.issue',
        resourceType: 'ticket',
        resourceId: 't-1',
        projectId: project.id,
        summary: 'imported issue #7',
      });
    });

    it('records nothing for an issue that was already imported', async () => {
      const project = makeProject();
      const issue = makeIssue({ number: 42 });

      mockRepo.findExistingTicketByExternalId.mockResolvedValue({ id: 'existing-t' } as never);

      await service.syncIssue(project, issue, 'polling', makeConnection(), 'system.vcs.poll-issues');

      expect(auditRecord).not.toHaveBeenCalled();
    });

    it('AC-7: answers skipped when the insert lost the import race outside a transaction', async () => {
      const project = makeProject();
      const issue = makeIssue({ number: 12 });
      mockRepo.findExistingTicketByExternalId.mockResolvedValue(null);
      // The unique index rejected this insert: another import of the same issue won after the pre-check.
      mockRepo.createTicketFromIssue.mockResolvedValue(null);

      const result = await service.syncIssue(project, issue, 'webhook', makeConnection(), 'system.vcs.webhook-intake');

      expect(result).toEqual({ action: 'skipped', reason: 'Ticket with this external VCS ID already exists' });
      expect(auditRecord).not.toHaveBeenCalled();
    });
  });

  describe('M11: repo-qualified external ids', () => {
    it('dedups and creates with owner/repo#N', async () => {
      const repo = {
        findExistingTicketByExternalId: vi.fn().mockResolvedValue(null),
        createTicketFromIssue: vi.fn().mockResolvedValue({ id: 't1', number: 1, title: 'Issue' }),
      };
      const service = new VcsSyncService(
        repo as unknown as IVcsRepository,
        mockAuditRecorder as never,
        credentials(),
      );
      const issue = { number: 5, title: 'Issue', body: null, authorLogin: 'a', url: 'u', labels: [], createdAt: new Date() };

      await service.syncIssue({ id: 'p1' }, issue, 'polling', { repoOwner: 'acme', repoName: 'widgets' }, 'vcs.sync.all');

      expect(repo.findExistingTicketByExternalId)
        .toHaveBeenCalledWith('p1', 'acme/widgets#5', { externalVcsRepo: null, legacyFallback: true });
      expect(repo.createTicketFromIssue).toHaveBeenCalledWith(
        { id: 'p1' }, issue, 'acme/widgets#5', null, expect.any(Function), undefined,
      );
    });
  });

  /**
   * Review-1119 US-006 (B1): a deferred import writes after the approval committed, so the connection
   * lock its target check held is gone. Each issue write revalidates the captured target in its own
   * transaction; the first refusal means every remaining write would be refused too.
   */
  describe('B1: per-write target revalidation', () => {
    const issues = [makeIssue({ number: 1 }), makeIssue({ number: 2 }), makeIssue({ number: 3 })];

    /** The repository side of the contract: the revalidation runs inside the write it guards. */
    const revalidateInsideWrite = () => mockRepo.createTicketFromIssue.mockImplementation(
      async (_project, _issue, _externalVcsId, _externalVcsRepo, _onCreated, beforeInsert) => {
        await beforeInsert?.();
        return { id: 't-1', number: 1, title: 'Test issue' };
      },
    );

    it('hands the revalidation to every issue write', async () => {
      const revalidate = vi.fn().mockResolvedValue(undefined);
      revalidateInsideWrite();

      await service.syncIssues(makeProject(), issues, makeConnection(), 'vcs.sync.all', { isolate: true, revalidate });

      expect(mockRepo.createTicketFromIssue).toHaveBeenCalledTimes(3);
      for (const call of mockRepo.createTicketFromIssue.mock.calls) {
        expect(call[5]).toBe(revalidate);
      }
    });

    it('stops at the first drift refusal and reports it once instead of once per issue', async () => {
      const drift = new VcsTargetDriftError();
      const revalidate = vi.fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(drift);
      revalidateInsideWrite();

      const result = await service.syncIssues(
        makeProject(), issues, makeConnection(), 'vcs.sync.all', { isolate: true, revalidate },
      );

      expect(mockRepo.createTicketFromIssue).toHaveBeenCalledTimes(2);
      expect(result.issuesSynced).toBe(1);
      expect(result.stopped).toBe(drift.message);
      expect(result.errors).toEqual([]);
    });

    /**
     * Review-1119 US-006 (B1): the caller logs `errors` truncated to ten entries, so a drift behind ten
     * ordinary failures was only ever printed as "and 1 more", its reason lost. The refusal travels beside
     * the summary now.
     */
    it('B1: reports the drift beside ten ordinary failures, not as an eleventh summary entry', async () => {
      const drift = new VcsTargetDriftError();
      const many = Array.from({ length: 11 }, (_, index) => makeIssue({ number: index + 1 }));
      const revalidate = vi.fn().mockRejectedValue(drift);
      // Ten ordinary issue writes fail before the eleventh reaches its revalidation and is refused.
      let writes = 0;
      mockRepo.createTicketFromIssue.mockImplementation(async (_project, _issue, _externalVcsId, _externalVcsRepo, _onCreated, beforeInsert) => {
        writes++;
        if (writes <= 10) throw new Error('write failed');
        await beforeInsert?.();
        return { id: 't-11', number: 11, title: 'Test issue' };
      });

      const result = await service.syncIssues(
        makeProject(), many, makeConnection(), 'vcs.sync.all', { isolate: true, revalidate },
      );

      expect(result.errors).toHaveLength(10);
      expect(result.errors[0]).toBe('Issue 1: write failed');
      expect(result.errors).not.toContainEqual(expect.stringContaining(drift.message));
      expect(result.stopped).toBe(drift.message);
      expect(mockRepo.createTicketFromIssue).toHaveBeenCalledTimes(11);
    });

    it('keeps an ordinary write failure per issue and continues the pass', async () => {
      const revalidate = vi.fn().mockResolvedValue(undefined);
      mockRepo.createTicketFromIssue.mockImplementation(async (_project, issue, _externalVcsId, _externalVcsRepo, _onCreated, beforeInsert) => {
        await beforeInsert?.();
        if (issue.number === 2) throw new Error('audit down');
        return { id: 't-1', number: 1, title: 'Test issue' };
      });

      const result = await service.syncIssues(
        makeProject(), issues, makeConnection(), 'vcs.sync.all', { isolate: true, revalidate },
      );

      expect(mockRepo.createTicketFromIssue).toHaveBeenCalledTimes(3);
      expect(result.errors).toEqual(['Issue 2: audit down']);
      expect(result.stopped).toBeUndefined();
      expect(result.issuesSynced).toBe(2);
    });
  });

  describe('filterByAllowedAuthors', () => {
    it('should return all issues when allowedAuthors list is empty', () => {
      const issues = [makeIssue({ authorLogin: 'alice' }), makeIssue({ authorLogin: 'bob' })];
      const result = service.filterByAllowedAuthors(issues, '[]');
      expect(result).toHaveLength(2);
    });

    it('should filter issues to only those whose author is in the allowed list', () => {
      const issues = [
        makeIssue({ authorLogin: 'alice' }),
        makeIssue({ authorLogin: 'bob' }),
        makeIssue({ authorLogin: 'carol' }),
      ];
      const result = service.filterByAllowedAuthors(issues, '["alice","carol"]');
      expect(result).toHaveLength(2);
      expect(result.map((i) => i.authorLogin)).toEqual(['alice', 'carol']);
    });

    it('should return all issues when allowedAuthors JSON is malformed', () => {
      const issues = [makeIssue({ authorLogin: 'alice' })];
      const result = service.filterByAllowedAuthors(issues, 'invalid-json');
      expect(result).toHaveLength(1);
    });

    it('should return empty array when no issues match allowed authors', () => {
      const issues = [makeIssue({ authorLogin: 'bob' })];
      const result = service.filterByAllowedAuthors(issues, '["alice"]');
      expect(result).toHaveLength(0);
    });
  });

  describe('fullSync', () => {
    it('should fetch all issues and create tickets for new ones', async () => {
      const project = makeProject();
      const connection = makeConnection({ allowedAuthors: '[]' });

      const mockProvider = {
        fetchIssues: vi.fn().mockResolvedValue({
          issues: [
            makeIssue({ number: 1, title: 'Issue 1' }),
            makeIssue({ number: 2, title: 'Issue 2' }),
          ],
          cursor: null,
          capped: false,
        }),
        testConnection: vi.fn(),
        fetchIssue: vi.fn(),
        getPullRequestStatus: vi.fn(),
        listPrCommits: vi.fn(),
      };
      (createVcsProvider as Mock).mockReturnValue(mockProvider);

      mockRepo.findExistingTicketByExternalId.mockResolvedValue(null);
      mockRepo.createTicketFromIssue
        .mockResolvedValueOnce({ id: 't-1', number: 1, title: 'Issue 1' })
        .mockResolvedValueOnce({ id: 't-2', number: 2, title: 'Issue 2' });

      const result = await service.fullSync(project, connection);

      expect(result.issuesSynced).toBe(2);
      expect(result.issuesSkipped).toBe(0);
      expect(result.createdTickets).toHaveLength(2);
      expect(result.errors).toHaveLength(0);
    });

    it('should skip issues that already have a ticket and count them as skipped', async () => {
      const project = makeProject();
      const connection = makeConnection({ allowedAuthors: '[]' });

      const mockProvider = {
        fetchIssues: vi.fn().mockResolvedValue({ issues: [makeIssue({ number: 1 })], cursor: null, capped: false }),
        testConnection: vi.fn(),
        fetchIssue: vi.fn(),
        getPullRequestStatus: vi.fn(),
        listPrCommits: vi.fn(),
      };
      (createVcsProvider as Mock).mockReturnValue(mockProvider);

      mockRepo.findExistingTicketByExternalId.mockResolvedValue({ id: 'existing' } as any);

      const result = await service.fullSync(project, connection);

      expect(result.issuesSynced).toBe(0);
      expect(result.issuesSkipped).toBe(1);
    });

    it('should collect errors for individual issue sync failures without aborting the whole sync', async () => {
      const project = makeProject();
      const connection = makeConnection({ allowedAuthors: '[]' });

      const mockProvider = {
        fetchIssues: vi.fn().mockResolvedValue({
          issues: [
            makeIssue({ number: 1 }),
            makeIssue({ number: 2 }),
          ],
          cursor: null,
          capped: false,
        }),
        testConnection: vi.fn(),
        fetchIssue: vi.fn(),
        getPullRequestStatus: vi.fn(),
        listPrCommits: vi.fn(),
      };
      (createVcsProvider as Mock).mockReturnValue(mockProvider);

      mockRepo.findExistingTicketByExternalId.mockResolvedValue(null);
      mockRepo.createTicketFromIssue
        .mockRejectedValueOnce(new Error('DB error'))
        .mockResolvedValueOnce({ id: 't-2', number: 2, title: 'Issue 2' });

      const result = await service.fullSync(project, connection);

      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toContain('Issue 1');
      expect(result.issuesSynced).toBe(1);
    });

    it('AC-29: lists an issue whose audit recording failed and keeps going', async () => {
      const project = makeProject();
      const connection = makeConnection({ allowedAuthors: '[]' });
      const mockProvider = {
        fetchIssues: vi.fn().mockResolvedValue({ issues: [makeIssue({ number: 13 })], cursor: null, capped: false }),
        testConnection: vi.fn(),
        fetchIssue: vi.fn(),
        getPullRequestStatus: vi.fn(),
        listPrCommits: vi.fn(),
      };
      (createVcsProvider as Mock).mockReturnValue(mockProvider);
      mockRepo.findExistingTicketByExternalId.mockResolvedValue(null);
      mockRepo.createTicketFromIssue.mockImplementation(async (_project, _issue, _externalVcsId, _externalVcsRepo, onCreated) => {
        await onCreated?.({ id: 't-13', number: 13 });
        return { id: 't-13', number: 13, title: 'Issue 13' };
      });
      auditRecord.mockRejectedValueOnce(new Error('audit down'));

      const result = await service.fullSync(project, connection);

      expect(result.errors).toContain('Issue 13: audit down');
      expect(result.issuesSynced).toBe(0);
      expect(result.issuesSkipped).toBe(1);
      expect(result.createdTickets).toEqual([]);
    });

    it('Review f-ee6758e4: propagates a rejected fetch instead of reporting an empty import', async () => {
      const project = makeProject();
      const connection = makeConnection({ allowedAuthors: '[]' });

      const mockProvider = {
        fetchIssues: vi.fn().mockRejectedValue(new Error('Invalid next page in the Link header')),
        testConnection: vi.fn(),
        fetchIssue: vi.fn(),
        getPullRequestStatus: vi.fn(),
        listPrCommits: vi.fn(),
      };
      (createVcsProvider as Mock).mockReturnValue(mockProvider);

      await expect(service.fullSync(project, connection))
        .rejects.toThrow('Invalid next page in the Link header');
    });

    it('Review f-ee6758e4: an empty repository still resolves an empty sync, not a failure', async () => {
      const project = makeProject();
      const connection = makeConnection({ allowedAuthors: '[]' });

      const mockProvider = {
        fetchIssues: vi.fn().mockResolvedValue({ issues: [], cursor: null, capped: false }),
        testConnection: vi.fn(),
        fetchIssue: vi.fn(),
        getPullRequestStatus: vi.fn(),
        listPrCommits: vi.fn(),
      };
      (createVcsProvider as Mock).mockReturnValue(mockProvider);

      const result = await service.fullSync(project, connection);

      expect(result).toMatchObject({ issuesSynced: 0, issuesSkipped: 0, createdTickets: [], errors: [] });
    });
  });
  /**
   * B3 (branch fix): `owner/repo#N` is not an identity. The same owner and name can exist on GitHub and
   * GitLab, and on two GitLab hosts, so a project that imports from two such repositories gave their
   * issues one project-scoped id: importing `acme/app#5` from the first made the second's `acme/app#5`
   * silently skip. Every imported ticket now records `provider:host/owner/name`, and the id is only a
   * fallback for rows that predate it.
   */
  describe('B3: the repository identity of an import', () => {
    const boundRepo = (over: Partial<{ id: string; provider: string; owner: string; name: string; host: string }> = {}) => ({
      id: 'repo-gh', provider: 'github', owner: 'acme', name: 'app', host: 'https://github.com',
      githubInstallationId: 7n, ...over,
    });
    /** A repo-bound record: its names follow its repository, as they do once a record is bound to one. */
    const bound = (over: Partial<VcsConnectionDomain> = {}, repo = boundRepo()): VcsConnectionDomain =>
      makeConnection({ fleetRepoId: repo.id, fleetRepo: repo, repoOwner: repo.owner, repoName: repo.name, ...over });

    it('stores the repository identity of a repo-bound record on the imported ticket', async () => {
      mockRepo.findExistingTicketByExternalId.mockResolvedValue(null);

      await service.syncIssue(makeProject(), makeIssue({ number: 5 }), 'polling', bound(), 'system.vcs.poll-issues');

      expect(mockRepo.createTicketFromIssue).toHaveBeenCalledWith(
        expect.anything(), expect.anything(), 'acme/app#5', 'github:github.com/acme/app',
        expect.any(Function), undefined,
      );
    });

    it('folds a GitHub identity to lower case and keeps a self-hosted GitLab host and namespace exact', async () => {
      mockRepo.findVcsConnectionsByProjectId.mockResolvedValue([]);

      const gitlab = bound(
        { provider: 'gitlab', repoOwner: 'Group/Sub', repoName: 'App' },
        boundRepo({ id: 'repo-gl', provider: 'gitlab', owner: 'Group/Sub', name: 'App', host: 'https://gitlab.example.com/' }),
      );
      await service.syncIssue(makeProject(), makeIssue({ number: 5 }), 'polling', gitlab, 'system.vcs.poll-issues');

      expect(mockRepo.createTicketFromIssue).toHaveBeenCalledWith(
        expect.anything(), expect.anything(), 'Group/Sub/App#5', 'gitlab:gitlab.example.com/Group/Sub/App',
        expect.any(Function), undefined,
      );
    });

    it('adopts an unqualified row of the same repository while the project holds no other repository of that name', async () => {
      mockRepo.findVcsConnectionsByProjectId.mockResolvedValue([
        bound(),
        makeConnection({ id: 'legacy', repoOwner: 'acme', repoName: 'legacy' }),
      ]);

      await service.syncIssue(makeProject(), makeIssue({ number: 5 }), 'polling', bound(), 'system.vcs.poll-issues');

      expect(mockRepo.findExistingTicketByExternalId).toHaveBeenCalledWith(
        'proj-1', 'acme/app#5', { externalVcsRepo: 'github:github.com/acme/app', legacyFallback: true },
      );
    });

    it('refuses to adopt an unqualified row when another repository names the same owner and name', async () => {
      const gitlab = bound(
        { provider: 'gitlab', repoOwner: 'acme', repoName: 'app' },
        boundRepo({ id: 'repo-gl', provider: 'gitlab', owner: 'acme', name: 'app', host: 'https://gitlab.example.com' }),
      );
      mockRepo.findVcsConnectionsByProjectId.mockResolvedValue([bound(), gitlab]);

      await service.syncIssue(makeProject(), makeIssue({ number: 5 }), 'polling', gitlab, 'system.vcs.poll-issues');

      // `acme/app#5` may already be the GitHub repository's ticket: adopting it would skip this issue.
      expect(mockRepo.findExistingTicketByExternalId).toHaveBeenCalledWith(
        'proj-1', 'acme/app#5',
        { externalVcsRepo: 'gitlab:gitlab.example.com/acme/app', legacyFallback: false },
      );
    });

    /**
     * B3 (fix round 2): a LEGACY record has no bound repository, so `externalVcsRepoFor` answers null
     * for it — but its forge is known. A legacy record of ANOTHER forge (here GitHub) naming the same owner
     * and name is a different repository, and its `acme/app#N` rows are its own: adopting them would skip this
     * repository's issue. Only a legacy record of this repository's own forge is its predecessor, whose rows
     * are this repository's imports.
     */
    it('refuses to adopt an unqualified row when a legacy record names the same owner and name on another forge', async () => {
      const gitlab = bound(
        { provider: 'gitlab', repoOwner: 'acme', repoName: 'app' },
        boundRepo({ id: 'repo-gl', provider: 'gitlab', owner: 'acme', name: 'app', host: 'https://gitlab.example.com' }),
      );
      mockRepo.findVcsConnectionsByProjectId.mockResolvedValue([
        makeConnection({ id: 'legacy-gh', provider: 'github', repoOwner: 'acme', repoName: 'app' }),
        gitlab,
      ]);

      await service.syncIssue(makeProject(), makeIssue({ number: 5 }), 'polling', gitlab, 'system.vcs.poll-issues');

      expect(mockRepo.findExistingTicketByExternalId).toHaveBeenCalledWith(
        'proj-1', 'acme/app#5',
        { externalVcsRepo: 'gitlab:gitlab.example.com/acme/app', legacyFallback: false },
      );
    });

    it('adopts them when the legacy record names this repository under its own forge', async () => {
      mockRepo.findVcsConnectionsByProjectId.mockResolvedValue([
        // The GitHub legacy record of this very repository: the migration left it unbound, and its rows are
        // this repository's own imports.
        makeConnection({ id: 'legacy-gh', provider: 'github', repoOwner: 'ACME', repoName: 'App' }),
        bound(),
      ]);

      await service.syncIssue(makeProject(), makeIssue({ number: 5 }), 'polling', bound(), 'system.vcs.poll-issues');

      expect(mockRepo.findExistingTicketByExternalId).toHaveBeenCalledWith(
        'proj-1', 'acme/app#5', { externalVcsRepo: 'github:github.com/acme/app', legacyFallback: true },
      );
    });

    it('imports both repositories\' issue #5 of the same owner and name, each under its own identity', async () => {
      const gitlab = bound(
        { provider: 'gitlab', repoOwner: 'acme', repoName: 'app' },
        boundRepo({ id: 'repo-gl', provider: 'gitlab', owner: 'acme', name: 'app', host: 'https://gitlab.example.com' }),
      );
      mockRepo.findVcsConnectionsByProjectId.mockResolvedValue([bound(), gitlab]);
      // The GitHub issue was imported first, so only the unqualified id is taken.
      const taken = new Set<string>(['acme/app#5']);
      mockRepo.findExistingTicketByExternalId.mockImplementation(async (
        _projectId: string,
        externalVcsId: string,
        identity: { externalVcsRepo: string | null; legacyFallback: boolean },
      ) => (identity.externalVcsRepo === null && taken.has(externalVcsId) ? { id: 't-gh', number: 1, externalVcsId } : null));
      mockRepo.createTicketFromIssue.mockImplementation(async (_project, _issue, externalVcsId, externalVcsRepo) => {
        taken.add(`${externalVcsRepo}:${externalVcsId}`);
        return { id: 't-gl', number: 2, title: 'Issue 5' };
      });

      const result = await service.syncIssue(
        makeProject(), makeIssue({ number: 5 }), 'polling', gitlab, 'system.vcs.poll-issues',
      );

      expect(result.action).toBe('created');
      expect(mockRepo.createTicketFromIssue).toHaveBeenCalledWith(
        expect.anything(), expect.anything(), 'acme/app#5', 'gitlab:gitlab.example.com/acme/app',
        expect.any(Function), undefined,
      );
    });
  });
});
