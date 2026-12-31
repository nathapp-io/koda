import { Inject, Injectable, Logger } from '@nestjs/common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { runAsSystemWriter } from '../../action-context/action-context';
import { bookkeeping } from '../../action-context/audit-coverage';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { FleetJobState } from '../../common/enums';
import { FLEET_CFG, type IFleetConfig } from '../../config/fleet.config';
import { SystemWriter } from '../../permissions/system-writer.decorator';
import type { AttentionCheck } from '../dashboard/dashboard.service';
import type { AttentionItem, AttentionKind } from '../dashboard/dashboard.types';
import { OPERATOR_STOPPED_REASON } from '../jobs/cancel-reasons';
import { FLEET_JOB_REPOSITORY, type FleetJobRecord, type IFleetJobRepository } from '../jobs/domain/fleet-job.domain';
// `FleetJobsService` is a value import: the DI token is the class itself.
import { FleetJobsService, type BudgetCancelResult } from '../jobs/fleet-jobs.service';
import { isTerminal } from '../jobs/job-state';
import {
  OPERATOR_ACTION_REPOSITORY,
  type IOperatorActionRepository,
  type OperatorActionRecord,
  type SettledOperatorActionOutcome,
  type StopJobEvidence,
} from './domain/operator-action.domain';

const AUDIT_KEY = 'system.operator.act';
const AUDIT_RESOURCE_TYPE = 'fleet-job';
/** The kind and the switch id of a stop (US-003). */
const STOP_JOB = 'stop_job';
/** The check whose `running` items a stop is started for (US-001). */
const SILENT_CHECK: AttentionKind = 'job_silent';
/** How many pending actions one run settles (spec US-005). */
const PENDING_LIMIT = 100;
/** The bookkeeping reason of the switch row a lock creates (US-003). */
const BOOKKEEPING_REASON = 'fleet.operator-action';

type OperatorActionsConfig = Pick<IFleetConfig, 'jobStopSilentSec' | 'jobSilentErrorSec' | 'runnerCancelSec'>;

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
 * Operator actions US-005: settles the pending actions and starts a stop for each run the operator
 * found silent for longer than its limit.
 *
 * Nothing here runs on its own: `OperatorTicker.run` calls `run` once after its checks, in every run
 * that read the dashboard, so the boot grace and an unreadable dashboard hold the actions back too.
 */
@Injectable()
@SystemWriter('system.operator.act')
export class OperatorActions {
  private readonly logger = new Logger(OperatorActions.name);

  constructor(
    @Inject(OPERATOR_ACTION_REPOSITORY) private readonly actions: IOperatorActionRepository,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    private readonly jobs: FleetJobsService,
    @Inject(FLEET_JOB_REPOSITORY) private readonly jobRepo: Pick<IFleetJobRepository, 'findById' | 'findRepo'>,
    private readonly audit: AuditRecorder,
    @Inject(FLEET_CFG) private readonly config: OperatorActionsConfig,
  ) {}

  /** One run as the `operator` system component; its entries carry this class's own key. */
  run(check: AttentionCheck, on: ReadonlySet<AttentionKind>, now: Date): Promise<void> {
    return runAsSystemWriter(this, () => this.runActions(check, on, now));
  }

  private async runActions(check: AttentionCheck, on: ReadonlySet<AttentionKind>, now: Date): Promise<void> {
    // Settling needs no check to be on: a stop that already started is followed to its end whatever
    // the switches say now (US-011).
    await this.settlePending(now);
    if (!on.has(SILENT_CHECK)) return;
    await this.startStops(check.items, now);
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
      // US-009 settles a restart; this slice knows only a stop.
      if (action.kind !== STOP_JOB) continue;
      try {
        await this.settleStop(action, now);
      } catch (error) {
        this.logger.error(`Operator action ${action.id} could not be settled: ${messageOf(error)}`);
      }
    }
  }

  private async settleStop(action: OperatorActionRecord, now: Date): Promise<void> {
    const outcome = await this.stopOutcome(action, now);
    if (outcome === null) return;
    await this.txManager.run(async () => {
      // A row another run settled meanwhile changes nothing, so it records no entry either.
      if (!(await this.actions.finish(action.id, outcome, now))) return;
      await this.audit.record({
        key: AUDIT_KEY, resourceType: AUDIT_RESOURCE_TYPE, resourceId: action.subjectId, projectId: action.projectId,
        summary: `stop: ${outcome}`,
      });
    });
  }

  /**
   * What the job as it is now makes of a pending stop (spec US-005), the rows in order; null leaves the
   * action pending for a later run.
   */
  private async stopOutcome(action: OperatorActionRecord, now: Date): Promise<SettledOperatorActionOutcome | null> {
    const leaseEpoch = stopLeaseEpochOf(action);
    const job = await this.jobRepo.findById(action.subjectId);
    if (job === null) return 'ended';
    if (job.state === FleetJobState.CANCELLED) return 'stopped';
    // The runner restarted and could not take the hung run over again: the operator still stopped it.
    if (job.state === FleetJobState.CRASHED && job.cancelReason === OPERATOR_STOPPED_REASON) return 'stopped';
    // Taken over by a later attempt of the same job: the hung run this action stopped is not it any more.
    if (!isTerminal(job.state) && job.leaseEpoch > leaseEpoch) return 'stopped';
    if (isTerminal(job.state)) return 'ended';
    return now.getTime() - action.startedAt.getTime() > 2 * this.config.runnerCancelSec * 1000 ? 'not_stopped' : null;
  }
}

/** How long the item's job has been silent, when the item is one a stop starts for; null otherwise. */
function stopSilentSecOf(item: AttentionItem, limitSec: number): number | null {
  if (item.kind !== SILENT_CHECK || item.stage !== 'running') return null;
  const silentSec = item.silentSec;
  if (typeof silentSec !== 'number' || silentSec <= limitSec) return null;
  return silentSec;
}

/** The lease epoch a stop recorded; the stored evidence is JSON no schema constrains, so it is checked. */
function stopLeaseEpochOf(action: OperatorActionRecord): number {
  const evidence = action.evidence as Partial<StopJobEvidence>;
  if (typeof evidence.leaseEpoch !== 'number') {
    throw new Error(`action ${action.id} holds no stop evidence`);
  }
  return evidence.leaseEpoch;
}
