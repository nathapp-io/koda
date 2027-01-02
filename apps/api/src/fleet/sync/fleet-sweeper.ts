import { SystemWriter } from '../../permissions/system-writer.decorator';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { runAsSystemWriter } from '../../action-context/action-context';
import { FleetJobState } from '../../common/enums';
import { FLEET_CFG, IFleetConfig } from '../../config/fleet.config';
import { PauseWatch } from '../common/pause-watch';
import { FleetJobLivePublisher } from '../jobs/fleet-job-live.publisher';
import { RUNNER_HELD_STATES } from '../jobs/job-state';
import { JobTransitionsService, SYSTEM_ACTOR } from '../jobs/job-transitions.service';
import { FLEET_JOB_REPOSITORY, IFleetJobRepository } from '../jobs/domain/fleet-job.domain';
import { FleetJobTicketEffects } from '../tickets/fleet-job-ticket.effects';
import { PrAttributionService } from './pr-attribution.service';

const SWEEP_INTERVAL_MS = 30_000;
/** How long a runner gets to sync again after this process started or the host slept: its back-off is shorter. */
const SYNC_AGAIN_MS = 90_000;

/**
 * Spec §5.3 "machine silent" (plus UPLOADING, plan D11). In process (single API instance).
 * Each job is re-checked under its row lock, so a runner that synced after the scan is spared. The timer sweeps nothing
 * right after a start or after the host slept: every runner looks silent then, and its jobs may well be running.
 */
@Injectable()
@SystemWriter('system.job.crash-silent-runner')
export class FleetSweeper implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(FleetSweeper.name);
  private timer: NodeJS.Timeout | null = null;
  private readonly pauses = new PauseWatch({
    intervalMs: SWEEP_INTERVAL_MS, bootedAtMs: Date.now(), bootGraceMs: SYNC_AGAIN_MS, resumeGraceMs: SYNC_AGAIN_MS,
  });

  constructor(
    @Inject(FLEET_JOB_REPOSITORY) private readonly repo: IFleetJobRepository,
    private readonly transitions: JobTransitionsService,
    private readonly live: FleetJobLivePublisher,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    @Inject(FLEET_CFG) private readonly fleetConfig: Pick<IFleetConfig, 'sweepEnabled' | 'jobCrashSec'>,
    private readonly attribution: PrAttributionService,
    private readonly ticketEffects: FleetJobTicketEffects,
    private readonly audit: AuditRecorder,
  ) {}

  onModuleInit(): void {
    if (!this.fleetConfig.sweepEnabled) return;
    this.timer = setInterval(() => {
      this.pauses.tick();
      if (this.pauses.inGrace(new Date())) return;
      this.sweep().catch((error: unknown) => this.logger.error(`Fleet sweep failed: ${error instanceof Error ? error.message : String(error)}`));
    }, SWEEP_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Permissions P2 US-004: the interval callback is the background entry; the scan runs as `job`. */
  sweep(now = new Date()): Promise<number> {
    return runAsSystemWriter(this, () => this.crashSilent(now));
  }

  private async crashSilent(now: Date): Promise<number> {
    const cutoff = new Date(now.getTime() - this.fleetConfig.jobCrashSec * 1000);
    let crashed = 0;
    for (const id of await this.repo.findSilentHeldIds(cutoff)) {
      try {
        const result = await this.txManager.run(async () => {
          const job = await this.repo.lockById(id, { skipLocked: true });
          if (!job || !(RUNNER_HELD_STATES as readonly string[]).includes(job.state) || !job.runnerId) return null;
          const [runner] = await this.repo.findPlacementRunners([job.runnerId]);
          if (runner && runner.lastSeenAt.getTime() >= cutoff.getTime()) return null;
          const result = await this.transitions.apply({ job, to: FleetJobState.CRASHED, by: 'server', now, actor: SYSTEM_ACTOR, reason: 'runner silent' });
          await this.audit.record({ key: 'system.job.crash-silent-runner', resourceType: 'fleet-job', resourceId: job.id, projectId: job.projectId, summary: `${job.state} -> CRASHED` });
          return result;
        });
        if (result) {
          this.live.publish([result.live]);
          void this.attribution.attribute(id); // fire-and-forget; never throws
          void this.ticketEffects.onTerminal([id]); // C9 §3.2; never throws
          crashed += 1;
        }
      } catch (error) {
        this.logger.warn(`Silent-runner crash of job ${id} failed: ${error instanceof Error ? error.name : 'unknown'}`);
      }
    }
    if (crashed > 0) this.logger.warn(`Crashed ${crashed} job(s) of silent runners`);
    return crashed;
  }
}
