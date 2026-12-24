import type { Mocked } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import { SchedulerRegistry } from '@nestjs/schedule';
import { VcsPollingService } from './vcs-polling.service';
import { currentContext, type ActionContext } from '../action-context/action-context';
import { currentBookkeepingReason } from '../action-context/audit-coverage';
import type { IVcsConfig } from '../config/vcs.config';
import { VcsCredentialResolver } from './vcs-credential.resolver';
import type { GitHubAppClient } from '../fleet/git-broker/github-app-client';
import type { GitLabRepoCredentials } from '../fleet/git-broker/gitlab-repo-credentials';
import { IVcsRepository, VCS_REPOSITORY } from './domain/vcs.repository';
import { VcsSyncService } from './vcs-sync.service';
import { VcsPrSyncService } from './vcs-pr-sync.service';
import type { VcsConnectionWithProjectDomain } from './domain/vcs.domain';

vi.mock('./factory', () => ({
  createVcsProvider: vi.fn(),
}));

vi.mock('../common/utils/encryption.util', () => ({
  decryptToken: vi.fn().mockReturnValue('plain-token'),
}));

import { createVcsProvider } from './factory';

function makeConnection(overrides?: Partial<VcsConnectionWithProjectDomain>): VcsConnectionWithProjectDomain {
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
    project: { id: 'proj-1', key: 'TEST', slug: 'test-project' },
    ...overrides,
  };
}

function createMockRepo(): Mocked<IVcsRepository> {
  return {
    findPollingConnections: vi.fn().mockResolvedValue([]),
    findVcsConnectionById: vi.fn().mockResolvedValue(null),
    findVcsConnectionByProjectSlug: vi.fn().mockResolvedValue(null),
    updateVcsConnectionLastSynced: vi.fn().mockResolvedValue(undefined),
    createVcsSyncLog: vi.fn().mockResolvedValue({} as never),
    findLatestSyncLogs: vi.fn().mockResolvedValue([]),
    deleteVcsConnectionById: vi.fn().mockResolvedValue(false),
    findProjectById: vi.fn().mockResolvedValue(null),
    findVcsConnectionByProjectId: vi.fn().mockResolvedValue(null),
    findVcsConnectionByRepoId: vi.fn().mockResolvedValue(null),
    findVcsConnectionsByProjectId: vi.fn().mockResolvedValue([]),
    findVcsConnectionForRepo: vi.fn().mockResolvedValue(null),
    findProjectRepo: vi.fn().mockResolvedValue(null),
    createVcsConnection: vi.fn(),
    updateVcsConnection: vi.fn(),
    deleteVcsConnection: vi.fn(),
    findExistingTicketByExternalId: vi.fn().mockResolvedValue(null),
    createTicketFromIssue: vi.fn(),
    findActiveTicketLinksWithPrs: vi.fn().mockResolvedValue([]),
    findTicketLinkForConnectionPr: vi.fn().mockResolvedValue(null),
    updateTicketLinkWithPrState: vi.fn().mockResolvedValue({ result: 'updated', previousState: null }),
    applyMergedPrTransition: vi.fn().mockResolvedValue(undefined),
    findTicketWithProject: vi.fn().mockResolvedValue(null),
    deactivateConnectionsForProject: vi.fn().mockResolvedValue([]),
    updateVcsConnectionById: vi.fn(),
    findPendingOutboxEvents: vi.fn().mockResolvedValue([]),
  } as Mocked<IVcsRepository>;
}

describe('VcsPollingService', () => {
  let service: VcsPollingService;
  let mockRepo: Mocked<IVcsRepository>;
  let mockSchedulerRegistry: Mocked<Pick<SchedulerRegistry, 'addInterval' | 'deleteInterval'>>;
  let mockSyncService: Mocked<Pick<VcsSyncService, 'filterByAllowedAuthors' | 'importIdentity' | 'syncIssue'>>;
  let mockPrSyncService: Mocked<Pick<VcsPrSyncService, 'syncPrStatus'>>;
  beforeEach(async () => {
    mockRepo = createMockRepo();

    mockSchedulerRegistry = {
      addInterval: vi.fn(),
      deleteInterval: vi.fn(),
    };

    mockSyncService = {
      filterByAllowedAuthors: vi.fn().mockReturnValue([]),
      // B3: the poller reads the import identity once for the whole pass.
      importIdentity: vi.fn(async () => ({ externalVcsRepo: null, legacyFallback: true })),
      syncIssue: vi.fn().mockResolvedValue({ action: 'created', ticketId: 't-1', ticketNumber: 1, ticketTitle: 'Issue' }),
    };

    mockPrSyncService = {
      syncPrStatus: vi.fn().mockResolvedValue({ updated: 0, skipped: 0 }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VcsPollingService,
        { provide: VCS_REPOSITORY, useValue: mockRepo },
        { provide: SchedulerRegistry, useValue: mockSchedulerRegistry },
        { provide: VcsSyncService, useValue: mockSyncService },
        { provide: VcsPrSyncService, useValue: mockPrSyncService },
        // US-004: the polling reader resolves its forge client (and the key it may need) through the resolver.
        {
          provide: VcsCredentialResolver,
          useValue: new VcsCredentialResolver(
            { mintIssueReadToken: vi.fn(), mintInstallationToken: vi.fn() } as unknown as GitHubAppClient,
            { resolve: vi.fn() } as unknown as GitLabRepoCredentials,
            { encryptionKey: 'test-encryption-key-32-chars-padded', defaultPollingIntervalMs: 600000, githubApiUrl: 'https://api.github.com' } as IVcsConfig,
          ),
        },
      ],
    }).compile();

    service = module.get<VcsPollingService>(VcsPollingService);
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  describe('poll bookkeeping marks', () => {
    it('marks cursor and successful sync-log writes through an active polling tick', async () => {
      vi.useFakeTimers();
      const connection = makeConnection({ isActive: true, syncMode: 'polling' });
      mockRepo.findVcsConnectionById.mockResolvedValue(connection);
      const reasons: Array<string | undefined> = [];
      mockRepo.updateVcsConnectionLastSynced.mockImplementation(async () => {
        reasons.push(currentBookkeepingReason());
      });
      mockRepo.createVcsSyncLog.mockImplementation(async () => {
        reasons.push(currentBookkeepingReason());
        return {} as never;
      });
      vi.mocked(createVcsProvider).mockReturnValue({
        fetchIssues: vi.fn().mockResolvedValue({ issues: [], cursor: new Date(), capped: false }),
      } as never);

      service.schedulePolling(connection);
      await vi.advanceTimersByTimeAsync(connection.pollingIntervalMs);

      expect(mockRepo.findVcsConnectionById).toHaveBeenCalledWith(connection.id);
      expect(reasons).toEqual(['vcs.poll-log', 'vcs.poll-log']);
    });

    it('marks error-path sync-log writes after provider failure through an active polling tick', async () => {
      vi.useFakeTimers();
      const connection = makeConnection({ isActive: true, syncMode: 'polling' });
      mockRepo.findVcsConnectionById.mockResolvedValue(connection);
      let reason: string | undefined;
      mockRepo.createVcsSyncLog.mockImplementation(async () => {
        reason = currentBookkeepingReason();
        return {} as never;
      });
      vi.mocked(createVcsProvider).mockReturnValue({
        fetchIssues: vi.fn().mockRejectedValue(new Error('provider failed')),
      } as never);

      service.schedulePolling(connection);
      await vi.advanceTimersByTimeAsync(connection.pollingIntervalMs);

      expect(mockRepo.findVcsConnectionById).toHaveBeenCalledWith(connection.id);
      expect(reason).toBe('vcs.poll-log');
    });
  });

  describe('onModuleInit', () => {
    it('should schedule polling for all active polling connections on init', async () => {
      const conn = makeConnection({ syncMode: 'polling', isActive: true });
      mockRepo.findPollingConnections.mockResolvedValue([conn]);

      await service.onModuleInit();

      expect(mockSchedulerRegistry.addInterval).toHaveBeenCalledWith(
        `vcs-polling-${conn.id}`,
        expect.any(Object),
      );
    });

    it('should not schedule connections with syncMode !== polling', async () => {
      const conn = makeConnection({ syncMode: 'webhook', isActive: true });
      mockRepo.findPollingConnections.mockResolvedValue([conn]);

      await service.onModuleInit();

      expect(mockSchedulerRegistry.addInterval).not.toHaveBeenCalled();
    });

    it('should not schedule connections with isActive === false', async () => {
      const conn = makeConnection({ syncMode: 'polling', isActive: false });
      mockRepo.findPollingConnections.mockResolvedValue([conn]);

      await service.onModuleInit();

      expect(mockSchedulerRegistry.addInterval).not.toHaveBeenCalled();
    });

    it('should not call addInterval when there are no polling connections', async () => {
      mockRepo.findPollingConnections.mockResolvedValue([]);

      await service.onModuleInit();

      expect(mockSchedulerRegistry.addInterval).not.toHaveBeenCalled();
    });
  });

  describe('onModuleDestroy', () => {
    it('should unschedule all scheduled connections on destroy', async () => {
      const conn = makeConnection({ syncMode: 'polling', isActive: true });
      mockRepo.findPollingConnections.mockResolvedValue([conn]);

      await service.onModuleInit();
      await service.onModuleDestroy();

      expect(mockSchedulerRegistry.deleteInterval).toHaveBeenCalledWith(`vcs-polling-${conn.id}`);
    });
  });

  describe('schedulePolling', () => {
    it('should register an interval in the scheduler registry', () => {
      vi.useFakeTimers();
      const conn = makeConnection();

      service.schedulePolling(conn);

      expect(mockSchedulerRegistry.addInterval).toHaveBeenCalledWith(
        `vcs-polling-${conn.id}`,
        expect.any(Object),
      );
    });

    it('should remove an existing interval before creating a new one', () => {
      vi.useFakeTimers();
      const conn = makeConnection();

      // First call succeeds; simulate second call where deleteInterval doesn't throw
      service.schedulePolling(conn);
      service.schedulePolling(conn);

      expect(mockSchedulerRegistry.deleteInterval).toHaveBeenCalledWith(`vcs-polling-${conn.id}`);
    });

    /** Permissions P2 US-005: the interval callback is the background entry; the tick runs as `vcs`. */
    it('AC-3: the interval callback reads its connection as SYSTEM/vcs', async () => {
      vi.useFakeTimers();
      const seen: Array<ActionContext | undefined> = [];
      mockRepo.findVcsConnectionById.mockImplementation(async () => {
        seen.push(currentContext());
        return null;
      });
      const conn = makeConnection();

      service.schedulePolling(conn);
      await vi.advanceTimersByTimeAsync(conn.pollingIntervalMs);

      expect(seen).toHaveLength(1);
      expect(seen[0]?.actor).toEqual({ type: 'SYSTEM', id: 'vcs' });
    });
  });

  describe('unschedulePolling', () => {
    it('should delete the interval from the scheduler', () => {
      service.unschedulePolling('conn-1');

      expect(mockSchedulerRegistry.deleteInterval).toHaveBeenCalledWith('vcs-polling-conn-1');
    });

    it('should not throw when there is no scheduled interval for the connection', () => {
      mockSchedulerRegistry.deleteInterval.mockImplementation(() => {
        throw new Error('Interval not found');
      });

      expect(() => service.unschedulePolling('no-such-conn')).not.toThrow();
    });
  });

  describe('refreshConnectionSchedule', () => {
    it('should schedule polling when connection is active and in polling mode', async () => {
      vi.useFakeTimers();
      const conn = makeConnection({ syncMode: 'polling', isActive: true });
      mockRepo.findVcsConnectionById.mockResolvedValue(conn);

      await service.refreshConnectionSchedule(conn.id);

      expect(mockSchedulerRegistry.addInterval).toHaveBeenCalledWith(
        `vcs-polling-${conn.id}`,
        expect.any(Object),
      );
    });

    it('should not schedule when connection is not in polling mode', async () => {
      const conn = makeConnection({ syncMode: 'webhook', isActive: true });
      mockRepo.findVcsConnectionById.mockResolvedValue(conn);

      await service.refreshConnectionSchedule(conn.id);

      expect(mockSchedulerRegistry.addInterval).not.toHaveBeenCalled();
    });

    it('should not schedule when connection is inactive', async () => {
      const conn = makeConnection({ syncMode: 'polling', isActive: false });
      mockRepo.findVcsConnectionById.mockResolvedValue(conn);

      await service.refreshConnectionSchedule(conn.id);

      expect(mockSchedulerRegistry.addInterval).not.toHaveBeenCalled();
    });

    it('should not schedule when connection is not found', async () => {
      mockRepo.findVcsConnectionById.mockResolvedValue(null);

      await service.refreshConnectionSchedule('missing-id');

      expect(mockSchedulerRegistry.addInterval).not.toHaveBeenCalled();
    });
  });
});
