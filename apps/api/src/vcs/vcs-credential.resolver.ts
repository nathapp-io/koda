import { Inject, Injectable } from '@nestjs/common';
import { ValidationAppException } from '@nathapp/nestjs-common';
import { decryptToken } from '../common/utils/encryption.util';
import { IVcsConfig, VCS_CFG } from '../config/vcs.config';
import { GitHubAppClient } from '../fleet/git-broker/github-app-client';
import { gitlabApiBase } from '../fleet/git-broker/gitlab-host';
import { GitLabRepoCredentials } from '../fleet/git-broker/gitlab-repo-credentials';
import { RepoCheckException } from '../fleet/git-broker/repo-check.exception';
import type { VcsConnectionDomain } from './domain/vcs.domain';
import { providerForConnection } from './provider-for-connection';
import type { VcsApiUrls } from './provider-for-connection';
import type { IVcsProvider } from './vcs-provider';

/**
 * What a provider is used for. `write` is the classic auto-PR and its retry; every other caller reads,
 * and a repo-bound github record gets a grant that cannot push for a read.
 */
export type VcsCredentialPurpose = 'read' | 'write';

/**
 * US-003 (repo issue import): the one place a VCS provider — and therefore a forge credential — comes from.
 *
 * A record bound to a repository takes that repository's credential: the koda GitHub App mints a token for
 * the installation, or the project's GitLab connection store resolves the repo's own token. A legacy record
 * keeps its encrypted PAT. Callers never decrypt, mint or choose a host themselves.
 *
 * The encryption key is required exactly where a ciphertext has to be opened: a legacy record's PAT, and a
 * repo-bound gitlab record (its stored token). A repo-bound github record needs none — the App mints instead.
 */
@Injectable()
export class VcsCredentialResolver {
  constructor(
    private readonly github: GitHubAppClient,
    private readonly gitlab: GitLabRepoCredentials,
    @Inject(VCS_CFG) private readonly vcsConfig: IVcsConfig,
  ) {}

  /** The provider a connection's forge calls are made with, for the purpose the caller has. */
  async providerFor(
    connection: VcsConnectionDomain,
    purpose: VcsCredentialPurpose,
  ): Promise<IVcsProvider> {
    const repo = connection.fleetRepo;
    // null or undefined: a legacy record (a hand-built literal may omit the field entirely).
    if (repo == null) return this.legacy(connection);
    if (repo.provider === 'github') {
      if (repo.githubInstallationId === null) throw new RepoCheckException('app_not_installed');
      const { token } = purpose === 'read'
        ? await this.github.mintIssueReadToken(repo.githubInstallationId, repo.name)
        : await this.github.mintInstallationToken(repo.githubInstallationId, repo.name);
      return providerForConnection(
        { provider: 'github', repoOwner: repo.owner, repoName: repo.name },
        token,
        this.vcsConfig,
      );
    }
    const access = await this.gitlab.resolve({ id: repo.id, host: repo.host }, purpose);
    return providerForConnection(
      { provider: 'gitlab', repoOwner: repo.owner, repoName: repo.name },
      access.token,
      { gitlabApiUrl: access.target.apiBase },
    );
  }

  /**
   * The API urls a connection's web links are built with. A repo-bound gitlab record names its own
   * instance, so a self-hosted repository's branch and repository links do not point at gitlab.com.
   */
  urlsFor(connection: VcsConnectionDomain): VcsApiUrls {
    const repo = connection.fleetRepo;
    if (repo == null || repo.provider !== 'gitlab') return this.vcsConfig;
    return { gitlabApiUrl: gitlabApiBase(repo.host) };
  }

  /** The legacy record's own PAT, which needs the deployment's encryption key to open. */
  private legacy(connection: VcsConnectionDomain): IVcsProvider {
    const key = this.vcsConfig.encryptionKey;
    if (!key || connection.encryptedToken === null) throw new ValidationAppException({}, 'vcs');
    return providerForConnection(connection, decryptToken(connection.encryptedToken, key), this.vcsConfig);
  }
}
