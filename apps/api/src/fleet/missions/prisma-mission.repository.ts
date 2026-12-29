import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { resolvePageOption, type IPageOption } from '@nathapp/nestjs-common';
import { AbstractPrismaRepository, Paginate, PrismaService, type PrismaModelDelegate } from '@nathapp/nestjs-prisma';
import { TRANSACTION_MANAGER, type IPageResult, type ITransactionManager } from '@nathapp/nestjs-data';
import {
  Prisma,
  type FleetMission as FleetMissionRow,
  type FleetMissionCheckpoint as FleetMissionCheckpointRow,
  type FleetMissionItem as FleetMissionItemRow,
  type FleetMissionPhase as FleetMissionPhaseRow,
  type PrismaClient,
} from '../../generated/prisma/client';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { isUniqueViolation } from '../../common/utils/prisma-errors';
import type {
  ChangeOutcome, CheckpointFinding, CheckpointPatch, CheckpointRecord, CheckpointUpdateOptions, CreateMission, GateChange,
  IMissionRepository, MissionChange, MissionItem, MissionOverview, MissionRecord, MissionState, MissionStop,
  NewMissionChange, NewMissionItem, OrphanedMissionJob, PhaseRecord, PhaseResult, SettledOutcome,
} from './domain/mission.domain';
import type { MissionLimits } from './mission-limits';

const PAGE_SIZE_MAX = 100;
const CHANGES_MAX = 50;

/** The columns of a change, as the reads answer them; `requestStatus` of the joined request is read beside them. */
const CHANGE_COLUMNS = Prisma.sql`c.id, c."missionId", c.before, c.after, c."askedByType", c."askedById",
  c."approvalRequestId", c."approvedById", c.outcome, c."createdAt", c."settledAt"`;
const CHANGE_JOIN = Prisma.sql`FROM "FleetMissionChange" c LEFT JOIN "ApprovalRequest" a ON a.id = c."approvalRequestId"`;

interface ChangeRow {
  id: string; missionId: string; before: unknown; after: unknown; askedByType: string; askedById: string;
  approvalRequestId: string | null; approvedById: string | null; outcome: string | null;
  createdAt: Date; settledAt: Date | null; requestStatus: string | null;
}

function limitsOf(value: unknown): MissionLimits {
  const limits = value as MissionLimits;
  return { costCapUsd: limits.costCapUsd, maxPhases: limits.maxPhases, model: limits.model, reviewModel: limits.reviewModel };
}

/**
 * A change that has no outcome waits only while its request can still approve it. A request that was rejected,
 * expired, cancelled or failed, or that retention has deleted, settles nothing in the table: the read answers
 * `not_approved` for it. A change with no request yet is one this transaction has not settled or attached.
 */
function outcomeOf(row: ChangeRow): ChangeOutcome | null {
  if (row.outcome !== null) return row.outcome as ChangeOutcome;
  if (row.approvalRequestId === null) return null;
  return row.requestStatus === 'pending' || row.requestStatus === 'approved' ? null : 'not_approved';
}

function toChange(row: ChangeRow): MissionChange {
  return {
    id: row.id,
    missionId: row.missionId,
    before: limitsOf(row.before),
    after: limitsOf(row.after),
    askedByType: row.askedByType as MissionChange['askedByType'],
    askedById: row.askedById,
    approvalRequestId: row.approvalRequestId,
    approvedById: row.approvedById,
    outcome: outcomeOf(row),
    createdAt: row.createdAt,
    settledAt: row.settledAt,
  };
}

/**
 * A pending mission `m` whose request `a` is closed and did not approve it. A request that retention purged is closed
 * too. There is no relation between the two tables, so the join is written out.
 */
const UNAPPROVED = Prisma.sql`
  FROM "FleetMission" m LEFT JOIN "ApprovalRequest" a ON a.id = m."approvalRequestId"
  WHERE m.state = 'PENDING' AND m."approvalRequestId" IS NOT NULL
    AND (a.id IS NULL OR a.status IN ('rejected', 'expired', 'cancelled', 'failed'))`;

@Injectable()
export class PrismaMissionRepository extends AbstractPrismaRepository<MissionRecord, FleetMissionRow, string> implements IMissionRepository {
  constructor(@Inject(TRANSACTION_MANAGER) transactionManager: ITransactionManager, private readonly prisma: PrismaService<PrismaClient>) { super(transactionManager); }

  protected modelDelegate(client: unknown): PrismaModelDelegate<FleetMissionRow, string> {
    return (client as Record<string, unknown>).fleetMission as PrismaModelDelegate<FleetMissionRow, string>;
  }
  protected toDomain(row: FleetMissionRow): MissionRecord {
    // The plan text is large and no read of the record carries it: `planText(id)` is its read.
    const { createdAt: _createdAt, updatedAt: _updatedAt, planText: _planText, ...record } = row;
    return {
      ...record,
      costCapUsd: row.costCapUsd.toFixed(4),
      spentUsd: row.spentUsd.toFixed(4),
      state: row.state as MissionState,
      mergeAllowed: row.mergeAllowed,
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
  private toCheckpoint(row: FleetMissionCheckpointRow): CheckpointRecord {
    return {
      ...row,
      changes: row.changes as unknown as GateChange[],
      findings: row.findings as unknown as CheckpointFinding[],
      ciState: row.ciState as CheckpointRecord['ciState'],
      outcome: row.outcome as CheckpointRecord['outcome'],
      mergeOutcome: row.mergeOutcome as CheckpointRecord['mergeOutcome'],
    };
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
  async planText(missionId: string): Promise<string | null> {
    const row = await this.prisma.client.fleetMission.findUnique({ where: { id: missionId }, select: { planText: true } });
    return row?.planText ?? null;
  }
  async setPlanBase(missionId: string, sha: string): Promise<string> {
    await this.prisma.client.fleetMission.updateMany({ where: { id: missionId, planBaseSha: null }, data: { planBaseSha: sha } });
    const row = await this.prisma.client.fleetMission.findUniqueOrThrow({ where: { id: missionId }, select: { planBaseSha: true } });
    return row.planBaseSha ?? sha;
  }
  async markBranchReady(missionId: string, at: Date): Promise<boolean> {
    const { count } = await this.prisma.client.fleetMission.updateMany({
      where: { id: missionId, state: 'RUNNING', branchReadyAt: null }, data: { branchReadyAt: at },
    });
    return count > 0;
  }
  async setApprovalRequestId(id: string, approvalRequestId: string): Promise<MissionRecord> {
    return this.toDomain(await this.prisma.client.fleetMission.update({ where: { id }, data: { approvalRequestId } }));
  }
  async lockById(id: string): Promise<MissionRecord | null> {
    const rows = await this.prisma.client.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT id FROM "FleetMission" WHERE id = ${id} FOR UPDATE`);
    return rows.length ? this.findById(id) : null;
  }
  async list(projectId: string, page: IPageOption, filter: { threadId?: string } = {}): Promise<IPageResult<MissionRecord>> {
    const { current, size } = resolvePageOption(page, PAGE_SIZE_MAX);
    const result = await Paginate(this.prisma.client.fleetMission, { current, size }, {
      where: { projectId, ...(filter.threadId ? { planThreadId: filter.threadId } : {}) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    return result.remap((row) => this.toDomain(row));
  }
  async overviews(missionIds: readonly string[]): Promise<ReadonlyMap<string, MissionOverview>> {
    if (missionIds.length === 0) return new Map();
    const rows = await this.prisma.client.fleetMission.findMany({
      where: { id: { in: [...missionIds] } },
      select: {
        id: true, state: true, createdAt: true,
        repo: { select: { owner: true, name: true } },
        items: { where: { answer: null }, select: { id: true } },
      },
    });
    return new Map(rows.map((row) => [row.id, {
      createdAt: row.createdAt,
      repository: `${row.repo.owner}/${row.repo.name}`,
      openItems: row.state === 'STOPPED' || row.state === 'COMPLETED' ? 0 : row.items.length,
    }]));
  }
  async listAdvanceable(limit: number, afterId: string | null): Promise<MissionRecord[]> {
    // A job names its phase before the phase names its job, and no relation says so: the join is written out.
    const ids = await this.prisma.client.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT m.id FROM "FleetMission" m
      WHERE ${afterId === null ? Prisma.sql`TRUE` : Prisma.sql`m.id > ${afterId}`} AND (
        m.state = 'RUNNING'
        OR (m.state = 'STOPPED' AND EXISTS (
          SELECT 1 FROM "FleetMissionPhase" p WHERE p."missionId" = m.id AND p.outcome IS NULL))
        OR (m.state = 'PAUSED' AND EXISTS (
          SELECT 1 FROM "FleetMissionPhase" p WHERE p."missionId" = m.id AND p.outcome IS NULL
            AND (p."jobId" IS NOT NULL OR EXISTS (SELECT 1 FROM "FleetJob" j WHERE j."missionPhaseId" = p.id)))))
      ORDER BY m.id LIMIT ${limit}`);
    const rows = await this.prisma.client.fleetMission.findMany({
      where: { id: { in: ids.map(({ id }) => id) } }, orderBy: { id: 'asc' },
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
  async phaseJobId(phaseId: string): Promise<string | null> {
    const row = await this.prisma.client.fleetJob.findUnique({ where: { missionPhaseId: phaseId }, select: { id: true } });
    return row?.id ?? null;
  }
  async phaseClaimedBefore(phaseId: string, before: Date): Promise<boolean> {
    return (await this.prisma.client.fleetMissionPhase.count({ where: { id: phaseId, createdAt: { lt: before } } })) > 0;
  }
  async renewClaim(phaseId: string, at: Date): Promise<void> {
    await this.prisma.client.fleetMissionPhase.update({ where: { id: phaseId }, data: { createdAt: at } });
  }
  async setGivenItems(phaseId: string, itemIds: readonly string[]): Promise<void> {
    await this.prisma.client.fleetMissionPhase.update({ where: { id: phaseId }, data: { givenItemIds: [...itemIds] } });
  }
  async sumCost(missionId: string): Promise<string> {
    const { _sum } = await this.prisma.client.fleetJob.aggregate({
      where: { missionId }, _sum: { costSpentUsd: true, costCarriedUsd: true },
    });
    return new Prisma.Decimal(_sum.costSpentUsd ?? 0).add(_sum.costCarriedUsd ?? 0).toFixed(4);
  }
  async finishPhase(phaseId: string, result: PhaseResult): Promise<boolean> {
    const { count } = await this.prisma.client.fleetMissionPhase.updateMany({
      where: { id: phaseId, outcome: null }, data: { ...result },
    });
    return count > 0;
  }
  async checkpoints(missionId: string): Promise<CheckpointRecord[]> {
    const rows = await this.prisma.client.fleetMissionCheckpoint.findMany({
      where: { missionId }, orderBy: { number: 'asc' },
    });
    return rows.map((row) => this.toCheckpoint(row));
  }
  async claimCheckpoint(missionId: string, number: number, phaseNumber: number): Promise<CheckpointRecord | null> {
    // skipDuplicates: a lost claim inserts nothing and leaves a surrounding transaction usable.
    const [row] = await this.prisma.client.fleetMissionCheckpoint.createManyAndReturn({
      data: [{ missionId, number, phaseNumber }],
      skipDuplicates: true,
    });
    return row ? this.toCheckpoint(row) : null;
  }
  async updateCheckpoint(id: string, patch: CheckpointPatch, options?: CheckpointUpdateOptions): Promise<boolean> {
    const { count } = await this.prisma.client.fleetMissionCheckpoint.updateMany({
      where: {
        id,
        outcome: null,
        // `unprepared` is the compare-and-set of preparation: a pass that loses the race writes nothing.
        ...(options?.unprepared ? { headSha: null } : {}),
        // `ciReadAtBefore` is the claim on one read of the CI: a pass whose read is not due yet writes nothing.
        ...(options?.ciReadAtBefore ? { OR: [{ ciReadAt: null }, { ciReadAt: { lte: options.ciReadAtBefore } }] } : {}),
        // `waitSinceNull`: only the first pass to store a wait decides when it began.
        ...(options?.waitSinceNull ? { waitSince: null } : {}),
        // The review predicates fence a delayed attempt against one that has moved on.
        ...(options?.reviewAttempt !== undefined ? { reviewAttempt: options.reviewAttempt } : {}),
        ...(options?.reviewJobId !== undefined ? { reviewJobId: options.reviewJobId } : {}),
        ...(options?.reviewed !== undefined ? { reviewed: options.reviewed } : {}),
        // `ciStateNull`: a CI that has settled is not settled again.
        ...(options?.ciStateNull ? { ciState: null } : {}),
      },
      // The patch is the domain shape: the JSON columns hold GateChange[] and CheckpointFinding[] as they are.
      data: { ...patch } as unknown as Prisma.FleetMissionCheckpointUpdateManyMutationInput,
    });
    return count > 0;
  }
  async reviewJobId(key: string): Promise<string | null> {
    const row = await this.prisma.client.fleetJob.findUnique({ where: { missionReviewKey: key }, select: { id: true } });
    return row?.id ?? null;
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
  async addItems(items: readonly NewMissionItem[]): Promise<MissionItem[]> {
    if (items.length === 0) return [];
    // The ids are given here so the stored rows answer in the order they were asked for, not in table order.
    const ids = items.map(() => randomUUID());
    const rows = await this.prisma.client.fleetMissionItem.createManyAndReturn({
      data: items.map((item, index) => ({ id: ids[index], ...item })),
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    return ids.map((id) => this.toItem(byId.get(id) as FleetMissionItemRow));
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
  async creatorAccess(creator: Pick<MissionRecord, 'createdByType' | 'createdById'>): Promise<{ exists: boolean; disabled: boolean }> {
    if (creator.createdByType === 'AGENT') {
      const agent = await this.prisma.client.agent.findUnique({
        where: { id: creator.createdById }, select: { status: true, deletedAt: true },
      });
      if (agent === null || agent.deletedAt !== null) return { exists: false, disabled: false };
      return { exists: true, disabled: agent.status !== 'ACTIVE' };
    }
    const user = await this.prisma.client.user.findUnique({ where: { id: creator.createdById }, select: { disabled: true } });
    return { exists: user !== null, disabled: user?.disabled ?? false };
  }
  async listUnapproved(limit: number): Promise<{ id: string; createdByType: MissionRecord['createdByType']; createdById: string }[]> {
    return this.prisma.client.$queryRaw(Prisma.sql`SELECT m.id, m."createdByType", m."createdById" ${UNAPPROVED} ORDER BY m.id LIMIT ${limit}`);
  }
  async askClosedWithoutApproval(missionId: string): Promise<boolean> {
    const rows = await this.prisma.client.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT m.id ${UNAPPROVED} AND m.id = ${missionId}`);
    return rows.length > 0;
  }
  async listOrphanedJobs(limit: number): Promise<OrphanedMissionJob[]> {
    return this.prisma.client.$queryRaw<OrphanedMissionJob[]>(Prisma.sql`
      SELECT j.id, j."missionId", j."missionPhaseId", j."projectId"
      FROM "FleetJob" j JOIN "FleetMission" m ON m.id = j."missionId"
      WHERE m.state = 'STOPPED' AND j.state IN ('QUEUED', 'ASSIGNED', 'RUNNING') AND j."cancelRequestedAt" IS NULL
      ORDER BY j.id LIMIT ${limit}`);
  }

  async createChange(data: NewMissionChange): Promise<MissionChange> {
    const row = await this.prisma.client.fleetMissionChange.create({
      data: {
        missionId: data.missionId,
        before: data.before as unknown as Prisma.InputJsonValue,
        after: data.after as unknown as Prisma.InputJsonValue,
        askedByType: data.askedByType,
        askedById: data.askedById,
      },
    });
    return toChange({ ...row, requestStatus: null });
  }

  async setChangeRequest(changeId: string, approvalRequestId: string): Promise<void> {
    await this.prisma.client.fleetMissionChange.update({ where: { id: changeId }, data: { approvalRequestId } });
  }

  async changes(missionId: string): Promise<MissionChange[]> {
    const rows = await this.prisma.client.$queryRaw<ChangeRow[]>(Prisma.sql`
      SELECT ${CHANGE_COLUMNS}, a.status AS "requestStatus" ${CHANGE_JOIN}
      WHERE c."missionId" = ${missionId}
      ORDER BY c."createdAt" DESC, c.id DESC LIMIT ${CHANGES_MAX}`);
    return rows.map(toChange);
  }

  async openChange(missionId: string): Promise<MissionChange | null> {
    // Only a request that can still approve the change holds it open: a rejected, expired, cancelled, failed or
    // purged request settles nothing in the table, so the join is what answers.
    const rows = await this.prisma.client.$queryRaw<ChangeRow[]>(Prisma.sql`
      SELECT ${CHANGE_COLUMNS}, a.status AS "requestStatus" ${CHANGE_JOIN}
      WHERE c."missionId" = ${missionId} AND c.outcome IS NULL AND a.status IN ('pending', 'approved')
      ORDER BY c."createdAt" DESC, c.id DESC LIMIT 1`);
    return rows.length > 0 ? toChange(rows[0] as ChangeRow) : null;
  }

  async settleChange(
    changeId: string, outcome: SettledOutcome, settledAt: Date, approvedById?: string | null,
  ): Promise<boolean> {
    const { count } = await this.prisma.client.fleetMissionChange.updateMany({
      where: { id: changeId, outcome: null },
      data: { outcome, settledAt, ...(approvedById === undefined ? {} : { approvedById }) },
    });
    return count > 0;
  }

  async setLimits(missionId: string, limits: MissionLimits): Promise<void> {
    await this.prisma.client.fleetMission.update({
      where: { id: missionId },
      data: {
        costCapUsd: limits.costCapUsd, maxPhases: limits.maxPhases, model: limits.model, reviewModel: limits.reviewModel,
      },
    });
  }
}
