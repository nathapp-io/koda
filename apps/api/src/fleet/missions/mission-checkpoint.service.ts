import { Inject, Injectable } from '@nestjs/common';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { bookkeeping } from '../../action-context/audit-coverage';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { FleetActivityService } from '../activity/fleet-activity.service';
import { GitHubAppClient } from '../git-broker/github-app-client';
import { RepoCheckException, type RepoCheckReason } from '../git-broker/repo-check.exception';
import { FleetReposService } from '../repos/fleet-repos.service';
import {
  MISSION_REPOSITORY, type CheckpointOutcome, type CheckpointPatch, type CheckpointRecord, type IMissionRepository,
  type MissionRecord,
} from './domain/mission.domain';
import { gateChanges } from './gate-changes';
import type { AdvanceOutcome } from './mission-advance.service';
import { protectedDifferences } from './protected-compare';

/** A pull request that has not taken the branch's head after this long will not. */
const PULL_REQUEST_WAIT_MS = 10 * 60_000;
/** A forge refusal a retry cannot fix. */
const UNFIXABLE: ReadonlySet<RepoCheckReason> = new Set<RepoCheckReason>([
  'app_permissions_insufficient', 'app_not_installed', 'repo_not_found',
]);
const NOTHING_TO_REVIEW = 'nothing to review';
const PULL_REQUEST_REFUSED = 'pull request refused';
const PULL_REQUEST_STALE = 'pull request does not follow the branch';
const CHECKPOINT_FAILED = 'checkpoint_failed';

/** An ending: the checkpoint's outcome, its detail and the moment it ended. */
interface CheckpointEnd { outcome: CheckpointOutcome; detail: string; finishedAt: Date }

interface Forge { token: string; owner: string; name: string; base: string }
interface PullRequest { number: number; url: string; headSha: string }

/**
 * A checkpoint of a mission: koda opens the mission's pull request and stores what its review reads. A pass reads,
 * asks the forge, and only then writes: no transaction and no lock is open during a forge call.
 */
@Injectable()
export class MissionCheckpointService {
  constructor(
    @Inject(MISSION_REPOSITORY) private readonly missions: IMissionRepository,
    private readonly repos: FleetReposService,
    private readonly github: GitHubAppClient,
    private readonly audit: AuditRecorder,
    private readonly activity: FleetActivityService,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
  ) {}

  /** Prepares the checkpoint while it has no head. A refusal the forge will repeat ends it. */
  async advance(mission: MissionRecord, checkpoint: CheckpointRecord, now: Date): Promise<AdvanceOutcome> {
    if (checkpoint.headSha !== null) return 'done';
    try {
      return await this.prepare(mission, checkpoint, now);
    } catch (error) {
      if (error instanceof RepoCheckException && UNFIXABLE.has(error.reason)) {
        await this.end(mission, checkpoint, { outcome: 'failed', detail: `forge: ${error.reason}`, finishedAt: now });
        return 'done';
      }
      throw error;
    }
  }

  private async prepare(mission: MissionRecord, checkpoint: CheckpointRecord, now: Date): Promise<AdvanceOutcome> {
    const repo = await this.repos.findReviewRepo(mission.repoId);
    if (!repo || repo.githubInstallationId === null) {
      await this.end(mission, checkpoint, { outcome: 'failed', detail: 'forge: repo_not_found', finishedAt: now });
      return 'done';
    }
    const { token } = await this.github.mintReviewToken(repo.githubInstallationId, repo.name);
    const forge: Forge = { token, owner: repo.owner, name: repo.name, base: repo.defaultBranch };
    const [headSha, defaultHeadSha, ahead] = await Promise.all([
      this.github.getBranchHead(token, repo.owner, repo.name, mission.branch),
      this.github.getBranchHead(token, repo.owner, repo.name, repo.defaultBranch),
      this.github.compareCommits(token, repo.owner, repo.name, repo.defaultBranch, mission.branch),
    ]);
    if (ahead.aheadBy === 0) {
      await this.end(mission, checkpoint, { outcome: 'clean', detail: NOTHING_TO_REVIEW, finishedAt: now });
      return 'done';
    }

    const pullRequest = await this.openPullRequest(mission, forge);
    if (!pullRequest) {
      await this.end(mission, checkpoint, { outcome: 'failed', detail: PULL_REQUEST_REFUSED, finishedAt: now });
      return 'done';
    }
    if (pullRequest.headSha !== headSha) return this.waitForPullRequest(mission, checkpoint, now);

    const [{ files, capped }, mergeBase, defaultTree, head] = await Promise.all([
      this.github.listPullRequestFiles(token, repo.owner, repo.name, pullRequest.number),
      this.github.getTree(token, repo.owner, repo.name, ahead.mergeBaseSha, true),
      this.github.getTree(token, repo.owner, repo.name, defaultHeadSha, true),
      this.github.getTree(token, repo.owner, repo.name, headSha, true),
    ]);
    // A truncated tree says nothing about a path: no path is compared, and the review is told so.
    const protectedUnchecked = mergeBase.truncated || defaultTree.truncated || head.truncated;
    const changes = gateChanges({ files, capped, protectedUnchecked });
    const violations = protectedUnchecked ? [] : protectedDifferences({
      mergeBase: mergeBase.entries, defaultHead: defaultTree.entries, head: head.entries,
      patterns: mission.protectedPaths,
    });
    await this.write(mission.id, checkpoint.id, {
      headSha, baseSha: ahead.mergeBaseSha, prNumber: pullRequest.number, prUrl: pullRequest.url,
      changes, violations, preparedAt: now, waitSince: null,
    });
    return 'done';
  }

  /**
   * The open pull request from the mission branch to the default branch, opened when there is none. A refused
   * creation is looked at once more: another pass may have opened it, or the branch is not pushable yet.
   */
  private async openPullRequest(mission: MissionRecord, forge: Forge): Promise<PullRequest | null> {
    const query = { head: mission.branch, base: forge.base };
    const open = await this.github.findOpenPullRequest(forge.token, forge.owner, forge.name, query);
    if (open) return open;
    const created = await this.github.createPullRequest(forge.token, forge.owner, forge.name, {
      title: `Mission ${mission.name}`, body: pullRequestBody(mission), head: mission.branch, base: forge.base,
    });
    if (created.kind === 'created') return { number: created.number, url: created.url, headSha: created.headSha };
    return this.github.findOpenPullRequest(forge.token, forge.owner, forge.name, query);
  }

  /** The forge has not yet put the branch's head on the pull request. A person pushes nothing: wait, then give up. */
  private async waitForPullRequest(mission: MissionRecord, checkpoint: CheckpointRecord, now: Date): Promise<AdvanceOutcome> {
    if (checkpoint.waitSince !== null && now.getTime() - checkpoint.waitSince.getTime() >= PULL_REQUEST_WAIT_MS) {
      await this.end(mission, checkpoint, { outcome: 'failed', detail: PULL_REQUEST_STALE, finishedAt: now });
      return 'done';
    }
    if (checkpoint.waitSince === null) await this.write(mission.id, checkpoint.id, { waitSince: now });
    return 'waiting';
  }

  /**
   * A write of an unprepared checkpoint, while the mission still runs. The mission's lock serializes the passes, and
   * the write itself lands only while the checkpoint still has no head: a pass that lost the race to prepare it
   * writes nothing, so the preparation that won stands. A paused or stopped mission is left alone.
   */
  private write(missionId: string, checkpointId: string, patch: CheckpointPatch): Promise<boolean> {
    return this.txManager.run(async () => {
      const mission = await this.missions.lockById(missionId);
      if (!mission || mission.state !== 'RUNNING') return false;
      return bookkeeping('fleet.mission-bookkeeping', () =>
        this.missions.updateCheckpoint(checkpointId, patch, { unprepared: true }));
    });
  }

  /**
   * Ends the checkpoint once, with its audit and activity entries. A failed one pauses the mission in the same
   * transaction: a resume starts a new checkpoint.
   */
  private async end(mission: MissionRecord, checkpoint: CheckpointRecord, finish: CheckpointEnd): Promise<void> {
    await this.txManager.run(async () => {
      const current = await this.missions.lockById(mission.id);
      if (!current || current.state !== 'RUNNING') return;
      if (!(await this.missions.updateCheckpoint(checkpoint.id, finish))) return;
      if (finish.outcome === 'failed') {
        const paused = await this.missions.setState(current.id, ['RUNNING'], 'PAUSED', {
          reason: CHECKPOINT_FAILED, detail: finish.detail,
        });
        if (paused) {
          await this.activity.record({
            actorType: 'SYSTEM', actorId: 'mission', action: 'mission.paused', entityType: 'mission', entityId: current.id,
            projectId: current.projectId, payload: { missionId: current.id, state: 'PAUSED', stopReason: CHECKPOINT_FAILED },
          });
        }
      }
      await this.audit.record({
        key: 'system.mission.advance', resourceType: 'mission', resourceId: current.id, projectId: current.projectId,
        summary: `checkpoint ${checkpoint.number} ${finish.outcome}`,
      });
      await this.activity.record({
        actorType: 'SYSTEM', actorId: 'mission', action: 'mission.checkpoint_finished', entityType: 'mission',
        entityId: current.id, projectId: current.projectId,
        payload: { missionId: current.id, checkpoint: checkpoint.number, outcome: finish.outcome },
      });
    });
  }
}

/** The body says who opened the pull request and who merges it: its phases are not reviewed one by one. */
function pullRequestBody(mission: MissionRecord): string {
  return [
    `Mission \`${mission.name}\` builds \`${mission.planPath}\` on \`${mission.branch}\`.`,
    '',
    'koda opened this pull request. koda reviews the work at checkpoints, not phase by phase, so the commits',
    'pushed to it are the mission\'s own work in progress. A person merges it.',
  ].join('\n');
}
