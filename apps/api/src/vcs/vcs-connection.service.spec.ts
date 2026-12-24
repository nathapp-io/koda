import { withCommittedEffects } from '../common/committed-effects';
import type { Mock, Mocked } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import { Logger } from '@nestjs/common';
import { NotFoundAppException, ValidationAppException } from '@nathapp/nestjs-common';
import { VCS_CFG } from '../config/vcs.config';
import { VcsConnectionService } from './vcs-connection.service';
import { VcsCredentialResolver } from './vcs-credential.resolver';
import { IVcsRepository, VCS_REPOSITORY } from './domain/vcs.repository';
import { VcsPollingService } from './vcs-polling.service';
import type { VcsConnectionDomain } from './domain/vcs.domain';
import { AuditRecorder } from '../audit/audit-recorder.service';
import { AfterCommitService } from '../permissions/after-commit.service';
import { mockAuditRecorder } from '../common/test-helpers/global-stubs.module';

// TDD type-level compile test: VcsConnectionDomain has no @prisma/client dependency
it('findVcsConnection result has no @prisma/client type — plain object shape', () => {
  const conn: VcsConnectionDomain = {
    fleetRepoId: null, fleetRepo: null, id: 'c1', projectId: 'p1', provider: 'github',
    repoOwner: 'acme', repoName: 'repo', encryptedToken: 'tok',
    syncMode: 'polling', allowedAuthors: '[]', pollingIntervalMs: 60000,
    webhookSecret: null, isActive: true, lastSyncedAt: null,
    createdAt: new Date(), updatedAt: new Date(),
  };
  expect(conn.id).toBe('c1');
});

vi.mock('../common/utils/encryption.util', () => ({
  encryptToken: vi.fn().mockReturnValue('encrypted-token'),
  decryptToken: vi.fn().mockReturnValue('plain-token'),
}));

vi.mock('./factory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./factory')>()),
  createVcsProvider: vi.fn(),
}));

import { createVcsProvider } from './factory';

function makeConnection(overrides?: Partial<VcsConnectionDomain>): VcsConnectionDomain {
  return {
    fleetRepoId: null, fleetRepo: null,
    id: 'conn-1',
    projectId: 'proj-1',
    provider: 'github',
    repoOwner: 'owner',
    repoName: 'repo',
    encryptedToken: 'enc-token',
    syncMode: 'off',
    allowedAuthors: '[]',
    pollingIntervalMs: 600000,
    webhookSecret: null,
    lastSyncedAt: null,
    isActive: true,
    createdAt: new Date('2024-01-01T00:00:00Z'),
    updatedAt: new Date('2024-01-01T00:00:00Z'),
    ...overrides,
  };
}

function createMockRepo(): Mocked<IVcsRepository> {
  return {
    findProjectById: vi.fn().mockResolvedValue({ id: 'proj-1' }),
    findVcsConnectionByProjectId: vi.fn().mockResolvedValue(null),
    findVcsConnectionByRepoId: vi.fn().mockResolvedValue(null),
    findVcsConnectionsByProjectId: vi.fn().mockResolvedValue([]),
    findVcsConnectionForRepo: vi.fn().mockResolvedValue(null),
    findProjectRepo: vi.fn().mockResolvedValue(null),
    findVcsConnectionById: vi.fn().mockResolvedValue(null),
    findVcsConnectionByProjectSlug: vi.fn().mockResolvedValue(null),
    findPollingConnections: vi.fn().mockResolvedValue([]),
    createVcsConnection: vi.fn().mockResolvedValue(makeConnection()),
    updateVcsConnection: vi.fn().mockResolvedValue(makeConnection()),
    updateVcsConnectionById: vi.fn().mockResolvedValue(makeConnection()),
    updateVcsConnectionLastSynced: vi.fn().mockResolvedValue(undefined),
    deleteVcsConnection: vi.fn().mockResolvedValue(undefined),
    createVcsSyncLog: vi.fn().mockResolvedValue({} as never),
    findLatestSyncLogs: vi.fn().mockResolvedValue([]),
    deleteVcsConnectionById: vi.fn().mockResolvedValue(false),
    findExistingTicketByExternalId: vi.fn().mockResolvedValue(null),
    createTicketFromIssue: vi.fn(),
    findActiveTicketLinksWithPrs: vi.fn().mockResolvedValue([]),
    findTicketLinkForConnectionPr: vi.fn().mockResolvedValue(null),
    updateTicketLinkWithPrState: vi.fn().mockResolvedValue({ result: 'updated', previousState: null }),
    applyMergedPrTransition: vi.fn().mockResolvedValue(undefined),
    findTicketWithProject: vi.fn().mockResolvedValue(null),
    deactivateConnectionsForProject: vi.fn().mockResolvedValue([]),
    findPendingOutboxEvents: vi.fn().mockResolvedValue([]),
  } as Mocked<IVcsRepository>;
}

function createMockPollingService(): Mocked<Pick<VcsPollingService, 'refreshConnectionSchedule' | 'unschedulePolling'>> {
  return {
    refreshConnectionSchedule: vi.fn().mockResolvedValue(undefined),
    unschedulePolling: vi.fn(),
  };
}

/** US-004: the tested record's provider comes from the resolver; each case stubs the answer it needs. */
const providerAnswering = (mockResolver: { providerFor: Mock }, testConnection: Mock) =>
  mockResolver.providerFor.mockResolvedValue({ testConnection });

async function expectVcsValidation(promise: Promise<unknown>): Promise<void> {
  const error = await promise.then(() => undefined, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(ValidationAppException);
  expect(error).toMatchObject({ prefix: 'vcs' });
}

describe('VcsConnectionService', () => {
  let service: VcsConnectionService;
  let mockRepo: Mocked<IVcsRepository>;
  let mockPolling: ReturnType<typeof createMockPollingService>;
  let mockResolver: { providerFor: Mock };
  let afterCommit: AfterCommitService;

  it('prepares provider testing before settlement, then rejects a changed connection without more HTTP', async () => {
    mockRepo.findVcsConnectionByProjectId.mockResolvedValue(makeConnection());
    const testConnection = vi.fn(async () => ({ ok: true }));
    providerAnswering(mockResolver, testConnection);
    const run = await service.prepareTestConnection('proj-1');
    expect(testConnection).toHaveBeenCalledTimes(1);
    expect(await run()).toMatchObject({ ok: true });
    mockRepo.findVcsConnectionByProjectId.mockResolvedValue(makeConnection({ repoName: 'changed' }));
    await expect(run()).rejects.toBeInstanceOf(ValidationAppException);
    expect(testConnection).toHaveBeenCalledTimes(1);
  });

  it('settles with the provider result when only polling timestamps changed', async () => {
    const tested = makeConnection();
    mockRepo.findVcsConnectionByProjectId
      .mockResolvedValueOnce(tested)
      .mockResolvedValueOnce(makeConnection({
        lastSyncedAt: new Date('2024-01-02T00:00:00Z'),
        updatedAt: new Date('2024-01-02T00:00:00Z'),
      }));
    const testConnection = vi.fn(async () => ({ ok: true }));
    providerAnswering(mockResolver, testConnection);

    const settle = await service.prepareTestConnection('proj-1');

    await expect(settle()).resolves.toMatchObject({ ok: true });
    expect(testConnection).toHaveBeenCalledOnce();
  });

  it.each([
    ['repoOwner', { repoOwner: 'changed-owner' }],
    ['provider', { provider: 'gitlab' }],
    ['encryptedToken', { encryptedToken: 'changed-token' }],
  ] as const)('rejects settlement when %s changed', async (_field, change) => {
    mockRepo.findVcsConnectionByProjectId
      .mockResolvedValueOnce(makeConnection())
      .mockResolvedValueOnce(makeConnection(change));
    providerAnswering(mockResolver, vi.fn().mockResolvedValue({ ok: true }));

    const settle = await service.prepareTestConnection('proj-1');

    await expectVcsValidation(settle());
  });

  it('rejects settlement when the connection is gone', async () => {
    mockRepo.findVcsConnectionByProjectId.mockResolvedValueOnce(makeConnection()).mockResolvedValueOnce(null);
    providerAnswering(mockResolver, vi.fn().mockResolvedValue({ ok: true }));

    const settle = await service.prepareTestConnection('proj-1');

    await expectVcsValidation(settle());
  });

  it('rejects settlement when the connection is replaced by a different row with the same target', async () => {
    mockRepo.findVcsConnectionByProjectId
      .mockResolvedValueOnce(makeConnection())
      .mockResolvedValueOnce(makeConnection({ id: 'replacement-connection' }));
    providerAnswering(mockResolver, vi.fn().mockResolvedValue({ ok: true }));

    const settle = await service.prepareTestConnection('proj-1');

    await expectVcsValidation(settle());
  });

  it.each(['settlement', 'commit'])('retains polling when the owning %s fails', async () => {
    mockRepo.findVcsConnectionByProjectId.mockResolvedValue(makeConnection());
    await expect(withCommittedEffects(async () => {
      await service.delete('proj-1');
      expect(mockPolling.unschedulePolling).not.toHaveBeenCalled();
      throw new Error('owner failed');
    })).rejects.toThrow('owner failed');
    expect(mockPolling.unschedulePolling).not.toHaveBeenCalled();
  });

  beforeEach(async () => {
    mockRepo = createMockRepo();
    mockPolling = createMockPollingService();
    mockResolver = { providerFor: vi.fn() };
    afterCommit = new AfterCommitService();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VcsConnectionService,
        { provide: VCS_REPOSITORY, useValue: mockRepo },
        { provide: VcsPollingService, useValue: mockPolling },
        { provide: VCS_CFG, useValue: { encryptionKey: undefined, defaultPollingIntervalMs: 600000, githubApiUrl: 'https://api.github.com' } },
        { provide: AuditRecorder, useValue: mockAuditRecorder },
        { provide: AfterCommitService, useValue: afterCommit },
        { provide: VcsCredentialResolver, useValue: mockResolver },
      ],
    }).compile();

    service = module.get<VcsConnectionService>(VcsConnectionService);
  });

  it('AC-13: providerFor delegates to the resolver with the connection and the purpose', async () => {
    const connection = makeConnection({ encryptedToken: null });
    const provider = { fetchIssue: vi.fn() } as never;
    mockResolver.providerFor.mockResolvedValueOnce(provider);

    await expect(service.providerFor(connection, 'write')).resolves.toBe(provider);
    expect(mockResolver.providerFor).toHaveBeenCalledExactlyOnceWith(connection, 'write');
  });

  describe('findInboundTarget', () => {
    it('returns the connection with its project from the slug lookup', async () => {
      const target = { ...makeConnection({ syncMode: 'webhook' }), project: { id: 'proj-1', key: 'P', slug: 'p' } };
      mockRepo.findVcsConnectionByProjectSlug.mockResolvedValue(target);

      await expect(service.findInboundTarget('p')).resolves.toBe(target);
      expect(mockRepo.findVcsConnectionByProjectSlug).toHaveBeenCalledWith('p');
    });

    it('returns null instead of throwing NotFound when nothing matches', async () => {
      mockRepo.findVcsConnectionByProjectSlug.mockResolvedValue(null);

      await expect(service.findInboundTarget('missing')).resolves.toBeNull();
    });
  });

  describe('findByProject', () => {
    it('should return the VCS connection response DTO', async () => {
      mockRepo.findVcsConnectionByProjectId.mockResolvedValue(makeConnection());

      const result = await service.findByProject('proj-1');

      expect(result.id).toBe('conn-1');
      expect(result).not.toHaveProperty('encryptedToken');
    });

    it('omits webhookSecret and reports webhookSecretConfigured=true when a secret exists', async () => {
      mockRepo.findVcsConnectionByProjectId.mockResolvedValue(makeConnection({ webhookSecret: 'super-secret-key' }));

      const result = await service.findByProject('proj-1');

      expect(result).not.toHaveProperty('webhookSecret');
      expect(result).toHaveProperty('webhookSecretConfigured', true);
    });

    it('reports webhookSecretConfigured=false when no secret is set', async () => {
      mockRepo.findVcsConnectionByProjectId.mockResolvedValue(makeConnection({ webhookSecret: null }));

      const result = await service.findByProject('proj-1');

      expect(result).not.toHaveProperty('webhookSecret');
      expect(result).toHaveProperty('webhookSecretConfigured', false);
    });

    it('throws NotFoundAppException when no connection exists for the project', async () => {
      mockRepo.findVcsConnectionByProjectId.mockResolvedValue(null);

      await expect(service.findByProject('proj-1')).rejects.toThrow(NotFoundAppException);
    });
  });

  describe('connection pinning (US-003)', () => {
    it('AC-11: rotate refuses a connection id that is not the project current connection', async () => {
      mockRepo.findVcsConnectionByProjectId.mockResolvedValue(makeConnection({ id: 'c1' }));

      await expect(service.rotateWebhookSecret('p1', 'c-other')).rejects.toMatchObject({ prefix: 'vcs' });
      await expect(service.rotateWebhookSecret('p1', 'c-other')).rejects.toThrow(NotFoundAppException);
      expect(mockRepo.updateVcsConnection).not.toHaveBeenCalled();
    });

    it('AC-11: rotate writes when the pinned connection is the current one', async () => {
      mockRepo.findVcsConnectionByProjectId.mockResolvedValue(makeConnection({ id: 'c1' }));

      const rotated = await service.rotateWebhookSecret('p1', 'c1');

      expect(rotated.webhookSecret).toHaveLength(32);
      expect(mockRepo.updateVcsConnectionById)
        .toHaveBeenCalledExactlyOnceWith('c1', 'p1', { webhookSecret: rotated.webhookSecret });
      expect(mockRepo.updateVcsConnection).not.toHaveBeenCalled();
    });

    it('AC-11: a pinned rotation that finds the connection replaced answers 404 vcs', async () => {
      mockRepo.findVcsConnectionByProjectId.mockResolvedValue(makeConnection({ id: 'c1' }));
      mockRepo.updateVcsConnectionById.mockResolvedValue(null);

      await expect(service.rotateWebhookSecret('p1', 'c1')).rejects.toMatchObject({ prefix: 'vcs' });
      await expect(service.rotateWebhookSecret('p1', 'c1')).rejects.toThrow(NotFoundAppException);
      expect(mockRepo.updateVcsConnection).not.toHaveBeenCalled();
    });
  });

  describe('delete', () => {
    it('should delete the connection and unschedule polling', async () => {
      mockRepo.findVcsConnectionByProjectId.mockResolvedValue(makeConnection());

      await service.delete('proj-1');

      expect(mockRepo.deleteVcsConnection).toHaveBeenCalledWith('proj-1');
      expect(mockPolling.unschedulePolling).toHaveBeenCalledWith('conn-1');
    });

    it('should throw NotFoundAppException when no connection exists', async () => {
      mockRepo.findVcsConnectionByProjectId.mockResolvedValue(null);

      await expect(service.delete('proj-1')).rejects.toThrow(NotFoundAppException);
    });
  });

  describe('testConnection', () => {
    it('should return ok: true with latency when provider test succeeds', async () => {
      mockRepo.findVcsConnectionByProjectId.mockResolvedValue(makeConnection());
      const mockProvider = { testConnection: vi.fn().mockResolvedValue({ ok: true }) };
      providerAnswering(mockResolver, mockProvider.testConnection);

      const result = await service.testConnection('proj-1');

      expect(result.ok).toBe(true);
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    });

    it('should return ok: false with error message when provider returns failure', async () => {
      mockRepo.findVcsConnectionByProjectId.mockResolvedValue(makeConnection());
      const mockProvider = { testConnection: vi.fn().mockResolvedValue({ ok: false, error: 'Auth failed' }) };
      providerAnswering(mockResolver, mockProvider.testConnection);

      const result = await service.testConnection('proj-1');

      expect(result.ok).toBe(false);
      expect(result.error).toBe('Auth failed');
    });

    it('should return ok: false with error message when provider throws', async () => {
      mockRepo.findVcsConnectionByProjectId.mockResolvedValue(makeConnection());
      const mockProvider = { testConnection: vi.fn().mockRejectedValue(new Error('Network timeout')) };
      providerAnswering(mockResolver, mockProvider.testConnection);

      const result = await service.testConnection('proj-1');

      expect(result.ok).toBe(false);
      expect(result.error).toBe('Network timeout');
    });

    it('should throw NotFoundAppException when no connection exists', async () => {
      mockRepo.findVcsConnectionByProjectId.mockResolvedValue(null);

      await expect(service.testConnection('proj-1')).rejects.toThrow(
        NotFoundAppException,
      );
    });
  });

  describe('getFullByProject', () => {
    it('should return the raw VcsConnection including encrypted token', async () => {
      const conn = makeConnection();
      mockRepo.findVcsConnectionByProjectId.mockResolvedValue(conn);

      const result = await service.getFullByProject('proj-1');

      expect(result).toBe(conn);
      expect(result.encryptedToken).toBe('enc-token');
    });

    it('should throw NotFoundAppException when no connection exists', async () => {
      mockRepo.findVcsConnectionByProjectId.mockResolvedValue(null);

      await expect(service.getFullByProject('proj-1')).rejects.toThrow(NotFoundAppException);
    });
  });

  /**
   * US-008: the target of a repo-bound sync — the record the per-repo route pinned, read again when the
   * write executes, so a record deleted, recreated or belonging to another project is never synced.
   */
  describe('getRepoRecord', () => {
    const bound = (over: Partial<VcsConnectionDomain> = {}) =>
      makeConnection({ id: 'conn-1', fleetRepoId: 'repo-1', ...over });

    it('AC-10: rejects with NotFoundAppException when the repo\'s record has an id other than connectionId', async () => {
      mockRepo.findVcsConnectionByRepoId.mockResolvedValue(bound({ id: 'conn-2' }));

      await expect(service.getRepoRecord('proj-1', 'repo-1', 'conn-1')).rejects.toThrow(NotFoundAppException);
    });

    it('answers the pinned record of the repo and the project', async () => {
      const conn = bound();
      mockRepo.findVcsConnectionByRepoId.mockResolvedValue(conn);

      await expect(service.getRepoRecord('proj-1', 'repo-1', 'conn-1')).resolves.toBe(conn);
      expect(mockRepo.findVcsConnectionByRepoId).toHaveBeenCalledWith('repo-1');
    });

    it('locks the record inside the caller\'s transaction when asked, which is how a write revalidates it', async () => {
      const conn = bound();
      mockRepo.findVcsConnectionByRepoId.mockResolvedValue(conn);

      await service.getRepoRecord('proj-1', 'repo-1', 'conn-1', { lock: true });

      expect(mockRepo.findVcsConnectionByRepoId).toHaveBeenCalledWith('repo-1', { lock: true });
    });

    it('refuses a record of another project, and a record that is not repo-bound', async () => {
      mockRepo.findVcsConnectionByRepoId.mockResolvedValue(bound({ projectId: 'proj-2' }));
      await expect(service.getRepoRecord('proj-1', 'repo-1', 'conn-1')).rejects.toThrow(NotFoundAppException);

      mockRepo.findVcsConnectionByRepoId.mockResolvedValue(null);
      await expect(service.getRepoRecord('proj-1', 'repo-1', 'conn-1')).rejects.toThrow(NotFoundAppException);
    });
  });
  /**
   * B2 (branch fix): `lastSyncedAt` is the polling cursor. A manual import used to overwrite it with its
   * completion time, so the next poll started after every issue older than the click — skipping them for
   * good when the fetch had been capped or an issue write had failed.
   */
  describe('recordManualImport (B2)', () => {
    const outcome = (over: Partial<Parameters<VcsConnectionService['recordManualImport']>[1]> = {}) => ({
      issuesSynced: 2, issuesSkipped: 1, startedAt: new Date('2026-01-01T00:00:00Z'),
      cursor: new Date('2026-01-02T00:00:00Z'), capped: false, errors: [], ...over,
    });

    it('writes the pass\'s sync log and advances the cursor to the newest issue update the fetch saw', async () => {
      await service.recordManualImport('conn-1', outcome());

      expect(mockRepo.createVcsSyncLog).toHaveBeenCalledWith(expect.objectContaining({
        vcsConnectionId: 'conn-1', syncType: 'manual', issuesSynced: 2, issuesSkipped: 1,
        startedAt: new Date('2026-01-01T00:00:00Z'),
      }));
      expect(mockRepo.updateVcsConnectionLastSynced)
        .toHaveBeenCalledExactlyOnceWith('conn-1', new Date('2026-01-02T00:00:00Z'));
    });

    it('never advances the cursor to the completion time', async () => {
      const startedAt = new Date('2020-05-05T00:00:00Z');

      await service.recordManualImport('conn-1', outcome({ startedAt, cursor: null }));

      // The log still says when the pass ran...
      expect(mockRepo.createVcsSyncLog).toHaveBeenCalledWith(expect.objectContaining({ startedAt }));
      // ...but a pass that saw no issue update leaves the polling cursor alone.
      expect(mockRepo.updateVcsConnectionLastSynced).not.toHaveBeenCalled();
    });

    it('leaves the cursor alone for a capped fetch', async () => {
      await service.recordManualImport('conn-1', outcome({ capped: true }));

      expect(mockRepo.createVcsSyncLog).toHaveBeenCalled();
      expect(mockRepo.updateVcsConnectionLastSynced).not.toHaveBeenCalled();
    });

    it('leaves the cursor alone when an issue write failed', async () => {
      await service.recordManualImport('conn-1', outcome({ errors: ['Issue 6: audit down'] }));

      expect(mockRepo.createVcsSyncLog).toHaveBeenCalled();
      expect(mockRepo.updateVcsConnectionLastSynced).not.toHaveBeenCalled();
    });

    it('leaves the cursor alone when the pass stopped before its last fetched issue', async () => {
      await service.recordManualImport('conn-1', outcome({ stopped: 'VCS connection or allowed authors changed after approval' }));

      expect(mockRepo.createVcsSyncLog).toHaveBeenCalled();
      expect(mockRepo.updateVcsConnectionLastSynced).not.toHaveBeenCalled();
    });
  });

  /**
   * B3 (branch fix): a ticket that records the identity of its repository resolves exactly that
   * repository's record, so two repositories that share `owner/name` — GitHub beside GitLab, or two GitLab
   * hosts — no longer take each other's record for the classic auto-PR.
   */
  describe('findForTicket (B3)', () => {
    const bound = (over: Partial<VcsConnectionDomain> = {}) => makeConnection({
      fleetRepoId: 'repo-1',
      fleetRepo: {
        id: 'repo-1', provider: 'github', owner: 'acme', name: 'app', host: 'https://github.com',
        githubInstallationId: 7n,
      },
      repoOwner: 'acme', repoName: 'app',
      ...over,
    });
    const otherForge = makeConnection({
      id: 'conn-gl',
      provider: 'gitlab',
      repoOwner: 'acme',
      repoName: 'app',
      fleetRepoId: 'repo-gl',
      fleetRepo: {
        id: 'repo-gl', provider: 'gitlab', owner: 'acme', name: 'app', host: 'https://gitlab.example.com',
        githubInstallationId: null,
      },
    });

    it('answers the record whose repository identity the ticket carries, not the first owner/name match', async () => {
      mockRepo.findVcsConnectionsByProjectId.mockResolvedValue([bound(), otherForge]);
      mockRepo.findVcsConnectionForRepo.mockResolvedValue(bound());

      const answer = await service.findForTicket('proj-1', 'acme/app#5', 'gitlab:gitlab.example.com/acme/app');

      expect(answer).toBe(otherForge);
      expect(mockRepo.findVcsConnectionForRepo).not.toHaveBeenCalled();
    });

    it('answers null when the identified repository has no record any more', async () => {
      mockRepo.findVcsConnectionsByProjectId.mockResolvedValue([bound()]);

      await expect(service.findForTicket('proj-1', 'acme/app#5', 'gitlab:gitlab.example.com/acme/app'))
        .resolves.toBeNull();
    });

    it('keeps the owner/name and single-record rules for a ticket that carries no identity', async () => {
      const legacy = makeConnection({ id: 'legacy-conn' });
      mockRepo.findVcsConnectionForRepo.mockResolvedValue(legacy);

      await expect(service.findForTicket('proj-1', 'acme/app#5')).resolves.toBe(legacy);
      expect(mockRepo.findVcsConnectionForRepo).toHaveBeenCalledWith('proj-1', 'acme', 'app');

      const only = bound();
      mockRepo.findVcsConnectionsByProjectId.mockResolvedValue([only]);
      await expect(service.findForTicket('proj-1', null)).resolves.toBe(only);
    });
  });
});
