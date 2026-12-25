import { Injectable, Logger } from '@nestjs/common';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { fixNeedsProtectedBranch, githubBranchAllowsFix, gitlabBranchAllowsFix } from '../git-broker/fix-branch-rule';
import { GitHubAppClient } from '../git-broker/github-app-client';
import { GitLabAccessChecker } from '../git-broker/gitlab-access-checker';
import { GitLabRepoCredentials } from '../git-broker/gitlab-repo-credentials';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import { FleetReposService, type FlowRepo } from '../repos/fleet-repos.service';

/**
 * flow-setup-check: whether a flow on a repository could get through its FIX step, asked before the flow starts.
 *
 * It must never stop a flow that would have worked, so only a clear "not protected" refuses: a forge that cannot
 * answer counts as ready, and FIX applies the same rule again. It reads the forge, so it runs outside any transaction.
 */
@Injectable()
export class FlowRepoReadiness {
  private readonly logger = new Logger(FlowRepoReadiness.name);

  constructor(
    private readonly repos: FleetReposService,
    private readonly github: GitHubAppClient,
    private readonly gitlabCredentials: GitLabRepoCredentials,
    private readonly gitlab: GitLabAccessChecker,
  ) {}

  /** Refuses with 409 `fleet.flows.branchUnprotected`, naming every repository whose FIX would be refused. */
  async assertReady(projectId: string, repoIds: readonly string[]): Promise<void> {
    const unready = await this.findUnready(projectId, repoIds);
    if (unready.length > 0) throw new ConflictAppException({ repos: unready.join(', ') }, 'fleet.flows.branchUnprotected');
  }

  /** The repositories whose FIX would be refused, as `owner/name (branch)`, in the order asked. */
  async findUnready(projectId: string, repoIds: readonly string[]): Promise<string[]> {
    const names = await Promise.all(repoIds.map((repoId) => this.unreadyName(projectId, repoId)));
    return names.filter((name): name is string => name !== null);
  }

  private async unreadyName(projectId: string, repoId: string): Promise<string | null> {
    try {
      const repo = await this.repos.findFlowRepo(repoId);
      // The caller may have named any id: another project's repository is never asked about, and the start refuses it.
      if (repo === null || repo.projectId !== projectId) return null;
      return (await this.allowsFix(repo)) ? null : `${repo.owner}/${repo.name} (${repo.defaultBranch})`;
    } catch (error) {
      // Never the message: a provider body could echo a credential.
      const reason = error instanceof RepoCheckException ? error.reason : error instanceof Error ? error.name : 'unknown';
      this.logger.warn(`Default branch protection of repo ${repoId} could not be checked before a flow start (${reason})`);
      return null;
    }
  }

  private async allowsFix(repo: FlowRepo): Promise<boolean> {
    if (!fixNeedsProtectedBranch(repo)) return true;
    if (repo.provider === 'gitlab') {
      return this.gitlabCredentials.call(repo, 'write', async (access) =>
        gitlabBranchAllowsFix(await this.gitlab.getBranchPushState(access, repo.defaultBranch)));
    }
    const { githubInstallationId } = repo;
    // Not connected is another problem, with its own refusal.
    if (githubInstallationId === null) return true;
    return githubBranchAllowsFix(this.github, { ...repo, githubInstallationId });
  }
}
