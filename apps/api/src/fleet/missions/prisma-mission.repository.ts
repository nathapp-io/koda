import { Inject, Injectable } from '@nestjs/common';
import { resolvePageOption, type IPageOption } from '@nathapp/nestjs-common';
import { AbstractPrismaRepository, Paginate, PrismaService, type PrismaModelDelegate } from '@nathapp/nestjs-prisma';
import { TRANSACTION_MANAGER, type IPageResult, type ITransactionManager } from '@nathapp/nestjs-data';
import {
  Prisma,
  type FleetMission as FleetMissionRow,
  type FleetMissionItem as FleetMissionItemRow,
  type FleetMissionPhase as FleetMissionPhaseRow,
  type PrismaClient,
} from '../../generated/prisma/client';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { isUniqueViolation } from '../../common/utils/prisma-errors';
import type {
  CreateMission, IMissionRepository, MissionItem, MissionRecord, MissionState, MissionStop, NewMissionItem,
  PhaseRecord, PhaseResult,
} from './domain/mission.domain';

const PAGE_SIZE_MAX = 100;

@Injectable()
export class PrismaMissionRepository extends AbstractPrismaRepository<MissionRecord, FleetMissionRow, string> implements IMissionRepository {
  constructor(@Inject(TRANSACTION_MANAGER) transactionManager: ITransactionManager, private readonly prisma: PrismaService<PrismaClient>) { super(transactionManager); }

  protected modelDelegate(client: unknown): PrismaModelDelegate<FleetMissionRow, string> {
    return (client as Record<string, unknown>).fleetMission as PrismaModelDelegate<FleetMissionRow, string>;
  }
  protected toDomain(row: FleetMissionRow): MissionRecord {
    const { createdAt: _createdAt, updatedAt: _updatedAt, ...record } = row;
    return {
      ...record,
      costCapUsd: row.costCapUsd.toFixed(4),
      spentUsd: row.spentUsd.toFixed(4),
      state: row.state as MissionState,
      createdByType: row.createdByType as MissionRecord['createdByType'],
    };
  }
  protected toPersistenceCreate(record: MissionRecord) { return { ...record }; }
  protected toPersistenceUpdate(patch: Partial<MissionRecord>) { return { ...patch }; }

  private toPhase(row: FleetMissionPhaseRow): PhaseRecord {
    const { createdAt: _createdAt, ...record } = row;
    return { ...record, outcome: row.outcome as PhaseRecord['outcome'], status: row.status as PhaseRecord['status'] };
  }
  private toItem(row: FleetMissionItemRow): MissionItem {
    const { createdAt: _createdAt, ...record } = row;
    return { ...record, kind: row.kind as MissionItem['kind'] };
  }

  async create(data: CreateMission): Promise<MissionRecord> {
    try {
      return this.toDomain(await this.prisma.client.fleetMission.create({ data: { ...data } }));
    } catch (error) {
      if (isUniqueViolation(error, 'name')) throw new ConflictAppException({}, 'fleet.missions.nameTaken');
      // The only other unique index a new row can meet is the one live mission of a repository.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictAppException({}, 'fleet.missions.liveExists');
      }
      throw error;
    }
  }
  async findById(id: string): Promise<MissionRecord | null> {
    const row = await this.prisma.client.fleetMission.findUnique({ where: { id } });
    return row ? this.toDomain(row) : null;
  }
  async setApprovalRequestId(id: string, approvalRequestId: string): Promise<MissionRecord> {
    return this.toDomain(await this.prisma.client.fleetMission.update({ where: { id }, data: { approvalRequestId } }));
  }
  async lockById(id: string): Promise<MissionRecord | null> {
    const rows = await this.prisma.client.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT id FROM "FleetMission" WHERE id = ${id} FOR UPDATE`);
    return rows.length ? this.findById(id) : null;
  }
  async list(projectId: string, page: IPageOption): Promise<IPageResult<MissionRecord>> {
    const { current, size } = resolvePageOption(page, PAGE_SIZE_MAX);
    const result = await Paginate(this.prisma.client.fleetMission, { current, size }, { where: { projectId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
    return result.remap((row) => this.toDomain(row));
  }
  async listAdvanceable(limit: number, afterId: string | null): Promise<MissionRecord[]> {
    const rows = await this.prisma.client.fleetMission.findMany({
      where: { state: 'RUNNING', ...(afterId === null ? {} : { id: { gt: afterId } }) },
      orderBy: { id: 'asc' },
      take: limit,
    });
    return rows.map((row) => this.toDomain(row));
  }
  async phases(missionId: string): Promise<PhaseRecord[]> {
    const rows = await this.prisma.client.fleetMissionPhase.findMany({ where: { missionId }, orderBy: [{ number: 'asc' }, { attempt: 'asc' }] });
    return rows.map((row) => this.toPhase(row));
  }
  async claimPhase(missionId: string, number: number, attempt: number): Promise<PhaseRecord | null> {
    // skipDuplicates: a lost claim inserts nothing and leaves a surrounding transaction usable.
    const [row] = await this.prisma.client.fleetMissionPhase.createManyAndReturn({
      data: [{ missionId, number, attempt, unverified: [] }],
      skipDuplicates: true,
    });
    return row ? this.toPhase(row) : null;
  }
  async setPhaseJob(phaseId: string, jobId: string): Promise<void> {
    await this.prisma.client.fleetMissionPhase.update({ where: { id: phaseId }, data: { jobId } });
  }
  async finishPhase(phaseId: string, result: PhaseResult): Promise<void> {
    await this.prisma.client.fleetMissionPhase.update({ where: { id: phaseId }, data: { ...result } });
  }
  async setSpent(id: string, spentUsd: string): Promise<void> {
    await this.prisma.client.fleetMission.update({ where: { id }, data: { spentUsd } });
  }
  async setState(id: string, from: MissionState[], to: MissionState, stop?: MissionStop): Promise<boolean> {
    const { count } = await this.prisma.client.fleetMission.updateMany({
      where: { id, state: { in: from } },
      data: { state: to, stopReason: stop?.reason ?? null, stopDetail: stop?.detail ?? null },
    });
    return count > 0;
  }
  async addItems(items: readonly NewMissionItem[]): Promise<void> {
    await this.prisma.client.fleetMissionItem.createMany({ data: items.map((item) => ({ ...item })) });
  }
  async items(missionId: string): Promise<MissionItem[]> {
    const rows = await this.prisma.client.fleetMissionItem.findMany({ where: { missionId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    return rows.map((row) => this.toItem(row));
  }
  async answerItem(missionId: string, itemId: string, input: { answer: string; answeredById: string }): Promise<boolean> {
    const { count } = await this.prisma.client.fleetMissionItem.updateMany({
      where: { id: itemId, missionId, answer: null },
      data: { answer: input.answer, answeredById: input.answeredById },
    });
    return count > 0;
  }
  async undeliveredAnswers(missionId: string): Promise<MissionItem[]> {
    const rows = await this.prisma.client.fleetMissionItem.findMany({
      where: { missionId, answer: { not: null }, deliveredPhase: null },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map((row) => this.toItem(row));
  }
  async markDelivered(itemIds: readonly string[], phaseNumber: number): Promise<void> {
    await this.prisma.client.fleetMissionItem.updateMany({ where: { id: { in: [...itemIds] } }, data: { deliveredPhase: phaseNumber } });
  }
}
