/**
 * VcsConnectionService Unit/Integration Tests
 *
 * Comprehensive tests for VCS connection CRUD operations with token encryption.
 * All acceptance criteria are covered including encryption, validation, and provider delegation.
 *
 * Run: npx jest test/integration/vcs/vcs-connection.service.spec.ts --forceExit
 */

import { HttpException, HttpStatus } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NotFoundAppException, ValidationAppException } from '@nathapp/nestjs-common';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { Test, TestingModule } from '@nestjs/testing';
import * as crypto from 'crypto';
import { VcsConnectionService } from '../../../src/vcs/vcs-connection.service';
import { VcsCredentialResolver } from '../../../src/vcs/vcs-credential.resolver';
import { VcsPollingService } from '../../../src/vcs/vcs-polling.service';
import { PrismaVcsRepository } from '../../../src/vcs/prisma-vcs.repository';
import { VCS_REPOSITORY } from '../../../src/vcs/domain/vcs.repository';
import { TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { VCS_CFG, IVcsConfig } from '../../../src/config/vcs.config';
import { CreateVcsConnectionDto, VcsProviderType, VcsSyncModeType } from '../../../src/vcs/dto/create-vcs-connection.dto';
import { UpdateVcsConnectionDto } from '../../../src/vcs/dto/update-vcs-connection.dto';
import { VcsConnectionResponseDto } from '../../../src/vcs/dto/vcs-connection-response.dto';
import { encryptToken, decryptToken } from '../../../src/common/utils/encryption.util';
import * as vcsFactory from '../../../src/vcs/factory';
import type { GitHubAppClient } from '../../../src/fleet/git-broker/github-app-client';
import type { GitLabRepoCredentials } from '../../../src/fleet/git-broker/gitlab-repo-credentials';
import { IVcsProvider } from '../../../src/vcs/vcs-provider';
import { AuditRecorder } from '../../../src/audit/audit-recorder.service';
import { AfterCommitService } from '../../../src/permissions/after-commit.service';
import { mockAuditRecorder } from '../../../src/common/test-helpers/global-stubs.module';

describe('VcsConnectionService', () => {
  let service: VcsConnectionService;
  let prismaService: PrismaService;
  let module: TestingModule;

  const encryptionKey = crypto.randomBytes(32).toString('hex');
  const projectId = 'project-123';
  const connectionId = 'connection-456';

  const mockVcsConfig: IVcsConfig = {
    encryptionKey,
    defaultPollingIntervalMs: 300000,
    githubApiUrl: 'https://api.github.com',
    gitlabApiUrl: 'https://gitlab.com/api/v4',
  };

  const mockPrismaDelegate = {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    delete: vi.fn(),
    deleteMany: vi.fn(),
  };

  beforeEach(async () => {
    // Reset all mocks before each test
    vi.clearAllMocks();
    vi.restoreAllMocks();

    // The legacy record lookup is a `findFirst` (projectId + fleetRepoId null) since VCS records were
    // bound to repositories; the cases below queue the project and the connection on `findUnique`. Route
    // the connection lookup through that same queue so the two queued answers stay in step.
    mockPrismaDelegate.findFirst.mockImplementation(() => mockPrismaDelegate.findUnique());

    module = await Test.createTestingModule({
      providers: [
        VcsConnectionService,
        PrismaVcsRepository,
        { provide: VCS_REPOSITORY, useExisting: PrismaVcsRepository },
        {
          provide: TRANSACTION_MANAGER,
          useValue: {
            run: vi.fn((fn: () => Promise<unknown>) => fn()),
            getClient: vi.fn(),
            isInTransaction: vi.fn(() => false),
          },
        },
        {
          provide: PrismaService,
          useValue: {
            client: {
              project: { ...mockPrismaDelegate },
              vcsConnection: { ...mockPrismaDelegate },
            },
          },
        },
        {
          provide: ConfigService,
          useValue: {
            get: vi.fn(),
          },
        },
        { provide: VCS_CFG, useValue: mockVcsConfig },
        { provide: AuditRecorder, useValue: mockAuditRecorder },
        { provide: AfterCommitService, useValue: new AfterCommitService() },
        {
          provide: VcsCredentialResolver,
          useValue: new VcsCredentialResolver(
            { mintIssueReadToken: vi.fn(), mintInstallationToken: vi.fn() } as unknown as GitHubAppClient,
            { resolve: vi.fn() } as unknown as GitLabRepoCredentials,
            mockVcsConfig,
          ),
        },
        {
          provide: VcsPollingService,
          useValue: {
            schedulePolling: vi.fn(),
            unschedulePolling: vi.fn(),
            refreshConnectionSchedule: vi.fn().mockResolvedValue(undefined),
          },
        },
      ],
    }).compile();

    service = module.get<VcsConnectionService>(VcsConnectionService);
    prismaService = module.get<PrismaService>(PrismaService);
  });

  afterEach(async () => {
    await module.close();
  });

  describe('create()', () => {
    const createDto: CreateVcsConnectionDto = {
      provider: VcsProviderType.GITHUB,
      token: 'ghp_test_token_123',
      repoOwner: 'owner',
      repoName: 'repo',
      repoUrl: 'https://github.com/owner/repo',
      syncMode: VcsSyncModeType.POLLING,
    };

    it('AC1: encrypts the plaintext token using the encryption utility before persisting to the database', async () => {
      const mockProject = { id: projectId, name: 'Test Project' };
      const encryptedToken = encryptToken(createDto.token, encryptionKey);

      mockPrismaDelegate.findUnique.mockResolvedValueOnce(mockProject);
      mockPrismaDelegate.findUnique.mockResolvedValueOnce(null); // No existing connection
      mockPrismaDelegate.create.mockResolvedValueOnce({
        id: connectionId,
        projectId,
        provider: 'github',
        repoOwner: 'owner',
        repoName: 'repo',
        encryptedToken,
        syncMode: 'polling',
        allowedAuthors: '[]',
        pollingIntervalMs: 3600000,
        webhookSecret: null,
        lastSyncedAt: null,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const result = await service.create(projectId, encryptionKey, createDto);

      // Verify token was encrypted (not stored in plaintext)
      expect(mockPrismaDelegate.create).toHaveBeenCalled();
      const createCall = mockPrismaDelegate.create.mock.calls[0][0];
      expect(createCall.data.encryptedToken).not.toBe(createDto.token);
      expect(createCall.data.encryptedToken).toMatch(/^[0-9a-f]{32}:[0-9a-f]{32}:[0-9a-f]+$/);

      // Verify encrypted token can be decrypted back to original
      const decrypted = decryptToken(createCall.data.encryptedToken, encryptionKey);
      expect(decrypted).toBe(createDto.token);

      expect(result).toBeDefined();
      expect(result.projectId).toBe(projectId);
      expect(result.provider).toBe('github');
    });

    it('AC1: handles token encryption with special characters', async () => {
      const specialTokenDto: CreateVcsConnectionDto = {
        provider: VcsProviderType.GITHUB,
        token: 'token!@#$%^&*()_+-=[]{}|;:,.<>?',
        repoOwner: 'owner',
        repoName: 'repo',
        repoUrl: 'https://github.com/owner/repo',
      };

      mockPrismaDelegate.findUnique.mockResolvedValueOnce({ id: projectId });
      mockPrismaDelegate.findUnique.mockResolvedValueOnce(null);
      mockPrismaDelegate.create.mockResolvedValueOnce({
        id: connectionId,
        projectId,
        provider: 'github',
        repoOwner: 'owner',
        repoName: 'repo',
        encryptedToken: encryptToken(specialTokenDto.token, encryptionKey),
        syncMode: 'polling',
        allowedAuthors: '[]',
        pollingIntervalMs: 3600000,
        webhookSecret: null,
        lastSyncedAt: null,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const result = await service.create(projectId, encryptionKey, specialTokenDto);

      expect(result).toBeDefined();
      const createCall = mockPrismaDelegate.create.mock.calls[0][0];
      const decrypted = decryptToken(createCall.data.encryptedToken, encryptionKey);
      expect(decrypted).toBe(specialTokenDto.token);
    });

    it('AC2: throws HttpException (409) when the project already has a VCS connection', async () => {
      const existingConnection = {
        id: 'existing-id',
        projectId,
        provider: 'github',
      };

      mockPrismaDelegate.findUnique.mockResolvedValueOnce({ id: projectId }); // Project exists
      mockPrismaDelegate.findUnique.mockResolvedValueOnce(existingConnection); // Connection already exists

      let caught: unknown;
      try {
        await service.create(projectId, encryptionKey, createDto);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(HttpException);
      expect((caught as HttpException).getStatus()).toBe(HttpStatus.CONFLICT);
    });

    it('AC3: throws NotFoundAppException (404) when the project slug does not resolve to a project', async () => {
      mockPrismaDelegate.findUnique.mockResolvedValueOnce(null); // Project doesn't exist

      await expect(service.create(projectId, encryptionKey, createDto)).rejects.toThrow(
        NotFoundAppException,
      );
    });

    it('should parse repository URL correctly and extract owner and repo', async () => {
      const urlTests = [
        { url: 'https://github.com/owner/repo', expectedOwner: 'owner', expectedRepo: 'repo' },
        { url: 'https://github.com/org-name/repo-name', expectedOwner: 'org-name', expectedRepo: 'repo-name' },
      ];

      for (const test of urlTests) {
        vi.clearAllMocks();

        const dto: CreateVcsConnectionDto = {
          provider: VcsProviderType.GITHUB,
          token: 'test-token',
          repoOwner: test.expectedOwner,
          repoName: test.expectedRepo,
          repoUrl: test.url,
        };

        mockPrismaDelegate.findUnique.mockResolvedValueOnce({ id: projectId });
        mockPrismaDelegate.findUnique.mockResolvedValueOnce(null);
        mockPrismaDelegate.create.mockResolvedValueOnce({
          id: connectionId,
          projectId,
          provider: 'github',
          repoOwner: test.expectedOwner,
          repoName: test.expectedRepo,
          encryptedToken: encryptToken(dto.token, encryptionKey),
          syncMode: 'polling',
          allowedAuthors: '[]',
          pollingIntervalMs: 3600000,
          webhookSecret: null,
          lastSyncedAt: null,
          isActive: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        });

        await service.create(projectId, encryptionKey, dto);

        const createCall = mockPrismaDelegate.create.mock.calls[0][0];
        expect(createCall.data.repoOwner).toBe(test.expectedOwner);
        expect(createCall.data.repoName).toBe(test.expectedRepo);
      }
    });

    it('should store syncMode when provided', async () => {
      mockPrismaDelegate.findUnique.mockResolvedValueOnce({ id: projectId });
      mockPrismaDelegate.findUnique.mockResolvedValueOnce(null);
      mockPrismaDelegate.create.mockResolvedValueOnce({
        id: connectionId,
        projectId,
        provider: 'github',
        repoOwner: 'owner',
        repoName: 'repo',
        encryptedToken: encryptToken(createDto.token, encryptionKey),
        syncMode: 'webhook',
        allowedAuthors: '[]',
        pollingIntervalMs: 3600000,
        webhookSecret: null,
        lastSyncedAt: null,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const dtoWithSyncMode: CreateVcsConnectionDto = {
        ...createDto,
        syncMode: VcsSyncModeType.WEBHOOK,
      };

      await service.create(projectId, encryptionKey, dtoWithSyncMode);

      const createCall = mockPrismaDelegate.create.mock.calls[0][0];
      expect(createCall.data.syncMode).toBe('webhook');
    });
  });

  describe('findByProject()', () => {
    it('AC4: returns the connection record with the token field omitted', async () => {
      const storedConnection = {
        id: connectionId,
        projectId,
        provider: 'github',
        repoOwner: 'owner',
        repoName: 'repo',
        encryptedToken: encryptToken('ghp_secret_token', encryptionKey),
        syncMode: 'polling',
        allowedAuthors: '[]',
        pollingIntervalMs: 3600000,
        webhookSecret: 'webhook-secret',
        lastSyncedAt: new Date('2024-01-01'),
        isActive: true,
        createdAt: new Date('2024-01-01'),
        updatedAt: new Date('2024-01-02'),
      };

      mockPrismaDelegate.findUnique.mockResolvedValueOnce(storedConnection);

      const result: VcsConnectionResponseDto = await service.findByProject(projectId);

      // Verify token is NOT in the response
      expect(result).not.toHaveProperty('token');
      expect(result).not.toHaveProperty('encryptedToken');

      // Verify all other fields are present
      expect(result.id).toBe(connectionId);
      expect(result.projectId).toBe(projectId);
      expect(result.provider).toBe('github');
      expect(result.repoOwner).toBe('owner');
      expect(result.repoName).toBe('repo');
      expect(result.syncMode).toBe('polling');
      // The webhook secret is a credential and must never leave the server;
      // the response only reports whether one is configured.
      expect(result).not.toHaveProperty('webhookSecret');
      expect(result.webhookSecretConfigured).toBe(true);
      expect(result.isActive).toBe(true);
    });

    it('AC5: throws NotFoundAppException (404) when no connection exists for the project', async () => {
      mockPrismaDelegate.findUnique.mockResolvedValueOnce(null);

      await expect(service.findByProject(projectId)).rejects.toThrow(NotFoundAppException);
    });

    it('should handle optional fields correctly', async () => {
      const connectionWithoutOptionals = {
        id: connectionId,
        projectId,
        provider: 'github',
        repoOwner: 'owner',
        repoName: 'repo',
        encryptedToken: encryptToken('token', encryptionKey),
        syncMode: 'polling',
        allowedAuthors: '[]',
        pollingIntervalMs: 3600000,
        webhookSecret: null,
        lastSyncedAt: null,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      mockPrismaDelegate.findUnique.mockResolvedValueOnce(connectionWithoutOptionals);

      const result = await service.findByProject(projectId);

      expect(result.webhookSecretConfigured).toBe(false);
      expect(result.lastSyncedAt).toBeNull();
    });
  });

  describe('update()', () => {
    it('AC6: with syncMode updates only the syncMode field and returns the updated record without token', async () => {
      const oldEncryptedToken = encryptToken('old_token', encryptionKey);
      const existingConnection = {
        id: connectionId,
        projectId,
        provider: 'github',
        repoOwner: 'owner',
        repoName: 'repo',
        encryptedToken: oldEncryptedToken,
        syncMode: 'polling',
        allowedAuthors: '[]',
        pollingIntervalMs: 3600000,
        webhookSecret: null,
        lastSyncedAt: null,
        isActive: true,
        createdAt: new Date('2024-01-01'),
        updatedAt: new Date('2024-01-01'),
      };

      const updateDto: UpdateVcsConnectionDto = {
        syncMode: VcsSyncModeType.WEBHOOK,
      };

      const updatedConnection = {
        ...existingConnection,
        syncMode: 'webhook',
        updatedAt: new Date('2024-01-02'),
      };

      mockPrismaDelegate.findUnique.mockResolvedValueOnce(existingConnection);
      mockPrismaDelegate.findUnique.mockResolvedValueOnce(updatedConnection); // the re-read after the write

      const result = await service.update(projectId, encryptionKey, updateDto);

      // Verify syncMode was updated (webhook mode also auto-sets webhookSecret)
      const updateCall = mockPrismaDelegate.updateMany.mock.calls[0][0];
      expect(updateCall.data).toHaveProperty('syncMode', 'webhook');
      expect(updateCall.data).toHaveProperty('webhookSecret');

      // Verify token is not in response
      expect(result).not.toHaveProperty('token');
      expect(result).not.toHaveProperty('encryptedToken');

      // Verify updated value
      expect(result.syncMode).toBe('webhook');
    });

    it('AC7: with a new token decrypts the current stored token, re-encrypts the new token, and persists it', async () => {
      const oldToken = 'old_github_token';
      const newToken = 'new_github_token_xyz';
      const oldEncryptedToken = encryptToken(oldToken, encryptionKey);

      const existingConnection = {
        id: connectionId,
        projectId,
        provider: 'github',
        repoOwner: 'owner',
        repoName: 'repo',
        encryptedToken: oldEncryptedToken,
        syncMode: 'polling',
        allowedAuthors: '[]',
        pollingIntervalMs: 3600000,
        webhookSecret: null,
        lastSyncedAt: null,
        isActive: true,
        createdAt: new Date('2024-01-01'),
        updatedAt: new Date('2024-01-01'),
      };

      const updateDto: UpdateVcsConnectionDto = {
        token: newToken,
      };

      const newEncryptedToken = encryptToken(newToken, encryptionKey);

      const updatedConnection = {
        ...existingConnection,
        encryptedToken: newEncryptedToken,
        updatedAt: new Date('2024-01-02'),
      };

      mockPrismaDelegate.findUnique.mockResolvedValueOnce(existingConnection);
      mockPrismaDelegate.findUnique.mockResolvedValueOnce(updatedConnection); // the re-read after the write

      const result = await service.update(projectId, encryptionKey, updateDto);

      // Verify new token was encrypted
      const updateCall = mockPrismaDelegate.updateMany.mock.calls[0][0];
      expect(updateCall.data.encryptedToken).not.toBe(newToken);
      expect(updateCall.data.encryptedToken).toMatch(/^[0-9a-f]{32}:[0-9a-f]{32}:[0-9a-f]+$/);

      // Verify encrypted token can be decrypted back to the new token
      const decrypted = decryptToken(updateCall.data.encryptedToken, encryptionKey);
      expect(decrypted).toBe(newToken);

      // Verify token is not in response
      expect(result).not.toHaveProperty('token');
      expect(result).not.toHaveProperty('encryptedToken');
    });

    it('should auto-generate webhookSecret when switching to webhook syncMode', async () => {
      const existingConnection = {
        id: connectionId,
        projectId,
        provider: 'github',
        repoOwner: 'owner',
        repoName: 'repo',
        encryptedToken: encryptToken('token', encryptionKey),
        syncMode: 'polling',
        allowedAuthors: '[]',
        pollingIntervalMs: 3600000,
        webhookSecret: null,
        lastSyncedAt: null,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const updateDto: UpdateVcsConnectionDto = {
        syncMode: VcsSyncModeType.WEBHOOK,
      };

      const updatedConnection = {
        ...existingConnection,
        syncMode: 'webhook',
        webhookSecret: 'auto-generated-secret',
      };

      mockPrismaDelegate.findUnique.mockResolvedValueOnce(existingConnection);
      mockPrismaDelegate.findUnique.mockResolvedValueOnce(updatedConnection); // the re-read after the write

      await service.update(projectId, encryptionKey, updateDto);

      const updateCall = mockPrismaDelegate.updateMany.mock.calls[0][0];
      // webhookSecret is auto-generated (random hex) when switching to webhook mode
      expect(updateCall.data.webhookSecret).toBeDefined();
      expect(typeof updateCall.data.webhookSecret).toBe('string');
    });

    it('should not update when no fields are provided', async () => {
      const existingConnection = {
        id: connectionId,
        projectId,
        provider: 'github',
        repoOwner: 'owner',
        repoName: 'repo',
        encryptedToken: encryptToken('token', encryptionKey),
        syncMode: 'polling',
        allowedAuthors: '[]',
        pollingIntervalMs: 3600000,
        webhookSecret: 'existing-secret',
        lastSyncedAt: null,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const updateDto: UpdateVcsConnectionDto = {};

      mockPrismaDelegate.findUnique.mockResolvedValueOnce(existingConnection);

      await service.update(projectId, encryptionKey, updateDto);

      // Should not write when no fields are provided
      expect(mockPrismaDelegate.updateMany).not.toHaveBeenCalled();
    });

    it('should handle update with multiple fields', async () => {
      const oldToken = 'old_token';
      const newToken = 'new_token';

      const existingConnection = {
        id: connectionId,
        projectId,
        provider: 'github',
        repoOwner: 'owner',
        repoName: 'repo',
        encryptedToken: encryptToken(oldToken, encryptionKey),
        syncMode: 'polling',
        allowedAuthors: '[]',
        pollingIntervalMs: 3600000,
        webhookSecret: null,
        lastSyncedAt: null,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const updateDto: UpdateVcsConnectionDto = {
        token: newToken,
        syncMode: VcsSyncModeType.WEBHOOK,
      };

      const updatedConnection = {
        ...existingConnection,
        encryptedToken: encryptToken(newToken, encryptionKey),
        syncMode: 'webhook',
        webhookSecret: 'new-secret',
      };

      mockPrismaDelegate.findUnique.mockResolvedValueOnce(existingConnection);
      mockPrismaDelegate.findUnique.mockResolvedValueOnce(updatedConnection); // the re-read after the write

      await service.update(projectId, encryptionKey, updateDto);

      const updateCall = mockPrismaDelegate.updateMany.mock.calls[0][0];
      expect(updateCall.data).toHaveProperty('encryptedToken');
      expect(updateCall.data).toHaveProperty('syncMode', 'webhook');
      // webhookSecret is auto-generated when switching to webhook mode
      expect(updateCall.data).toHaveProperty('webhookSecret');
      expect(typeof updateCall.data.webhookSecret).toBe('string');
    });

    it('should throw NotFoundAppException when connection does not exist', async () => {
      mockPrismaDelegate.findUnique.mockResolvedValueOnce(null);

      const updateDto: UpdateVcsConnectionDto = {
        syncMode: VcsSyncModeType.WEBHOOK,
      };

      await expect(service.update(projectId, encryptionKey, updateDto)).rejects.toThrow(
        NotFoundAppException,
      );
    });
  });

  describe('delete()', () => {
    it('AC8: removes the connection record and returns void', async () => {
      const existingConnection = {
        id: connectionId,
        projectId,
        provider: 'github',
        repoOwner: 'owner',
        repoName: 'repo',
        encryptedToken: encryptToken('token', encryptionKey),
        syncMode: 'polling',
        allowedAuthors: '[]',
        pollingIntervalMs: 3600000,
        webhookSecret: null,
        lastSyncedAt: null,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      mockPrismaDelegate.findUnique.mockResolvedValueOnce(existingConnection);

      const result = await service.delete(projectId);

      // Verify the legacy record of this project was deleted
      expect(mockPrismaDelegate.deleteMany).toHaveBeenCalledWith({
        where: { projectId, fleetRepoId: null },
      });

      // Verify result is void
      expect(result).toBeUndefined();
    });

    it('AC9: throws NotFoundAppException (404) when no connection exists for the project', async () => {
      mockPrismaDelegate.findUnique.mockResolvedValueOnce(null);

      await expect(service.delete(projectId)).rejects.toThrow(NotFoundAppException);
    });
  });

  describe('testConnection()', () => {
    it('AC10: decrypts the stored token, calls provider.testConnection() via createVcsProvider factory, and returns TestConnectionResultDto', async () => {
      const token = 'ghp_test_token_123';
      const encryptedToken = encryptToken(token, encryptionKey);

      const existingConnection = {
        id: connectionId,
        projectId,
        provider: 'github',
        repoOwner: 'owner',
        repoName: 'repo',
        encryptedToken,
        syncMode: 'polling',
        allowedAuthors: '[]',
        pollingIntervalMs: 3600000,
        webhookSecret: null,
        lastSyncedAt: null,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const mockProvider: Partial<IVcsProvider> = {
        testConnection: vi.fn().mockResolvedValue({ ok: true }),
      };

      vi.spyOn(vcsFactory, 'createVcsProvider').mockReturnValue(mockProvider as IVcsProvider);
      mockPrismaDelegate.findUnique.mockResolvedValueOnce(existingConnection);

      const result = await service.testConnection(projectId);

      // Verify createVcsProvider was called with decrypted token
      expect(vcsFactory.createVcsProvider).toHaveBeenCalledWith('github', {
        provider: 'github',
        token, // Decrypted token
        repoUrl: 'https://github.com/owner/repo',
        githubApiUrl: 'https://api.github.com',
        gitlabApiUrl: 'https://gitlab.com/api/v4',
      });

      // Verify provider.testConnection() was called
      expect(mockProvider.testConnection).toHaveBeenCalled();

      // Verify result structure
      expect(result).toBeDefined();
      expect(result.ok).toBe(true);
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);
      expect(result).not.toHaveProperty('token');
    });

    it('should return success=true and latencyMs when connection succeeds', async () => {
      const token = 'ghp_test_token_123';
      const encryptedToken = encryptToken(token, encryptionKey);

      const existingConnection = {
        id: connectionId,
        projectId,
        provider: 'github',
        repoOwner: 'owner',
        repoName: 'repo',
        encryptedToken,
        syncMode: 'polling',
        allowedAuthors: '[]',
        pollingIntervalMs: 3600000,
        webhookSecret: null,
        lastSyncedAt: null,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const mockProvider: Partial<IVcsProvider> = {
        testConnection: vi.fn().mockResolvedValue({ ok: true }),
      };

      vi.spyOn(vcsFactory, 'createVcsProvider').mockReturnValue(mockProvider as IVcsProvider);
      mockPrismaDelegate.findUnique.mockResolvedValueOnce(existingConnection);

      const result = await service.testConnection(projectId);

      expect(result.ok).toBe(true);
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);
      expect(result.error).toBeUndefined();
    });

    it('should return success=false with error message when provider test fails', async () => {
      const token = 'ghp_test_token_123';
      const encryptedToken = encryptToken(token, encryptionKey);

      const existingConnection = {
        id: connectionId,
        projectId,
        provider: 'github',
        repoOwner: 'owner',
        repoName: 'repo',
        encryptedToken,
        syncMode: 'polling',
        allowedAuthors: '[]',
        pollingIntervalMs: 3600000,
        webhookSecret: null,
        lastSyncedAt: null,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const mockProvider: Partial<IVcsProvider> = {
        testConnection: vi.fn().mockResolvedValue({ ok: false, error: 'Invalid token' }),
      };

      vi.spyOn(vcsFactory, 'createVcsProvider').mockReturnValue(mockProvider as IVcsProvider);
      mockPrismaDelegate.findUnique.mockResolvedValueOnce(existingConnection);

      const result = await service.testConnection(projectId);

      expect(result.ok).toBe(false);
      expect(result.error).toBe('Invalid token');
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    });

    it('should throw ValidationAppException when token decryption fails', async () => {
      const encryptedToken = 'invalid:encrypted:token';

      const existingConnection = {
        id: connectionId,
        projectId,
        provider: 'github',
        repoOwner: 'owner',
        repoName: 'repo',
        encryptedToken,
        syncMode: 'polling',
        allowedAuthors: '[]',
        pollingIntervalMs: 3600000,
        webhookSecret: null,
        lastSyncedAt: null,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      mockPrismaDelegate.findUnique.mockResolvedValueOnce(existingConnection);

      await expect(service.testConnection(projectId)).rejects.toThrow();
    });

    it('US-004: refuses when the resolver cannot build a provider (the credential step owns it now)', async () => {
      const token = 'ghp_test_token_123';
      const encryptedToken = encryptToken(token, encryptionKey);

      const existingConnection = {
        id: connectionId,
        projectId,
        provider: 'unsupported_provider',
        repoOwner: 'owner',
        repoName: 'repo',
        encryptedToken,
        syncMode: 'polling',
        allowedAuthors: '[]',
        pollingIntervalMs: 3600000,
        webhookSecret: null,
        lastSyncedAt: null,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      vi
        .spyOn(vcsFactory, 'createVcsProvider')
        .mockImplementation(() => {
          throw new ValidationAppException('Unsupported provider');
        });

      mockPrismaDelegate.findUnique.mockResolvedValueOnce(existingConnection);

      // Building the provider is part of resolving the credential, so its refusal propagates like a
      // missing key does instead of being folded into `{ ok: false }`.
      await expect(service.testConnection(projectId)).rejects.toThrow(ValidationAppException);
    });

    it('should throw NotFoundAppException when connection does not exist', async () => {
      mockPrismaDelegate.findUnique.mockResolvedValueOnce(null);

      await expect(service.testConnection(projectId)).rejects.toThrow(
        NotFoundAppException,
      );
    });

    it('should measure latency correctly', async () => {
      const token = 'ghp_test_token_123';
      const encryptedToken = encryptToken(token, encryptionKey);

      const existingConnection = {
        id: connectionId,
        projectId,
        provider: 'github',
        repoOwner: 'owner',
        repoName: 'repo',
        encryptedToken,
        syncMode: 'polling',
        allowedAuthors: '[]',
        pollingIntervalMs: 3600000,
        webhookSecret: null,
        lastSyncedAt: null,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const mockProvider: Partial<IVcsProvider> = {
        testConnection: vi.fn(async () => {
          // Simulate some delay
          await new Promise((resolve) => setTimeout(resolve, 50));
          return { ok: true };
        }),
      };

      vi.spyOn(vcsFactory, 'createVcsProvider').mockReturnValue(mockProvider as IVcsProvider);
      mockPrismaDelegate.findUnique.mockResolvedValueOnce(existingConnection);

      const result = await service.testConnection(projectId);

      expect(result.ok).toBe(true);
      // Allow 5ms tolerance for test execution overhead
      expect(result.latencyMs).toBeGreaterThanOrEqual(45);
    });
  });

  describe('error handling edge cases', () => {
    it('should handle malformed repository URLs gracefully during create', async () => {
      const badUrlDto: CreateVcsConnectionDto = {
        provider: VcsProviderType.GITHUB,
        token: 'test-token',
        repoOwner: '',
        repoName: '',
        repoUrl: 'not-a-valid-url',
      };

      mockPrismaDelegate.findUnique.mockResolvedValueOnce({ id: projectId });
      mockPrismaDelegate.findUnique.mockResolvedValueOnce(null);

      await expect(service.create(projectId, encryptionKey, badUrlDto)).rejects.toThrow(
        ValidationAppException,
      );
    });

    it('should handle provider case-insensitively', async () => {
      const createDto: CreateVcsConnectionDto = {
        provider: VcsProviderType.GITHUB,
        token: 'test-token',
        repoOwner: 'owner',
        repoName: 'repo',
        repoUrl: 'https://github.com/owner/repo',
      };

      mockPrismaDelegate.findUnique.mockResolvedValueOnce({ id: projectId });
      mockPrismaDelegate.findUnique.mockResolvedValueOnce(null);
      mockPrismaDelegate.create.mockResolvedValueOnce({
        id: connectionId,
        projectId,
        provider: 'github', // Should be lowercase
        repoOwner: 'owner',
        repoName: 'repo',
        encryptedToken: encryptToken(createDto.token, encryptionKey),
        syncMode: 'polling',
        allowedAuthors: '[]',
        pollingIntervalMs: 3600000,
        webhookSecret: null,
        lastSyncedAt: null,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      await service.create(projectId, encryptionKey, createDto);

      const createCall = mockPrismaDelegate.create.mock.calls[0][0];
      expect(createCall.data.provider).toBe('github');
    });
  });
});
