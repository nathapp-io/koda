import { Injectable } from '@nestjs/common';
import { GitHubAppClient } from '../git-broker/github-app-client';
import { GitLabAccessChecker } from '../git-broker/gitlab-access-checker';
import { GitLabRepoCredentials } from '../git-broker/gitlab-repo-credentials';
import type { ForgeFile } from '../git-broker/forge-tree';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import { FleetReposService } from '../repos/fleet-repos.service';
import type { FleetFlowRecord } from './domain/fleet-flow.domain';
import { buildFlowCalls, callsOutcomeForForgeError } from './flow-calls';
import { applyPrdEditsToText, type FlowPrdEditRefusal } from './flow-prd-edits';
import type { ApplyCallsAction, ApplyPrdEditsAction } from './flow-step-decision';

/**
 * What one attempt at appending the review's calls to the spec did. `retry` hands the step back to the
 * next tick without touching flow state; a `stale` head goes to the caller, which re-asks the new spec.
 */
export type CallsOutcome =
  | { kind: 'committed'; specSha: string }
  | { kind: 'stale'; head: string }
  | { kind: 'retry' }
  | { kind: 'failed'; detail: string };

export type PrdEditsOutcome =
  | { kind: 'committed'; sha: string; applied: number; refused: FlowPrdEditRefusal[] }
  | { kind: 'unchanged'; refused: FlowPrdEditRefusal[] }
  | { kind: 'stale'; head: string }
  | { kind: 'retry' }
  | { kind: 'failed'; detail: string };

/**
 * The explicit target of a calls write: the feature the write belongs to, the spec path it reads and
 * writes, and the branch it lives on. The caller names the target, so a flow with several features
 * writes each feature's own spec on that feature's own branch.
 */
export interface FleetFlowCallsTarget {
  feature: string;
  specPath: string;
  branch: string;
  /**
   * The set pass commits several specs in a row, so a replay after a transient failure finds its own
   * earlier commits above the reviewed head. With this, those commits (and only those) are recovered.
   */
  replay?: { reviewedHead: string; paths: readonly string[] };
}

/** The repo row a calls write addresses: its identity, its forge and its host. */
type ReviewRepo = NonNullable<Awaited<ReturnType<FleetReposService['findReviewRepo']>>>;

const prdPath = (feature: string): string => `.nax/features/${feature}/prd.json`;

/**
 * Appends a review's calls to the target feature's spec on its branch (spec US-006, US-007).
 *
 * The write is one contents-API commit on top of the branch head, so the spec above the block is never
 * rewritten. Nothing here mutates flow state: the caller records a commit, re-asks a stale head, or stops
 * the flow. The minted token stays inside this method, and no transaction is held across a forge call.
 */
@Injectable()
export class FleetFlowCallsService {
  constructor(
    private readonly repos: FleetReposService,
    private readonly github: GitHubAppClient,
    private readonly gitlabCredentials: GitLabRepoCredentials,
    private readonly gitlab: GitLabAccessChecker,
  ) {}

  /**
   * mock-flow-checks: the feature's PRD at one commit, for a read-only check. Null when the repo is not
   * connected or the file is not there; a forge failure throws.
   */
  async readPrd(repoId: string, feature: string, ref: string): Promise<ForgeFile | null> {
    const repo = await this.repos.findReviewRepo(repoId);
    if (!repo) return null;
    if (repo.provider === 'gitlab') {
      return this.gitlabCredentials.call(repo, 'read', (access) => this.gitlab.getFile(access, prdPath(feature), ref));
    }
    if (repo.githubInstallationId === null) return null;
    const { token } = await this.github.mintReadOnlyToken(repo.githubInstallationId, repo.name);
    return this.github.getFile(token, repo.owner, repo.name, prdPath(feature), ref);
  }

  async applyPrdEdits(
    flow: FleetFlowRecord, action: ApplyPrdEditsAction, expectedHead: string, target: FleetFlowCallsTarget,
  ): Promise<PrdEditsOutcome> {
    if (action.edits.length === 0) return { kind: 'unchanged', refused: [] };

    // A flow without a feature row has nothing to edit, whatever the target names.
    if (!flow.features[0]) return { kind: 'failed', detail: 'feature missing' };

    const repo = await this.repos.findReviewRepo(flow.repoId);
    if (!repo) return { kind: 'failed', detail: 'repo not connected' };
    if (repo.provider === 'gitlab') return this.applyPrdEditsGitLab(repo, action, expectedHead, target);
    if (repo.githubInstallationId === null) return { kind: 'failed', detail: 'repo not connected' };

    const path = prdPath(target.feature);
    try {
      const { token } = await this.github.mintInstallationToken(repo.githubInstallationId, repo.name);
      const head = await this.github.getBranchHead(token, repo.owner, repo.name, target.branch);
      const file = await this.github.getFile(token, repo.owner, repo.name, path, head);
      if (head !== expectedHead) {
        if (!file) return { kind: 'stale', head };
        const base = await this.github.getFile(token, repo.owner, repo.name, path, expectedHead);
        const expected = base && applyPrdEditsToText(base.content.toString('utf8'), action.edits);
        if (!expected || expected.kind !== 'ok'
          || !(await this.github.isSingleFileCommit(token, repo.owner, repo.name, expectedHead, head, path))
          || !file.content.equals(Buffer.from(expected.text, 'utf8'))) {
          return { kind: 'stale', head };
        }
        return { kind: 'committed', sha: head, applied: expected.applied, refused: expected.refused };
      }
      if (!file) return { kind: 'failed', detail: `prd.json missing on ${target.branch}` };

      const result = applyPrdEditsToText(file.content.toString('utf8'), action.edits);
      if (result.kind === 'unreadable') return { kind: 'failed', detail: 'prd.json unreadable' };
      if (result.applied === 0) return { kind: 'unchanged', refused: result.refused };

      const written = await this.github.putFile(token, repo.owner, repo.name, path, {
        branch: target.branch,
        content: Buffer.from(result.text, 'utf8'),
        blobSha: file.sha,
        message: `chore(${target.feature}): flow PRD edits from PRD_REVIEW job ${action.jobId}`,
      });
      if (written.kind === 'committed') {
        return { kind: 'committed', sha: written.commitSha, applied: result.applied, refused: result.refused };
      }
      if (written.kind === 'refused') return { kind: 'failed', detail: 'prd.json write refused' };
      const reread = await this.github.getFile(token, repo.owner, repo.name, path, target.branch);
      if (reread && reread.sha === file.sha) return { kind: 'failed', detail: 'prd.json write refused' };
      return { kind: 'retry' };
    } catch (error) {
      if (!(error instanceof RepoCheckException)) throw error;
      return callsOutcomeForForgeError(error.reason) === 'failed'
        ? { kind: 'failed', detail: error.reason }
        : { kind: 'retry' };
    }
  }

  /** The GitLab PRD edit pass: pin bytes to the head and guard writes with last_commit_id. */
  private async applyPrdEditsGitLab(
    repo: ReviewRepo, action: ApplyPrdEditsAction, expectedHead: string, target: FleetFlowCallsTarget,
  ): Promise<PrdEditsOutcome> {
    const path = prdPath(target.feature);
    try {
      const head = await this.gitlabCredentials.call(repo, 'read', (access) =>
        this.gitlab.getBranchHead(access, target.branch));
      const file = await this.gitlabCredentials.call(repo, 'read', (access) =>
        this.gitlab.getFileForUpdate(access, path, head));

      if (head !== expectedHead) {
        if (!file) return { kind: 'stale', head };
        const base = await this.gitlabCredentials.call(repo, 'read', (access) =>
          this.gitlab.getFile(access, path, expectedHead));
        const expected = base && applyPrdEditsToText(base.content.toString('utf8'), action.edits);
        if (!expected || expected.kind !== 'ok'
          || !file.content.equals(Buffer.from(expected.text, 'utf8'))
          || !(await this.gitlabCredentials.call(repo, 'read', (access) =>
            this.gitlab.isSingleFileCommit(access, expectedHead, head, path)))) {
          return { kind: 'stale', head };
        }
        return { kind: 'committed', sha: head, applied: expected.applied, refused: expected.refused };
      }

      if (!file) return { kind: 'failed', detail: `prd.json missing on ${target.branch}` };
      const result = applyPrdEditsToText(file.content.toString('utf8'), action.edits);
      if (result.kind === 'unreadable') return { kind: 'failed', detail: 'prd.json unreadable' };
      if (result.applied === 0) return { kind: 'unchanged', refused: result.refused };

      const written = await this.gitlabCredentials.call(repo, 'write', (access) =>
        this.gitlab.commitFile(access, path, {
          branch: target.branch,
          content: Buffer.from(result.text, 'utf8'),
          lastCommitId: file.lastCommitId,
          message: `chore(${target.feature}): flow PRD edits from PRD_REVIEW job ${action.jobId}`,
        }));
      if (written.kind === 'committed') {
        return { kind: 'committed', sha: written.commitSha, applied: result.applied, refused: result.refused };
      }
      if (written.kind === 'refused') return { kind: 'failed', detail: 'prd.json write refused' };

      const reread = await this.gitlabCredentials.call(repo, 'read', (access) =>
        this.gitlab.getFileForUpdate(access, path, target.branch));
      if (reread && reread.lastCommitId === file.lastCommitId) return { kind: 'failed', detail: 'prd.json write refused' };
      return { kind: 'retry' };
    } catch (error) {
      if (!(error instanceof RepoCheckException)) throw error;
      return callsOutcomeForForgeError(error.reason) === 'failed'
        ? { kind: 'failed', detail: error.reason }
        : { kind: 'retry' };
    }
  }

  /** One spec-only commit after the reviewed head, or, for a set replay, a run of this job's own commits. */
  private async isOwnEarlierCommit(
    token: string, repo: { owner: string; name: string }, baseHead: string, head: string,
    action: ApplyCallsAction, target: FleetFlowCallsTarget,
  ): Promise<boolean> {
    if (await this.github.isSingleFileCommit(token, repo.owner, repo.name, baseHead, head, target.specPath)) return true;
    if (!target.replay) return false;
    return this.github.isOwnCallsRun(token, repo.owner, repo.name, baseHead, head, {
      paths: target.replay.paths, marker: `flow calls from ${action.step} job ${action.jobId}`,
    });
  }

  async apply(
    flow: FleetFlowRecord, action: ApplyCallsAction, expectedHead: string, target: FleetFlowCallsTarget,
  ): Promise<CallsOutcome> {
    // A flow without a feature row has nothing to write, whatever the target names.
    if (!flow.features[0]) return { kind: 'failed', detail: 'feature missing' };

    const repo = await this.repos.findReviewRepo(flow.repoId);
    if (!repo) return { kind: 'failed', detail: 'repo not connected' };
    // The repo row names the forge: a GitLab row takes the GitLab path whatever installation id it
    // carries, and never mints a GitHub token.
    if (repo.provider === 'gitlab') return this.applyGitLab(repo, action, expectedHead, target);
    if (repo.githubInstallationId === null) return { kind: 'failed', detail: 'repo not connected' };

    try {
      const { token } = await this.github.mintInstallationToken(repo.githubInstallationId, repo.name);
      const head = await this.github.getBranchHead(token, repo.owner, repo.name, target.branch);
      // Pin the read to the head we compare, not a moving branch name.
      const file = await this.github.getFile(token, repo.owner, repo.name, target.specPath, head);
      if (!file) return { kind: 'failed', detail: `spec missing on ${target.branch}` };

      const built = buildFlowCalls(file.content.toString('utf8'), action);
      if (built.alreadyApplied) {
        // A heading alone is not proof of our commit: an external edit may have retained it.
        // Recover only a single spec-only commit directly after the reviewed head, containing exactly
        // the expected append. Any later commit (even outside the spec) must re-ask approval.
        const baseHead = target.replay?.reviewedHead ?? expectedHead;
        const base = await this.github.getFile(token, repo.owner, repo.name, target.specPath, baseHead);
        const expected = base && buildFlowCalls(base.content.toString('utf8'), action);
        if (!expected || expected.alreadyApplied || !file.content.equals(Buffer.from(expected.text, 'utf8'))
          || !(await this.isOwnEarlierCommit(token, repo, baseHead, head, action, target))) {
          return { kind: 'stale', head };
        }
        return { kind: 'committed', specSha: head };
      }

      if (head !== expectedHead) return { kind: 'stale', head };

      const written = await this.github.putFile(token, repo.owner, repo.name, target.specPath, {
        branch: target.branch,
        content: Buffer.from(built.text, 'utf8'),
        blobSha: file.sha,
        message: `docs(${target.feature}): flow calls from ${action.step} job ${action.jobId}`,
      });
      if (written.kind === 'committed') return { kind: 'committed', specSha: written.commitSha };
      // A 422 is a branch rule or an invalid request, never a transient failure.
      if (written.kind === 'refused') return { kind: 'failed', detail: 'spec write refused' };

      // A 409 may still be a refusal: the same blob sha means nobody moved the file, so the branch refused
      // the commit. A moved (or deleted) file is worth another pass against the new one.
      const reread = await this.github.getFile(token, repo.owner, repo.name, target.specPath, target.branch);
      if (reread && reread.sha === file.sha) return { kind: 'failed', detail: 'spec write refused' };
      return { kind: 'retry' };
    } catch (error) {
      if (!(error instanceof RepoCheckException)) throw error;
      return callsOutcomeForForgeError(error.reason) === 'failed'
        ? { kind: 'failed', detail: error.reason }
        : { kind: 'retry' };
    }
  }

  /**
   * The GitLab branch of `apply`: the same decision rules on GitLab's own API.
   *
   * Every client call gets its own credential call, so a token that rotates in the middle of the pass
   * is only marked invalid for the request that saw the refusal. The write is one commits-API commit
   * guarded by the file's last commit id, so a spec that moved under us is a conflict, not a rewrite.
   */
  private async applyGitLab(
    repo: ReviewRepo, action: ApplyCallsAction, expectedHead: string, target: FleetFlowCallsTarget,
  ): Promise<CallsOutcome> {
    try {
      const head = await this.gitlabCredentials.call(repo, 'read', (access) =>
        this.gitlab.getBranchHead(access, target.branch));
      // Pin the read to the head we compare, not a moving branch name.
      const file = await this.gitlabCredentials.call(repo, 'read', (access) =>
        this.gitlab.getFileForUpdate(access, target.specPath, head));
      if (!file) return { kind: 'failed', detail: `spec missing on ${target.branch}` };

      const built = buildFlowCalls(file.content.toString('utf8'), action);
      if (built.alreadyApplied) {
        // A heading alone is not proof of our commit: an external edit may have retained it.
        // Recover only a single spec-only commit directly after the reviewed head, containing exactly
        // the expected append. Any later commit (even outside the spec) must re-ask approval.
        const baseHead = target.replay?.reviewedHead ?? expectedHead;
        const base = await this.gitlabCredentials.call(repo, 'read', (access) =>
          this.gitlab.getFile(access, target.specPath, baseHead));
        const expected = base && buildFlowCalls(base.content.toString('utf8'), action);
        if (!expected || expected.alreadyApplied || !file.content.equals(Buffer.from(expected.text, 'utf8'))
          || !(await this.isOwnEarlierCommitGitLab(repo, baseHead, head, action, target))) {
          return { kind: 'stale', head };
        }
        return { kind: 'committed', specSha: head };
      }

      if (head !== expectedHead) return { kind: 'stale', head };

      const written = await this.gitlabCredentials.call(repo, 'write', (access) =>
        this.gitlab.commitFile(access, target.specPath, {
          branch: target.branch,
          content: Buffer.from(built.text, 'utf8'),
          lastCommitId: file.lastCommitId,
          message: `docs(${target.feature}): flow calls from ${action.step} job ${action.jobId}`,
        }));
      if (written.kind === 'committed') return { kind: 'committed', specSha: written.commitSha };
      // A refusal of the commit itself is never a transient failure.
      if (written.kind === 'refused') return { kind: 'failed', detail: 'spec write refused' };

      // A 400/409 may still be a refusal: the same lock means nobody moved the file, so the branch
      // refused the commit. A moved (or deleted) file is worth another pass against the new one.
      const reread = await this.gitlabCredentials.call(repo, 'read', (access) =>
        this.gitlab.getFileForUpdate(access, target.specPath, target.branch));
      if (reread && reread.lastCommitId === file.lastCommitId) return { kind: 'failed', detail: 'spec write refused' };
      return { kind: 'retry' };
    } catch (error) {
      if (!(error instanceof RepoCheckException)) throw error;
      return callsOutcomeForForgeError(error.reason) === 'failed'
        ? { kind: 'failed', detail: error.reason }
        : { kind: 'retry' };
    }
  }

  /** The GitLab proof that the head above the base is this job's own calls commit. */
  private async isOwnEarlierCommitGitLab(
    repo: ReviewRepo, baseHead: string, head: string,
    action: ApplyCallsAction, target: FleetFlowCallsTarget,
  ): Promise<boolean> {
    if (await this.gitlabCredentials.call(repo, 'read', (access) =>
      this.gitlab.isSingleFileCommit(access, baseHead, head, target.specPath))) return true;
    if (!target.replay) return false;
    return this.gitlabCredentials.call(repo, 'read', (access) =>
      this.gitlab.isOwnCallsRun(access, baseHead, head, {
        paths: target.replay.paths, marker: `flow calls from ${action.step} job ${action.jobId}`,
      }));
  }
}
