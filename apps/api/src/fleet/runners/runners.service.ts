import { Inject, Injectable } from '@nestjs/common';
import { NotFoundAppException } from '@nathapp/nestjs-common';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import type { IPageOption } from '@nathapp/nestjs-common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import type { IPageResult } from '@nathapp/nestjs-data';
import { remapPage } from '../../common/dto/koda-page.query';
import { FleetJobState } from '../../common/enums';
import { FleetActivityService } from '../activity/fleet-activity.service';
import { readCapabilities } from '../dashboard/dashboard-view';
import { FLEET_JOB_REPOSITORY, type FleetJobRecord, type IFleetJobRepository } from '../jobs/domain/fleet-job.domain';
import { IRunnerRepository, RUNNER_REPOSITORY, RunnerPatch } from './domain/runner.domain';
import { FLEET_CFG, IFleetConfig } from '../../config/fleet.config';
import { RunnerDto, RunnerView } from './dto/runner.dto';
import { RunnerSummaryDto, type RunnerSummaryThreadBackends } from './dto/runner-summary.dto';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { fieldsSummary } from '../../audit/audit-summary';
import { FleetJobsService } from '../jobs/fleet-jobs.service';
import { FleetJobLivePublisher } from '../jobs/fleet-job-live.publisher';
import { RunnerNotifier } from '../jobs/runner-notifier';
import { isRunnerOnline } from '../common/runner-online';
import type { JobLeftovers } from '../common/protocol';

/** A runner report is actionable for five minutes after the sync that stored it. */
export const LEFTOVER_REPORT_TTL_MS = 5 * 60_000;

/**
 * operator-actions US-009: what a restart the operator asked for answers. The name and the boot id are what
 * the action records; the oldest ignored cancel is half of its dedup key.
 */
export interface OperatorRestart {
  name: string;
  bootId: string;
  ignoredCancels: number;
  oldestCancelAt: Date;
}

/**
 * operator-leftovers US-011: the entry a stored runner report holds for one job, or null when the report does not
 * name it. The stored report is JSON no schema constrains, so the entry is checked: a job id alone is not enough
 * to act on.
 */
function reportedLeftover(leftovers: unknown, jobId: string): JobLeftovers | null {
  if (!Array.isArray(leftovers)) return null;
  const report = leftovers.find((entry): entry is JobLeftovers =>
    typeof entry === 'object' && entry !== null && 'jobId' in entry && entry.jobId === jobId);
  if (!report || typeof report.processes !== 'number' || !Array.isArray(report.programs)) return null;
  return report;
}

/**
 * operator-actions US-009: the oldest cancel the runner ignored, or null when this runner may not be
 * restarted for them: no job is held, or one is not `ASSIGNED`/`RUNNING` (a thread session included — an
 * upload is a run finishing its own work) or was not asked to stop before the cutoff.
 */
function oldestIgnoredCancel(held: readonly FleetJobRecord[], ignoredBefore: Date): Date | null {
  if (held.length === 0) return null;
  let oldest: Date | null = null;
  for (const job of held) {
    if (job.state !== FleetJobState.ASSIGNED && job.state !== FleetJobState.RUNNING) return null;
    const cancelAt = job.cancelRequestedAt;
    if (cancelAt === null || cancelAt.getTime() >= ignoredBefore.getTime()) return null;
    if (oldest === null || cancelAt.getTime() < oldest.getTime()) oldest = cancelAt;
  }
  return oldest;
}

@Injectable()
export class RunnersService {
  constructor(
    @Inject(RUNNER_REPOSITORY) private readonly repo: IRunnerRepository,
    private readonly activity: FleetActivityService,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    @Inject(FLEET_CFG) private readonly fleetConfig: Pick<IFleetConfig, 'runnerOfflineSec'>,
    private readonly audit: AuditRecorder,
    private readonly jobs: FleetJobsService,
    private readonly live: FleetJobLivePublisher,
    private readonly notifier: RunnerNotifier,
    @Inject(FLEET_JOB_REPOSITORY) private readonly jobRepo: Pick<IFleetJobRepository, 'lockRunners' | 'findRunnerHeld'>,
  ) {}

  private view(now: Date): RunnerView {
    return { now, offlineSec: this.fleetConfig.runnerOfflineSec };
  }

  async list(page: IPageOption, now = new Date()): Promise<IPageResult<RunnerDto & { threadBackends: RunnerSummaryThreadBackends }>> {
    const view = this.view(now);
    return remapPage(await this.repo.findRunnerPage(page), (r) => Object.assign(RunnerDto.from(r, view), {
      threadBackends: RunnerSummaryDto.from(r, view).threadBackends,
    }));
  }

  /** Every runner, as a project member may see it (runners are global, overview D118). */
  async listSummaries(page: IPageOption, now = new Date()): Promise<IPageResult<RunnerSummaryDto>> {
    const view = this.view(now);
    return remapPage(await this.repo.findRunnerPage(page), (r) => RunnerSummaryDto.from(r, view));
  }

  async get(id: string, now = new Date()): Promise<RunnerDto> {
    const runner = await this.repo.findRunnerById(id);
    if (!runner) throw new NotFoundAppException({}, 'fleet.runners');
    return RunnerDto.from(runner, this.view(now));
  }

  async update(actorId: string, id: string, patch: RunnerPatch): Promise<RunnerDto> {
    const clean: RunnerPatch = {
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.labels !== undefined ? { labels: [...new Set(patch.labels)].sort() } : {}),
      ...(patch.capacity !== undefined ? { capacity: patch.capacity } : {}),
      ...(patch.threadCapacity !== undefined ? { threadCapacity: patch.threadCapacity } : {}),
    };
    const { dto, cancellation } = await this.txManager.run(async () => {
      // Review B1: the enabled read must be the state this transaction writes from. Placement takes this same
      // runner-row lock before it re-reads `enabled`, so a job placed concurrently either sees the runner disabled or
      // is already held and is cancelled below; a concurrent enable cannot commit between the read and the write.
      // Review B4: an edit takes FOR NO KEY UPDATE, not FOR UPDATE. It still conflicts with placement's FOR UPDATE,
      // but it does not conflict with the FOR KEY SHARE lock the cancellation below takes when it inserts a CANCEL
      // command for this runner — with FOR UPDATE the two transactions deadlock (this one waits for the job row, the
      // cancellation waits for the runner's key-share lock).
      await this.repo.lockForNoKeyUpdate(id);
      const existing = await this.repo.findRunnerById(id);
      if (!existing) throw new NotFoundAppException({}, 'fleet.runners');
      const updated = await this.repo.updateRunner(id, clean);
      const cancellation = existing.enabled && clean.enabled === false
        ? await this.jobs.cancelForRunnerDisabled(id, actorId, new Date())
        : null;
      await this.activity.record({ actorType: 'USER', actorId, action: 'runner.updated', entityType: 'runner', entityId: id, payload: { ...clean } });
      await this.audit.record({ key: 'fleet.runner.update', resourceType: 'fleet-runner', resourceId: id, projectId: null, summary: fieldsSummary(clean) });
      return { dto: RunnerDto.from(updated, this.view(new Date())), cancellation };
    });
    if (cancellation) {
      this.live.publish(cancellation.live);
      for (const runnerId of new Set(cancellation.wake)) this.notifier.notify(runnerId);
    }
    return dto;
  }

  /**
   * US-005 (ACP probe): ask a runner to re-probe its capabilities now, under the audited
   * `fleet.runner.update` key. The request is only a timestamp on the runner row: the runner's next
   * sync takes it atomically and answers `reprobe: true`. NotFound for an id that no runner has, so a
   * stale admin page learns the runner is gone instead of silently writing nothing.
   */
  async requestReprobe(actorId: string, id: string, now = new Date()): Promise<{ requestedAt: string }> {
    const requestedAt = await this.txManager.run(async () => {
      const requested = await this.repo.requestReprobe(id, now);
      if (!requested) throw new NotFoundAppException({}, 'fleet.runners');
      await this.audit.record({ key: 'fleet.runner.update', resourceType: 'fleet-runner', resourceId: id, projectId: null, summary: 'reprobe requested' });
      return now;
    });
    // Only after the transaction commits: a wake that read the row before the write would wait out the poll.
    this.notifier.notify(id);
    return { requestedAt: requestedAt.toISOString() };
  }

  /**
   * operator-actions US-009: asks an unresponsive runner to restart, for a caller that holds the transaction.
   * The runner's row is locked first and the jobs it holds are read after it, so a job placed meanwhile is seen.
   * Only a runner that may be restarted — enabled, online, and supervised — and that holds at least one job and
   * only jobs whose cancels it ignored gets `restartRequestedAt`; anything else answers null and writes nothing.
   */
  async requestOperatorRestart(runnerId: string, ignoredBefore: Date, now: Date): Promise<OperatorRestart | null> {
    // The same lock placement takes on runner rows, before the read of what the runner holds.
    await this.jobRepo.lockRunners([runnerId]);
    const runner = await this.repo.findRunnerById(runnerId);
    if (runner === null || !runner.enabled) return null;
    if (!isRunnerOnline(runner.lastSeenAt, now, this.fleetConfig.runnerOfflineSec)) return null;
    // A stored blob that does not parse is no `restart`: a runner started by hand is never asked to.
    if (readCapabilities(runner.capabilities)?.restart !== true) return null;
    const held = await this.jobRepo.findRunnerHeld(runnerId);
    const oldestCancelAt = oldestIgnoredCancel(held, ignoredBefore);
    if (oldestCancelAt === null) return null;
    // The boot the operator sees travels with the request, so a sync that finds the runner on another boot
    // discards it instead of restarting the daemon that came back by itself (review B2).
    await this.repo.requestRestart(runnerId, now, runner.bootId);
    return { name: runner.name, bootId: runner.bootId, ignoredCancels: held.length, oldestCancelAt };
  }

  /**
   * operator-leftovers US-011: queues a stop for one job from a fresh report. The caller owns the transaction;
   * the runner row is locked before reading both the eligibility and current queue to avoid lost updates.
   */
  async requestLeftoverStop(runnerId: string, jobId: string, now: Date): Promise<{ name: string; processes: number; programs: string[] } | null> {
    await this.repo.lockForUpdate(runnerId);
    const runner = await this.repo.findLeftoverState(runnerId);
    if (runner === null || !runner.enabled) return null;
    if (!isRunnerOnline(runner.lastSeenAt, now, this.fleetConfig.runnerOfflineSec)) return null;
    if (readCapabilities(runner.capabilities)?.leftovers !== true) return null;
    const reportedAt = runner.leftoversAt;
    if (reportedAt === null || now.getTime() - reportedAt.getTime() > LEFTOVER_REPORT_TTL_MS) return null;
    const report = reportedLeftover(runner.leftovers, jobId);
    if (report === null) return null;
    const jobIds = runner.leftoverStopJobIds.includes(jobId)
      ? runner.leftoverStopJobIds
      : [...runner.leftoverStopJobIds, jobId];
    await this.repo.requestLeftoverStop(runnerId, jobIds, now);
    return { name: runner.name, processes: report.processes, programs: [...report.programs] };
  }

  /**
   * operator-leftovers US-011: whether the runner's stored report names a job, and when that report was written.
   * Review B1: `present` is read from the report itself, never from the queue of stop requests — the sync that
   * delivers a request empties `leftoverStopJobIds`, so a queue-based answer would read "the processes are gone"
   * as soon as the runner was asked, whatever its next report says.
   */
  async leftoverState(runnerId: string, jobId: string): Promise<{ reportedAt: Date | null; present: boolean } | null> {
    await this.repo.lockForUpdate(runnerId);
    const runner = await this.repo.findLeftoverState(runnerId);
    return runner === null ? null : { reportedAt: runner.leftoversAt, present: reportedLeftover(runner.leftovers, jobId) !== null };
  }

  /** operator-leftovers US-011: removes only the selected job id, clearing the timestamp when the queue empties. */
  async clearLeftoverStop(runnerId: string, jobId: string): Promise<void> {
    await this.repo.lockForUpdate(runnerId);
    const runner = await this.repo.findLeftoverState(runnerId);
    if (runner === null) return;
    const jobIds = runner.leftoverStopJobIds.filter((id) => id !== jobId);
    if (jobIds.length === runner.leftoverStopJobIds.length) return;
    await this.repo.clearLeftoverStop(runnerId, jobIds, jobIds.length === 0 ? null : runner.leftoverStopRequestedAt);
  }

  /** operator-actions US-009: wakes the runner's idle long poll, for the caller to call once its transaction committed. */
  wakeRunner(runnerId: string): void {
    this.notifier.notify(runnerId);
  }

  /**
   * operator-actions US-009: moves the runner's restart watermark to `at`, for a caller that holds the transaction
   * that stores the action. Review B4: the watermark is deduplication evidence that outlives the action log's
   * retention, so a cancel still ignored after the purge is not restarted a second time.
   */
  recordRestartStarted(runnerId: string, at: Date): Promise<void> {
    return this.repo.markRestartStarted(runnerId, at);
  }

  /**
   * operator-actions US-009: the boot id a pending restart is settled against; null when the runner is gone. For a
   * caller that holds the settlement transaction: the runner's row is locked first, in the order placement and
   * `requestOperatorRestart` take it, so a boot that arrives at the timeout boundary is read as it is then
   * (review B5).
   */
  async restartState(runnerId: string): Promise<{ bootId: string } | null> {
    await this.jobRepo.lockRunners([runnerId]);
    const runner = await this.repo.findRunnerById(runnerId);
    return runner === null ? null : { bootId: runner.bootId };
  }

  /**
   * operator-actions US-009: clears the request the settling action stamped at `requestedAt`, for a request the
   * runner never got; a request another cancel episode stamped meanwhile stays (review B3).
   */
  clearRestartRequest(runnerId: string, requestedAt: Date): Promise<void> {
    return this.repo.clearRestartRequest(runnerId, requestedAt);
  }

  /**
   * Deleting revokes the runner's key (plan D5) and is refused while any job is
   * unfinished or pinned to the runner (plan D15). The row is locked FOR UPDATE
   * first so the count sees a stable row (review m6).
   */
  async remove(actorId: string, id: string): Promise<void> {
    await this.txManager.run(async () => {
      await this.repo.lockForUpdate(id);
      const runner = await this.repo.findRunnerById(id);
      if (!runner) throw new NotFoundAppException({}, 'fleet.runners');
      if ((await this.repo.countUnfinishedJobs(id)) > 0) throw new ConflictAppException({}, 'fleet.runnerBusy');
      await this.repo.deleteRunner(id);
      await this.activity.record({ actorType: 'USER', actorId, action: 'runner.deleted', entityType: 'runner', entityId: id, payload: { name: runner.name } });
      await this.audit.record({ key: 'fleet.runner.delete', resourceType: 'fleet-runner', resourceId: id, projectId: null, summary: 'deleted' });
    });
  }
}
