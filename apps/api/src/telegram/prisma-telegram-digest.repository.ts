import { Injectable } from '@nestjs/common';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { Prisma, type PrismaClient } from '../generated/prisma/client';
import type { AttentionItem } from '../fleet/dashboard/dashboard.types';
import { isOperatorCheckId } from '../fleet/operator/domain/operator.domain';
import { THREAD_JOB_KIND } from '../fleet/common/thread-jobs';
import { accessibleProjectIds } from '../permissions/membership.queries';
import {
  DIGEST_JOB_STATES,
  WAITING_CHECK_IDS,
  type DigestJobState,
  type ITelegramDigestRepository,
  type TelegramDigestActionCounts,
  type TelegramDigestDueReminders,
  type TelegramDigestFindingCounts,
  type TelegramDigestJobTotals,
  type TelegramDigestMissionRun,
  type TelegramDigestMissionRuns,
  type TelegramDigestOpenFinding,
  type TelegramDigestProjectScope,
  type TelegramDigestWaitingFinding,
  type TelegramDigestWaitingFindings,
} from './telegram-digest.builder';

/** The states a job has finished in; a job that finished in the period is never still running. */
const FINISHED_JOB_STATES = ['COMPLETED', 'FAILED', 'ESCALATED', 'CRASHED', 'CANCELLED'] as const;

/**
 * One row of the mission read: the mission, how many of its phases finished in the period, and how
 * many missions the scope holds in all (a window count, taken before the `LIMIT`).
 */
interface MissionRunRow {
  id: string;
  name: string;
  projectSlug: string;
  phases: number;
  spentUsd: string;
  costCapUsd: string;
  total: number;
}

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

  /**
   * The missions with a phase job that finished in the period. One statement answers both the rows a
   * digest shows — the costliest first, at most `limit` of them — and `total`, the exact number of
   * missions the scope holds: the window count is taken before `LIMIT`, so `- and <n> more` never
   * comes from a capped read.
   */
  async missionRuns(
    scope: TelegramDigestProjectScope,
    start: Date,
    end: Date,
    limit: number,
  ): Promise<TelegramDigestMissionRuns> {
    if (scope !== 'all' && scope.length === 0) return { missions: [], total: 0 };

    const rows = await this.prisma.client.$queryRaw<MissionRunRow[]>(Prisma.sql`
      WITH "phases" AS (
        SELECT j."missionId" AS "missionId", COUNT(*)::int AS "phases"
        FROM "FleetJob" j
        WHERE j."missionId" IS NOT NULL
          AND j."missionPhaseId" IS NOT NULL
          AND j."finishedAt" >= ${start} AND j."finishedAt" < ${end}
          AND j."state" IN (${Prisma.join([...FINISHED_JOB_STATES])})
        GROUP BY j."missionId"
      )
      SELECT m."id", m."name", p."slug" AS "projectSlug", c."phases",
        (m."spentUsd"::text) AS "spentUsd", (m."costCapUsd"::text) AS "costCapUsd",
        (COUNT(*) OVER ())::int AS "total"
      FROM "FleetMission" m
      JOIN "phases" c ON c."missionId" = m."id"
      JOIN "Project" p ON p."id" = m."projectId"
      WHERE p."deletedAt" IS NULL
        AND ${scope === 'all' ? Prisma.sql`TRUE` : Prisma.sql`m."projectId" IN (${Prisma.join([...scope])})`}
      ORDER BY m."spentUsd" DESC, m."name" ASC, m."id" ASC
      LIMIT ${limit}`);

    return {
      total: rows[0]?.total ?? 0,
      missions: rows.map((row): TelegramDigestMissionRun => ({
        missionId: row.id,
        name: row.name,
        projectSlug: row.projectSlug,
        phases: row.phases,
        spentUsd: row.spentUsd,
        costCapUsd: row.costCapUsd,
      })),
    };
  }

  async findingCounts(start: Date, end: Date): Promise<TelegramDigestFindingCounts> {
    const reported = operatorFinding();
    const [open, errors, opened, closed] = await Promise.all([
      this.prisma.client.operatorFinding.count({ where: { closedAt: null, ...reported } }),
      this.prisma.client.operatorFinding.count({ where: { closedAt: null, severity: 'error', ...reported } }),
      this.prisma.client.operatorFinding.count({ where: { openedAt: { gte: start, lt: end }, ...reported } }),
      this.prisma.client.operatorFinding.count({ where: { closedAt: { gte: start, lt: end }, ...reported } }),
    ]);
    return { open, errors, opened, closed };
  }

  /**
   * The open findings of the checks the Operator section reports, errors first (`error` sorts before
   * `warning`) and then the oldest. A finding whose check koda no longer knows is left out: there is
   * no name to give it; one of the two release-watch checks is the `Waiting on you` section's (US-009).
   */
  async openFindings(limit: number): Promise<TelegramDigestOpenFinding[]> {
    const rows = await this.prisma.client.operatorFinding.findMany({
      where: { closedAt: null, ...operatorFinding() },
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

  /**
   * US-009: the open findings of the two release-watch checks of the live projects, the oldest
   * `openedAt` first, at most `limit` of them and how many there are in all. A finding whose stored
   * evidence no longer names the thing it waits for is still counted, and left to the builder to drop.
   */
  async waitingFindings(limit: number): Promise<TelegramDigestWaitingFindings> {
    const where: Prisma.OperatorFindingWhereInput = {
      closedAt: null,
      checkId: { in: [...WAITING_CHECK_IDS] },
      ...liveProjectFinding(),
    };
    const [rows, total] = await Promise.all([
      this.prisma.client.operatorFinding.findMany({
        where,
        select: { checkId: true, evidence: true },
        orderBy: [{ openedAt: 'asc' }, { id: 'asc' }],
        take: limit,
      }),
      this.prisma.client.operatorFinding.count({ where }),
    ]);

    return {
      total,
      findings: rows.flatMap((row) => {
        const finding = waitingFindingOf(row.checkId, row.evidence);
        return finding === null ? [] : [finding];
      }),
    };
  }

  /** Actions finished in the half-open period, excluding ended, pending and deleted projects. */
  async actionCounts(start: Date, end: Date): Promise<TelegramDigestActionCounts> {
    const rows = await this.prisma.client.operatorAction.groupBy({
      by: ['outcome'],
      where: {
        finishedAt: { gte: start, lt: end },
        outcome: { in: ['stopped', 'restarted', 'passed', 'cleaned', 'not_stopped', 'not_restarted', 'failed_again', 'not_rerun', 'not_cleaned'] },
        OR: [{ projectId: null }, { project: { deletedAt: null } }],
      },
      _count: { _all: true },
    });
    const counts: TelegramDigestActionCounts = { stopped: 0, restarted: 0, ciPassed: 0, cleaned: 0, failed: 0 };
    for (const row of rows) {
      if (row.outcome === 'stopped') counts.stopped += row._count._all;
      else if (row.outcome === 'restarted') counts.restarted += row._count._all;
      else if (row.outcome === 'passed') counts.ciPassed += row._count._all;
      else if (row.outcome === 'cleaned') counts.cleaned += row._count._all;
      else counts.failed += row._count._all;
    }
    return counts;
  }

  /**
   * The user's own reminders that are due — open, with a `dueAt` — the oldest `dueAt` first, at most
   * `limit` of them, and how many the user holds in all. A reminder is never read across users.
   */
  async dueReminders(userId: string, limit: number): Promise<TelegramDigestDueReminders> {
    const where: Prisma.ReminderWhereInput = { userId, doneAt: null, dueAt: { not: null } };
    const [rows, total] = await Promise.all([
      this.prisma.client.reminder.findMany({
        where,
        select: { text: true },
        orderBy: [{ dueAt: 'asc' }, { id: 'asc' }],
        take: limit,
      }),
      this.prisma.client.reminder.count({ where }),
    ]);
    return { texts: rows.map((row) => row.text), total };
  }
}

/** A finding of a deleted project is left out; one without a project is counted, whatever the scope. */
function liveProjectFinding(): Prisma.OperatorFindingWhereInput {
  return { OR: [{ projectId: null }, { project: { deletedAt: null } }] };
}

/**
 * US-009: what the Operator section reports — a finding of a live project (or of none) whose check it
 * names. The two checks of the release watch belong to the `Waiting on you` section: leaving them out
 * here is what keeps them from being said twice.
 */
function operatorFinding(): Prisma.OperatorFindingWhereInput {
  return { ...liveProjectFinding(), checkId: { notIn: [...WAITING_CHECK_IDS] } };
}

/**
 * US-009: one stored finding of the two release-watch checks as the section words it. The evidence is
 * JSON no schema constrains, so what it says is checked; a finding it no longer words is `null`.
 */
function waitingFindingOf(
  checkId: string,
  evidence: Prisma.JsonValue,
): TelegramDigestWaitingFinding | null {
  if (checkId !== 'work_unreleased' && checkId !== 'release_undeployed') return null;
  const item = evidence as Partial<AttentionItem> | null;
  const subjectName = typeof item?.subjectName === 'string' ? item.subjectName : '';
  const since = typeof item?.since === 'string' ? item.since : null;

  if (checkId === 'work_unreleased') {
    const release = item?.release;
    if (typeof release?.tag !== 'string' || typeof release.commits !== 'number') return null;
    return { checkId, subjectName, since, release: { tag: release.tag, commits: release.commits } };
  }
  const environment = item?.environment;
  const state = environment?.state;
  if (state !== 'behind' && state !== 'unread') return null;
  return {
    checkId,
    subjectName,
    since,
    environment: {
      state,
      version: typeof environment?.version === 'string' ? environment.version : null,
      tag: typeof environment?.tag === 'string' ? environment.tag : null,
    },
  };
}

function isDigestJobState(value: string): value is DigestJobState {
  return (DIGEST_JOB_STATES as readonly string[]).includes(value);
}
