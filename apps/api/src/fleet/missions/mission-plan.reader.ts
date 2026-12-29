import { Injectable } from '@nestjs/common';
import { AppException } from '@nathapp/nestjs-common';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { GitHubAppClient } from '../git-broker/github-app-client';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import type { FleetRepoRecord } from '../repos/domain/fleet-repo.domain';
import { selectPlanFiles } from './plan-files';

export type PlanRepo = Pick<FleetRepoRecord, 'owner' | 'name' | 'githubInstallationId' | 'defaultBranch'>;

/** Missions: the plan must be a file on the default branch. Call with no transaction open. */
@Injectable()
export class MissionPlanReader {
  constructor(private readonly github: GitHubAppClient) {}

  async list(repo: PlanRepo): Promise<{ files: string[]; truncated: boolean }> {
    if (repo.githubInstallationId === null) throw new ConflictAppException({}, 'fleet.missions.repoNotConnected');
    try {
      const { token } = await this.github.mintReadOnlyToken(repo.githubInstallationId, repo.name);
      const tree = await this.github.getTree(token, repo.owner, repo.name, repo.defaultBranch, true);
      const selected = selectPlanFiles(tree.entries);
      return { ...selected, truncated: selected.truncated || tree.truncated };
    } catch (error) {
      if (!(error instanceof RepoCheckException)) throw error;
      if (error.reason === 'app_not_installed' || error.reason === 'app_permissions_insufficient') {
        throw new ConflictAppException({}, 'fleet.missions.repoNotConnected');
      }
      throw new AppException(503, {}, 'fleet.missions.planUnreadable', 503);
    }
  }

  async assertOnDefaultBranch(repo: PlanRepo, planPath: string): Promise<void> {
    if (repo.githubInstallationId === null) throw new ConflictAppException({}, 'fleet.missions.repoNotConnected');
    let file: unknown;
    try {
      const { token } = await this.github.mintReadOnlyToken(repo.githubInstallationId, repo.name);
      file = await this.github.getFile(token, repo.owner, repo.name, planPath, repo.defaultBranch);
    } catch (error) {
      if (!(error instanceof RepoCheckException)) throw error;
      if (error.reason === 'app_not_installed' || error.reason === 'app_permissions_insufficient') {
        throw new ConflictAppException({}, 'fleet.missions.repoNotConnected');
      }
      // A forge that cannot answer says nothing about the file.
      throw new AppException(503, {}, 'fleet.missions.planUnreadable', 503);
    }
    if (!file) throw new AppException(422, { path: planPath }, 'fleet.missions.planNotFound', 422);
  }
}
