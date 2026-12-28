import { Inject, Injectable } from '@nestjs/common';
import { GitHubAppClient } from '../git-broker/github-app-client';
import { RepoCheckException, type RepoCheckReason } from '../git-broker/repo-check.exception';
import { FleetReposService } from '../repos/fleet-repos.service';
import {
  MISSION_REPOSITORY, type CheckpointRecord, type IMissionRepository, type MissionRecord,
} from './domain/mission.domain';
import { mergeDecision, type MergeDecision } from './merge-rules';
import { agentLine } from './phase-report';
import { protectedDifferences } from './protected-compare';

/** A forge refusal a retry cannot fix. */
const UNFIXABLE: ReadonlySet<RepoCheckReason> = new Set<RepoCheckReason>([
  'app_permissions_insufficient', 'app_not_installed', 'repo_not_found',
]);
/** What a pass answers when the forge knows nothing of the pull request. */
const PULL_REQUEST_NOT_FOUND = 'pull request not found';
const PROJECT_DELETED = 'the project was deleted';
const MERGING_OFF = 'merging is off for this repository';
const NOT_THE_TARGET = 'the pull request no longer targets the default branch';
const BRANCH_MOVED = 'the branch moved after the review';
const MERGE_REFUSED = 'GitHub refused the merge';
/** A refusal's message is one bounded line of what the mission reports. */
const REFUSAL_MAX_CHARS = 200;

/** What one attempt answers: everything a decision answers but `ready`, and `held` when the mission cannot merge now. */
export type MergeAttempt = Exclude<MergeDecision, { kind: 'ready' }> | { kind: 'held' };

/** The merge answer of the forge, named by `GitHubAppClient`. */
type MergeAnswer = Awaited<ReturnType<GitHubAppClient['mergePullRequest']>>;

/**
 * The merge of a mission's checkpoint (spec docs/superpowers/specs/2026-12-27-missions-design.md, missions merge).
 * One attempt reads the facts, asks `mergeDecision`, reads the few that changed since, and then calls the forge. It
 * writes nothing: the engine that asked decides what to record, and a merge that happened stays merged whatever the
 * mission does next.
 */
@Injectable()
export class MissionMergeService {
  constructor(
    @Inject(MISSION_REPOSITORY) private readonly missions: IMissionRepository,
    private readonly repos: FleetReposService,
    private readonly github: GitHubAppClient,
  ) {}

  /**
   * Attempts the merge of one reviewed checkpoint. It opens no transaction and takes no lock: no forge call runs
   * under one. A refusal the forge will repeat is a blocked attempt; any other failure is thrown.
   */
  async attempt(mission: MissionRecord, checkpoint: CheckpointRecord): Promise<MergeAttempt> {
    try {
      return await this.merge(mission, checkpoint);
    } catch (error) {
      if (error instanceof RepoCheckException && UNFIXABLE.has(error.reason)) {
        return { kind: 'blocked', reason: `forge: ${error.reason}` };
      }
      throw error;
    }
  }

  private async merge(mission: MissionRecord, checkpoint: CheckpointRecord): Promise<MergeAttempt> {
    const { headSha, prNumber } = checkpoint;
    // A checkpoint the engine has not prepared has no pull request to merge.
    if (headSha === null || prNumber === null) return { kind: 'blocked', reason: PULL_REQUEST_NOT_FOUND };
    // Two things allow a merge and both must hold: the mission's own term, fixed when it was created, and the
    // repository's setting, which this pass reads again. A mission started while merging was off never merges,
    // whatever the setting says now, so the term is checked here before any forge call.
    if (!mission.mergeAllowed) return { kind: 'blocked', reason: MERGING_OFF };

    const repo = await this.repos.findMissionRepo(mission.repoId);
    if (!repo || repo.githubInstallationId === null) return { kind: 'blocked', reason: 'forge: repo_not_found' };
    if (repo.projectDeleted) return { kind: 'blocked', reason: PROJECT_DELETED };
    const installationId = repo.githubInstallationId;
    const { owner, name, defaultBranch } = repo;

    const { token } = await this.github.mintReviewToken(installationId, name);
    const pullRequest = await this.github.getPullRequest(token, owner, name, prNumber);
    // A merge that already happened is the answer at once, without another forge call: no later failure may hide it.
    if (pullRequest?.merged === true && pullRequest.headSha === headSha) {
      return { kind: 'merged', sha: pullRequest.mergeSha };
    }

    const [open, defaultHeadSha] = await Promise.all([
      this.github.findOpenPullRequest(token, owner, name, { head: mission.branch, base: defaultBranch }),
      this.github.getBranchHead(token, owner, name, defaultBranch),
    ]);
    const compare = await this.github.compareCommits(token, owner, name, defaultHeadSha, headSha);
    const [mergeBase, defaultTree, head, ci, defaultProtected] = await Promise.all([
      this.github.getTree(token, owner, name, compare.mergeBaseSha, true),
      this.github.getTree(token, owner, name, defaultHeadSha, true),
      this.github.getTree(token, owner, name, headSha, true),
      this.github.readCommitCi(token, owner, name, headSha),
      this.protectedDefault(token, owner, name, defaultBranch),
    ]);

    const decision = mergeDecision({
      checkpoint: { headSha, changes: checkpoint.changes },
      pullRequest: pullRequest === null ? null : {
        state: pullRequest.state, merged: pullRequest.merged, draft: pullRequest.draft,
        headSha: pullRequest.headSha ?? null, mergeSha: pullRequest.mergeSha,
      },
      // The open pull request from the mission branch must still be this checkpoint's pull request.
      targetsDefault: open !== null && open.number === prNumber,
      // Both terms are required: the mission's own and the repository's setting.
      settingOn: repo.missionMerge && mission.mergeAllowed,
      treesTruncated: mergeBase.truncated || defaultTree.truncated || head.truncated,
      violations: protectedDifferences({
        mergeBase: mergeBase.entries, defaultHead: defaultTree.entries, head: head.entries,
        patterns: mission.protectedPaths,
      }),
      ci: ci.state,
      defaultProtected,
    });
    if (decision.kind !== 'ready') return decision;

    // Everything the decision was made of is read once more: a person can pause the mission, stop merging for the
    // repository, or move the pull request while the facts above are gathered.
    const [current, repoNow] = await Promise.all([
      this.missions.findById(mission.id),
      this.repos.findMissionRepo(mission.repoId),
    ]);
    if (!current || current.state !== 'RUNNING') return { kind: 'held' };
    if (!repoNow || repoNow.githubInstallationId === null) return { kind: 'blocked', reason: 'forge: repo_not_found' };
    if (repoNow.projectDeleted) return { kind: 'blocked', reason: PROJECT_DELETED };
    if (!repoNow.missionMerge || !mission.mergeAllowed) return { kind: 'blocked', reason: MERGING_OFF };

    // The merge call names the commit but not the target branch, so the target is the fact read last.
    const openNow = await this.github.findOpenPullRequest(token, repoNow.owner, repoNow.name, {
      head: mission.branch, base: repoNow.defaultBranch,
    });
    if (openNow === null) {
      // A person may have merged the pull request while this pass read the facts: a person was faster.
      const merged = await this.github.getPullRequest(token, repoNow.owner, repoNow.name, prNumber);
      if (merged?.merged === true && merged.headSha === headSha) return { kind: 'merged', sha: merged.mergeSha };
      return { kind: 'blocked', reason: NOT_THE_TARGET };
    }
    if (openNow.number !== prNumber) return { kind: 'blocked', reason: NOT_THE_TARGET };
    if (openNow.headSha !== headSha) return { kind: 'blocked', reason: BRANCH_MOVED };

    // The merge token is minted for the merge alone and never leaves the API: the runner's push token grants
    // contents write only and cannot touch pull requests.
    const merge = await this.github.mintMergeToken(repoNow.githubInstallationId, repoNow.name);
    const answer = await this.github.mergePullRequest(merge.token, repoNow.owner, repoNow.name, prNumber, {
      sha: headSha, title: `Merge mission ${mission.name}, checkpoint ${checkpoint.number} (#${prNumber})`,
    });
    return mergeAnswer(answer);
  }

  /** A branch protection the forge cannot read is unknown, not a refusal: the decision then retries. */
  private async protectedDefault(
    token: string, owner: string, name: string, branch: string,
  ): Promise<boolean | null> {
    try {
      return await this.github.isBranchProtected(token, owner, name, branch);
    } catch (error) {
      if (error instanceof RepoCheckException) return null;
      throw error;
    }
  }
}

/** What the forge's merge answer means for the attempt. */
function mergeAnswer(answer: MergeAnswer): MergeAttempt {
  if (answer.kind === 'merged') return { kind: 'merged', sha: answer.sha };
  if (answer.kind === 'head_moved') return { kind: 'blocked', reason: BRANCH_MOVED };
  const message = answer.message === null ? '' : agentLine(answer.message, REFUSAL_MAX_CHARS);
  return { kind: 'retry', reason: message === '' ? MERGE_REFUSED : `${MERGE_REFUSED}: ${message}` };
}
