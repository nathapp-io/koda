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
  MISSION_REPOSITORY, type CheckpointFinding, type CheckpointOutcome, type CheckpointPatch, type CheckpointRecord,
  type CheckpointUpdateOptions, type IMissionRepository, type MissionRecord, type MissionState, type MissionStop,
} from './domain/mission.domain';
import { gateChanges } from './gate-changes';
import type { AdvanceOutcome } from './mission-advance.service';
import { MissionMergeService } from './mission-merge.service';
import { agentLine } from './phase-report';
import { protectedDifferences } from './protected-compare';
import { buildReviewTask } from './review-task';
import { readReviewVerdict } from './review-verdict';
import { MissionNotices } from './mission-notices';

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
const BUDGET_PAUSE = 'budget';
/** At most one read of the CI in this time, however many passes run. */
const CI_READ_INTERVAL_MS = 60_000;
/** A repository without CI is only told apart from CI that has not started yet after this long. */
const CI_NONE_SETTLE_MS = 30 * 60_000;
/** CI that is still pending after this long from the first read of it will not finish. */
const CI_PENDING_WAIT_MS = 2 * 60 * 60_000;
const CI_NOT_FINISHED = 'ci did not finish';
/** A pull request with no CI of its own never merges: a conflicted one runs no workflow either. */
const NO_CI_FOR_COMMIT = 'no CI for the reviewed commit';
/** Retries of the merge step block the checkpoint after this long, wall time, from the first one. */
const MERGE_RETRY_WAIT_MS = 10 * 60_000;
/** A finding's text is one bounded line of the phase task it is handed to. */
const FINDING_TEXT_MAX_CHARS = 300;

type CiState = NonNullable<CheckpointRecord['ciState']>;

/** An ending: what the checkpoint ended with, and the one update that writes it. */
interface CheckpointEnd {
  outcome: CheckpointOutcome;
  detail: string | null;
  finishedAt: Date;
  /** The review's findings and koda's own, when CI settled them. */
  findings?: CheckpointFinding[];
  ciState?: CiState;
  /** Set by a merge step; null for every checkpoint koda did not try to merge. */
  mergeOutcome?: CheckpointRecord['mergeOutcome'];
  mergeSha?: string | null;
}

interface Forge { token: string; owner: string; name: string; base: string }
interface PullRequest { number: number; url: string; headSha: string }

/**
 * A checkpoint of a mission: koda opens the mission's pull request, stores what the pull request holds, reviews it,
 * and — for a mission that may merge — lets `MissionMergeService` merge a clean checkpoint with green CI. A pass
 * reads, asks the forge, and only then writes: no transaction and no lock is open during a forge call or a dispatch.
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
    private readonly merger: MissionMergeService,
    private readonly notices: MissionNotices,
  ) {}

  /**
   * Prepares the checkpoint while it has no head, then reviews it and ends it by what the CI of its head answers. A
   * refusal the forge will repeat ends the checkpoint, whichever step met it.
   */
  async advance(mission: MissionRecord, checkpoint: CheckpointRecord, now: Date): Promise<AdvanceOutcome> {
    try {
      return checkpoint.headSha === null
        ? await this.prepare(mission, checkpoint, now)
        : await this.review(mission, checkpoint, now);
    } catch (error) {
      if (error instanceof RepoCheckException && UNFIXABLE.has(error.reason)) {
        await this.end(mission, checkpoint, { outcome: 'failed', detail: `forge: ${error.reason}`, finishedAt: now },
          stageOptions(checkpoint));
        return 'done';
      }
      throw error;
    }
  }

  private async prepare(mission: MissionRecord, checkpoint: CheckpointRecord, now: Date): Promise<AdvanceOutcome> {
    const forge = await this.forgeOf(mission);
    const [headSha, defaultHeadSha, ahead] = await Promise.all([
      this.github.getBranchHead(forge.token, forge.owner, forge.name, mission.branch),
      this.github.getBranchHead(forge.token, forge.owner, forge.name, forge.base),
      this.github.compareCommits(forge.token, forge.owner, forge.name, forge.base, mission.branch),
    ]);
    if (ahead.aheadBy === 0) {
      await this.end(mission, checkpoint, { outcome: 'clean', detail: NOTHING_TO_REVIEW, finishedAt: now },
        stageOptions(checkpoint));
      return 'done';
    }

    const pullRequest = await this.openPullRequest(mission, forge);
    if (!pullRequest) {
      await this.end(mission, checkpoint, { outcome: 'failed', detail: PULL_REQUEST_REFUSED, finishedAt: now },
        stageOptions(checkpoint));
      return 'done';
    }
    if (pullRequest.headSha !== headSha) return this.waitForPullRequest(mission, checkpoint, now);

    const [{ files, capped }, mergeBase, defaultTree, head] = await Promise.all([
      this.github.listPullRequestFiles(forge.token, forge.owner, forge.name, pullRequest.number),
      this.github.getTree(forge.token, forge.owner, forge.name, ahead.mergeBaseSha, true),
      this.github.getTree(forge.token, forge.owner, forge.name, defaultHeadSha, true),
      this.github.getTree(forge.token, forge.owner, forge.name, headSha, true),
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

  /** One review token for the mission's repository, outside any transaction. A missing installation is a refusal. */
  private async forgeOf(mission: MissionRecord): Promise<Forge> {
    const repo = await this.repos.findReviewRepo(mission.repoId);
    if (!repo || repo.githubInstallationId === null) throw new RepoCheckException('repo_not_found');
    const { token } = await this.github.mintReviewToken(repo.githubInstallationId, repo.name);
    return { token, owner: repo.owner, name: repo.name, base: repo.defaultBranch };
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
      await this.end(mission, checkpoint, { outcome: 'failed', detail: PULL_REQUEST_STALE, finishedAt: now },
        stageOptions(checkpoint));
      return 'done';
    }
    await this.startWait(mission, checkpoint, now, { unprepared: true });
    return 'waiting';
  }

  /**
   * Stores when the present wait for the forge began, once: the write lands only while the wait is still unset, so
   * two passes that hold the same snapshot do not move its start.
   */
  private async startWait(
    mission: MissionRecord, checkpoint: CheckpointRecord, now: Date, options?: CheckpointUpdateOptions,
  ): Promise<void> {
    if (checkpoint.waitSince !== null) return;
    await this.write(mission.id, checkpoint.id, { waitSince: now }, { waitSinceNull: true, ...options });
  }

  /** A prepared checkpoint: its review while it has no verdict, and its CI and its end after that. */
  private async review(mission: MissionRecord, checkpoint: CheckpointRecord, now: Date): Promise<AdvanceOutcome> {
    if (checkpoint.reviewed) return this.finish(mission, checkpoint, now);
    return this.reviewJob(mission, checkpoint, now);
  }

  /**
   * The review of a prepared checkpoint: one job per attempt, keyed `<checkpointId>:<reviewAttempt>`. A readable
   * verdict is stored; a second attempt that ends with nothing to read ends the checkpoint.
   */
  private async reviewJob(mission: MissionRecord, checkpoint: CheckpointRecord, now: Date): Promise<AdvanceOutcome> {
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

  /**
   * The CI of a reviewed checkpoint and the end it decides. A checkpoint whose CI is settled is in the merge step:
   * the merge is attempted instead, and the CI is not read again. The read is claimed under the mission's lock, and
   * the forge is asked outside any transaction, at most once in `CI_READ_INTERVAL_MS`: a pass that must not ask, and
   * one that leaves the checkpoint waiting, answer `waiting` so that `MissionTicker` keeps its count of failures.
   */
  private async finish(mission: MissionRecord, checkpoint: CheckpointRecord, now: Date): Promise<AdvanceOutcome> {
    if (checkpoint.ciState !== null) return this.mergeStep(mission, checkpoint, now);
    if (!ciReadDue(checkpoint, now)) return 'waiting';
    if (!(await this.claimCiRead(mission.id, checkpoint.id, now))) return 'waiting';
    const forge = await this.forgeOf(mission);
    const ci = await this.github.readCommitCi(forge.token, forge.owner, forge.name, checkpoint.headSha ?? '');
    if (ci.state === 'green' || ci.state === 'red') {
      return this.conclude(mission, checkpoint, { ciState: ci.state, failed: ci.failed, now });
    }
    if (ci.state === 'none' && ciNoneSettled(checkpoint, now)) {
      return this.conclude(mission, checkpoint, { ciState: 'none', failed: [], now });
    }
    // CI that is not settled yet waits: the wait begins on the first read that leaves it waiting, `none` included.
    return this.waitForCi(mission, checkpoint, now);
  }

  /**
   * Claims the one read of the CI in `CI_READ_INTERVAL_MS`, under the mission's lock and before the forge is asked:
   * two passes that hold the same checkpoint cannot both ask. False when the read is not due, another pass has it, or
   * the mission no longer runs. The claim stands when the read fails, so that the next try waits out the interval.
   */
  private claimCiRead(missionId: string, checkpointId: string, now: Date): Promise<boolean> {
    return this.write(missionId, checkpointId, { ciReadAt: now }, {
      ciReadAtBefore: new Date(now.getTime() - CI_READ_INTERVAL_MS),
    });
  }

  /**
   * CI that is still pending waits from the first read that left it waiting, not from the preparation or the review:
   * a slow review and a pause before that read cost the wait nothing. The wait demands a CI that is not settled, so a
   * pass the merge step has overtaken cannot start the ten minutes of its retries.
   */
  private async waitForCi(mission: MissionRecord, checkpoint: CheckpointRecord, now: Date): Promise<AdvanceOutcome> {
    if (checkpoint.waitSince !== null && now.getTime() - checkpoint.waitSince.getTime() >= CI_PENDING_WAIT_MS) {
      await this.end(mission, checkpoint, { outcome: 'failed', detail: CI_NOT_FINISHED, finishedAt: now },
        stageOptions(checkpoint));
      return 'done';
    }
    await this.startWait(mission, checkpoint, now, { ciStateNull: true });
    return 'waiting';
  }

  /**
   * The merge step: the CI of the reviewed commit is green and the checkpoint has no blocker or major finding. One
   * attempt is claimed through `ciReadAt`, under the mission's lock and at most once in `CI_READ_INTERVAL_MS`; then
   * the merge is attempted outside every transaction and lock. A merge that happened is recorded whatever the mission
   * is doing, a refusal blocks the checkpoint, and a retry blocks it after `MERGE_RETRY_WAIT_MS` of wall time: a
   * mission resumed after a pause still gets the attempt above before that decides.
   */
  private async mergeStep(mission: MissionRecord, checkpoint: CheckpointRecord, now: Date): Promise<AdvanceOutcome> {
    if (!ciReadDue(checkpoint, now)) return 'waiting';
    if (!(await this.claimCiRead(mission.id, checkpoint.id, now))) return 'waiting';
    const attempt = await this.merger.attempt(mission, checkpoint);
    if (attempt.kind === 'merged') {
      await this.end(mission, checkpoint, {
        outcome: 'clean', detail: null, finishedAt: now, mergeOutcome: 'merged', mergeSha: attempt.sha,
      }, stageOptions(checkpoint));
      return 'done';
    }
    if (attempt.kind === 'blocked') {
      await this.endBlocked(mission, checkpoint, attempt.reason, now);
      return 'done';
    }
    if (attempt.kind === 'held') return 'waiting';
    if (checkpoint.waitSince !== null && now.getTime() - checkpoint.waitSince.getTime() >= MERGE_RETRY_WAIT_MS) {
      await this.endBlocked(mission, checkpoint, attempt.reason, now);
      return 'done';
    }
    await this.startWait(mission, checkpoint, now);
    return 'waiting';
  }

  /** A merge that will not happen the checkpoint's way: it ends `clean`, with the reason and what became of it. */
  private endBlocked(
    mission: MissionRecord, checkpoint: CheckpointRecord, reason: string, now: Date,
  ): Promise<void> {
    return this.end(mission, checkpoint, {
      outcome: 'clean', detail: reason, finishedAt: now, mergeOutcome: 'blocked',
    }, stageOptions(checkpoint));
  }

  /**
   * The CI is settled: koda adds its own findings to the review's and ends the checkpoint `findings` when any blocker
   * or major is among them, `clean` otherwise. A mission that may merge keeps a clean checkpoint open for the merge
   * step, once its CI is green; with no CI at all it blocks instead, as nothing would ever merge it. The outcome, the
   * findings, `ciState` and `finishedAt` are one update.
   */
  private async conclude(
    mission: MissionRecord, checkpoint: CheckpointRecord,
    ci: { ciState: CiState; failed: readonly string[]; now: Date },
  ): Promise<AdvanceOutcome> {
    const findings = [...checkpoint.findings, ...ownFindings(checkpoint, ci.ciState, ci.failed)];
    const urgent = findings.some((finding) => finding.severity !== 'minor');
    if (!urgent && mission.mergeAllowed) {
      if (ci.ciState === 'none') {
        await this.end(mission, checkpoint, {
          outcome: 'clean', detail: NO_CI_FOR_COMMIT, finishedAt: ci.now, findings, ciState: 'none',
          mergeOutcome: 'blocked',
        }, stageOptions(checkpoint));
        return 'done';
      }
      // The CI and the findings are settled, and the waits of the CI are over: the merge step claims its own.
      await this.write(mission.id, checkpoint.id, {
        ciState: ci.ciState, findings, ciReadAt: null, waitSince: null,
      }, stageOptions(checkpoint));
      return 'done';
    }
    await this.end(mission, checkpoint, {
      outcome: urgent ? 'findings' : 'clean', detail: null, finishedAt: ci.now, findings, ciState: ci.ciState,
    }, stageOptions(checkpoint));
    return 'done';
  }

  /** What the end of a review job does to its checkpoint. Answers the attempt to dispatch next, or null. */
  private async judgeReview(
    mission: MissionRecord, checkpoint: CheckpointRecord, job: FleetJobRecord, now: Date,
  ): Promise<number | null> {
    if (personCancelled(job)) {
      await this.end(mission, checkpoint, { outcome: 'failed', detail: REVIEW_CANCELLED, finishedAt: now },
        stageOptions(checkpoint));
      return null;
    }
    const verdict = job.state === 'COMPLETED'
      ? readReviewVerdict(job.agentResult?.output ?? '', checkpoint.changes)
      : null;
    if (verdict !== null) {
      await this.write(mission.id, checkpoint.id, { findings: verdict, reviewed: true }, stageOptions(checkpoint));
      return null;
    }
    if (checkpoint.reviewAttempt >= MAX_REVIEW_ATTEMPTS) {
      const detail = job.state === 'COMPLETED' ? REVIEW_UNREADABLE : REVIEW_JOB_FAILED;
      await this.end(mission, checkpoint, { outcome: 'failed', detail, finishedAt: now }, stageOptions(checkpoint));
      return null;
    }
    const attempt = checkpoint.reviewAttempt + 1;
    const shifted = await this.write(mission.id, checkpoint.id, { reviewAttempt: attempt, reviewJobId: null },
      stageOptions(checkpoint));
    return shifted ? attempt : null;
  }

  /**
   * Dispatches one review attempt under its key, or adopts the job another pass dispatched under it. The job of the
   * key is looked up before the cap is applied: a review that was paid for is judged, not stopped for budget. The
   * attempt is named in every write, so a delayed pass cannot attach a job over a later attempt.
   */
  private async dispatchReview(mission: MissionRecord, checkpoint: CheckpointRecord, attempt: number): Promise<void> {
    const key = `${checkpoint.id}:${attempt}`;
    const expected: CheckpointUpdateOptions = { reviewed: false, reviewAttempt: attempt, reviewJobId: null };
    const existing = await this.missions.reviewJobId(key);
    if (existing !== null) {
      await this.write(mission.id, checkpoint.id, { reviewJobId: existing }, expected);
      return;
    }
    const dispatchMission = await this.stopAtCap(mission);
    if (dispatchMission === null) return;
    const remaining = new Prisma.Decimal(dispatchMission.costCapUsd).minus(dispatchMission.spentUsd).toNumber();
    let jobId: string;
    try {
      const result = await this.jobs.dispatch(dispatchMission.createdById, dispatchMission.projectId, {
        repoId: dispatchMission.repoId, command: 'AGENT', ref: checkpoint.headSha ?? '', feature: `mission-${dispatchMission.name}`,
        bashMode: 'raw', maxCostUsd: remaining,
        agent: {
          name: REVIEW_AGENT,
          task: buildReviewTask({
            missionName: dispatchMission.name, planPath: dispatchMission.planPath,
            baseSha: checkpoint.baseSha ?? '', headSha: checkpoint.headSha ?? '', changes: checkpoint.changes,
          }),
          ...(dispatchMission.reviewModel !== null ? { model: dispatchMission.reviewModel } : {}),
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
      const other = await this.missions.reviewJobId(key);
      if (other === null) throw error;
      jobId = other;
    }
    await this.write(mission.id, checkpoint.id, { reviewJobId: jobId }, expected);
  }

  /** At the mission's cap, it stops for budget and no review is dispatched. True when nothing may be dispatched. */
  private stopAtCap(mission: MissionRecord): Promise<MissionRecord | null> {
    return this.txManager.run(async () => {
      const current = await this.missions.lockById(mission.id);
      if (!current || current.state !== 'RUNNING') return null;
      if (Number(current.spentUsd) >= Number(current.costCapUsd)) {
        await this.changeState(current, 'PAUSED', { reason: BUDGET_PAUSE });
        return null;
      }
      return current;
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
    if (to === 'STOPPED') {
      await this.notices.record(mission, { kind: 'stopped', reason: stop?.reason ?? null, detail: stop?.detail ?? null });
    }
    if (to === 'PAUSED') {
      await this.notices.record(mission, { kind: 'paused', reason: stop?.reason ?? null, detail: stop?.detail ?? null });
    }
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
   * Ends the checkpoint once, with its audit and activity entries. The ending lands only while the checkpoint is
   * still in the stage the pass found it in (`options`): a delayed pass cannot close a checkpoint another pass has
   * since prepared, reviewed or settled. A failed one pauses the mission in the same transaction: a resume starts a
   * new checkpoint. A merged one is written whatever the mission is doing, and leaves its state alone: the default
   * branch has changed, and that is recorded.
   */
  private async end(
    mission: MissionRecord, checkpoint: CheckpointRecord, finish: CheckpointEnd, options?: CheckpointUpdateOptions,
  ): Promise<void> {
    const merged = finish.mergeOutcome === 'merged';
    await this.txManager.run(async () => {
      const current = await this.missions.lockById(mission.id);
      if (!current || (!merged && current.state !== 'RUNNING')) return;
      if (!(await this.missions.updateCheckpoint(checkpoint.id, finish, options))) return;
      if (finish.outcome === 'failed') {
        const paused = await this.missions.setState(current.id, ['RUNNING'], 'PAUSED', {
          reason: CHECKPOINT_FAILED, detail: finish.detail,
        });
        if (paused) {
          await this.notices.record(current, { kind: 'paused', reason: CHECKPOINT_FAILED, detail: finish.detail });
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
      if (merged) {
        if (checkpoint.prNumber !== null) {
          await this.notices.record(current, { kind: 'merged', prNumber: checkpoint.prNumber });
        }
        await this.audit.record({
          key: 'system.mission.advance', resourceType: 'mission', resourceId: current.id, projectId: current.projectId,
          summary: mergedSummary(checkpoint.number, finish.mergeSha ?? null),
        });
        await this.activity.record({
          actorType: 'SYSTEM', actorId: 'mission', action: 'mission.merged', entityType: 'mission',
          entityId: current.id, projectId: current.projectId,
          payload: {
            missionId: current.id, checkpoint: checkpoint.number, prNumber: checkpoint.prNumber,
            mergeSha: finish.mergeSha ?? null,
          },
        });
      } else if (finish.outcome === 'clean' && finish.detail !== NOTHING_TO_REVIEW && checkpoint.prNumber !== null) {
        await this.notices.record(current, {
          kind: 'to_merge', prNumber: checkpoint.prNumber,
          reason: finish.mergeOutcome === 'blocked' ? finish.detail : null,
        });
      }
      if (finish.outcome !== 'failed' && finish.detail !== NOTHING_TO_REVIEW && checkpoint.prNumber !== null) {
        await this.notices.checkpointEnded(current, checkpoint.id);
      }
      await this.activity.record({
        actorType: 'SYSTEM', actorId: 'mission', action: 'mission.checkpoint_finished', entityType: 'mission',
        entityId: current.id, projectId: current.projectId,
        payload: {
          missionId: current.id, checkpoint: checkpoint.number, outcome: finish.outcome,
          merge: finish.mergeOutcome ?? null,
        },
      });
    });
  }
}

/** The audit entry of a merge, with the merge commit when the forge named one. */
function mergedSummary(number: number, mergeSha: string | null): string {
  return mergeSha === null ? `checkpoint ${number} merged` : `checkpoint ${number} merged as ${mergeSha}`;
}

/** The body says who opened the pull request and who merges it: its phases are not reviewed one by one. */
function pullRequestBody(mission: MissionRecord): string {
  return [
    `Mission \`${mission.name}\` builds \`${mission.planPath}\` on \`${mission.branch}\`.`,
    '',
    'koda opened this pull request. koda reviews the work at checkpoints, not phase by phase, so the commits',
    `pushed to it are the mission's own work in progress. ${mission.mergeAllowed
      ? 'koda merges it after a clean checkpoint with green CI.'
      : 'A person merges it.'}`,
  ].join('\n');
}

/** A person asked for the cancel: a cancel the mission's own stop issued is not theirs. */
function personCancelled(job: FleetJobRecord): boolean {
  return Boolean(job.cancelRequestedById) && job.cancelReason !== MISSION_STOPPED_REASON;
}

/**
 * The compare-and-set predicates of the stage a pass found the checkpoint in. An ending or a write that a delayed
 * pass makes lands only while the checkpoint is still in that stage: an unprepared checkpoint another pass has
 * prepared, a review attempt another pass has advanced or finished, a CI another pass has settled. A snapshot that
 * has not settled its CI also demands that the row has not, so that the update entering the merge step — and an
 * ending a delayed CI pass would make — cannot land on a checkpoint that is already in the merge step. A snapshot in
 * the merge step demands its review alone: with the CI still demanded null no ending of a merged checkpoint would
 * match the row.
 */
function stageOptions(checkpoint: CheckpointRecord): CheckpointUpdateOptions {
  if (checkpoint.headSha === null) return { unprepared: true };
  if (!checkpoint.reviewed) {
    return { reviewed: false, reviewAttempt: checkpoint.reviewAttempt, reviewJobId: checkpoint.reviewJobId };
  }
  if (checkpoint.ciState !== null) return { reviewed: true };
  return { reviewed: true, ciStateNull: true };
}

/** The CI is read at most once in `CI_READ_INTERVAL_MS`, however often the ticker comes round. */
function ciReadDue(checkpoint: CheckpointRecord, now: Date): boolean {
  return checkpoint.ciReadAt === null || now.getTime() - checkpoint.ciReadAt.getTime() >= CI_READ_INTERVAL_MS;
}

/** A repository without CI may still start one: `none` only settles `CI_NONE_SETTLE_MS` after the preparation. */
function ciNoneSettled(checkpoint: CheckpointRecord, now: Date): boolean {
  if (checkpoint.preparedAt === null) return false;
  return now.getTime() - checkpoint.preparedAt.getTime() >= CI_NONE_SETTLE_MS;
}

/** koda's own findings at the end of a checkpoint: the protected files that differ, and the CI that failed. */
function ownFindings(checkpoint: CheckpointRecord, ciState: CiState, failed: readonly string[]): CheckpointFinding[] {
  const protectedOnes: CheckpointFinding[] = checkpoint.violations.map((path) => ({
    severity: 'blocker',
    source: 'protected',
    text: agentLine(`Restore the default branch's version of ${path}.`, FINDING_TEXT_MAX_CHARS),
  }));
  if (ciState !== 'red') return protectedOnes;
  const named = failed.length > 0 ? `CI failed: ${failed.join(', ')}` : 'CI failed.';
  return [...protectedOnes, { severity: 'major', source: 'ci', text: agentLine(named, FINDING_TEXT_MAX_CHARS) }];
}
