import { Injectable } from '@nestjs/common';
import { Prisma, PrismaClient } from '../../generated/prisma/client';
import { Paginate, PrismaService } from '@nathapp/nestjs-prisma';
import type { IPageOption } from '@nathapp/nestjs-common';
import type { IPageResult } from '@nathapp/nestjs-data';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { ACTIVE_STATES } from '../jobs/job-state';
import type { RunnerDiskUsage } from '../common/protocol';
import type { EnrollmentRecord, IRunnerRepository, NewRunner, RunnerLeftoverState, RunnerPatch, RunnerRecord } from './domain/runner.domain';

const RUNNER_SELECT = {
  id: true, name: true, os: true, arch: true, labels: true, capacity: true, threadCapacity: true, capabilities: true,
  daemonVersion: true, protocolVersion: true, bootId: true, bootedAt: true, enabled: true, lastSeenAt: true,
  diskUsage: true, createdById: true, createdAt: true, updatedAt: true,
} as const; // never selects apiKeyHash

/** One selected runner row: the domain record with the JSON column untyped until `mapRunner`. */
type RunnerRow = Omit<RunnerRecord, 'diskUsage'> & { diskUsage: unknown };

@Injectable()
export class PrismaRunnerRepository implements IRunnerRepository {
  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

  private get db() {
    return this.prisma.client;
  }

  createEnrollment(data: { tokenHash: string; labels: string[]; expiresAt: Date; createdById: string }): Promise<EnrollmentRecord> {
    return this.db.runnerEnrollment.create({
      data,
      select: { id: true, labels: true, expiresAt: true, usedAt: true, runnerId: true, createdById: true, createdAt: true },
    });
  }

  async findEnrollmentPage(page: IPageOption): Promise<IPageResult<EnrollmentRecord>> {
    const rows = await Paginate(this.db.runnerEnrollment, page, {
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, labels: true, expiresAt: true, usedAt: true, runnerId: true, createdById: true, createdAt: true },
    });
    return rows.remap((m: EnrollmentRecord) => m);
  }

  async consumeEnrollment(tokenHash: string, now: Date) {
    const { count } = await this.db.runnerEnrollment.updateMany({
      where: { tokenHash, usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
    });
    if (count !== 1) return null;
    return this.db.runnerEnrollment.findUnique({ where: { tokenHash }, select: { id: true, labels: true, createdById: true } });
  }

  async deleteSpentEnrollmentsBefore(before: Date): Promise<number> {
    const { count } = await this.db.runnerEnrollment.deleteMany({
      where: { OR: [{ usedAt: { lt: before } }, { usedAt: null, expiresAt: { lt: before } }] },
    });
    return count;
  }

  async linkEnrollment(enrollmentId: string, runnerId: string): Promise<void> {
    await this.db.runnerEnrollment.update({ where: { id: enrollmentId }, data: { runnerId } });
  }

  async createRunner(data: NewRunner): Promise<RunnerRecord> {
    try {
      const row = await this.db.runner.create({
        data: { ...data, capabilities: data.capabilities as unknown as Prisma.InputJsonValue },
        select: RUNNER_SELECT,
      });
      return this.mapRunner(row);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictAppException({}, 'fleet.runners');
      }
      throw error;
    }
  }

  async findRunnerById(id: string): Promise<RunnerRecord | null> {
    const row = await this.db.runner.findUnique({ where: { id }, select: RUNNER_SELECT });
    return row === null ? null : this.mapRunner(row);
  }

  async findLeftoverState(id: string): Promise<RunnerLeftoverState | null> {
    return this.db.runner.findUnique({ where: { id }, select: {
      id: true, name: true, enabled: true, lastSeenAt: true, capabilities: true, leftovers: true,
      leftoversAt: true, leftoverStopJobIds: true, leftoverStopRequestedAt: true,
    } });
  }

  async findRunnerPage(page: IPageOption): Promise<IPageResult<RunnerRecord>> {
    const rows = await Paginate(this.db.runner, page, { orderBy: [{ name: 'asc' }, { id: 'asc' }], select: RUNNER_SELECT });
    return rows.remap((m: RunnerRow) => this.mapRunner(m));
  }

  async updateRunner(id: string, patch: RunnerPatch): Promise<RunnerRecord> {
    const row = await this.db.runner.update({ where: { id }, data: patch, select: RUNNER_SELECT });
    return this.mapRunner(row);
  }

  /**
   * worktree-cleanup US-004: the stored `diskUsage` JSON column as the shape the runner reported, or null. The
   * report is parsed at the sync boundary (`sync-request.parser.ts`), so the column holds `RunnerDiskUsage`.
   */
  private mapRunner(row: RunnerRow): RunnerRecord {
    const { diskUsage, ...rest } = row;
    return { ...rest, diskUsage: (diskUsage as RunnerDiskUsage | null) ?? null };
  }

  async deleteRunner(id: string): Promise<void> {
    await this.db.runner.delete({ where: { id } });
  }

  /** US-005: one conditional UPDATE, so a request that raced a delete reports no runner. */
  async requestReprobe(id: string, now: Date): Promise<boolean> {
    const { count } = await this.db.runner.updateMany({ where: { id }, data: { reprobeRequestedAt: now } });
    return count === 1;
  }

  /**
   * operator-actions US-009: the same conditional UPDATE as the re-probe request. The request also carries the boot
   * it was made for, so a sync that finds another boot discards it (review B2).
   */
  async requestRestart(id: string, now: Date, bootId: string): Promise<boolean> {
    const { count } = await this.db.runner.updateMany({
      where: { id },
      data: { restartRequestedAt: now, restartRequestedBootId: bootId },
    });
    return count === 1;
  }

  /**
   * operator-actions US-009: the runner's restart watermark (review B4). It is written after the deduplication read
   * of the same transaction, so the restart being started does not disqualify itself, and it outlives the purge of
   * the action row it stands for.
   */
  async markRestartStarted(id: string, at: Date): Promise<void> {
    await this.db.runner.updateMany({ where: { id }, data: { lastRestartAt: at } });
  }

  /**
   * operator-actions US-009: only the request the settling action made is cleared, never one another cancel episode
   * stamped meanwhile (review B3); a deleted runner answers nothing.
   */
  async clearRestartRequest(id: string, requestedAt: Date): Promise<void> {
    await this.db.runner.updateMany({
      where: { id, restartRequestedAt: requestedAt },
      data: { restartRequestedAt: null, restartRequestedBootId: null },
    });
  }

  /** US-011: replaces the queue while the caller holds the runner row lock. */
  async requestLeftoverStop(id: string, jobIds: string[], now: Date): Promise<void> {
    await this.db.runner.update({ where: { id }, data: { leftoverStopJobIds: jobIds, leftoverStopRequestedAt: now } });
  }

  /** US-011: replaces the queue while preserving its timestamp until the last queued id is removed. */
  async clearLeftoverStop(id: string, jobIds: string[], requestedAt: Date | null): Promise<void> {
    await this.db.runner.updateMany({ where: { id }, data: { leftoverStopJobIds: jobIds, leftoverStopRequestedAt: requestedAt } });
  }

  countUnfinishedJobs(runnerId: string): Promise<number> {
    return this.db.fleetJob.count({ where: { OR: [{ runnerId }, { pinnedRunnerId: runnerId }], state: { in: [...ACTIVE_STATES] } } });
  }

  /**
   * Review B4: an edit takes the weaker `FOR NO KEY UPDATE` mode. It still conflicts with placement's `FOR UPDATE`
   * (so an `enabled` read here is serialised against placement), but it does not conflict with the `FOR KEY SHARE`
   * lock a concurrent cancellation takes on this row when its CANCEL command insert checks the runner foreign key —
   * `FOR UPDATE` here would deadlock: this transaction waits for the job row the cancellation holds, and the
   * cancellation waits for the key-share lock this transaction's `FOR UPDATE` blocks.
   */
  async lockForNoKeyUpdate(id: string): Promise<void> {
    await this.db.$queryRaw`SELECT "id" FROM "Runner" WHERE "id" = ${id} FOR NO KEY UPDATE`;
  }

  /** Deletion keeps the strongest mode: nothing may reference the row while it goes away. */
  async lockForUpdate(id: string): Promise<void> {
    await this.db.$queryRaw`SELECT "id" FROM "Runner" WHERE "id" = ${id} FOR UPDATE`;
  }
}
