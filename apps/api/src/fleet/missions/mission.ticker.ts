import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { runAsSystem } from '../../action-context/action-context';
import { FLEET_CFG, type IFleetConfig } from '../../config/fleet.config';
import { SystemWriter } from '../../permissions/system-writer.decorator';
import { MISSION_REPOSITORY, type IMissionRepository, type MissionRecord } from './domain/mission.domain';
import { MissionAdvanceService } from './mission-advance.service';

const PAGE_SIZE = 50;
const MAX_PAGES = 10;
export const MISSION_FAILURE_STOP_AFTER = 5;
/** Five tries a minute apart outlast an outage of a few minutes. */
const RETRY_AFTER_MS = 60_000;
/** A stopped mission has nothing left to stop, only a phase to judge: tried for ever, rarely. */
const STOPPED_RETRY_AFTER_MS = 600_000;

interface Failure { count: number; retryAt: number; loggedState: string | null }
const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);
const behalfOf = (mission: Pick<MissionRecord, 'createdByType' | 'createdById'>) =>
  ({ onBehalfOf: { type: mission.createdByType, id: mission.createdById } });

/** The only mission trigger: a bounded pass, single-flight within this API process (as `FleetFlowTicker`). */
@Injectable()
@SystemWriter('system.mission.advance')
export class MissionTicker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MissionTicker.name);
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  private afterId: string | null = null;
  private readonly failures = new Map<string, Failure>();

  constructor(
    @Inject(MISSION_REPOSITORY) private readonly missions: IMissionRepository,
    private readonly engine: MissionAdvanceService,
    @Inject(FLEET_CFG) private readonly config: Pick<IFleetConfig, 'sweepEnabled' | 'missionTickMs'>,
  ) {}

  onModuleInit(): void {
    if (!this.config.sweepEnabled) return;
    this.timer = setInterval(() => {
      this.poll().catch((error: unknown) => this.logger.error(`Mission tick failed: ${messageOf(error)}`));
    }, this.config.missionTickMs);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      await this.tick(new Date());
    } finally {
      this.polling = false;
    }
  }

  async tick(now: Date): Promise<void> {
    await this.stopUnapproved();
    await this.advanceMissions(now);
    await this.cancelOrphanedJobs(now);
  }

  private async advanceMissions(now: Date): Promise<void> {
    const startingAfterId = this.afterId;
    const listed = new Set<string>();
    let afterId = startingAfterId;
    let reachedShortPage = false;

    for (let page = 0; page < MAX_PAGES; page++) {
      const missions = await this.missions.listAdvanceable(PAGE_SIZE, afterId);
      for (const mission of missions) {
        listed.add(mission.id);
        await this.advanceOne(mission, now);
      }
      if (missions.length < PAGE_SIZE) {
        reachedShortPage = true;
        afterId = null;
        break;
      }
      afterId = missions[missions.length - 1].id;
    }

    if (startingAfterId === null && reachedShortPage) {
      for (const id of this.failures.keys()) {
        if (!listed.has(id)) this.failures.delete(id);
      }
    }
    this.afterId = afterId;
    if (!reachedShortPage) {
      this.logger.warn(`Mission tick reached its ${PAGE_SIZE * MAX_PAGES}-mission limit; the rest wait for the next tick`);
    }
  }

  private async advanceOne(mission: MissionRecord, now: Date): Promise<void> {
    const previous = this.failures.get(mission.id);
    if (previous && now.getTime() < previous.retryAt) return;
    try {
      const outcome = await runAsSystem('mission', () => this.engine.advance(mission.id, now), behalfOf(mission));
      // A pass that only waited says nothing about the step that failed before it.
      if (outcome === 'done') this.failures.delete(mission.id);
    } catch (error) {
      await this.failed(mission, previous, messageOf(error), now);
    }
  }

  private async failed(mission: MissionRecord, previous: Failure | undefined, message: string, now: Date): Promise<void> {
    if (mission.state === 'STOPPED') {
      if (previous?.loggedState !== mission.state) {
        this.logger.error(`Stopped mission ${mission.id} failed to settle, and is tried again every ten minutes: ${message}`);
      }
      this.failures.set(mission.id, { count: 0, retryAt: now.getTime() + STOPPED_RETRY_AFTER_MS, loggedState: mission.state });
      return;
    }
    this.logger.error(`Mission ${mission.id} failed: ${message}`);
    const count = (previous?.count ?? 0) + 1;
    this.failures.set(mission.id, { count, retryAt: now.getTime() + RETRY_AFTER_MS, loggedState: mission.state });
    if (count < MISSION_FAILURE_STOP_AFTER) return;
    try {
      await runAsSystem('mission', () => this.engine.stopFailedMission(mission.id, message, now), behalfOf(mission));
      this.failures.delete(mission.id);
    } catch (stopError) {
      this.logger.error(`Mission ${mission.id} failed to stop: ${messageOf(stopError)}`);
    }
  }

  /** A mission nobody can approve any more would hold its repository for ever. */
  private async stopUnapproved(): Promise<void> {
    for (const mission of await this.missions.listUnapproved(PAGE_SIZE)) {
      try {
        await runAsSystem('mission', () => this.engine.stopUnapproved(mission.id), behalfOf(mission));
      } catch (error) {
        this.logger.error(`Unapproved mission ${mission.id} failed to stop: ${messageOf(error)}`);
      }
    }
  }

  /** #730, for missions: a job a stop did not see, because the process died between its dispatch and its record. */
  private async cancelOrphanedJobs(now: Date): Promise<void> {
    for (const job of await this.missions.listOrphanedJobs(PAGE_SIZE)) {
      try {
        await runAsSystem('mission', () => this.engine.cancelOrphanedJob(job, now));
      } catch (error) {
        this.logger.error(`Job ${job.id} of stopped mission ${job.missionId} failed to cancel: ${messageOf(error)}`);
      }
    }
  }
}
