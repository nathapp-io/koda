import { Inject, Injectable } from '@nestjs/common';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { bookkeeping } from '../../action-context/audit-coverage';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { Prisma } from '../../generated/prisma/client';
import { FleetActivityService } from '../activity/fleet-activity.service';
import { BudgetPausedException } from '../budgets/budget.exceptions';
import { GitHubAppClient } from '../git-broker/github-app-client';
import { RepoCheckException, type RepoCheckReason } from '../git-broker/repo-check.exception';
import {
  DuplicateMissionReviewError, FLEET_JOB_REPOSITORY, type FleetJobRecord, type IFleetJobRepository,
} from '../jobs/domain/fleet-job.domain';
import { FleetJobsService, MISSION_STOPPED_REASON } from '../jobs/fleet-jobs.service';
import { isTerminal } from '../jobs/job-state';
import { FleetReposService } from '../repos/fleet-repos.service';
import { budgetRefusal } from './budget-refusal';
import {
  MISSION_REPOSITORY, type CheckpointOutcome, type CheckpointPatch, type CheckpointRecord, type CheckpointUpdateOptions,
  type IMissionRepository, type MissionRecord, type MissionState, type MissionStop,
} from './domain/mission.domain';
import { gateChanges } from './gate-changes';
import type { AdvanceOutcome } from './mission-advance.service';
import { protectedDifferences } from './protected-compare';
import { buildReviewTask } from './review-task';
import { readReviewVerdict } from './review-verdict';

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
/** The reviewer's agent file in the runner. */
const REVIEW_AGENT = 'koda-job-review';
/** How long a review may take. */
const REVIEW_TIMEOUT_SEC = 1_800;
/** The first review attempt and its one retry. */
const MAX_REVIEW_ATTEMPTS = 2;
const REVIEW_CANCELLED = 'review cancelled';
const REVIEW_UNREADABLE = 'review unreadable';
const REVIEW_JOB_FAILED = 'review job failed';
const BUDGET_STOP = 'budget';

/** An ending: the checkpoint's outcome, its detail and the moment it ended. */
interface CheckpointEnd { outcome: CheckpointOutcome; detail: string; finishedAt: Date }

interface Forge { token: string; owner: string; name: string; base: string }
interface PullRequest { number: number; url: string; headSha: string }

/**
 * A checkpoint of a mission: koda opens the mission's pull request, stores what the pull request holds and reviews
 * it. A pass reads, asks the forge, and only then writes: no transaction and no lock is open during a forge call or
 * a dispatch.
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
    @Inject(FLEET_JOB_REPOSITORY) private readonly jobRows: Pick<IFleetJobRepository, 'findById'>,
    private readonly jobs: FleetJobsService,
  ) {}

  /**
   * Prepares the checkpoint while it has no head, then reviews it. A refusal the forge will repeat ends the
   * preparation.
   */
  async advance(mission: MissionRecord, checkpoint: CheckpointRecord, now: Date): Promise<AdvanceOutcome> {
    if (checkpoint.headSha !== null) return this.review(mission, checkpoint, now);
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
    }, { unprepared: true });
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
    if (checkpoint.waitSince === null) await this.write(mission.id, checkpoint.id, { waitSince: now }, { unprepared: true });
    return 'waiting';
  }

  /**
   * The review of a prepared checkpoint: one job per attempt, keyed `<checkpointId>:<reviewAttempt>`. A readable
   * verdict is stored; a second attempt that ends with nothing to read ends the checkpoint.
   */
  private async review(mission: MissionRecord, checkpoint: CheckpointRecord, now: Date): Promise<AdvanceOutcome> {
    if (checkpoint.reviewed) return 'done';
    if (checkpoint.reviewJobId === null) {
      await this.dispatchReview(mission, checkpoint, checkpoint.reviewAttempt);
      return 'done';
    }
    const job = await this.jobRows.findById(checkpoint.reviewJobId);
    if (!job || !isTerminal(job.state)) return 'done';
    const next = await this.judgeReview(mission, checkpoint, job, now);
    if (next !== null) await this.dispatchReview(mission, checkpoint, next);
    return 'done';
  }

  /** What the end of a review job does to its checkpoint. Answers the attempt to dispatch next, or null. */
  private async judgeReview(
    mission: MissionRecord, checkpoint: CheckpointRecord, job: FleetJobRecord, now: Date,
  ): Promise<number | null> {
    if (personCancelled(job)) {
      await this.end(mission, checkpoint, { outcome: 'failed', detail: REVIEW_CANCELLED, finishedAt: now });
      return null;
    }
    const verdict = job.state === 'COMPLETED'
      ? readReviewVerdict(job.agentResult?.output ?? '', checkpoint.changes)
      : null;
    if (verdict !== null) {
      await this.write(mission.id, checkpoint.id, { findings: verdict, reviewed: true });
      return null;
    }
    if (checkpoint.reviewAttempt >= MAX_REVIEW_ATTEMPTS) {
      const detail = job.state === 'COMPLETED' ? REVIEW_UNREADABLE : REVIEW_JOB_FAILED;
      await this.end(mission, checkpoint, { outcome: 'failed', detail, finishedAt: now });
      return null;
    }
    const attempt = checkpoint.reviewAttempt + 1;
    const shifted = await this.write(mission.id, checkpoint.id, { reviewAttempt: attempt, reviewJobId: null });
    return shifted ? attempt : null;
  }

  /** Dispatches one review attempt under its key, or adopts the job another pass dispatched under it. */
  private async dispatchReview(mission: MissionRecord, checkpoint: CheckpointRecord, attempt: number): Promise<void> {
    if (await this.stopAtCap(mission)) return;
    const key = `${checkpoint.id}:${attempt}`;
    const remaining = new Prisma.Decimal(mission.costCapUsd).minus(mission.spentUsd).toNumber();
    let jobId: string;
    try {
      const result = await this.jobs.dispatch(mission.createdById, mission.projectId, {
        repoId: mission.repoId, command: 'AGENT', ref: checkpoint.headSha ?? '', feature: `mission-${mission.name}`,
        bashMode: 'raw', maxCostUsd: remaining,
        agent: {
          name: REVIEW_AGENT,
          task: buildReviewTask({
            missionName: mission.name, planPath: mission.planPath,
            baseSha: checkpoint.baseSha ?? '', headSha: checkpoint.headSha ?? '', changes: checkpoint.changes,
          }),
          ...(mission.reviewModel !== null ? { model: mission.reviewModel } : {}),
          timeoutSec: REVIEW_TIMEOUT_SEC,
        },
      }, {
        auditKey: 'system.mission.advance',
        missionReview: { missionId: mission.id, key },
      });
      jobId = result.job.id;
    } catch (error) {
      if (error instanceof BudgetPausedException) {
        await this.pauseForBudget(mission.id, error);
        return;
      }
      if (!(error instanceof DuplicateMissionReviewError)) throw error;
      const existing = await this.missions.reviewJobId(key);
      if (existing === null) throw error;
      jobId = existing;
    }
    await this.write(mission.id, checkpoint.id, { reviewJobId: jobId });
  }

  /** At the mission's cap, it stops for budget and no review is dispatched. True when nothing may be dispatched. */
  private stopAtCap(mission: MissionRecord): Promise<boolean> {
    return this.txManager.run(async () => {
      const current = await this.missions.lockById(mission.id);
      if (!current || current.state !== 'RUNNING') return true;
      if (Number(current.spentUsd) < Number(current.costCapUsd)) return false;
      await this.changeState(current, 'STOPPED', { reason: BUDGET_STOP });
      return true;
    });
  }

  /** A budget rule holds the mission: it pauses on the dispatch refusal, as it does for a phase. */
  private async pauseForBudget(missionId: string, error: BudgetPausedException): Promise<void> {
    await this.txManager.run(async () => {
      const current = await this.missions.lockById(missionId);
      if (current?.state === 'RUNNING') await this.changeState(current, 'PAUSED', { reason: null, detail: budgetRefusal(error) });
    });
  }

  /** Moves a locked mission out of its state, with its audit and activity entries. */
  private async changeState(mission: MissionRecord, to: MissionState, stop?: MissionStop): Promise<void> {
    if (!(await this.missions.setState(mission.id, [mission.state], to, stop))) return;
    const verb = to.toLowerCase();
    await this.audit.record({
      key: 'system.mission.advance', resourceType: 'mission', resourceId: mission.id, projectId: mission.projectId,
      summary: `mission ${verb}`,
    });
    await this.activity.record({
      actorType: 'SYSTEM', actorId: 'mission', action: `mission.${verb}`, entityType: 'mission', entityId: mission.id,
      projectId: mission.projectId, payload: { missionId: mission.id, state: to, ...(stop ? { stopReason: stop.reason } : {}) },
    });
  }

  /**
   * A write of an open checkpoint, while the mission still runs. The mission's lock serializes the passes. With
   * `unprepared` the write lands only while the checkpoint still has no head: a pass that lost the race to prepare it
   * writes nothing, so the preparation that won stands. A paused or stopped mission is left alone.
   */
  private write(
    missionId: string, checkpointId: string, patch: CheckpointPatch, options?: CheckpointUpdateOptions,
  ): Promise<boolean> {
    return this.txManager.run(async () => {
      const mission = await this.missions.lockById(missionId);
      if (!mission || mission.state !== 'RUNNING') return false;
      return bookkeeping('fleet.mission-bookkeeping', () =>
        options ? this.missions.updateCheckpoint(checkpointId, patch, options) : this.missions.updateCheckpoint(checkpointId, patch));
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

/** A person asked for the cancel: a cancel the mission's own stop issued is not theirs. */
function personCancelled(job: FleetJobRecord): boolean {
  return Boolean(job.cancelRequestedById) && job.cancelReason !== MISSION_STOPPED_REASON;
}
