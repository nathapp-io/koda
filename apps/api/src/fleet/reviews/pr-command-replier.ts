import { Injectable } from '@nestjs/common';
import { GitHubAppClient } from '../git-broker/github-app-client';
import { GitLabAccessChecker } from '../git-broker/gitlab-access-checker';
import { GitLabRepoCredentials } from '../git-broker/gitlab-repo-credentials';
import type { FleetRepoRecord } from '../repos/domain/fleet-repo.domain';

/**
 * US-006: where a comment command's reply goes — the same PR or merge request the comment was written on.
 *
 * The transport carries no text: the service renders the sentence from API i18n (always in `en`, because a
 * webhook has no request language) and only the forge call happens here. GitHub posts through the App's
 * installation token; GitLab posts with the repo's own write credential, on the repo's own host (the same
 * `'write'` kind `PrAttributionService` uses for its comment).
 */
@Injectable()
export class PrCommandReplier {
  constructor(
    private readonly github: GitHubAppClient,
    private readonly gitlab: GitLabAccessChecker,
    private readonly credentials: GitLabRepoCredentials,
  ) {}

  /**
   * Posts `body` on PR/MR `prNumber`. True when the forge accepted the comment and false when it did not
   * (a rejected comment, or a GitHub repo with no installation to mint a token from) — the caller logs a
   * false, because a reply that cannot be posted never changes the outcome. A transport failure throws.
   */
  async post(repo: FleetRepoRecord, prNumber: number, body: string): Promise<boolean> {
    if (repo.provider === 'gitlab') {
      return this.credentials.call(repo, 'write', (access) => this.gitlab.commentOnMergeRequest(access, prNumber, body));
    }
    if (repo.githubInstallationId === null) return false;
    return this.github.commentOnPullRequest(repo.githubInstallationId, repo.owner, repo.name, prNumber, body);
  }
}
