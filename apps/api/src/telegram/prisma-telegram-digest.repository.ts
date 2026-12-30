import { Injectable } from '@nestjs/common';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { Prisma, type PrismaClient } from '../generated/prisma/client';
import type { AttentionItem } from '../fleet/dashboard/dashboard.types';
import { isOperatorCheckId } from '../fleet/operator/domain/operator.domain';
import { THREAD_JOB_KIND } from '../fleet/common/thread-jobs';
import { accessibleProjectIds } from '../permissions/membership.queries';
import {
  DIGEST_JOB_STATES,
  type DigestJobState,
  type ITelegramDigestRepository,
  type TelegramDigestFindingCounts,
  type TelegramDigestJobTotals,
  type TelegramDigestMissionRun,
  type TelegramDigestMissionRuns,
  type TelegramDigestOpenFinding,
  type TelegramDigestProjectScope,
} from './telegram-digest.builder';

/** The states a job has finished in; a job that finished in the period is never still running. */
const FINISHED_JOB_STATES = ['COMPLETED', 'FAILED', 'ESCALATED', 'CRASHED', 'CANCELLED'] as const;

/**
 * Missions one digest counts. A period with more missions than this keeps the count honest only up to
 * the cap, which is far above what one person runs in a day.
 */
const MISSION_RUN_CAP = 200;

const EMPTY_COUNTS = (): Record<DigestJobState, number> => ({
  completed: 0,
  failed: 0,
  escalated: 0,
  crashed: 0,
  cancelled: 0,
});

/**
 * operator-telegram US-009: the reads of a digest, over jobs, missions, findings and the project
 * access that scopes them. Like `PrismaHomeRepository` a read model over several tables, private to
 * `TelegramModule` — the deliberate exception the design names.
 *
 * A deleted project is left out everywhere; every read that counts findings counts the ones without a
 * project too (a runner or a secret store belongs to no project).
 */
@Injectable()
export class PrismaTelegramDigestRepository implements ITelegramDigestRepository {
  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

  /** The live projects the user has an access source in. Which keys it holds there is not decided here. */
  accessibleProjectIds(userId: string): Promise<string[]> {
    return accessibleProjectIds(this.prisma.client, { type: 'USER', id: userId });
  }

  async finishedJobs(
    scope: TelegramDigestProjectScope,
    start: Date,
    end: Date,
  ): Promise<TelegramDigestJobTotals> {
    const rows = await this.prisma.client.fleetJob.groupBy({
      by: ['state'],
      where: {
        finishedAt: { gte: start, lt: end },
        state: { in: [...FINISHED_JOB_STATES] },
        command: { not: THREAD_JOB_KIND },
        missionId: null,
        // A chat turn is not work koda ran for a ticket or a repo, and a job of a mission is counted
        // by its mission's own line.
        project: { deletedAt: null },
        ...(scope === 'all' ? {} : { projectId: { in: [...scope] } }),
      },
      _count: { _all: true },
      _sum: { costSpentUsd: true, costCarriedUsd: true },
    });

    const counts = EMPTY_COUNTS();
    let cost = new Prisma.Decimal(0);
    for (const row of rows) {
      const state = row.state.toLowerCase();
      if (isDigestJobState(state)) counts[state] += row._count._all;
      cost = cost.add(row._sum.costSpentUsd ?? 0).add(row._sum.costCarriedUsd ?? 0);
    }
    return { counts, costUsd: cost.toFixed(4) };
  }

  async missionRuns(
    scope: TelegramDigestProjectScope,
    start: Date,
    end: Date,
    limit: number,
  ): Promise<TelegramDigestMissionRuns> {
    const phases = await this.prisma.client.fleetJob.groupBy({
      by: ['missionId'],
      where: {
        missionId: { not: null },
        missionPhaseId: { not: null },
        finishedAt: { gte: start, lt: end },
        state: { in: [...FINISHED_JOB_STATES] },
        project: { deletedAt: null },
        ...(scope === 'all' ? {} : { projectId: { in: [...scope] } }),
      },
      _count: { _all: true },
      orderBy: { _count: { missionId: 'desc' } },
      take: MISSION_RUN_CAP,
    });

    const counted = phases.flatMap((row) => (row.missionId === null ? [] : [{ id: row.missionId, phases: row._count._all }]));
    if (counted.length === 0) return { missions: [], total: 0 };

    const rows = await this.prisma.client.fleetMission.findMany({
      where: {
        id: { in: counted.map((one) => one.id) },
        project: { deletedAt: null },
        ...(scope === 'all' ? {} : { projectId: { in: [...scope] } }),
      },
      select: {
        id: true,
        name: true,
        spentUsd: true,
        costCapUsd: true,
        project: { select: { slug: true } },
      },
      take: counted.length,
    });

    const missions: TelegramDigestMissionRun[] = rows.map((row) => ({
      missionId: row.id,
      name: row.name,
      projectSlug: row.project.slug,
      phases: counted.find((one) => one.id === row.id)?.phases ?? 0,
      spentUsd: row.spentUsd.toString(),
      costCapUsd: row.costCapUsd.toString(),
    }));
    // The costliest mission first: a digest is capped, and the expensive ones are what a person looks for.
    missions.sort((left, right) => (
      new Prisma.Decimal(right.spentUsd).comparedTo(new Prisma.Decimal(left.spentUsd))
      || left.name.localeCompare(right.name)
      || left.missionId.localeCompare(right.missionId)
    ));

    return { missions: missions.slice(0, limit), total: missions.length };
  }

  async findingCounts(start: Date, end: Date): Promise<TelegramDigestFindingCounts> {
    const live = liveProjectFinding();
    const [open, errors, opened, closed] = await Promise.all([
      this.prisma.client.operatorFinding.count({ where: { closedAt: null, ...live } }),
      this.prisma.client.operatorFinding.count({ where: { closedAt: null, severity: 'error', ...live } }),
      this.prisma.client.operatorFinding.count({ where: { openedAt: { gte: start, lt: end }, ...live } }),
      this.prisma.client.operatorFinding.count({ where: { closedAt: { gte: start, lt: end }, ...live } }),
    ]);
    return { open, errors, opened, closed };
  }

  /**
   * The open findings, errors first (`error` sorts before `warning`) and then the oldest. A finding
   * whose check koda no longer knows is left out: there is no name to give it.
   */
  async openFindings(limit: number): Promise<TelegramDigestOpenFinding[]> {
    const rows = await this.prisma.client.operatorFinding.findMany({
      where: { closedAt: null, ...liveProjectFinding() },
      select: { checkId: true, severity: true, evidence: true },
      orderBy: [{ severity: 'asc' }, { openedAt: 'asc' }, { id: 'asc' }],
      take: limit,
    });

    return rows.flatMap((row) => {
      if (!isOperatorCheckId(row.checkId)) return [];
      const evidence = row.evidence as Partial<AttentionItem> | null;
      const subjectName = typeof evidence?.subjectName === 'string' ? evidence.subjectName : '';
      return [{
        checkId: row.checkId,
        severity: row.severity === 'error' ? 'error' as const : 'warning' as const,
        subjectName,
      }];
    });
  }
}

/** A finding of a deleted project is left out; one without a project is counted, whatever the scope. */
function liveProjectFinding(): Prisma.OperatorFindingWhereInput {
  return { OR: [{ projectId: null }, { project: { deletedAt: null } }] };
}

function isDigestJobState(value: string): value is DigestJobState {
  return (DIGEST_JOB_STATES as readonly string[]).includes(value);
}
