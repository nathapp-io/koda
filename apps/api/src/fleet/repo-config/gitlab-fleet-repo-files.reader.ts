import { Injectable } from '@nestjs/common';
import { GitLabAccessChecker } from '../git-broker/gitlab-access-checker';
import { GitLabRepoCredentials } from '../git-broker/gitlab-repo-credentials';
import type { FleetRepoRef } from '../jobs/domain/fleet-job.domain';
import { decodeNaxFile, fileNotFound, forgeCall, FleetRepoFilesReader, NaxFileContent, NaxFileList, toNaxEntries } from './fleet-repo-files.reader';
import { selectSpecFiles } from './spec-files';
import type { SpecFileList } from './spec-files';

/** GitLab: the repo's own read credential, as the git broker uses it (US-002). */
@Injectable()
export class GitlabFleetRepoFilesReader implements FleetRepoFilesReader {
  constructor(
    private readonly gitlab: GitLabAccessChecker,
    private readonly credentials: GitLabRepoCredentials,
  ) {}

  async list(repo: FleetRepoRef): Promise<NaxFileList> {
    return forgeCall(async () => this.credentials.call(repo, 'read', async (access) => {
      const baseSha = await this.gitlab.getBranchHead(access, repo.defaultBranch);
      const entries = await this.gitlab.listTree(access, '.nax', baseSha);
      return { baseSha, defaultBranch: repo.defaultBranch, files: toNaxEntries(entries) };
    }));
  }

  async listSpecs(repo: FleetRepoRef, ref: string): Promise<SpecFileList> {
    return forgeCall(async () => this.credentials.call(repo, 'read', async (access) => {
      const head = await this.gitlab.getBranchHead(access, ref);
      const [specs, features] = await Promise.all([
        this.gitlab.listTreeBounded(access, '.nax/specs', head, 10),
        this.gitlab.listTreeBounded(access, '.nax/features', head, 30),
      ]);
      const selected = selectSpecFiles([...specs.entries, ...features.entries]);
      return { ref, files: selected.files, truncated: specs.truncated || features.truncated || selected.truncated };
    }));
  }

  async read(repo: FleetRepoRef, path: string, ref: string): Promise<NaxFileContent> {
    const file = await forgeCall(async () => this.credentials.call(repo, 'read', (access) => this.gitlab.getFile(access, path, ref)));
    if (!file) throw fileNotFound();
    return decodeNaxFile(path, file);
  }
}
