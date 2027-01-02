import { Inject, Injectable, Logger } from '@nestjs/common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { OutboxService } from '@nathapp/nestjs-outbox';
import { runAsSystemWriter } from '../../action-context/action-context';
import { bookkeeping } from '../../action-context/audit-coverage';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { FleetJobState } from '../../common/enums';
import { FLEET_CFG, type IFleetConfig } from '../../config/fleet.config';
import {
  FLEET_OPERATOR_ACTION,
  OPERATOR_ACTION_EVENT_OUTCOMES,
  type FleetOperatorActionPayload,
  type OperatorActionEventOutcome,
} from '../../notifications/fleet/fleet-notification-events';
import { SystemWriter } from '../../permissions/system-writer.decorator';
import type { CiRerunOutcome } from '../ci-runs/ci-run.domain';
import { CiRerunService, type CiRerunSendResult, type PreparedCiRerun } from '../ci-runs/ci-rerun.service';
import type { AttentionCheck } from '../dashboard/dashboard.service';
import type { AttentionItem, AttentionKind } from '../dashboard/dashboard.types';
import { GithubRateLimitedException } from '../git-broker/github-rate-limit';
import { OPERATOR_STOPPED_REASON } from '../jobs/cancel-reasons';
import { FLEET_JOB_REPOSITORY, type FleetJobRecord, type IFleetJobRepository } from '../jobs/domain/fleet-job.domain';
// `FleetJobsService` and `RunnersService` are value imports: the DI token is the class itself.
import { FleetJobsService, type BudgetCancelResult } from '../jobs/fleet-jobs.service';
import { isTerminal } from '../jobs/job-state';
import { RunnersService } from '../runners/runners.service';
import {
  OPERATOR_ACTION_REPOSITORY,
  type IOperatorActionRepository,
  type OperatorActionRecord,
  type RestartRunnerEvidence,
  type RerunCiEvidence,
  type SettledOperatorActionOutcome,
  type StopJobEvidence,
  type StopLeftoversEvidence,
} from './domain/operator-action.domain';

const AUDIT_KEY = 'system.operator.act';
const AUDIT_RESOURCE_TYPE = 'fleet-job';
/** The resource type of a runner's entry: a restart is a fleet runner's action (US-009). */
const AUDIT_RUNNER_RESOURCE_TYPE = 'fleet-runner';
/** The resource type of a CI run's entry (US-008). */
const AUDIT_CI_RUN_RESOURCE_TYPE = 'ci-run';
/** The kind and the switch id of a stop (US-003). */
const STOP_JOB = 'stop_job';
/** The kind and the switch id of a restart (US-003, US-009). */
const RESTART_RUNNER = 'restart_runner';
/** The kind and the switch id of a CI rerun (US-008). */
const RERUN_CI = 'rerun_ci';
/** operator-leftovers US-013: the kind and the switch id of a stop of a finished job's leftovers. */
const STOP_LEFTOVERS = 'stop_leftovers';
/** The check whose `running` items a stop is started for (US-001). */
const SILENT_CHECK: AttentionKind = 'job_silent';
/** The check whose `unresponsive` items a restart is started for (US-002, US-009). */
const UNHEALTHY_CHECK: AttentionKind = 'runner_unhealthy';
/** The check whose `timed_out` items a rerun is started for (US-008). */
const CI_TIMEOUT_CHECK: AttentionKind = 'ci_timed_out';
/** operator-leftovers US-013: the check whose finished jobs' leftovers a stop is started for (US-010). */
const LEFTOVER_CHECK: AttentionKind = 'job_leftover';
/** How long no CI is rerun after GitHub's rate limit: asking every minute would only prolong it. */
const RERUN_LIMIT_HOLD_MS = 15 * 60_000;
/** How many pending actions one run settles (spec US-005). */
const PENDING_LIMIT = 100;
/** US-009: how long a started restart may stay unanswered before it is `not_restarted` (spec: five minutes). */
const RESTART_SETTLE_MS = 5 * 60_000;
/** The bookkeeping reason of the switch row a lock creates (US-003). */
const BOOKKEEPING_REASON = 'fleet.operator-action';

type OperatorActionsConfig = Pick<
  IFleetConfig, 'jobStopSilentSec' | 'jobSilentErrorSec' | 'runnerCancelSec' | 'leftoverStopSec'
>;

/**
 * What finishing an action reads of its record: the fields its notification event and its audit entry are
 * made of. A rerun the same run started has its record written by `create`, so it needs no read back.
 */
type FinishSubject = Pick<
  OperatorActionRecord, 'id' | 'kind' | 'subjectId' | 'subjectName' | 'projectId' | 'evidence'
>;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * A stop whose key already has an action: the cancel, its command and its event this transaction just
 * wrote must not be stored, so it is thrown to roll them back and answered as nothing to do.
 */
class ActionExistsError extends Error {
  constructor(readonly key: string) {
    super(`an action with the key ${key} exists already`);
  }
}

/**
 * operator-leftovers US-013: a leftover stop whose job is not eligible (any more): it is gone, it is not in a
 * terminal state, or it ended too recently to be stopped yet. Nothing is stored and no runner is woken, so it is
 * thrown to roll back the request this transaction just queued and answered as nothing to do — a job that runs
 * on is nobody's leftover.
 */
class LeftoverNotEligibleError extends Error {
  constructor(readonly jobId: string) {
    super(`job ${jobId} is not an eligible finished job`);
  }
}

/**
 * US-009: a restart the runner was already asked for — the oldest ignored cancel predates the last restart —
 * so the request this transaction just stored would be a second restart for one problem. Thrown to roll it back.
 */
class RestartAlreadyAskedError extends Error {
  constructor(readonly runnerId: string, readonly lastRestartAt: Date) {
    super(`runner ${runnerId} was already restarted at ${lastRestartAt.toISOString()}`);
  }
}

/**
 * Operator actions US-005: settles the pending actions and starts a stop for each run the operator
 * found silent for longer than its limit. US-009 adds the restart of a runner that ignored its cancels.
 *
 * Nothing here runs on its own: `OperatorTicker.run` calls `run` once after its checks, in every run
 * that read the dashboard, so the boot grace and an unreadable dashboard hold the actions back too.
 */
@Injectable()
@SystemWriter('system.operator.act')
export class OperatorActions {
  private readonly logger = new Logger(OperatorActions.name);
  /** No rerun is prepared before this moment: GitHub's rate limit was reached. In memory (one API instance). */
  private rerunsHeldUntilMs = 0;

  constructor(
    @Inject(OPERATOR_ACTION_REPOSITORY) private readonly actions: IOperatorActionRepository,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    private readonly jobs: FleetJobsService,
    // `lockById`: a stop is settled against the job row as the settlement transaction locked it (review B5).
    // `findById`: a leftover stop reads its job without a lock, after the lock on the runner's row (US-013).
    @Inject(FLEET_JOB_REPOSITORY) private readonly jobRepo: Pick<IFleetJobRepository, 'lockById' | 'findRepo' | 'findById'>,
    private readonly audit: AuditRecorder,
    @Inject(FLEET_CFG) private readonly config: OperatorActionsConfig,
    private readonly runners: RunnersService,
    private readonly outbox: OutboxService,
    private readonly ciReruns: CiRerunService,
  ) {}

  /** One run as the `operator` system component; its entries carry this class's own key. */
  run(check: AttentionCheck, on: ReadonlySet<AttentionKind>, now: Date): Promise<void> {
    return runAsSystemWriter(this, () => this.runActions(check, on, now));
  }

  private async runActions(check: AttentionCheck, on: ReadonlySet<AttentionKind>, now: Date): Promise<void> {
    // Settling needs no check to be on: an action that already started is followed to its end whatever
    // the switches say now (US-011).
    await this.settlePending(now);
    if (on.has(SILENT_CHECK)) await this.startStops(check.items, now);
    // US-009: the restarts follow the stops, so a runner the operator just asked to stop is not restarted
    // in the same run.
    if (on.has(UNHEALTHY_CHECK)) await this.startRestarts(check.items, now);
    // US-008: a run that merely ran out of time is rerun last, after everything that stops or restarts.
    if (on.has(CI_TIMEOUT_CHECK)) await this.startReruns(check.items, now);
    // operator-leftovers US-013: what a finished job left behind is stopped after all of the above.
    if (on.has(LEFTOVER_CHECK)) await this.startLeftoverStops(check.items, now);
  }

  /** One stop per silent item, each in a transaction of its own: a failure leaves the others alone. */
  private async startStops(items: readonly AttentionItem[], now: Date): Promise<void> {
    const limitSec = Math.max(this.config.jobStopSilentSec, this.config.jobSilentErrorSec);
    const silentBefore = new Date(now.getTime() - limitSec * 1000);

    for (const item of items) {
      const silentSec = stopSilentSecOf(item, limitSec);
      if (silentSec === null) continue;
      try {
        await this.startStop(item, silentSec, silentBefore, now);
      } catch (error) {
        this.logger.error(`Operator stop of job ${item.subjectId} failed: ${messageOf(error)}`);
      }
    }
  }

  /** One restart per unresponsive runner, each in a transaction of its own: a failure leaves the others alone. */
  private async startRestarts(items: readonly AttentionItem[], now: Date): Promise<void> {
    const ignoredBefore = new Date(now.getTime() - this.config.runnerCancelSec * 1000);

    for (const item of items) {
      if (!isUnresponsiveRunner(item)) continue;
      try {
        await this.startRestart(item.subjectId, ignoredBefore, now);
      } catch (error) {
        this.logger.error(`Operator restart of runner ${item.subjectId} failed: ${messageOf(error)}`);
      }
    }
  }

  /**
   * One restart, in a transaction of its own: lock the action's switch, ask for the request (which locks the
   * runner's row and stamps it), store the pending action and record it. A cancel that was already ignored at
   * the last restart of that runner, or an action that exists already, rolls all of it back — no restart request
   * is stored (US-009).
   */
  private async startRestart(runnerId: string, ignoredBefore: Date, now: Date): Promise<void> {
    let started: boolean;
    try {
      started = await this.txManager.run(async () => {
        // The row the lock creates is bookkeeping: nobody knows yet whether an entry follows it.
        const enabled = await bookkeeping(BOOKKEEPING_REASON, () => this.actions.lockSwitch(RESTART_RUNNER));
        if (!enabled) return false;

        const restart = await this.runners.requestOperatorRestart(runnerId, ignoredBefore, now);
        if (restart === null) return false;

        // Never twice for one problem: a cancel ignored at the last restart is not a new one. Read after the
        // runner's row is locked, so a restart another run started cannot slip between the read and the write.
        const lastRestartAt = await this.actions.lastRestartAt(runnerId);
        if (lastRestartAt !== null && lastRestartAt.getTime() >= restart.oldestCancelAt.getTime()) {
          throw new RestartAlreadyAskedError(runnerId, lastRestartAt);
        }

        const key = `${RESTART_RUNNER}:${runnerId}:${restart.oldestCancelAt.toISOString()}`;
        const created = await this.actions.create({
          kind: RESTART_RUNNER,
          key,
          subjectId: runnerId,
          subjectName: restart.name,
          projectId: null,
          evidence: { ignoredCancels: restart.ignoredCancels, bootId: restart.bootId },
          startedAt: now,
        });
        // The request this transaction just stamped is rolled back with the throw, so a runner whose restart
        // already has an action is not asked again.
        if (created === null) throw new ActionExistsError(key);

        // Review B4: the watermark outlives the action log's retention, so the same ignored cancel is not
        // restarted again after this row is purged. Written after the dedup read above, so this restart does
        // not disqualify itself.
        await this.runners.recordRestartStarted(runnerId, now);
        await this.audit.record({
          key: AUDIT_KEY, resourceType: AUDIT_RUNNER_RESOURCE_TYPE, resourceId: runnerId, projectId: null,
          summary: 'restart requested',
        });
        return true;
      });
    } catch (error) {
      // A refusal is not a failure: the runner already had its restart for this problem.
      if (error instanceof RestartAlreadyAskedError || error instanceof ActionExistsError) return;
      throw error;
    }
    // Only after the commit: a rolled-back request must not wake the runner.
    if (started) this.runners.wakeRunner(runnerId);
  }

  /**
   * US-008: one rerun per stored timeout at its first attempt that nothing blocked, each in a transaction of
   * its own: a failure leaves the others alone. While the switch is off nothing of `CiRerunService` is called
   * at all — not even a read of GitHub — so the switch is read before the first `prepare`.
   */
  private async startReruns(items: readonly AttentionItem[], now: Date): Promise<void> {
    const timeouts = items.filter(isTimedOutRun);
    if (timeouts.length === 0 || now.getTime() < this.rerunsHeldUntilMs) return;
    if (!await this.rerunSwitchOn()) return;

    for (const item of timeouts) {
      try {
        await this.startRerun(item.subjectId, now);
      } catch (error) {
        if (error instanceof GithubRateLimitedException) this.rerunsHeldUntilMs = now.getTime() + RERUN_LIMIT_HOLD_MS;
        this.logger.error(`Operator CI rerun of ${item.subjectId} failed: ${messageOf(error)}`);
      }
      // The runs behind this one meet the same limit; they are still there when it has passed.
      if (now.getTime() < this.rerunsHeldUntilMs) return;
    }
  }

  /** Whether the switch `rerun_ci` is on; a kind without a row is on, as `listSwitches` answers it. */
  private async rerunSwitchOn(): Promise<boolean> {
    const switches = await this.actions.listSwitches();
    return switches.find((row) => row.id === RERUN_CI)?.enabled ?? true;
  }

  /**
   * US-008: one rerun. `prepare` reads GitHub before anything is written; the row is then claimed, the action
   * stored and recorded in a transaction of its own, and only once that committed is GitHub asked. A crash
   * between the commit and the call loses the rerun and never doubles it, and a call that rejects leaves the
   * action pending, because GitHub may have taken the request. US-009: a rerun GitHub refused outright is
   * finished as `not_rerun` at once, because it will never land. A rerun GitHub put off with a rate limit
   * is withdrawn instead, so a later run asks again.
   */
  private async startRerun(rowId: string, now: Date): Promise<void> {
    const prepared = await this.ciReruns.prepare(rowId);
    if (prepared === null) return;

    let started: { prepared: PreparedCiRerun; action: FinishSubject } | null;
    try {
      started = await this.txManager.run(async () => {
        // The row the lock creates is bookkeeping: nobody knows yet whether an entry follows it.
        const enabled = await bookkeeping(BOOKKEEPING_REASON, () => this.actions.lockSwitch(RERUN_CI));
        if (!enabled) return null;
        // Stamps the row: a second run finds it claimed and reads nothing of GitHub for it (US-007).
        if (!await this.ciReruns.claim(prepared.id, now)) return null;

        const key = `${RERUN_CI}:${prepared.id}`;
        const created = await this.actions.create({
          kind: RERUN_CI,
          key,
          subjectId: prepared.id,
          subjectName: prepared.subjectName,
          projectId: prepared.projectId,
          evidence: rerunEvidenceOf(prepared),
          startedAt: now,
        });
        // An action with this key exists already: the claim this transaction made is rolled back with the
        // throw, so the row keeps its `rerunRequestedAt` as it was.
        if (created === null) throw new ActionExistsError(key);

        await this.audit.record({
          key: AUDIT_KEY, resourceType: AUDIT_CI_RUN_RESOURCE_TYPE, resourceId: prepared.id,
          projectId: prepared.projectId, summary: 'rerun requested',
        });
        return { prepared, action: rerunActionOf(created, prepared) };
      });
    } catch (error) {
      if (error instanceof ActionExistsError) return;
      throw error;
    }
    // Only after the commit: a rolled-back rerun must not be sent, and a sent one that was never stored
    // would be a rerun nobody can follow.
    if (started === null) return;
    let sent: CiRerunSendResult;
    try {
      sent = await this.ciReruns.send(started.prepared);
    } catch (error) {
      // GitHub may have taken the request: the action stays pending for a later pass to settle (US-009).
      this.logger.error(`Operator CI rerun of ${started.prepared.id} could not be sent: ${messageOf(error)}`);
      return;
    }
    if (sent === 'refused') await this.finishRerun(started.action, 'not_rerun', now);
    if (sent === 'rate_limited') await this.withdrawRerun(started.action, started.prepared, now);
  }

  /**
   * Takes back a rerun GitHub certainly did not take: the action and the claim of the row go together, so the
   * next run starts from the beginning. An action another run settled meanwhile keeps its claim.
   */
  private async withdrawRerun(action: FinishSubject, prepared: PreparedCiRerun, claimedAt: Date): Promise<void> {
    this.rerunsHeldUntilMs = claimedAt.getTime() + RERUN_LIMIT_HOLD_MS;
    this.logger.warn(`Operator CI rerun of ${prepared.id} waits: GitHub's rate limit is reached`);
    await this.txManager.run(async () => {
      const discarded = await bookkeeping(BOOKKEEPING_REASON, () => this.actions.discard(action.id));
      if (!discarded) return;
      await this.ciReruns.release(prepared.id, claimedAt);
      await this.audit.record({
        key: AUDIT_KEY, resourceType: AUDIT_CI_RUN_RESOURCE_TYPE, resourceId: prepared.id,
        projectId: prepared.projectId, summary: 'rerun withdrawn: rate limited',
      });
    });
  }

  /**
   * operator-leftovers US-013: one stop of leftovers per finished job the runner reported at least
   * `leftoverStopSec` ago, each in a transaction of its own: a failure leaves the others alone.
   */
  private async startLeftoverStops(items: readonly AttentionItem[], now: Date): Promise<void> {
    const stopBefore = new Date(now.getTime() - this.config.leftoverStopSec * 1000);

    for (const item of items) {
      if (!isLeftoverToStop(item, stopBefore)) continue;
      try {
        await this.startLeftoverStop(item, stopBefore, now);
      } catch (error) {
        this.logger.error(`Operator leftover stop of job ${item.subjectId} failed: ${messageOf(error)}`);
      }
    }
  }

  /**
   * US-013: one leftover stop, in a transaction of its own: lock the action's switch, queue the request on
   * the runner (which locks its row and stamps it), read the job, store the pending action and record it.
   * Whatever this transaction wrote is rolled back when the switch is off, the runner has no report, the
   * job is not finished any more or an action with the key exists already. Only a committed stop wakes the
   * runner — the one the item names, which needs no read back.
   */
  private async startLeftoverStop(item: AttentionItem, stopBefore: Date, now: Date): Promise<void> {
    const runnerId = item.runnerId;
    if (runnerId === undefined) return;
    let stopped: string | null;
    try {
      stopped = await this.txManager.run(async () => {
        // The row the lock creates is bookkeeping: nobody knows yet whether an entry follows it.
        const enabled = await bookkeeping(BOOKKEEPING_REASON, () => this.actions.lockSwitch(STOP_LEFTOVERS));
        if (!enabled) return null;

        const request = await this.runners.requestLeftoverStop(runnerId, item.subjectId, now);
        if (request === null) return null;

        // Read after the runner's row is locked and without a lock of its own: the order of locks is runner
        // before job, and the runner checks its report again before every signal.
        const job = await this.jobRepo.findById(item.subjectId);
        if (job === null || !isTerminal(job.state)) throw new LeftoverNotEligibleError(item.subjectId);
        // Review B5: the delay is measured on the job as it is here, not on the dashboard's snapshot. A retry
        // that started and ended between the read of the dashboard and this transaction is an attempt of its
        // own with a lease epoch of its own, and its leftovers are a new case rather than these.
        if (job.finishedAt === null || job.finishedAt.getTime() > stopBefore.getTime()) {
          throw new LeftoverNotEligibleError(item.subjectId);
        }

        const key = `${STOP_LEFTOVERS}:${runnerId}:${job.id}:${job.leaseEpoch}`;
        const created = await this.actions.create({
          kind: STOP_LEFTOVERS,
          key,
          subjectId: job.id,
          subjectName: job.feature,
          projectId: job.projectId,
          evidence: await this.leftoverEvidence(runnerId, job, request),
          startedAt: now,
        });
        // Leftovers of one attempt are stopped once: the request this transaction queued is rolled back
        // with the throw, so a runner whose stop has an action is not asked twice.
        if (created === null) throw new ActionExistsError(key);

        await this.audit.record({
          key: AUDIT_KEY, resourceType: AUDIT_RESOURCE_TYPE, resourceId: job.id, projectId: job.projectId,
          summary: 'leftover stop requested',
        });
        return runnerId;
      });
    } catch (error) {
      // A refusal is not a failure: nothing to stop, or the stop of that attempt exists already.
      if (error instanceof ActionExistsError || error instanceof LeftoverNotEligibleError) return;
      throw error;
    }
    // Only after the commit: a rolled-back request must not wake the runner.
    if (stopped !== null) this.runners.wakeRunner(stopped);
  }

  /** What the leftover stop recorded: the runner that reported it, the attempt, the repo and the report. */
  private async leftoverEvidence(
    runnerId: string, job: FleetJobRecord, request: { name: string; processes: number; programs: string[] },
  ): Promise<StopLeftoversEvidence> {
    const repo = await this.jobRepo.findRepo(job.repoId);
    return {
      runnerId,
      runnerName: request.name,
      leaseEpoch: job.leaseEpoch,
      // The repo row is gone only when it was purged; the id still names the job's repository.
      repo: repo ? `${repo.owner}/${repo.name}` : job.repoId,
      processes: request.processes,
      programs: request.programs,
    };
  }

  /**
   * One stop, in a transaction of its own: lock the action's switch, ask for the cancel, store the
   * pending action and record it. An action that exists already rolls all of it back.
   */
  private async startStop(
    item: AttentionItem, silentSec: number, silentBefore: Date, now: Date,
  ): Promise<void> {
    let cancellation: BudgetCancelResult | null = null;
    try {
      cancellation = await this.txManager.run(async () => {
        // The row the lock creates is bookkeeping: nobody knows yet whether an entry follows it.
        const enabled = await bookkeeping(BOOKKEEPING_REASON, () => this.actions.lockSwitch(STOP_JOB));
        if (!enabled) return null;

        const stopped = await this.jobs.cancelForOperator(item.subjectId, silentBefore, now);
        if (stopped === null) return null;

        const job = stopped.job;
        const key = `${STOP_JOB}:${job.id}:${job.leaseEpoch}`;
        const created = await this.actions.create({
          kind: STOP_JOB,
          key,
          subjectId: job.id,
          subjectName: job.feature,
          projectId: job.projectId,
          evidence: await this.stopEvidence(job, silentSec),
          startedAt: now,
        });
        // A key that exists already — the runner refused the first cancel because the run was already
        // uploading: the cancel this transaction wrote is rolled back with the throw, and nothing the
        // cancel produced is published.
        if (created === null) throw new ActionExistsError(key);

        await this.audit.record({
          key: AUDIT_KEY, resourceType: AUDIT_RESOURCE_TYPE, resourceId: job.id, projectId: job.projectId,
          summary: 'stop requested',
        });
        return stopped.cancellation;
      });
    } catch (error) {
      if (error instanceof ActionExistsError) return;
      throw error;
    }
    // Only after the commit: a rolled-back cancel must not wake a runner or publish a live event.
    if (cancellation !== null) this.jobs.publishCancellation(cancellation);
  }

  /** What the stop recorded: the silence then, the lease epoch of the key, and who asked for the job. */
  private async stopEvidence(job: FleetJobRecord, silentSec: number): Promise<StopJobEvidence> {
    const repo = await this.jobRepo.findRepo(job.repoId);
    return {
      silentSec,
      leaseEpoch: job.leaseEpoch,
      // The repo row is gone only when it was purged; the id still names the job's repository.
      repo: repo ? `${repo.owner}/${repo.name}` : job.repoId,
      requestedById: job.requestedById,
      requestedByType: job.requestedByType ?? 'USER',
    };
  }

  /** The pending actions as `findPending` answers them, each settled in a transaction of its own. */
  private async settlePending(now: Date): Promise<void> {
    const pending = await this.actions.findPending(PENDING_LIMIT);
    for (const action of pending) {
      try {
        if (action.kind === STOP_JOB) await this.settleStop(action, now);
        else if (action.kind === RESTART_RUNNER) await this.settleRestart(action, now);
        else if (action.kind === RERUN_CI) await this.settleRerun(action, now);
        else if (action.kind === STOP_LEFTOVERS) await this.settleLeftoverStop(action, now);
      } catch (error) {
        this.logger.error(`Operator action ${action.id} could not be settled: ${messageOf(error)}`);
      }
    }
  }

  /**
   * Review B5: the job is read and evaluated inside this transaction, under its row lock, so a cancel that lands
   * between the read and the finish is settled as the stop it is instead of as a failure nobody had.
   */
  private async settleStop(action: OperatorActionRecord, now: Date): Promise<void> {
    const leaseEpoch = stopLeaseEpochOf(action);
    await this.txManager.run(async () => {
      const job = await this.jobRepo.lockById(action.subjectId);
      const outcome = stopOutcomeOf(job, leaseEpoch, action.startedAt, now, this.config.runnerCancelSec);
      if (outcome === null) return;
      // A row another run settled meanwhile changes nothing, so it records no entry either.
      if (!(await this.actions.finish(action.id, outcome, now))) return;
      // US-010: the outcome commits with its notification event, in the transaction that settles it.
      await this.recordOperatorEvent(action, outcome);
      await this.audit.record({
        key: AUDIT_KEY, resourceType: AUDIT_RESOURCE_TYPE, resourceId: action.subjectId, projectId: action.projectId,
        summary: `stop: ${outcome}`,
      });
    });
  }

  /**
   * US-009: a pending restart, settled in a transaction of its own with one entry of the runner's action. Review
   * B5: the runner is read under its row lock inside this transaction, so a boot that arrives at the timeout
   * boundary is the boot the outcome is decided on.
   */
  private async settleRestart(action: OperatorActionRecord, now: Date): Promise<void> {
    const bootId = restartBootIdOf(action);
    await this.txManager.run(async () => {
      const runner = await this.runners.restartState(action.subjectId);
      const outcome = restartOutcomeOf(runner, bootId, action.startedAt, now);
      if (outcome === null) return;
      // A row another run settled meanwhile changes nothing, so it records no entry either.
      if (!(await this.actions.finish(action.id, outcome, now))) return;
      // The runner never got the request: nothing is left on its row for a later sync to deliver. Only the
      // request this action stamped is cleared: a request for a later cancel stays where it is (review B3).
      if (outcome === 'not_restarted') await this.runners.clearRestartRequest(action.subjectId, action.startedAt);
      // US-010: the failure commits with its notification event, in the transaction that settles it.
      await this.recordOperatorEvent(action, outcome);
      await this.audit.record({
        key: AUDIT_KEY, resourceType: AUDIT_RUNNER_RESOURCE_TYPE, resourceId: action.subjectId, projectId: null,
        summary: `restart: ${outcome}`,
      });
    });
  }

  /**
   * operator-leftovers US-014: runner state is locked first, then the job is read without a lock. Each stop
   * settles independently so a failure rolls back its outcome and request cleanup without blocking the next.
   */
  private async settleLeftoverStop(action: OperatorActionRecord, now: Date): Promise<void> {
    const evidence = leftoverStopEvidenceOf(action);
    await this.txManager.run(async () => {
      const runner = await this.runners.leftoverState(evidence.runnerId, action.subjectId);
      const job = await this.jobRepo.findById(action.subjectId);
      const outcome = leftoverStopOutcomeOf(job, runner, evidence.leaseEpoch, action.startedAt, now);
      if (outcome === null) return;
      if (!(await this.actions.finish(action.id, outcome, now))) return;
      if (outcome === 'ended' || outcome === 'not_cleaned') {
        await this.runners.clearLeftoverStop(evidence.runnerId, action.subjectId);
      }
      await this.recordOperatorEvent(action, outcome);
      await this.audit.record({
        key: AUDIT_KEY, resourceType: AUDIT_RESOURCE_TYPE, resourceId: action.subjectId, projectId: action.projectId,
        summary: `leftover stop: ${outcome}`,
      });
    });
  }

  /**
   * US-009: a pending rerun, settled in a transaction of its own from what the poller stored — never from a
   * call to GitHub, so a repository that cannot be read leaves the action pending, for a day.
   */
  private async settleRerun(action: OperatorActionRecord, now: Date): Promise<void> {
    const outcome = await this.ciReruns.outcome(action.subjectId, action.startedAt, now);
    if (outcome === null) return;
    await this.finishRerun(action, outcome, now);
  }

  /**
   * US-009: one settled rerun, in a transaction of its own: `finish`, the action's event and one entry of the
   * CI run. The rerun GitHub refused at once takes this same path.
   */
  private async finishRerun(action: FinishSubject, outcome: CiRerunOutcome, now: Date): Promise<void> {
    await this.txManager.run(async () => {
      // A row another run settled meanwhile changes nothing, so it records no entry either.
      if (!(await this.actions.finish(action.id, outcome, now))) return;
      // US-010: the failure commits with its notification event, in the transaction that settles it.
      await this.recordOperatorEvent(action, outcome);
      await this.audit.record({
        key: AUDIT_KEY, resourceType: AUDIT_CI_RUN_RESOURCE_TYPE, resourceId: action.subjectId,
        projectId: action.projectId, summary: `rerun: ${outcome}`,
      });
    });
  }

  /**
   * US-010: the settled action a person hears about, recorded in this transaction. The outcomes nobody
   * needs to hear about — `ended` and `restarted` — record nothing.
   */
  private async recordOperatorEvent(action: FinishSubject, outcome: SettledOperatorActionOutcome): Promise<void> {
    if (!notifiesOutcome(outcome)) return;
    await this.outbox.record({
      type: FLEET_OPERATOR_ACTION,
      payload: operatorActionPayload(action, outcome),
      metadata: { projectId: action.projectId, eventId: action.id },
    });
  }
}

/**
 * What the runner as it is now makes of a pending restart (spec US-009), the rows in order; null leaves the
 * action pending for a later run. The runner is the row as the settlement transaction locked it.
 */
function restartOutcomeOf(
  runner: { bootId: string } | null, bootId: string, startedAt: Date, now: Date,
): SettledOperatorActionOutcome | null {
  // A different boot id is the restart itself: it settled the moment the runner came back.
  if (runner !== null && runner.bootId !== bootId) return 'restarted';
  if (runner === null) return 'not_restarted';
  return now.getTime() - startedAt.getTime() > RESTART_SETTLE_MS ? 'not_restarted' : null;
}

/**
 * What the job as it is now makes of a pending stop (spec US-005), the rows in order; null leaves the action
 * pending for a later run. The job is the row as the settlement transaction locked it.
 */
function stopOutcomeOf(
  job: FleetJobRecord | null, leaseEpoch: number, startedAt: Date, now: Date, runnerCancelSec: number,
): SettledOperatorActionOutcome | null {
  if (job === null) return 'ended';
  if (job.state === FleetJobState.CANCELLED) return 'stopped';
  // The runner restarted and could not take the hung run over again: the operator still stopped it.
  if (job.state === FleetJobState.CRASHED && job.cancelReason === OPERATOR_STOPPED_REASON) return 'stopped';
  // Taken over by a later attempt of the same job: the hung run this action stopped is not it any more.
  if (!isTerminal(job.state) && job.leaseEpoch > leaseEpoch) return 'stopped';
  if (isTerminal(job.state)) return 'ended';
  return now.getTime() - startedAt.getTime() > 2 * runnerCancelSec * 1000 ? 'not_stopped' : null;
}

/** How long the item's job has been silent, when the item is one a stop starts for; null otherwise. */
function stopSilentSecOf(item: AttentionItem, limitSec: number): number | null {
  if (item.kind !== SILENT_CHECK || item.stage !== 'running') return null;
  const silentSec = item.silentSec;
  if (typeof silentSec !== 'number' || silentSec <= limitSec) return null;
  return silentSec;
}

/**
 * operator-leftovers US-013: whether the item is a finished job whose leftovers the operator stops — a
 * `job_leftover` item that names its runner and ended at least `stopBefore` ago.
 */
function isLeftoverToStop(item: AttentionItem, stopBefore: Date): boolean {
  if (item.kind !== LEFTOVER_CHECK || item.runnerId === undefined) return false;
  // `since` of a leftover item is the job's `finishedAt`; one without it names no end to measure from.
  if (item.since === null) return false;
  const endedAt = new Date(item.since).getTime();
  return Number.isFinite(endedAt) && endedAt <= stopBefore.getTime();
}

/** Whether the item is a runner the operator restarts (US-009): unhealthy because it ignores its cancels. */
function isUnresponsiveRunner(item: AttentionItem): boolean {
  if (item.kind !== UNHEALTHY_CHECK) return false;
  return (item.conditions ?? []).some((condition) => condition.type === 'unresponsive');
}

/**
 * Whether the item is a CI run the operator may rerun (US-008): still at its first attempt, and stopped by
 * nothing — a job that really failed or a person who cancelled the run is nobody's to rerun.
 */
function isTimedOutRun(item: AttentionItem): boolean {
  if (item.kind !== CI_TIMEOUT_CHECK) return false;
  const run = item.ciRun;
  return run !== undefined && run.state === 'timed_out' && run.blockedBy === null;
}

/** What the rerun recorded: the run and the jobs GitHub was asked to try again — nothing of the token. */
function rerunEvidenceOf(prepared: PreparedCiRerun): RerunCiEvidence {
  return { repo: prepared.repo, prNumber: prepared.prNumber, url: prepared.url, jobs: [...prepared.jobs] };
}

/** The lease epoch a stop recorded; the stored evidence is JSON no schema constrains, so it is checked. */
function stopLeaseEpochOf(action: OperatorActionRecord): number {
  const evidence = action.evidence as Partial<StopJobEvidence>;
  if (typeof evidence.leaseEpoch !== 'number') {
    throw new Error(`action ${action.id} holds no stop evidence`);
  }
  return evidence.leaseEpoch;
}

/** The attempt and runner a leftover stop recorded; stored evidence is JSON, so it is checked. */
function leftoverStopEvidenceOf(action: OperatorActionRecord): StopLeftoversEvidence {
  const evidence = action.evidence as Partial<StopLeftoversEvidence>;
  if (typeof evidence.runnerId !== 'string' || typeof evidence.leaseEpoch !== 'number') {
    throw new Error(`action ${action.id} holds no leftover stop evidence`);
  }
  return evidence as StopLeftoversEvidence;
}

/** The pending leftover stop outcome; rows are evaluated in the story's specified order. */
function leftoverStopOutcomeOf(
  job: FleetJobRecord | null,
  runner: { reportedAt: Date | null; present: boolean } | null,
  leaseEpoch: number,
  startedAt: Date,
  now: Date,
): SettledOperatorActionOutcome | null {
  if (job === null || !isTerminal(job.state) || job.leaseEpoch !== leaseEpoch) return 'ended';
  if (runner === null) return 'not_cleaned';
  if (runner.reportedAt !== null && runner.reportedAt.getTime() > startedAt.getTime() && !runner.present) return 'cleaned';
  return now.getTime() - startedAt.getTime() > 5 * 60_000 ? 'not_cleaned' : null;
}

/** The boot id a restart recorded; the stored evidence is JSON no schema constrains, so it is checked. */
function restartBootIdOf(action: OperatorActionRecord): string {
  const evidence = action.evidence as Partial<RestartRunnerEvidence>;
  if (typeof evidence.bootId !== 'string') {
    throw new Error(`action ${action.id} holds no restart evidence`);
  }
  return evidence.bootId;
}

/** US-010: whether a settled outcome is one a person hears about; `ended` and `restarted` are not. */
function notifiesOutcome(outcome: SettledOperatorActionOutcome): outcome is OperatorActionEventOutcome {
  return (OPERATOR_ACTION_EVENT_OUTCOMES as readonly string[]).includes(outcome);
}

/**
 * US-009: the action a rerun just stored, as finishing it reads it — what `create` wrote, without reading the
 * row back for a finish that may follow at once.
 */
function rerunActionOf(id: string, prepared: PreparedCiRerun): FinishSubject {
  return {
    id,
    kind: RERUN_CI,
    subjectId: prepared.id,
    subjectName: prepared.subjectName,
    projectId: prepared.projectId,
    evidence: rerunEvidenceOf(prepared),
  };
}

/**
 * US-010: what the notification event carries. A stop names its project, repo and requester; a restart is
 * about a runner, which belongs to no project, so those four are null.
 */
function operatorActionPayload(
  action: FinishSubject, outcome: OperatorActionEventOutcome,
): FleetOperatorActionPayload {
  if (action.kind === RESTART_RUNNER) {
    return {
      actionId: action.id, kind: action.kind, outcome, subjectId: action.subjectId, subjectName: action.subjectName,
      projectId: null, repo: null, requestedById: null, requestedByType: null, runner: null,
    };
  }
  if (action.kind === STOP_LEFTOVERS) {
    const evidence = action.evidence as Partial<StopLeftoversEvidence>;
    if (typeof evidence.repo !== 'string' || typeof evidence.runnerName !== 'string') {
      throw new Error(`action ${action.id} holds no leftover stop evidence`);
    }
    return {
      actionId: action.id, kind: action.kind, outcome, subjectId: action.subjectId, subjectName: action.subjectName,
      projectId: action.projectId, repo: evidence.repo, requestedById: null, requestedByType: null, runner: evidence.runnerName,
    };
  }
  if (action.kind === RERUN_CI) {
    const evidence = action.evidence as Partial<RerunCiEvidence>;
    if (typeof evidence.repo !== 'string') throw new Error(`action ${action.id} holds no rerun CI evidence`);
    return {
      actionId: action.id, kind: action.kind, outcome, subjectId: action.subjectId, subjectName: action.subjectName,
      projectId: action.projectId, repo: evidence.repo, requestedById: null, requestedByType: null, runner: null,
    };
  }
  const evidence = action.evidence as Partial<StopJobEvidence>;
  if (typeof evidence.repo !== 'string' || typeof evidence.requestedById !== 'string') {
    throw new Error(`action ${action.id} holds no stop evidence`);
  }
  return {
    actionId: action.id, kind: action.kind, outcome, subjectId: action.subjectId, subjectName: action.subjectName,
    projectId: action.projectId, repo: evidence.repo,
    requestedById: evidence.requestedById, requestedByType: evidence.requestedByType === 'AGENT' ? 'AGENT' : 'USER', runner: null,
  };
}
