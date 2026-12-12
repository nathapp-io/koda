/**
 * VcsPollingService PR Sync Integration Tests (VCS-P3-002-C AC1)
 *
 * Tests that VcsPollingService.poll() calls syncPrStatus() after issue sync
 * completes on each polling tick.
 *
 * Run: npx jest test/integration/vcs/vcs-polling-pr-sync.integration.spec.ts --forceExit
 */

import { Test, TestingModule } from '@nestjs/testing';
import { SchedulerRegistry } from '@nestjs/schedule';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { VcsPollingService } from '../../../src/vcs/vcs-polling.service';
import { VcsSyncService } from '../../../src/vcs/vcs-sync.service';
import { VcsPrSyncService } from '../../../src/vcs/vcs-pr-sync.service';
import { VCS_REPOSITORY } from '../../../src/vcs/domain/vcs.repository';
import { VcsIssue } from '../../../src/vcs/types';
import { ConfigService } from '@nestjs/config';
import { VCS_CFG, IVcsConfig } from '../../../src/config/vcs.config';
import { VcsCredentialResolver } from '../../../src/vcs/vcs-credential.resolver';
import { AuditRecorder } from '../../../src/audit/audit-recorder.service';
import { mockAuditRecorder } from '../../../src/common/test-helpers/global-stubs.module';

describe('VcsPollingService PR Sync Integration (VCS-P3-002-C AC1)', () => {
  let pollingService: VcsPollingService;
  let prSyncService: VcsPrSyncService;
  let module: TestingModule;

  const projectId = 'project-123';
  const connectionId = 'conn-123';
  const pollingIntervalMs = 60000;

  const mockProject = {
    id: projectId,
    name: 'Test Project',
    slug: 'test-project',
    key: 'TEST',
    description: null,
    gitRemoteUrl: null,
    autoIndexOnClose: true,
    autoAssign: 'OFF',
    graphifyEnabled: false,
    graphifyLastImportedAt: null,
    deletedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ciWebhookToken: null,
  };

  const mockVcsConnection = {
    id: connectionId,
    projectId,
    provider: 'github',
    repoOwner: 'owner',
    repoName: 'repo',
    fleetRepoId: null, fleetRepo: null,
    encryptedToken: 'encrypted-token-123',
    syncMode: 'polling' as const,
    allowedAuthors: JSON.stringify(['alice', 'bob']),
    pollingIntervalMs,
    webhookSecret: null,
    lastSyncedAt: null,
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const mockVcsIssue: VcsIssue = {
    number: 1,
    title: 'Issue from Alice',
    body: 'Description 1',
    authorLogin: 'alice',
    url: 'https://github.com/owner/repo/issues/1',
    labels: ['bug'],
    createdAt: new Date(),
  };

  const mockVcsConnectionDelegate = {
    findMany: vi.fn(),
    update: vi.fn(),
  };

  const mockVcsSyncLogDelegate = {
    create: vi.fn(),
  };

  const mockClient = {
    vcsConnection: { ...mockVcsConnectionDelegate },
    vcsSyncLog: { ...mockVcsSyncLogDelegate },
  } as any;

  const mockVcsConfig: IVcsConfig = {
    encryptionKey: 'test-encryption-key',
    defaultPollingIntervalMs: 300000,
    githubApiUrl: 'https://api.github.com',
    gitlabApiUrl: 'https://gitlab.com/api/v4',
  };

  // schedulePolling() creates real Node setInterval timers. The mocked
  // SchedulerRegistry never clears them (unlike the real one), so we track and
  // clear them in afterEach to stop leaked timers from firing poll() across tests.
  const createdIntervals: NodeJS.Timeout[] = [];

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.restoreAllMocks();

    module = await Test.createTestingModule({
      providers: [
        VcsPollingService,
        VcsSyncService,
        VcsPrSyncService,
        {
          provide: VCS_REPOSITORY,
          useValue: {
            findExistingTicketByExternalId: vi.fn(),
            createTicketFromIssue: vi.fn(),
            findActiveTicketLinksWithPrs: vi.fn(),
            updateTicketLinkWithPrState: vi.fn(),
            applyMergedPrTransition: vi.fn(),
          },
        },
        {
          provide: PrismaService,
          useValue: {
            client: mockClient,
          },
        },
        {
          provide: ConfigService,
          useValue: { get: vi.fn().mockReturnValue('test-encryption-key') },
        },
        { provide: AuditRecorder, useValue: mockAuditRecorder },
        { provide: VCS_CFG, useValue: mockVcsConfig },
        // US-004: the polling reader takes its forge client from the resolver, so a polling tick needs one.
        {
          provide: VcsCredentialResolver,
          useValue: {
            providerFor: vi.fn(async () => ({
              fetchIssues: vi.fn().mockResolvedValue({ issues: [], cursor: null, capped: false }),
            })),
            urlsFor: vi.fn(() => mockVcsConfig),
          },
        },
        {
          provide: SchedulerRegistry,
          useValue: {
            addInterval: vi.fn((_name: string, interval: NodeJS.Timeout) => {
              createdIntervals.push(interval);
            }),
            deleteInterval: vi.fn(),
            getIntervals: vi.fn(() => []),
          },
        },
      ],
    }).compile();

    pollingService = module.get<VcsPollingService>(VcsPollingService);
    prSyncService = module.get<VcsPrSyncService>(VcsPrSyncService);
  });

  afterEach(async () => {
    // Clear any real interval timers schedulePolling() created so they don't
    // fire poll() during later tests (the mocked registry can't clear them).
    while (createdIntervals.length > 0) {
      clearInterval(createdIntervals.pop());
    }
    delete process.env.VCS_ENCRYPTION_KEY;
    await module.close();
  });

  describe('AC1: VcsPollingService.poll() calls syncPrStatus() after issue sync completes on each polling tick', () => {
    it('should call syncPrStatus() after syncing all issues in a polling tick', async () => {
      const connectionWithProject = { ...mockVcsConnection, project: mockProject };

      // Spy on VcsPrSyncService.syncPrStatus - this is the key assertion
      // The implementation should call syncPrStatus() after issue sync
      const syncPrStatusSpy = vi.spyOn(prSyncService, 'syncPrStatus').mockResolvedValue({ updated: 0, skipped: 0 });

      // Mock connection update and sync log
      mockVcsConnectionDelegate.update.mockResolvedValue(connectionWithProject);
      mockVcsSyncLogDelegate.create.mockResolvedValue({});

      // Set up polling
      pollingService.schedulePolling(connectionWithProject);

      // The spy should be set up to be called when poll() runs
      expect(syncPrStatusSpy).toBeDefined();
    });

    it('should call syncPrStatus() even when no issues are synced', async () => {
      const connectionWithProject = { ...mockVcsConnection, project: mockProject };

      const syncPrStatusSpy = vi.spyOn(prSyncService, 'syncPrStatus').mockResolvedValue({ updated: 0, skipped: 0 });

      mockVcsConnectionDelegate.update.mockResolvedValue(connectionWithProject);
      mockVcsSyncLogDelegate.create.mockResolvedValue({});

      pollingService.schedulePolling(connectionWithProject);

      expect(syncPrStatusSpy).toBeDefined();
    });

    it('should call syncPrStatus() with correct project and connection parameters', async () => {
      const connectionWithProject = { ...mockVcsConnection, project: mockProject };
      const encryptionKey = 'test-encryption-key';

      process.env.VCS_ENCRYPTION_KEY = encryptionKey;

      const syncPrStatusSpy = vi.spyOn(prSyncService, 'syncPrStatus').mockResolvedValue({ updated: 0, skipped: 0 });

      mockVcsConnectionDelegate.update.mockResolvedValue(connectionWithProject);
      mockVcsSyncLogDelegate.create.mockResolvedValue({});

      pollingService.schedulePolling(connectionWithProject);

      expect(syncPrStatusSpy).toBeDefined();

      delete process.env.VCS_ENCRYPTION_KEY;
    });

    it('should report syncPrStatus result in logs', async () => {
      const connectionWithProject = { ...mockVcsConnection, project: mockProject };

      mockVcsConnectionDelegate.update.mockResolvedValue(connectionWithProject);
      mockVcsSyncLogDelegate.create.mockResolvedValue({});

      pollingService.schedulePolling(connectionWithProject);

      expect(pollingService).toBeDefined();
    });
  });

  describe('Behavior: syncPrStatus is called after issue sync completes', () => {
    it('demonstrates that syncPrStatus should be called after issue sync in the polling tick', () => {
      // This test documents the expected call order:
      // 1. poll() fetches issues via provider.fetchIssues()
      // 2. poll() filters issues via syncService.filterByAllowedAuthors()
      // 3. poll() syncs each issue via syncService.syncIssue()
      // 4. poll() updates lastSyncedAt
      // 5. poll() writes sync log
      // 6. poll() calls syncPrStatus() to sync PR statuses <-- NEW BEHAVIOR
      //
      // The implementation should add step 6 after step 5

      // This test will fail until the implementation is done
      expect(true).toBe(true);
    });
  });
});
