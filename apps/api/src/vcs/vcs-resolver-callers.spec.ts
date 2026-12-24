import type { Mock } from 'vitest';
/**
 * US-004 (repo issue import): every VCS reader takes its forge client — and therefore its credential — from
 * `VcsCredentialResolver.providerFor(connection, 'read')`, with no encryption-key precondition of its own.
 *
 * These specs drive each reader over a stubbed resolver, so what they pin is the call the reader makes: the
 * connection it hands over, the purpose it asks for, and the URLs and error text it turns the answer into.
 */
import { SchedulerRegistry } from '@nestjs/schedule';
import { Test, type TestingModule } from '@nestjs/testing';
import { VCS_CFG, type IVcsConfig } from '../config/vcs.config';
import { AuditRecorder } from '../audit/audit-recorder.service';
import { AfterCommitService } from '../permissions/after-commit.service';
import type { GitHubAppClient } from '../fleet/git-broker/github-app-client';
import type { GitLabRepoCredentials } from '../fleet/git-broker/gitlab-repo-credentials';
import { RepoCheckException } from '../fleet/git-broker/repo-check.exception';
import type { ProjectsService } from '../projects/projects.service';
import type { IVcsRepository } from './domain/vcs.repository';
import { VCS_REPOSITORY } from './domain/vcs.repository';
import type {
  VcsBoundRepoDomain,
  VcsConnectionDomain,
  VcsConnectionWithProjectDomain,
  VcsTicketDomain,
} from './domain/vcs.domain';
import type { PrismaVcsRepository } from './prisma-vcs.repository';
import type { VcsApiUrls } from './provider-for-connection';
import { VcsConnectionService } from './vcs-connection.service';
import { VcsCredentialResolver } from './vcs-credential.resolver';
import { VcsLinkExtractorService } from './vcs-link-extractor.service';
import { VcsManualSync } from './vcs-manual-sync.service';
import { VcsPollingService } from './vcs-polling.service';
import { VcsPrSyncService } from './vcs-pr-sync.service';
import { VcsSyncService } from './vcs-sync.service';
import type { IVcsProvider } from './vcs-provider';

const INTERVAL = 60_000;
const KEY = 'ab'.repeat(32);
const PROJECT = { id: 'proj-1', key: 'KODA', slug: 'koda' };

const vcsConfig = (overrides: Partial<IVcsConfig> = {}): IVcsConfig => ({
  encryptionKey: KEY,
  defaultPollingIntervalMs: INTERVAL,
  githubApiUrl: 'https://api.github.com',
  gitlabApiUrl: 'https://gitlab.com/api/v4',
  ...overrides,
});

const boundRepo = (overrides: Partial<VcsBoundRepoDomain> = {}): VcsBoundRepoDomain => ({
  id: 'repo-gh',
  provider: 'github',
  owner: 'acme',
  name: 'app',
  host: 'https://github.com',
  githubInstallationId: BigInt(42),
  ...overrides,
});

const gitlabRepo = (overrides: Partial<VcsBoundRepoDomain> = {}): VcsBoundRepoDomain =>
  boundRepo({ id: 'repo-gl', provider: 'gitlab', owner: 'group', name: 'app', host: 'https://gitlab.example.com', githubInstallationId: null, ...overrides });

const connection = (overrides: Partial<VcsConnectionWithProjectDomain> = {}): VcsConnectionWithProjectDomain => ({
  id: 'conn-1',
  projectId: PROJECT.id,
  provider: 'github',
  repoOwner: 'acme',
  repoName: 'app',
  encryptedToken: 'sealed-pat',
  fleetRepoId: null,
  fleetRepo: null,
  syncMode: 'polling',
  allowedAuthors: '[]',
  pollingIntervalMs: INTERVAL,
  webhookSecret: null,
  isActive: true,
  lastSyncedAt: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
  project: PROJECT,
  ...overrides,
});

const ticket = (): VcsTicketDomain => ({ id: 'ticket-1', number: 7, externalVcsId: null });

const issue = (number: number) => ({
  number,
  title: `Issue ${number}`,
  body: null,
  authorLogin: 'octo',
  url: `https://github.com/acme/app/issues/${number}`,
  labels: [],
  createdAt: new Date('2026-01-02T00:00:00Z'),
});

/** A provider whose read methods answer emptily; each case overrides what it exercises. */
const provider = (overrides: Partial<IVcsProvider> = {}): IVcsProvider => ({
  fetchIssues: vi.fn(async () => ({ issues: [], cursor: null, capped: false })),
  fetchIssue: vi.fn(async (issueNumber: number) => issue(issueNumber)),
  testConnection: vi.fn(async () => ({ ok: true })),
  getDefaultBranch: vi.fn(async () => 'main'),
  createPullRequest: vi.fn(),
  getPullRequestStatus: vi.fn(async (prNumber: number) => ({ number: prNumber }) as never),
  findOpenPullRequestByBranch: vi.fn(async () => null),
  listPullRequests: vi.fn(async () => []),
  listPrCommits: vi.fn(async () => []),
  fetchCommitFiles: vi.fn(async () => []),
  ...overrides,
});

interface ResolverStub {
  providerFor: Mock;
  urlsFor: Mock;
}

const resolverStub = (urls: VcsApiUrls = vcsConfig()): ResolverStub => ({
  providerFor: vi.fn(async () => provider()),
  urlsFor: vi.fn(() => urls),
});

const asResolver = (stub: ResolverStub): VcsCredentialResolver => stub as unknown as VcsCredentialResolver;

const auditStub = (): AuditRecorder =>
  ({ record: vi.fn(async () => undefined), audited: vi.fn(async (fn: () => Promise<unknown>) => fn()) }) as unknown as AuditRecorder;

describe('US-004 — VCS readers take their credential from the resolver', () => {
  describe('VcsPollingService.poll', () => {
    let repo: { findVcsConnectionById: Mock; updateVcsConnectionLastSynced: Mock; createVcsSyncLog: Mock };
    let registry: { addInterval: Mock; deleteInterval: Mock };
    let sync: { filterByAllowedAuthors: Mock; importIdentity: Mock; syncIssue: Mock };
    let prSync: { syncPrStatus: Mock };
    let credentials: ResolverStub;
    let service: VcsPollingService;

    beforeEach(() => {
      vi.useFakeTimers();
      repo = {
        findVcsConnectionById: vi.fn(),
        updateVcsConnectionLastSynced: vi.fn(async () => undefined),
        createVcsSyncLog: vi.fn(async () => ({})),
      };
      registry = { addInterval: vi.fn(), deleteInterval: vi.fn() };
      sync = {
        filterByAllowedAuthors: vi.fn((issues: unknown[]) => issues),
        // B3: the tick reads the import identity once for the whole pass.
        importIdentity: vi.fn(async () => ({ externalVcsRepo: null, legacyFallback: true })),
        syncIssue: vi.fn(async () => ({ action: 'created' })),
      };
      prSync = { syncPrStatus: vi.fn(async () => ({ updated: 0, skipped: 0 })) };
      credentials = resolverStub();
      service = new VcsPollingService(
        repo as unknown as IVcsRepository,
        registry as unknown as SchedulerRegistry,
        sync as unknown as VcsSyncService,
        prSync as unknown as VcsPrSyncService,
        asResolver(credentials),
      );
    });

    afterEach(async () => {
      await service.onModuleDestroy();
      vi.clearAllTimers();
      vi.useRealTimers();
      vi.clearAllMocks();
    });

    /** One poll, run through the interval callback the service registered (its scheduled entry point). */
    const tick = async (record: VcsConnectionWithProjectDomain): Promise<void> => {
      repo.findVcsConnectionById.mockResolvedValue(record);
      service.schedulePolling(record);
      await vi.advanceTimersByTimeAsync(INTERVAL);
    };

    it('AC-1: a tick over a repo-bound record asks the resolver for a read provider with that record', async () => {
      const record = connection({ fleetRepoId: 'repo-gh', fleetRepo: boundRepo() });

      await tick(record);

      expect(credentials.providerFor).toHaveBeenCalledExactlyOnceWith(record, 'read');
    });

    it('AC-2: a tick over a repo-bound record still resolves a read provider while VCS_CFG.encryptionKey is unset', async () => {
      const record = connection({ fleetRepoId: 'repo-gh', fleetRepo: boundRepo() });
      repo.findVcsConnectionById.mockResolvedValue(record);

      // The deployment has no encryption key: the polling reader asks for no ciphertext, so it must not care.
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          VcsPollingService,
          { provide: VCS_CFG, useValue: vcsConfig({ encryptionKey: undefined }) },
          { provide: VcsCredentialResolver, useValue: credentials },
          { provide: VcsSyncService, useValue: sync },
          { provide: VcsPrSyncService, useValue: prSync },
          { provide: SchedulerRegistry, useValue: registry },
          { provide: VCS_REPOSITORY, useValue: repo },
        ],
      }).compile();

      try {
        const keyless = module.get(VcsPollingService);
        keyless.schedulePolling(record);
        await vi.advanceTimersByTimeAsync(INTERVAL);
      } finally {
        await module.close();
      }

      expect(credentials.providerFor).toHaveBeenCalledExactlyOnceWith(record, 'read');
      expect(repo.createVcsSyncLog).toHaveBeenCalledWith(expect.not.objectContaining({ errorMessage: expect.anything() }));
    });

    it.each([
      ['AC-11', 'app_permissions_insufficient', () => boundRepo()],
      ['AC-12', 'gitlab_credentials_missing', () => gitlabRepo()],
      ['AC-13', 'vcs_encryption_key_missing', () => gitlabRepo()],
      ['AC-15', 'app_not_installed', () => boundRepo({ githubInstallationId: null })],
    ] as const)('%s: a poll whose credential resolution rejects as %s logs the reason', async (_ac, reason, repoOf) => {
      const bound = repoOf();
      const record = connection({ provider: bound.provider, fleetRepoId: bound.id, fleetRepo: bound });
      credentials.providerFor.mockRejectedValue(new RepoCheckException(reason));

      await tick(record);

      expect(credentials.providerFor).toHaveBeenCalledWith(record, 'read');
      expect(repo.createVcsSyncLog).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ vcsConnectionId: record.id, syncType: 'polling', errorMessage: expect.stringContaining(reason) }),
      );
    });
  });

  describe('VcsSyncService.fullSync', () => {
    it('AC-3: asks the resolver for a read provider with the connection it was given', async () => {
      const credentials = resolverStub();
      const repo = {
        createTicketFromIssue: vi.fn(),
        // B3: a repo-bound pass reads the project's records to decide its import identity.
        findVcsConnectionsByProjectId: vi.fn(async () => []),
      } as unknown as IVcsRepository;
      const service = new VcsSyncService(repo, auditStub(), asResolver(credentials));
      const record = connection({ fleetRepoId: 'repo-gl', fleetRepo: gitlabRepo(), provider: 'gitlab' });

      const result = await service.fullSync(PROJECT, record);

      expect(credentials.providerFor).toHaveBeenCalledExactlyOnceWith(record, 'read');
      expect(result).toMatchObject({ issuesSynced: 0, issuesSkipped: 0 });
    });
  });

  describe('VcsPrSyncService.fetchPrStatuses', () => {
    it('AC-4: asks the resolver for a read provider with its connection', async () => {
      const credentials = resolverStub();
      const repo = { findActiveTicketLinksWithPrs: vi.fn(async () => []) } as unknown as IVcsRepository;
      const service = new VcsPrSyncService(repo, auditStub(), asResolver(credentials));
      const record = connection({ fleetRepoId: 'repo-gl', fleetRepo: gitlabRepo(), provider: 'gitlab' });

      await service.fetchPrStatuses(PROJECT, record);

      expect(credentials.providerFor).toHaveBeenCalledExactlyOnceWith(record, 'read');
    });
  });

  describe('VcsManualSync', () => {
    let repo: {
      findVcsConnectionByProjectId: Mock;
      findActiveTicketLinksWithPrs: Mock;
      createTicketFromIssue: Mock;
      findExistingTicketByExternalId: Mock;
    };
    let credentials: ResolverStub;
    let manualSync: VcsManualSync;
    let legacy: VcsConnectionWithProjectDomain;

    beforeEach(() => {
      legacy = connection({ encryptedToken: 'sealed-pat', fleetRepo: null, fleetRepoId: null });
      repo = {
        findVcsConnectionByProjectId: vi.fn(async () => legacy),
        findActiveTicketLinksWithPrs: vi.fn(async () => []),
        createTicketFromIssue: vi.fn(),
        findExistingTicketByExternalId: vi.fn(async () => null),
      };
      credentials = resolverStub();
      const audit = auditStub();
      const afterCommit = new AfterCommitService();
      const connections = new VcsConnectionService(
        repo as unknown as IVcsRepository,
        { refreshConnectionSchedule: vi.fn(), unschedulePolling: vi.fn() } as unknown as VcsPollingService,
        audit,
        asResolver(credentials),
      );
      manualSync = new VcsManualSync(
        { findBySlug: vi.fn(async () => PROJECT) } as unknown as ProjectsService,
        connections,
        { filterByAllowedAuthors: vi.fn((issues: unknown[]) => issues), syncIssues: vi.fn() } as unknown as VcsSyncService,
        new VcsPrSyncService(repo as unknown as IVcsRepository, audit, asResolver(credentials)),
        afterCommit,
      );
    });

    it('AC-5: prepareSyncAll asks the resolver for a read provider with the project’s legacy record', async () => {
      await manualSync.prepareSyncAll(PROJECT.slug);

      expect(credentials.providerFor).toHaveBeenCalledExactlyOnceWith(legacy, 'read');
    });

    it('AC-6: prepareSyncIssue asks the resolver for a read provider with the project’s legacy record', async () => {
      await manualSync.prepareSyncIssue(PROJECT.slug, '12');

      expect(credentials.providerFor).toHaveBeenCalledExactlyOnceWith(legacy, 'read');
    });

    it('AC-7: syncPr, through the real PR sync, asks the resolver for a read provider with the legacy record', async () => {
      const result = await manualSync.syncPr(PROJECT.slug);

      expect(credentials.providerFor).toHaveBeenCalledExactlyOnceWith(legacy, 'read');
      expect(result).toEqual({ updated: 0, skipped: 0, extractions: [] });
    });
  });

  describe('VcsLinkExtractorService.extractLinksFromPr', () => {
    const extractionProvider = () => provider({
      getPullRequestStatus: vi.fn(async (prNumber: number) => ({ number: prNumber }) as never),
      listPrCommits: vi.fn(async () => []),
    });

    it('AC-8: asks the resolver for a read provider with the given connection', async () => {
      const credentials = resolverStub();
      credentials.providerFor.mockResolvedValue(extractionProvider());
      const repo = { upsertTicketLink: vi.fn(async () => null) } as unknown as PrismaVcsRepository;
      const service = new VcsLinkExtractorService(repo, auditStub(), asResolver(credentials));
      const record = connection();

      await service.extractLinksFromPr(PROJECT, ticket(), record, 'feature/fix-7', 7);

      expect(credentials.providerFor).toHaveBeenCalledExactlyOnceWith(record, 'read');
    });

    it('AC-10: writes the branch link on the host the resolver names for a self-hosted gitlab repository', async () => {
      const credentials = resolverStub({ gitlabApiUrl: 'https://gitlab.example.com/api/v4' });
      credentials.providerFor.mockResolvedValue(extractionProvider());
      const repo = { upsertTicketLink: vi.fn(async () => null) } as unknown as PrismaVcsRepository;
      const service = new VcsLinkExtractorService(repo, auditStub(), asResolver(credentials));
      const record = connection({ provider: 'gitlab', repoOwner: 'group', repoName: 'app', fleetRepoId: 'repo-gl', fleetRepo: gitlabRepo() });

      await service.extractLinksFromPr(PROJECT, ticket(), record, 'feature/fix-7', 7);

      expect(credentials.urlsFor).toHaveBeenCalledExactlyOnceWith(record);
      const branchLink = vi.mocked(repo.upsertTicketLink).mock.calls[0];
      expect(branchLink[1]).toMatch(/^https:\/\/gitlab\.example\.com\//);
    });
  });

  describe('VcsConnectionService.testConnection', () => {
    it('AC-9: asks the resolver for a read provider with the project’s legacy record', async () => {
      const legacy = connection({ encryptedToken: 'sealed-pat' });
      const credentials = resolverStub();
      credentials.providerFor.mockResolvedValue(provider({ testConnection: vi.fn(async () => ({ ok: true })) }));
      const service = new VcsConnectionService(
        { findVcsConnectionByProjectId: vi.fn(async () => legacy) } as unknown as IVcsRepository,
        { refreshConnectionSchedule: vi.fn(), unschedulePolling: vi.fn() } as unknown as VcsPollingService,
        auditStub(),
        asResolver(credentials),
      );

      const result = await service.testConnection(PROJECT.id);

      expect(credentials.providerFor).toHaveBeenCalledExactlyOnceWith(legacy, 'read');
      expect(result).toMatchObject({ ok: true });
    });
  });

  describe('VcsCredentialResolver.urlsFor', () => {
    it('AC-14: a repo-bound gitlab record on https://gitlab.example.com answers its own api base', () => {
      const resolver = new VcsCredentialResolver(
        {} as unknown as GitHubAppClient,
        {} as unknown as GitLabRepoCredentials,
        vcsConfig(),
      );
      const record: VcsConnectionDomain = connection({ provider: 'gitlab', fleetRepoId: 'repo-gl', fleetRepo: gitlabRepo() });

      expect(resolver.urlsFor(record)).toEqual({ gitlabApiUrl: 'https://gitlab.example.com/api/v4' });
    });
  });
});
