import { Injectable } from '@nestjs/common';
import { AppException } from '@nathapp/nestjs-common';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import type { VcsPrStatus } from '../../vcs/types';
import type { ForgeFile } from '../git-broker/forge-tree';
import { GitHubAppClient } from '../git-broker/github-app-client';
import { GitLabAccessChecker } from '../git-broker/gitlab-access-checker';
import { GitLabRepoCredentials } from '../git-broker/gitlab-repo-credentials';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import type { FleetJobRecord } from '../jobs/domain/fleet-job.domain';
import { FleetReposService } from '../repos/fleet-repos.service';
import { FleetReviewClaimService } from '../reviews/fleet-review-claim.service';
import type { FleetFlowRecord } from './domain/fleet-flow.domain';

/** The few forge reads a retry needs, bound to one repository. */
interface RetryForge {
  branchHead(branch: string): Promise<string>;
  file(path: string, ref: string): Promise<ForgeFile | null>;
  pullRequest(number: number): Promise<VcsPrStatus | null>;
}

const NOT_CONNECTED: ReadonlySet<string> = new Set([
  'app_not_installed', 'app_permissions_insufficient', 'gitlab_credentials_missing', 'gitlab_token_invalid', 'repo_not_found',
]);

/**
 * flow-retry-step: whether the work a failed step builds on is still what it was. It reads the forge, so it runs
 * outside any transaction.
 */
@Injectable()
export class FlowRetryFactsService {
  constructor(
    private readonly repos: FleetReposService,
    private readonly github: GitHubAppClient,
    private readonly gitlabCredentials: GitLabRepoCredentials,
    private readonly gitlab: GitLabAccessChecker,
    private readonly reviews: FleetReviewClaimService,
  ) {}

  async assertUnchanged(flow: FleetFlowRecord, job: Pick<FleetJobRecord, 'flowStep' | 'ref'>): Promise<void> {
    try {
      switch (job.flowStep) {
        case 'SPEC_REVIEW':
        case 'PLAN':
          // A thread's publish may not be pushed yet: the retry compares its record, under the thread's lock.
          if (flow.threadId !== null) return;
          return await this.assertSameSpec(flow, job.flowStep === 'PLAN' ? job.ref : flow.branch);
        case 'RUN':
          return flow.features[0].handoff === true ? await this.assertSameHead(flow, job.ref) : await this.assertSameSpec(flow, job.ref);
        case 'REVIEW':
        case 'RULE':
        case 'FIX':
          return await this.assertPullRequest(flow, job.flowStep === 'FIX');
        default:
          // PRD_REVIEW is pinned to the commit the plan pushed.
          return;
      }
    } catch (error) {
      if (!(error instanceof RepoCheckException)) throw error;
      if (NOT_CONNECTED.has(error.reason)) throw new ConflictAppException({}, 'fleet.flows.repoNotConnected');
      throw new AppException(503, {}, 'fleet.flows.retryForgeUnavailable', 503);
    }
  }

  /** The file, not the branch head: a failed RUN may have pushed its own work in progress to the branch. */
  private async assertSameSpec(flow: FleetFlowRecord, branch: string): Promise<void> {
    const forge = await this.forge(flow.repoId);
    const { specPath } = flow.features[0];
    const head = await forge.branchHead(branch);
    if (head === flow.specSha) return;
    const [approved, current] = await Promise.all([forge.file(specPath, flow.specSha), forge.file(specPath, head)]);
    const same = approved === null || current === null ? approved === current : approved.content.equals(current.content);
    if (!same) throw new ConflictAppException({}, 'fleet.flows.retrySpecChanged');
  }

  /**
   * A handed-over RUN is pinned to the commit it was approved with, not to the branch. Were the failed attempt's own
   * work in progress on the branch, the retry would build without it and could not push over it.
   */
  private async assertSameHead(flow: FleetFlowRecord, sha: string): Promise<void> {
    if (await (await this.forge(flow.repoId)).branchHead(flow.branch) !== sha) {
      throw new ConflictAppException({}, 'fleet.flows.retryBranchMoved');
    }
  }

  private async assertPullRequest(flow: FleetFlowRecord, needsReview: boolean): Promise<void> {
    const number = flow.features[0].prNumber ?? null;
    const pr = number === null ? null : await (await this.forge(flow.repoId)).pullRequest(number);
    if (number === null || pr === null || pr.state !== 'open' || pr.merged) {
      throw new ConflictAppException({}, 'fleet.flows.retryPrClosed');
    }
    if (needsReview && !(pr.headSha && await this.reviews.isReviewed(flow.repoId, number, pr.headSha))) {
      throw new ConflictAppException({}, 'fleet.flows.retryHeadUnreviewed');
    }
  }

  private async forge(repoId: string): Promise<RetryForge> {
    const repo = await this.repos.findReviewRepo(repoId);
    if (!repo) throw new ConflictAppException({}, 'fleet.flows.repoNotConnected');
    if (repo.provider === 'gitlab') {
      return {
        branchHead: (branch) => this.gitlabCredentials.call(repo, 'read', (access) => this.gitlab.getBranchHead(access, branch)),
        file: (path, ref) => this.gitlabCredentials.call(repo, 'read', (access) => this.gitlab.getFile(access, path, ref)),
        pullRequest: (number) => this.gitlabCredentials.call(repo, 'read', (access) => this.gitlab.getMergeRequest(access, number)),
      };
    }
    if (repo.githubInstallationId === null) throw new ConflictAppException({}, 'fleet.flows.repoNotConnected');
    const { owner, name } = repo;
    const { token } = await this.github.mintReadOnlyToken(repo.githubInstallationId, name);
    return {
      branchHead: (branch) => this.github.getBranchHead(token, owner, name, branch),
      file: (path, ref) => this.github.getFile(token, owner, name, path, ref),
      pullRequest: (number) => this.github.getPullRequest(token, owner, name, number),
    };
  }
}
