import { Inject, Injectable } from '@nestjs/common';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { Prisma, PrismaClient, type FleetJob as FleetJobRow } from '../../generated/prisma/client';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { agentInputOf, agentResultOf, fixOutcomeOf, type FleetJobRecord } from '../jobs/domain/fleet-job.domain';
import type { PrincipalRef } from '../../permissions/permissions.types';
import { FleetJobState } from '../../common/enums';
import { FleetFlowState } from './flow-states';
import type { FlowStep } from './flow-steps';
import type { FlowQuestion } from './flow-calls';
import type { AdvanceableFlow, CreatorAccess, FlowJobRow, IFleetFlowStepRepository, LatestFlowJob, MarkFlowStepData, OrphanedFlowJob } from './domain/fleet-flow-step.domain';

@Injectable()
export class PrismaFleetFlowStepRepository implements IFleetFlowStepRepository {
  constructor(
    @Inject(TRANSACTION_MANAGER) private readonly transactionManager: ITransactionManager,
    private readonly prisma: PrismaService<PrismaClient>,
  ) {}

  private get db() {
    return this.prisma.client;
  }

  async setSpent(flowId: string, spentUsd: string): Promise<void> {
    await this.db.fleetFlow.update({ where: { id: flowId }, data: { spentUsd: new Prisma.Decimal(spentUsd) } });
  }

  async creatorAccess(ref: PrincipalRef): Promise<CreatorAccess> {
    if (ref.type === 'AGENT') {
      const agent = await this.db.agent.findUnique({ where: { id: ref.id }, select: { id: true } });
      return { exists: agent !== null, disabled: false };
    }
    const user = await this.db.user.findUnique({ where: { id: ref.id }, select: { disabled: true } });
    return user === null ? { exists: false, disabled: false } : { exists: true, disabled: user.disabled };
  }

  async markStep(flowId: string, featureId: string, step: FlowStep, data: MarkFlowStepData): Promise<void> {
    await this.db.fleetFlow.update({ where: { id: flowId }, data: { state: data.flowState } });
    await this.db.fleetFlowFeature.update({
      where: { id: featureId },
      data: { state: 'RUNNING', currentStep: step, ...(data.prNumber !== undefined ? { prNumber: data.prNumber } : {}) },
    });
  }

  async complete(flowId: string, now: Date): Promise<void> {
    await this.db.fleetFlow.update({ where: { id: flowId }, data: { state: 'COMPLETED', endedAt: now } });
    await this.db.fleetFlowFeature.updateMany({ where: { flowId, state: { not: 'MERGED' } }, data: { state: 'COMPLETED' } });
  }

  async setFeatureBranch(featureId: string, branch: string): Promise<void> {
    await this.db.fleetFlowFeature.update({ where: { id: featureId }, data: { branch } });
  }

  async markFeatureState(featureId: string, state: string): Promise<void> {
    await this.db.fleetFlowFeature.update({ where: { id: featureId }, data: { state } });
  }

  async setFlowState(flowId: string, state: string): Promise<void> {
    await this.db.fleetFlow.update({ where: { id: flowId }, data: { state } });
  }

  /**
   * Every live flow is advanceable, whatever the number of its features: the advance service picks
   * the feature the flow has active (US-008), so a flow of a set is no longer left alone. US-012: a
   * flow that waits for a merge is advanced too, so its awaited PRs are polled.
   */
  async listAdvanceable(limit: number, afterId: string | null): Promise<AdvanceableFlow[]> {
    const rows = await this.db.$queryRaw<Array<{ id: string; createdByType: string; createdById: string }>>(Prisma.sql`
      SELECT flow."id", flow."createdByType", flow."createdById"
        FROM "FleetFlow" AS flow
       WHERE flow."state" IN ('APPROVED', 'RUNNING', 'WAITING_MERGE')
         AND (${afterId}::text IS NULL OR flow."id" > ${afterId})
       ORDER BY flow."id" ASC
       LIMIT ${limit}
    `);
    return rows.map((row) => ({ ...row, createdByType: row.createdByType as AdvanceableFlow['createdByType'] }));
  }

  async listOrphanedJobs(limit: number): Promise<OrphanedFlowJob[]> {
    const rows = await this.db.fleetJob.findMany({
      where: {
        state: { in: [FleetJobState.QUEUED, FleetJobState.ASSIGNED, FleetJobState.RUNNING] },
        cancelRequestedAt: null,
        flow: { is: { state: FleetFlowState.STOPPED } },
      },
      orderBy: { id: 'asc' },
      take: limit,
      select: { id: true, flowId: true, projectId: true },
    });
    return rows.flatMap(({ id, flowId, projectId }) => (flowId === null ? [] : [{ id, flowId, projectId }]));
  }

  async latestJob(flowId: string): Promise<FleetJobRecord | null> {
    const row = await this.db.fleetJob.findFirst({ where: { flowId }, orderBy: [{ queuedAt: 'desc' }, { id: 'desc' }] });
    return row ? this.toJob(row) : null;
  }

  async listFlowJobs(flowId: string, limit: number): Promise<{ jobs: FlowJobRow[]; truncated: boolean }> {
    const rows = await this.db.fleetJob.findMany({
      where: { flowId },
      orderBy: [{ queuedAt: 'desc' }, { id: 'desc' }],
      take: Math.max(0, limit) + 1,
      select: { id: true, flowFeatureId: true, flowStep: true, command: true, state: true, costSpentUsd: true, costCarriedUsd: true, queuedAt: true, finishedAt: true },
    });
    const truncated = rows.length > limit;
    const jobs = rows.slice(0, Math.max(0, limit)).reverse().map((row) => ({
      ...row,
      costSpentUsd: row.costSpentUsd.toFixed(4),
      costCarriedUsd: row.costCarriedUsd.toFixed(4),
    }));
    return { jobs, truncated };
  }

  /**
   * One statement, so the row and the status belong to the same snapshot: an ingest that fills a RUN's
   * `resultPrUrl` also marks its attempt settled, in one transaction, and reading the two apart could
   * pair a row from before that commit with a status from after it.
   *
   * US-001: the row is the flow's job of one feature, so a job of a later feature never answers for the
   * feature that is running.
   */
  async latestJobWithIngest(flowId: string, featureId: string): Promise<LatestFlowJob | null> {
    const rows = await this.db.$queryRaw<Array<FleetJobRow & { ingestSettled: boolean }>>(Prisma.sql`
      SELECT job.*, EXISTS (
               SELECT 1
                 FROM "FleetBundleIngest" AS ingest
                WHERE ingest."jobId" = job."id"
                  AND ingest."leaseEpoch" = job."leaseEpoch"
                  AND ingest."status" IN ('done', 'partial', 'failed')
             ) AS "ingestSettled"
        FROM "FleetJob" AS job
       WHERE job."flowId" = ${flowId}
         AND job."flowFeatureId" = ${featureId}
       ORDER BY job."queuedAt" DESC, job."id" DESC
       LIMIT 1
    `);
    const row = rows[0];
    if (!row) return null;
    const { ingestSettled, ...job } = row;
    return { job: this.toJob(job), ingestSettled };
  }

  async latestJobForStep(flowId: string, featureId: string, step: FlowStep): Promise<FleetJobRecord | null> {
    const row = await this.db.fleetJob.findFirst({ where: { flowId, flowFeatureId: featureId, flowStep: step }, orderBy: [{ queuedAt: 'desc' }, { id: 'desc' }] });
    return row ? this.toJob(row) : null;
  }

  async countJobsForStepSince(flowId: string, featureId: string, step: FlowStep, since: Date): Promise<number> {
    return this.db.fleetJob.count({ where: { flowId, flowFeatureId: featureId, flowStep: step, queuedAt: { gte: since } } });
  }

  async projectSlug(projectId: string): Promise<string | null> {
    const project = await this.db.project.findFirst({ where: { id: projectId, deletedAt: null }, select: { slug: true } });
    return project?.slug ?? null;
  }

  async setBranch(flowId: string, branch: string): Promise<void> {
    await this.db.fleetFlow.update({ where: { id: flowId }, data: { branch } });
  }

  async recordCalls(flowId: string, featureId: string, jobId: string, specSha: string | null, options: { setSha?: boolean } = {}): Promise<void> {
    await this.transactionManager.run(async () => {
      await this.db.fleetFlowFeature.update({ where: { id: featureId }, data: { callsJobId: jobId } });
      if (specSha !== null) {
        await this.db.fleetFlow.update({ where: { id: flowId }, data: { specSha, ...(options.setSha ? { setSha: specSha } : {}) } });
      }
    });
  }

  async recordRulings(flowId: string, featureId: string, jobId: string): Promise<void> {
    await this.db.fleetFlowFeature.updateMany({ where: { id: featureId, flowId }, data: { rulingsJobId: jobId } });
  }

  async recordPrdEdits(flowId: string, featureId: string, jobId: string): Promise<void> {
    await this.db.fleetFlowFeature.updateMany({ where: { id: featureId, flowId }, data: { prdEditsJobId: jobId } });
  }

  /**
   * The feature waits for the answers to the questions of the review job `jobId`. The answers of an
   * earlier review are cleared with `Prisma.DbNull` (a nullable JSON column keeps its value for a
   * plain `null`), so the stored answers only ever belong to the review that is waited on.
   */
  async setWaiting(flowId: string, featureId: string, input: { jobId: string; questions: FlowQuestion[] }): Promise<void> {
    await this.db.fleetFlow.update({ where: { id: flowId }, data: { state: 'WAITING_ANSWER' } });
    await this.db.fleetFlowFeature.update({
      where: { id: featureId },
      data: {
        questionsJobId: input.jobId,
        questions: input.questions as unknown as Prisma.InputJsonValue,
        state: 'WAITING_ANSWER',
        answers: Prisma.DbNull,
        answeredById: null,
        answeredAt: null,
      },
    });
  }

  async setTicket(flowId: string, ticketId: string): Promise<boolean> {
    const result = await this.db.fleetFlow.updateMany({ where: { id: flowId, ticketId: null }, data: { ticketId } });
    return result.count === 1;
  }

  async addFeatureTicket(featureId: string, ticketId: string): Promise<void> {
    await this.db.fleetFlowFeatureTicket.createMany({ data: [{ featureId, ticketId }], skipDuplicates: true });
  }

  async latestRunJobId(flowId: string, featureId: string): Promise<string | null> {
    const run = await this.db.fleetJob.findFirst({
      where: { flowId, flowFeatureId: featureId, command: 'RUN' },
      orderBy: [{ queuedAt: 'desc' }, { id: 'desc' }],
      select: { id: true },
    });
    return run?.id ?? null;
  }

  async sumCost(flowId: string): Promise<string> {
    const totals = await this.db.fleetJob.aggregate({ where: { flowId }, _sum: { costSpentUsd: true, costCarriedUsd: true } });
    return new Prisma.Decimal(totals._sum.costSpentUsd ?? 0)
      .add(totals._sum.costCarriedUsd ?? 0)
      .toFixed(4);
  }

  async ingestSettled(jobId: string, leaseEpoch: number): Promise<boolean> {
    return (await this.db.fleetBundleIngest.findFirst({
      where: { jobId, leaseEpoch, status: { in: ['done', 'partial', 'failed'] } },
      select: { id: true },
    })) !== null;
  }

  private toJob(row: Awaited<ReturnType<typeof this.db.fleetJob.findFirst>> & object): FleetJobRecord {
    const job = row as Record<string, unknown>;
    return {
      ...job,
      maxCostUsd: (job['maxCostUsd'] as Prisma.Decimal).toString(),
      costSpentUsd: (job['costSpentUsd'] as Prisma.Decimal).toString(),
      costCarriedUsd: (job['costCarriedUsd'] as Prisma.Decimal).toString(),
      command: job['command'] as FleetJobRecord['command'],
      state: job['state'] as FleetJobRecord['state'],
      bashMode: job['bashMode'] as FleetJobRecord['bashMode'],
      requestedByType: job['requestedByType'] as FleetJobRecord['requestedByType'],
      fixOutcome: fixOutcomeOf(job['fixOutcome'] as string | null),
      fixReady: job['fixReady'] as FleetJobRecord['fixReady'],
      agentInput: agentInputOf(job['agentInput']),
      agentResult: agentResultOf(job['agentResult']),
      flowId: job['flowId'] as string | null,
      flowStep: job['flowStep'] as string | null,
    } as FleetJobRecord;
  }
}
