import { ValidationAppException } from '@nathapp/nestjs-common';
import type { Mock } from 'vitest';
import type { IVcsConfig } from '../config/vcs.config';
import type { GitHubAppClient } from '../fleet/git-broker/github-app-client';
import { GitLabRepoCredentials } from '../fleet/git-broker/gitlab-repo-credentials';
import { RepoCheckException } from '../fleet/git-broker/repo-check.exception';
import type { VcsBoundRepoDomain, VcsConnectionDomain } from './domain/vcs.domain';

vi.mock('../common/utils/encryption.util', () => ({
  encryptToken: vi.fn(),
  decryptToken: vi.fn(() => 'pat-plaintext'),
}));

vi.mock('./provider-for-connection', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./provider-for-connection')>()),
  providerForConnection: vi.fn(() => ({ kind: 'provider' })),
}));

import { decryptToken } from '../common/utils/encryption.util';
import { providerForConnection } from './provider-for-connection';
import { VcsCredentialResolver } from './vcs-credential.resolver';

const KEY = 'ab'.repeat(32);
const PROVIDER = { kind: 'provider' } as never;
const EXPIRES_AT = new Date('2027-01-11T10:00:00Z');

const vcsConfig = (overrides: Partial<IVcsConfig> = {}): IVcsConfig => ({
  encryptionKey: KEY,
  defaultPollingIntervalMs: 600000,
  githubApiUrl: 'https://api.github.com',
  gitlabApiUrl: 'https://gitlab.com/api/v4',
  ...overrides,
});

const boundRepo = (overrides: Partial<VcsBoundRepoDomain> = {}): VcsBoundRepoDomain => ({
  id: 'repo-1',
  provider: 'github',
  owner: 'Acme',
  name: 'app',
  host: 'https://github.com',
  githubInstallationId: BigInt(42),
  ...overrides,
});

const connection = (overrides: Partial<VcsConnectionDomain> = {}): VcsConnectionDomain => ({
  id: 'conn-1',
  projectId: 'proj-1',
  provider: 'github',
  repoOwner: 'acme',
  repoName: 'app',
  encryptedToken: null,
  fleetRepoId: null,
  fleetRepo: null,
  syncMode: 'polling',
  allowedAuthors: '[]',
  pollingIntervalMs: 600000,
  webhookSecret: null,
  isActive: true,
  lastSyncedAt: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
  ...overrides,
});

describe('VcsCredentialResolver', () => {
  let github: { mintIssueReadToken: Mock; mintInstallationToken: Mock };
  let gitlab: { resolve: Mock };
  let config: IVcsConfig;
  let resolver: VcsCredentialResolver;

  beforeEach(() => {
    vi.mocked(providerForConnection).mockClear();
    vi.mocked(decryptToken).mockClear();
    github = {
      mintIssueReadToken: vi.fn(async () => ({ token: 'ghs_issue_read', expiresAt: EXPIRES_AT })),
      mintInstallationToken: vi.fn(async () => ({ token: 'ghs_write', expiresAt: EXPIRES_AT })),
    };
    gitlab = {
      resolve: vi.fn(async () => ({ token: 'glpat_read', target: { apiBase: 'https://gitlab.example.com/api/v4', projectId: 12 } })),
    };
    config = vcsConfig();
    resolver = new VcsCredentialResolver(
      github as unknown as GitHubAppClient,
      gitlab as unknown as GitLabRepoCredentials,
      config,
    );
  });

  describe('repo-bound github record', () => {
    it('AC-4: a read purpose mints the issue-read token with the repository installation and name', async () => {
      await resolver.providerFor(connection({ fleetRepo: boundRepo({ githubInstallationId: BigInt(42), name: 'app' }) }), 'read');

      expect(github.mintIssueReadToken).toHaveBeenCalledExactlyOnceWith(BigInt(42), 'app');
      expect(github.mintInstallationToken).not.toHaveBeenCalled();
    });

    it('AC-5: a write purpose mints the installation (write) token with the repository installation and name', async () => {
      await resolver.providerFor(connection({ fleetRepo: boundRepo({ githubInstallationId: BigInt(42), name: 'app' }) }), 'write');

      expect(github.mintInstallationToken).toHaveBeenCalledExactlyOnceWith(BigInt(42), 'app');
      expect(github.mintIssueReadToken).not.toHaveBeenCalled();
    });

    it('AC-6: builds the provider from the repository owner/name, the minted token and the VCS config', async () => {
      const repo = boundRepo({ owner: 'Acme', name: 'app' });
      const target = connection({ fleetRepo: repo });

      await expect(resolver.providerFor(target, 'read')).resolves.toEqual(PROVIDER);

      expect(providerForConnection).toHaveBeenCalledExactlyOnceWith(
        { provider: 'github', repoOwner: 'Acme', repoName: 'app' },
        'ghs_issue_read',
        config,
      );
    });

    it('AC-7: a record whose installation is unknown rejects as app_not_installed and mints nothing', async () => {
      const rejected = await resolver
        .providerFor(connection({ fleetRepo: boundRepo({ githubInstallationId: null }) }), 'read')
        .then(() => undefined, (error: unknown) => error);

      expect(rejected).toBeInstanceOf(RepoCheckException);
      expect(rejected).toMatchObject({ reason: 'app_not_installed' });
      expect(github.mintIssueReadToken).not.toHaveBeenCalled();
      expect(providerForConnection).not.toHaveBeenCalled();
    });
  });

  describe('repo-bound gitlab record', () => {
    const gitlabRepo = boundRepo({ id: 'repo-9', provider: 'gitlab', owner: 'Group', name: 'App', host: 'https://gitlab.example.com', githubInstallationId: null });

    it('AC-8: a read purpose resolves the repository read credential by its own id and host', async () => {
      await resolver.providerFor(connection({ provider: 'gitlab', fleetRepo: gitlabRepo }), 'read');

      expect(gitlab.resolve).toHaveBeenCalledExactlyOnceWith({ id: 'repo-9', host: 'https://gitlab.example.com' }, 'read');
    });

    it('AC-9: builds the provider from the repository owner/name, the resolved token and its api base', async () => {
      const provider = await resolver.providerFor(connection({ provider: 'gitlab', fleetRepo: gitlabRepo }), 'read');

      expect(provider).toEqual(PROVIDER);
      expect(providerForConnection).toHaveBeenCalledExactlyOnceWith(
        { provider: 'gitlab', repoOwner: 'Group', repoName: 'App' },
        'glpat_read',
        { gitlabApiUrl: 'https://gitlab.example.com/api/v4' },
      );
    });

    it('AC-15: an unset encryption key rejects as vcs_encryption_key_missing through the gitlab credential store', async () => {
      const realStore = new GitLabRepoCredentials(
        { findByRepoId: vi.fn() } as never,
        { encryptionKey: undefined },
      );
      const keylessResolver = new VcsCredentialResolver(
        github as unknown as GitHubAppClient,
        realStore,
        vcsConfig({ encryptionKey: undefined }),
      );

      await expect(keylessResolver.providerFor(connection({ provider: 'gitlab', fleetRepo: gitlabRepo }), 'read'))
        .rejects.toMatchObject({ reason: 'vcs_encryption_key_missing' });
      expect(providerForConnection).not.toHaveBeenCalled();
    });
  });

  describe('legacy record', () => {
    it('AC-10: builds the provider from the record, the decrypted PAT and the VCS config', async () => {
      const legacy = connection({ encryptedToken: 'sealed-pat' });

      const provider = await resolver.providerFor(legacy, 'read');

      expect(provider).toEqual(PROVIDER);
      expect(decryptToken).toHaveBeenCalledExactlyOnceWith('sealed-pat', KEY);
      expect(providerForConnection).toHaveBeenCalledExactlyOnceWith(legacy, 'pat-plaintext', config);
      expect(github.mintIssueReadToken).not.toHaveBeenCalled();
      expect(gitlab.resolve).not.toHaveBeenCalled();
    });

    it('AC-11: a record whose fleetRepo is undefined takes the legacy path', async () => {
      const handBuilt = { ...connection({ encryptedToken: 'sealed-pat' }), fleetRepo: undefined } as unknown as VcsConnectionDomain;

      await resolver.providerFor(handBuilt, 'write');

      expect(decryptToken).toHaveBeenCalledExactlyOnceWith('sealed-pat', KEY);
      expect(providerForConnection).toHaveBeenCalledExactlyOnceWith(handBuilt, 'pat-plaintext', config);
    });

    it('AC-12: rejects as a validation error without an encryption key or without a stored token', async () => {
      const keylessConfig = vcsConfig({ encryptionKey: undefined });
      const keyless = new VcsCredentialResolver(
        github as unknown as GitHubAppClient,
        gitlab as unknown as GitLabRepoCredentials,
        keylessConfig,
      );

      const withoutKey = await keyless.providerFor(connection({ encryptedToken: 'sealed-pat' }), 'read')
        .then(() => undefined, (error: unknown) => error);
      const withoutToken = await resolver.providerFor(connection({ encryptedToken: null }), 'read')
        .then(() => undefined, (error: unknown) => error);

      expect(withoutKey).toBeInstanceOf(ValidationAppException);
      expect(withoutKey).toMatchObject({ prefix: 'vcs' });
      expect(withoutToken).toBeInstanceOf(ValidationAppException);
      expect(withoutToken).toMatchObject({ prefix: 'vcs' });
      expect(providerForConnection).not.toHaveBeenCalled();
    });
  });

  describe('urlsFor', () => {
    it('names a repo-bound gitlab record its own host api base, without a trailing slash', () => {
      const repo = boundRepo({ provider: 'gitlab', host: 'https://gitlab.example.com/' });

      expect(resolver.urlsFor(connection({ provider: 'gitlab', fleetRepo: repo }))).toEqual({
        gitlabApiUrl: 'https://gitlab.example.com/api/v4',
      });
    });

    it('answers the configured urls for a legacy record and for a repo-bound github record', () => {
      expect(resolver.urlsFor(connection({ encryptedToken: 'sealed-pat' }))).toBe(config);
      expect(resolver.urlsFor(connection({ fleetRepo: boundRepo() }))).toBe(config);
    });
  });
});
