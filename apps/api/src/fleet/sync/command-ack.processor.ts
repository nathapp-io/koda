import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { bookkeeping } from '../../action-context/audit-coverage';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { FleetCommandAckResult, FleetCommandType, FleetJobState } from '../../common/enums';
import type { LiveFleetJobEvent } from '../../live/live-event';
import { FleetActivityService } from '../activity/fleet-activity.service';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { FleetApprovalAskStore } from '../approvals/fleet-approval-ask.store';
import { CANCEL_CUTOFF_DETAIL, type CommandAck } from '../common/protocol';
import { canTransition } from '../jobs/job-state';
import { JobTransitionsService } from '../jobs/job-transitions.service';
import { FLEET_JOB_REPOSITORY, IFleetJobRepository } from '../jobs/domain/fleet-job.domain';
import type { FleetJobLiveEvent } from '../jobs/fleet-job-live.publisher';
import { FenceService } from './fence.service';
import { ThreadJobEffects } from '../threads/thread-job-effects';

/** An ack either changed the job (a job live event) or did nothing (plan D263). */
interface Applied { live: FleetJobLiveEvent | null }
const NO_CHANGE: Applied = { live: null };

/** Command acks (spec §3.2, plan D8) and the boot-id reconcile (spec §5.3, C3). */
@Injectable()
export class CommandAckProcessor {
  private readonly logger = new Logger(CommandAckProcessor.name);

  constructor(
    @Inject(FLEET_JOB_REPOSITORY) private readonly repo: IFleetJobRepository,
    private readonly transitions: JobTransitionsService,
    private readonly fence: FenceService,
    private readonly activity: FleetActivityService,
    private readonly approvalAsks: FleetApprovalAskStore,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    private readonly audit: AuditRecorder,
    private readonly threadEffects?: ThreadJobEffects,
  ) {}

  /** One transaction per ack, and a failing ack is logged and skipped, so one bad ack never blocks the rest. */
  async process(runnerId: string, bootId: string, acks: readonly CommandAck[], now: Date): Promise<{ live: FleetJobLiveEvent[] }> {
    const live: FleetJobLiveEvent[] = [];
    for (const ack of acks) {
      try {
        const applied = await this.txManager.run(() => this.processOne(runnerId, bootId, ack, now));
        if (applied.live) live.push(applied.live);
      } catch (error) {
        // Left unacked: the runner re-acks it next sync (review M2).
        this.logger.error(`Ack ${ack.commandId} from runner ${runnerId} failed: ${error instanceof Error ? error.name : 'unknown'}`);
      }
    }
    return { live };
  }

  private async processOne(runnerId: string, bootId: string, ack: CommandAck, now: Date): Promise<Applied> {
    const command = await this.repo.findCommand(ack.commandId);
    if (!command || command.runnerId !== runnerId || command.leaseEpoch !== ack.leaseEpoch) {
      this.logger.warn(`Ignoring ack for unknown or foreign command ${ack.commandId} from runner ${runnerId}`);
      return NO_CHANGE;
    }
    if (command.ackedAt) return NO_CHANGE; // already applied, withdrawn or stale: idempotent
    if (command.type === FleetCommandType.ABANDON) {
      await bookkeeping('runner.command-ack', () => this.repo.ackCommand(command.id, ack.result, now));
      return NO_CHANGE;
    }
    const job = await this.repo.lockById(command.jobId);
    if (!job || !this.fence.holds(job, runnerId, command.leaseEpoch)) {
      const acknowledged = await bookkeeping('runner.command-ack', () => this.repo.ackCommand(command.id, FleetCommandAckResult.STALE, now));
      if (acknowledged && job) await this.fence.abandon(runnerId, job, command.leaseEpoch);
      return NO_CHANGE;
    }
    const acknowledged = await bookkeeping('runner.command-ack', () => this.repo.ackCommand(command.id, ack.result, now));
    if (!acknowledged) return NO_CHANGE;
    if (command.type === FleetCommandType.THREAD_INPUT || command.type === FleetCommandType.THREAD_ANSWER
      || command.type === FleetCommandType.THREAD_PUBLISH || command.type === FleetCommandType.THREAD_STEER) {
      const threadEffects = this.threadEffects;
      if (!threadEffects) return NO_CHANGE;
      const threadEvents = await bookkeeping('thread.input-ack', () => threadEffects.onInputAck(command, ack.result, (ack.detail ?? '').slice(0, 200)));
      // B3: an answer or publish ack can change thread state the open page must see (a decision's delivery outcome is
      // one). thread-steer US-003 adds the messages a rejected input or steer moved. The job itself does not move, so
      // the event carries the thread events and the page refetches the thread instead of waiting for a poll that a
      // live stream has stopped.
      if (!threadEvents.length) return NO_CHANGE;
      return { live: { ...this.jobLive(job, now), threadEvents } };
    }
    const actor = { type: 'RUNNER' as const, id: runnerId };
    const detail = (ack.detail ?? '').slice(0, 200);

    if (command.type === FleetCommandType.APPROVAL_ANSWER) {
      // US-008: delivery is recorded on the fleet link; the job is locked above.
      const { approvalId } = command.payload as { approvalId?: unknown };
      if (typeof approvalId === 'string') {
        const link = await this.approvalAsks.lockByRequest(approvalId);
        if (link) {
          await bookkeeping('runner.command-ack', () => this.approvalAsks.setOutcome(approvalId, { ...(link.outcome ?? {}), delivery: { result: ack.result, detail: ack.detail ? detail : null, at: now.toISOString() } }));
        }
      }
      return NO_CHANGE;
    }

    if (command.type === FleetCommandType.READOPT) {
      if (ack.result === 'ok') {
        await bookkeeping('runner.command-ack', () => this.repo.update(job.id, { runnerBootId: bootId }));
        return NO_CHANGE;
      }
      const r = await this.transitions.apply({ job, to: FleetJobState.CRASHED, by: 'server', now, actor, reason: `readopt rejected: ${detail}` });
      await this.recordTransition(job, r.job);
      return { live: r.live };
    }
    if (ack.result === 'ok') return NO_CHANGE;
    if (command.type === FleetCommandType.ASSIGN && canTransition(job.state, FleetJobState.FAILED, 'runner')) {
      const r = await this.transitions.apply({ job, to: FleetJobState.FAILED, by: 'runner', now, actor, reason: `assign rejected: ${detail}` });
      await this.recordTransition(job, r.job);
      return { live: r.live };
    }
    if (command.type === FleetCommandType.CANCEL && detail === CANCEL_CUTOFF_DETAIL) {
      // The runner still owns the lease. Its upload and terminal reports can arrive in this same sync.
      await this.repo.update(job.id, { cancelRequestedAt: null, cancelRequestedById: null, cancelRequestedByType: null, cancelReason: null });
      await this.audit.record({ key: 'runner.sync', resourceType: 'fleet-job', resourceId: job.id, projectId: job.projectId, summary: 'cancellation refused after the upload cutoff' });
      return { live: this.jobLive(job, now) };
    }
    if (command.type === FleetCommandType.CANCEL && canTransition(job.state, FleetJobState.CANCELLED, 'runner')) {
      const r = await this.transitions.apply({ job, to: FleetJobState.CANCELLED, by: 'runner', now, actor, reason: 'cancel: runner does not hold job' });
      await this.recordTransition(job, r.job);
      return { live: r.live };
    }
    return NO_CHANGE;
  }

  /**
   * A refresh for an acknowledgement that updated job or thread details without transitioning the job.
   */
  private jobLive(job: { id: string; projectId: string; state: string }, now: Date): FleetJobLiveEvent {
    return { id: randomUUID(), type: 'fleet_job', projectId: job.projectId, jobId: job.id, state: job.state, at: now.toISOString() };
  }

  private recordTransition(before: { id: string; projectId: string; state: FleetJobState }, after: { state: FleetJobState }): Promise<void> {
    return this.audit.record({ key: 'runner.sync', resourceType: 'fleet-job', resourceId: before.id, projectId: before.projectId, summary: `${before.state} -> ${after.state}` });
  }

  /**
   * Runs on every sync. Held jobs whose runnerBootId differs from the reported boot (the daemon
   * restarted) get one READOPT each; an ASSIGN never acked is simply re-sent (it is still pending).
   * `rebooted` only decides whether a `runner.rebooted` activity row is written.
   */
  async reconcileBoot(runnerId: string, bootId: string, now: Date, rebooted: boolean): Promise<number> {
    return this.txManager.run(async () => {
      let queued = 0;
      for (const job of await this.repo.findRunnerHeld(runnerId)) {
        if (job.runnerBootId === bootId) continue;
        const pendingAssign = job.state === FleetJobState.ASSIGNED
          ? await this.repo.findPendingCommand({ jobId: job.id, type: FleetCommandType.ASSIGN, leaseEpoch: job.leaseEpoch })
          : null;
        if (pendingAssign) {
          await bookkeeping('runner.boot-reconcile', () => this.repo.update(job.id, { runnerBootId: bootId }));
          continue;
        }
        if (await this.repo.findPendingCommand({ jobId: job.id, type: FleetCommandType.READOPT, leaseEpoch: job.leaseEpoch })) continue;
        await this.repo.createCommand({ runnerId, jobId: job.id, type: FleetCommandType.READOPT, leaseEpoch: job.leaseEpoch, payload: { naxRunId: job.naxRunId } });
        queued += 1;
      }
      if (rebooted || queued > 0) {
        await this.activity.record({
          actorType: 'RUNNER', actorId: runnerId, action: 'runner.rebooted', entityType: 'runner', entityId: runnerId,
          payload: { readopts: queued, at: now.toISOString() },
        });
        await this.audit.record({
          key: 'runner.sync', resourceType: 'fleet-runner', resourceId: runnerId, projectId: null,
          summary: `${rebooted ? 'rebooted, ' : ''}${queued} readopts queued`,
        });
      }
      return queued;
    });
  }
}
