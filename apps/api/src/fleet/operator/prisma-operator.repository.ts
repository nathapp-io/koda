import { Injectable } from '@nestjs/common';
import type { IPageOption } from '@nathapp/nestjs-common';
import type { IPageResult } from '@nathapp/nestjs-data';
import { Paginate, PrismaService } from '@nathapp/nestjs-prisma';
import { randomUUID } from 'crypto';
import { Prisma, PrismaClient } from '../../generated/prisma/client';
import type { AttentionItem, AttentionKind, Severity } from '../dashboard/dashboard.types';
import {
  CHECK_OUTCOMES,
  CLOSE_REASONS,
  type CheckOutcome,
  type CloseReason,
  type IOperatorRepository,
  type OperatorCheckRecord,
  type OperatorFindingFilter,
  type OperatorFindingProject,
  type OperatorFindingRecord,
} from './domain/operator.domain';

interface CheckRow {
  id: string;
  enabled: boolean;
  lastRunAt: Date | null;
  lastOutcome: string | null;
}

interface FindingRow {
  id: string;
  checkId: string;
  severity: string;
  openedAt: Date;
  lastSeenAt: Date;
  closedAt: Date | null;
  closeReason: string | null;
  projectId: string | null;
  evidence: Prisma.JsonValue;
  project: { slug: string } | null;
}

/** Everything a finding read answers, plus the project whose slug of today it carries. */
const FINDING_SELECT = {
  id: true,
  checkId: true,
  severity: true,
  openedAt: true,
  lastSeenAt: true,
  closedAt: true,
  closeReason: true,
  projectId: true,
  evidence: true,
  project: { select: { slug: true } },
} as const satisfies Prisma.OperatorFindingSelect;

const isOutcome = (value: string | null): value is CheckOutcome =>
  value !== null && (CHECK_OUTCOMES as readonly string[]).includes(value);

const isCloseReason = (value: string | null): value is CloseReason =>
  value !== null && (CLOSE_REASONS as readonly string[]).includes(value);

const toCheckRecord = (row: CheckRow): OperatorCheckRecord => ({
  id: row.id,
  enabled: row.enabled,
  lastRunAt: row.lastRunAt,
  lastOutcome: isOutcome(row.lastOutcome) ? row.lastOutcome : null,
});

/**
 * US-002: the operator's checks and findings. Transaction-scoped inside `txManager.run` (nestjs-prisma
 * ALS proxy), like `FleetHealthAlertsRepository`. Not an `AbstractPrismaRepository`: every method is a
 * filtered write or raw SQL over the partial unique index that holds one open finding per key.
 */
@Injectable()
export class PrismaOperatorRepository implements IOperatorRepository {
  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

  private get db() {
    return this.prisma.client;
  }

  async listChecks(): Promise<OperatorCheckRecord[]> {
    const rows = await this.db.operatorCheck.findMany({
      orderBy: { id: 'asc' },
      select: { id: true, enabled: true, lastRunAt: true, lastOutcome: true },
    });
    return rows.map(toCheckRecord);
  }

  async lockCheck(id: AttentionKind): Promise<OperatorCheckRecord> {
    // The typed insert is the row write (contextless-write and audit coverage see it); the lock is the
    // raw statement, which is only meaningful inside the caller's transaction.
    await this.db.operatorCheck.createMany({ data: [{ id }], skipDuplicates: true });
    const rows = await this.db.$queryRaw<CheckRow[]>`
      SELECT "id", "enabled", "lastRunAt", "lastOutcome" FROM "OperatorCheck" WHERE "id" = ${id} FOR UPDATE`;
    const row = rows[0];
    if (row === undefined) throw new Error(`operator check ${id} vanished under its lock`);
    return toCheckRecord(row);
  }

  async saveRun(id: AttentionKind, now: Date, outcome: CheckOutcome): Promise<void> {
    await this.db.operatorCheck.upsert({
      where: { id },
      create: { id, lastRunAt: now, lastOutcome: outcome },
      update: { lastRunAt: now, lastOutcome: outcome },
    });
  }

  async setEnabled(id: AttentionKind, enabled: boolean): Promise<void> {
    await this.db.operatorCheck.upsert({
      where: { id },
      create: { id, enabled },
      update: { enabled },
    });
  }

  findOpen(id: AttentionKind): Promise<Array<{ id: string; key: string }>> {
    return this.db.operatorFinding.findMany({
      where: { checkId: id, closedAt: null },
      orderBy: { openedAt: 'asc' },
      select: { id: true, key: true },
    });
  }

  async saveSeen(id: AttentionKind, items: readonly AttentionItem[], now: Date): Promise<void> {
    if (items.length === 0) return;
    const projectIds = await this.projectIdsBySlug(items);
    const values = items.map((item) => Prisma.sql`(
      ${randomUUID()}, ${id}, ${item.key}, ${item.severity},
      ${item.projectSlug === null ? null : (projectIds.get(item.projectSlug) ?? null)},
      CAST(${JSON.stringify(item)} AS jsonb),
      CAST(${now.toISOString()} AS timestamp(3)), CAST(${now.toISOString()} AS timestamp(3))
    )`);
    // One statement for every item: the partial unique index `OperatorFinding_open_key` is the
    // conflict target, so a key with an open finding keeps its id and openedAt and takes what the
    // check answered now, while a closed one opens a new finding beside it.
    await this.db.$queryRaw`
      INSERT INTO "OperatorFinding" ("id", "checkId", "key", "severity", "projectId", "evidence", "openedAt", "lastSeenAt")
      VALUES ${Prisma.join(values)}
      ON CONFLICT ("key") WHERE "closedAt" IS NULL DO UPDATE SET
        "severity" = EXCLUDED."severity",
        "evidence" = EXCLUDED."evidence",
        "projectId" = EXCLUDED."projectId",
        "lastSeenAt" = EXCLUDED."lastSeenAt"`;
  }

  async close(ids: readonly string[], now: Date, reason: CloseReason): Promise<number> {
    if (ids.length === 0) return 0;
    const rows = await this.db.operatorFinding.updateManyAndReturn({
      where: { id: { in: [...ids] }, closedAt: null },
      data: { closedAt: now, closeReason: reason },
      select: { id: true },
    });
    return rows.length;
  }

  async purgeClosed(before: Date): Promise<number> {
    const result = await this.db.operatorFinding.deleteMany({ where: { closedAt: { lt: before } } });
    return result.count;
  }

  /**
   * US-004: the open findings of every check, counted by the database. The left join is why this is
   * raw SQL: a finding of a soft-deleted project is in no count, while a finding without a project (a
   * runner, a secret store) has nothing to join and is counted all the same.
   */
  async countOpenFindings(): Promise<Map<string, number>> {
    const rows = await this.db.$queryRaw<Array<{ checkId: string; open: number }>>`
      SELECT f."checkId" AS "checkId", COUNT(*)::int AS "open"
      FROM "OperatorFinding" f
      LEFT JOIN "Project" p ON p."id" = f."projectId"
      WHERE f."closedAt" IS NULL AND (f."projectId" IS NULL OR p."deletedAt" IS NULL)
      GROUP BY f."checkId"`;
    return new Map(rows.map((row) => [row.checkId, row.open] as const));
  }

  listFindingProjects(): Promise<OperatorFindingProject[]> {
    return this.db.project.findMany({
      where: { deletedAt: null, operatorFindings: { some: {} } },
      orderBy: { slug: 'asc' },
      select: { id: true, slug: true },
    });
  }

  async findFindingPage(
    filter: OperatorFindingFilter,
    page: IPageOption,
  ): Promise<IPageResult<OperatorFindingRecord>> {
    const where: Prisma.OperatorFindingWhereInput = {
      // Open or closed, never both: an open finding carries no `closedAt`.
      closedAt: filter.state === 'open' ? null : { not: null },
      ...(filter.projectId !== undefined ? { projectId: filter.projectId } : {}),
      // A finding of a deleted project is in no read; one without a project stays in the list.
      OR: [{ projectId: null }, { project: { deletedAt: null } }],
    };
    // Open findings: errors before warnings — `SEVERITIES` holds only those two, and they sort that
    // way ascending — then the oldest `openedAt`, then by id. Closed ones: the newest close first.
    const orderBy: Prisma.OperatorFindingOrderByWithRelationInput[] = filter.state === 'open'
      ? [{ severity: 'asc' }, { openedAt: 'asc' }, { id: 'asc' }]
      : [{ closedAt: 'desc' }, { id: 'asc' }];
    const rows = await Paginate(this.db.operatorFinding, page, { where, orderBy, select: FINDING_SELECT });
    return rows.remap((row: FindingRow): OperatorFindingRecord => ({
      id: row.id,
      checkId: row.checkId as AttentionKind,
      severity: row.severity as Severity,
      openedAt: row.openedAt,
      lastSeenAt: row.lastSeenAt,
      closedAt: row.closedAt,
      closeReason: isCloseReason(row.closeReason) ? row.closeReason : null,
      projectId: row.projectId,
      projectSlug: row.project?.slug ?? null,
      evidence: row.evidence as unknown as AttentionItem,
    }));
  }

  /** The project of each item's slug; an item without a slug, or with an unknown one, has none. */
  private async projectIdsBySlug(items: readonly AttentionItem[]): Promise<Map<string, string>> {
    const slugs = [...new Set(items.flatMap((item) => (item.projectSlug === null ? [] : [item.projectSlug])))];
    if (slugs.length === 0) return new Map();
    const rows = await this.db.project.findMany({ where: { slug: { in: slugs } }, select: { id: true, slug: true } });
    return new Map(rows.map((row) => [row.slug, row.id] as const));
  }
}
