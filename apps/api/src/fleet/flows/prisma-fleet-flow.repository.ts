import { posix } from 'node:path';
import { Inject, Injectable } from '@nestjs/common';
import { resolvePageOption, type IPageOption } from '@nathapp/nestjs-common';
import { AbstractPrismaRepository, Paginate, PrismaService, type PrismaModelDelegate } from '@nathapp/nestjs-prisma';
import { TRANSACTION_MANAGER, type IPageResult, type ITransactionManager } from '@nathapp/nestjs-data';
import type { HandoffRecordFile } from '@nathapp/fleet-protocol';
import { Prisma, type FleetFlow as FleetFlowRow, type FleetFlowFeature as FleetFlowFeatureRow, type PrismaClient } from '../../generated/prisma/client';
import { canTransitionFlow, FleetFlowState, isLiveFlowState } from './flow-states';
import { FlowTransitionError, type CreateFleetFlow, type FleetFlowFeatureRecord, type FlowMockRecord, type FleetFlowRecord, type IFleetFlowRepository } from './domain/fleet-flow.domain';
import { handoffRecordOf } from '../common/handoff-record';
import type { FlowAnswer, FlowQuestion } from './flow-calls';

const PAGE_SIZE_MAX = 100;

/**
 * US-003: a feature row as the flow reads it. The handoff record is never loaded with the flow, so
 * the row type leaves it out and the mapping cannot carry it into a DTO or an approval card.
 */
type FleetFlowFeatureReadRow = Omit<FleetFlowFeatureRow, 'handoffRecord'> & {
  tickets?: Array<{ ticket: { id: string; number: number; title: string; status: string; deletedAt: Date | null; project: { key: string } } }>;
};

/** US-003: the flow's features, without the handoff record. */
const FLOW_FEATURES = {
  orderBy: { position: 'asc' as const },
  omit: { handoffRecord: true as const },
  include: {
    tickets: {
      orderBy: { ticket: { number: 'asc' as const } },
      select: { ticket: { select: { id: true, number: true, title: true, status: true, deletedAt: true, project: { select: { key: true } } } } },
    },
  },
};

@Injectable()
export class PrismaFleetFlowRepository extends AbstractPrismaRepository<FleetFlowRecord, FleetFlowRow, string> implements IFleetFlowRepository {
  constructor(@Inject(TRANSACTION_MANAGER) private readonly transactionManager: ITransactionManager, private readonly prisma: PrismaService<PrismaClient>) { super(transactionManager); }

  protected modelDelegate(client: unknown): PrismaModelDelegate<FleetFlowRow, string> {
    return (client as Record<string, unknown>).fleetFlow as PrismaModelDelegate<FleetFlowRow, string>;
  }
  protected toDomain(row: FleetFlowRow & { features?: FleetFlowFeatureReadRow[] }): FleetFlowRecord {
    return { ...row, costCapUsd: row.costCapUsd.toFixed(4), spentUsd: row.spentUsd.toFixed(4), entry: row.entry as FleetFlowRecord['entry'], createdByType: row.createdByType as FleetFlowRecord['createdByType'], state: row.state as FleetFlowRecord['state'], approvalMode: row.approvalMode as FleetFlowRecord['approvalMode'], uiMockGap: row.uiMockGap as FleetFlowRecord['uiMockGap'], features: [...(row.features ?? [])].sort((a, b) => a.position - b.position).map((feature) => this.toFeature(feature)) };
  }
  /** The questions and the answers are JSON columns: an array when the column holds one, null when it is empty. */
  private toFeature(row: FleetFlowFeatureReadRow): FleetFlowFeatureRecord {
    const tickets = (row.tickets ?? []).map(({ ticket: { id, number, title, status, deletedAt, project } }) => ({
      id, ref: `${project.key}-${number}`, title, status, deleted: deletedAt !== null,
    }));
    return { ...row, tickets, questions: jsonArray<FlowQuestion>(row.questions), answers: jsonArray<FlowAnswer>(row.answers) };
  }
  protected toPersistenceCreate(record: FleetFlowRecord) { return { ...record }; }
  protected toPersistenceUpdate(patch: Partial<FleetFlowRecord>) { return { ...patch }; }

  async create(data: CreateFleetFlow): Promise<FleetFlowRecord> {
    return this.toDomain(await this.prisma.client.fleetFlow.create({ data: {
      projectId: data.projectId, repoId: data.repoId, threadId: data.threadId ?? null, entry: data.entry,
      createdByType: data.createdByType, createdById: data.createdById, branch: data.branch, specSha: data.specSha,
      // US-001: a new flow's set sha is the sha it was approved with.
      setSha: data.specSha,
      pinnedRunnerId: data.pinnedRunnerId ?? null, reviewerRole: data.reviewerRole, supervisorRole: data.supervisorRole,
      costCapUsd: data.costCapUsd, approvalMode: data.approvalMode ?? null,
      uiMockGap: data.uiMockGap, uiMockGapAcked: data.uiMockGapAcked,
      features: { create: data.features.map(({ feature, specPath, dependsOn, mockPaths, ticketIds = [] }, position) => ({
        position, feature, specPath: posix.normalize(specPath), dependsOn, mockPaths, state: 'PENDING',
        tickets: { create: ticketIds.map((ticketId) => ({ ticketId })) },
        // US-003: the handoff record belongs to the flow's first feature; the read omits it again.
        ...(position === 0 && data.handoff
          ? { handoff: true, handoffRecord: data.handoff.record as unknown as Prisma.InputJsonValue }
          : {}),
      })) },
    }, include: { features: FLOW_FEATURES } }));
  }
  async findById(id: string): Promise<FleetFlowRecord | null> {
    const row = await this.prisma.client.fleetFlow.findUnique({ where: { id }, include: { features: FLOW_FEATURES } });
    return row ? this.toDomain(row) : null;
  }
  async lockById(id: string): Promise<FleetFlowRecord | null> {
    const rows = await this.prisma.client.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT id FROM "FleetFlow" WHERE id = ${id} FOR UPDATE`);
    return rows.length ? this.findById(id) : null;
  }
  async findPage(filters: { projectId: string; threadId?: string }, page: IPageOption): Promise<IPageResult<FleetFlowRecord>> {
    const { current, size } = resolvePageOption(page, PAGE_SIZE_MAX);
    const result = await Paginate(this.prisma.client.fleetFlow, { current, size }, { where: { projectId: filters.projectId, ...(filters.threadId ? { threadId: filters.threadId } : {}) }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], include: { features: FLOW_FEATURES } });
    return result.remap((row) => this.toDomain(row));
  }
  async findOpenStopTicket(repoId: string, feature: string): Promise<{ id: string; ref: string } | null> {
    const row = await this.prisma.client.fleetFlow.findFirst({
      where: {
        repoId, features: { some: { feature } },
        ticket: { deletedAt: null, status: { notIn: ['CLOSED', 'REJECTED'] } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { ticket: { select: { id: true, number: true, project: { select: { key: true } } } } },
    });
    return row?.ticket ? { id: row.ticket.id, ref: `${row.ticket.project.key}-${row.ticket.number}` } : null;
  }
  async findLiveForThread(threadId: string, repoId?: string): Promise<FleetFlowRecord | null> {
    const rows = await this.prisma.client.fleetFlow.findMany({ where: { threadId, ...(repoId === undefined ? {} : { repoId }), state: { notIn: [FleetFlowState.COMPLETED, FleetFlowState.STOPPED] } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1, include: { features: FLOW_FEATURES } });
    const row = rows[0]; return row && isLiveFlowState(row.state) ? this.toDomain(row) : null;
  }
  async findLiveForSpec(repoId: string, branch: string, specSha: string): Promise<FleetFlowRecord | null> {
    const rows = await this.prisma.client.fleetFlow.findMany({ where: { repoId, branch, specSha, state: { notIn: [FleetFlowState.COMPLETED, FleetFlowState.STOPPED] } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1, include: { features: FLOW_FEATURES } });
    const row = rows[0]; return row && isLiveFlowState(row.state) ? this.toDomain(row) : null;
  }
  /**
   * US-003: the live flow on a repo and branch, whatever its spec sha. A handoff flow is found by
   * its branch alone, so a flow whose sha a caller does not hold is still found.
   */
  async findLiveForBranch(repoId: string, branch: string): Promise<FleetFlowRecord | null> {
    const rows = await this.prisma.client.fleetFlow.findMany({ where: { repoId, branch, state: { notIn: [FleetFlowState.COMPLETED, FleetFlowState.STOPPED] } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1, include: { features: FLOW_FEATURES } });
    const row = rows[0]; return row && isLiveFlowState(row.state) ? this.toDomain(row) : null;
  }
  /**
   * US-003: the record a handoff feature carries. The only read of the stored record: the RUN
   * dispatch needs it, and nothing else loads it. Null when the feature has no record (or does not
   * exist).
   */
  async findHandoffRecord(featureId: string): Promise<HandoffRecordFile[] | null> {
    const row = await this.prisma.client.fleetFlowFeature.findUnique({ where: { id: featureId }, select: { handoffRecord: true } });
    return row ? handoffRecordOf(row.handoffRecord) : null;
  }
  private async transition(id: string, target: FleetFlowRecord['state'], data: Prisma.FleetFlowUpdateInput): Promise<FleetFlowRecord> {
    const result = await this.transactionManager.run(async () => {
      const current = await this.lockById(id);
      if (!current) throw new FlowTransitionError(id, 'missing', target);
      if (!canTransitionFlow(current.state, target)) throw new FlowTransitionError(id, current.state, target);
      await this.prisma.client.fleetFlow.update({ where: { id }, data });
      if (target === FleetFlowState.STOPPED) {
        await this.prisma.client.fleetFlowFeature.updateMany({ where: { flowId: id }, data: { state: 'STOPPED' } });
      } else if (target === FleetFlowState.PENDING) {
        await this.prisma.client.fleetFlowFeature.updateMany({ where: { flowId: id }, data: { state: 'PENDING', currentStep: null } });
      }
      return this.findById(id);
    });
    if (!result) throw new FlowTransitionError(id, 'missing', target);
    return result;
  }
  approve(id: string, data: { mode: FleetFlowRecord['approvalMode'] & string; approverId: string; approvedAt: Date; approvalRequestId: string | null }): Promise<FleetFlowRecord> {
    return this.transition(id, FleetFlowState.APPROVED, { state: FleetFlowState.APPROVED, approvalMode: data.mode, approverId: data.approverId, approvedAt: data.approvedAt, approvalRequestId: data.approvalRequestId });
  }
  async setApprovalRequestId(id: string, approvalRequestId: string): Promise<FleetFlowRecord> {
    const result = await this.transactionManager.run(async () => {
      const current = await this.lockById(id);
      if (!current) throw new FlowTransitionError(id, 'missing', 'same-state');
      await this.prisma.client.fleetFlow.update({ where: { id }, data: { approvalRequestId } });
      return this.findById(id);
    });
    if (!result) throw new FlowTransitionError(id, 'missing', 'same-state');
    return result;
  }
  reask(id: string, data: { specSha: string; approvalRequestId: string }): Promise<FleetFlowRecord> {
    return this.transition(id, FleetFlowState.PENDING, { state: FleetFlowState.PENDING, specSha: data.specSha, setSha: data.specSha, approvalRequestId: data.approvalRequestId, approvalMode: null, approverId: null, approvedAt: null });
  }
  async updateSha(id: string, specSha: string): Promise<FleetFlowRecord> {
    const result = await this.transactionManager.run(async () => {
      const current = await this.lockById(id);
      if (!current) throw new FlowTransitionError(id, 'missing', 'same-state');
      await this.prisma.client.fleetFlow.update({ where: { id }, data: { specSha, setSha: specSha } });
      return this.findById(id);
    });
    if (!result) throw new FlowTransitionError(id, 'missing', 'same-state');
    return result;
  }
  async updateMockRecord(id: string, { uiMockGap, uiMockGapAcked, features }: FlowMockRecord): Promise<void> {
    await this.prisma.client.fleetFlow.update({ where: { id }, data: {
      uiMockGap, uiMockGapAcked,
      features: { update: features.map((feature) => ({ where: { id: feature.id }, data: { mockPaths: feature.mockPaths, mockRefsMissing: [] } })) },
    } });
  }
  async updateMockRefsMissing(featureId: string, mockRefsMissing: string[]): Promise<void> {
    await this.prisma.client.fleetFlowFeature.update({ where: { id: featureId }, data: { mockRefsMissing } });
  }
  stop(id: string, reason: string, now: Date, detail?: string | null): Promise<FleetFlowRecord> {
    return this.transition(id, FleetFlowState.STOPPED, { state: FleetFlowState.STOPPED, stopReason: reason, stopDetail: detail ?? null, endedAt: now });
  }
  restart(id: string): Promise<FleetFlowRecord> {
    return this.transactionManager.run(async () => {
      await this.prisma.client.fleetFlowFeature.updateMany({ where: { flowId: id }, data: { state: 'RUNNING' } });
      return this.transition(id, FleetFlowState.RUNNING, { state: FleetFlowState.RUNNING, stopReason: null, stopDetail: null, endedAt: null });
    });
  }
  /**
   * The answers a human gave to the review the feature waits on. The feature keeps the questions and
   * the job they belong to, so the stored answers apply to that review only; the flow resumes.
   */
  async recordAnswers(flowId: string, featureId: string, input: { answers: FlowAnswer[]; userId: string; at: Date }): Promise<FleetFlowRecord> {
    const result = await this.transactionManager.run(async () => {
      await this.prisma.client.fleetFlow.update({ where: { id: flowId }, data: { state: FleetFlowState.RUNNING } });
      await this.prisma.client.fleetFlowFeature.update({
        where: { id: featureId },
        data: {
          answers: input.answers as unknown as Prisma.InputJsonValue,
          answeredById: input.userId,
          answeredAt: input.at,
          state: FleetFlowState.RUNNING,
        },
      });
      return this.findById(flowId);
    });
    if (!result) throw new FlowTransitionError(flowId, 'missing', FleetFlowState.RUNNING);
    return result;
  }
}

/** A JSON column holds the questions or the answers as an array; an empty column reads back as null. */
function jsonArray<T>(value: Prisma.JsonValue | null | undefined): T[] | null {
  return Array.isArray(value) ? (value as unknown as T[]) : null;
}
