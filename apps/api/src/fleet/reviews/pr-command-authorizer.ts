import { Injectable } from '@nestjs/common';
import type { FleetRepoRecord } from '../repos/domain/fleet-repo.domain';
import { GitHubAppClient, type OpenPullRequest } from '../git-broker/github-app-client';
import { GITLAB_DEVELOPER_ACCESS, GitLabAccessChecker } from '../git-broker/gitlab-access-checker';
import { GitLabRepoCredentials } from '../git-broker/gitlab-repo-credentials';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import { WRITER_ROLES } from './review-event.minter';

export type OpenPrResult =
  | { kind: 'open'; pr: OpenPullRequest }
  | { kind: 'not_open' }
  | { kind: 'fork' };

/** Forge-backed commenter authorization and single-PR lookup for comment commands. */
@Injectable()
export class PrCommandAuthorizer {
  constructor(
    private readonly github: GitHubAppClient,
    private readonly gitlab: GitLabAccessChecker,
    private readonly gitlabCredentials: GitLabRepoCredentials,
  ) {}

  async isWriter(repo: FleetRepoRecord, login: string): Promise<boolean> {
    if (repo.provider === 'gitlab') {
      return this.gitlabCredentials.call(repo, 'read', async (access) =>
        (await this.gitlab.getMemberAccessLevel(access, login)) >= GITLAB_DEVELOPER_ACCESS,
      );
    }
    if (repo.provider !== 'github') return false;
    if (repo.githubInstallationId === null) throw new RepoCheckException('app_not_installed');
    const { token } = await this.github.mintInstallationToken(repo.githubInstallationId, repo.name);
    const role = await this.github.getRepoRole(token, repo.owner, repo.name, login);
    return WRITER_ROLES.has(role);
  }

  async openPr(repo: FleetRepoRecord, prNumber: number): Promise<OpenPrResult> {
    let prs: OpenPullRequest[];
    if (repo.provider === 'gitlab') {
      const fullName = `${repo.owner}/${repo.name}`;
      prs = await this.gitlabCredentials.call(repo, 'read', (access) =>
        this.gitlab.listOpenMergeRequests(access, fullName),
      );
    } else if (repo.provider === 'github') {
      if (repo.githubInstallationId === null) throw new RepoCheckException('app_not_installed');
      const { token } = await this.github.mintInstallationToken(repo.githubInstallationId, repo.name);
      prs = await this.github.listOpenPullRequests(token, repo.owner, repo.name);
    } else {
      return { kind: 'not_open' };
    }

    const pr = prs.find((candidate) => candidate.number === prNumber);
    if (pr === undefined) return { kind: 'not_open' };
    const expected = `${repo.owner}/${repo.name}`.toLowerCase();
    if (pr.headRepoFullName?.toLowerCase() !== expected) return { kind: 'fork' };
    return { kind: 'open', pr };
  }
}
