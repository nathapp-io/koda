import type { GitHubAppClient } from './github-app-client';

/**
 * The rule a FIX's write credential is granted under: the default branch must be one the fix cannot push to.
 * `GitTokenBroker` applies it when it mints, and `FlowRepoReadiness` before a flow starts, so the two cannot differ.
 */

/** A repo-level, audited override (`fixAllowUnprotected`) skips the rule. */
export function fixNeedsProtectedBranch(repo: { fixAllowUnprotected?: boolean }): boolean {
  return repo.fixAllowUnprotected !== true;
}

/** GitHub: a rule or a protection covers the default branch. Throws `RepoCheckException` when GitHub cannot say. */
export async function githubBranchAllowsFix(
  github: Pick<GitHubAppClient, 'mintReadOnlyToken' | 'isBranchProtected'>,
  repo: { githubInstallationId: bigint; owner: string; name: string; defaultBranch: string },
): Promise<boolean> {
  const { token } = await github.mintReadOnlyToken(repo.githubInstallationId, repo.name);
  return github.isBranchProtected(token, repo.owner, repo.name, repo.defaultBranch);
}

/** GitLab: the branch is protected and the write credential's own user cannot push to it. */
export function gitlabBranchAllowsFix(state: { protected: boolean; canPush: boolean }): boolean {
  return state.protected && !state.canPush;
}
