import { Injectable } from '@nestjs/common';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { randomUUID } from 'crypto';
import { Prisma, PrismaClient } from '../../generated/prisma/client';
import type { AttentionItem, AttentionKind } from '../dashboard/dashboard.types';
import {
  CHECK_OUTCOMES,
  type CheckOutcome,
  type CloseReason,
  type IOperatorRepository,
  type OperatorCheckRecord,
} from './domain/operator.domain';

interface CheckRow {
  id: string;
  enabled: boolean;
  lastRunAt: Date | null;
  lastOutcome: string | null;
}

const isOutcome = (value: string | null): value is CheckOutcome =>
  value !== null && (CHECK_OUTCOMES as readonly string[]).includes(value);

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

  /** The project of each item's slug; an item without a slug, or with an unknown one, has none. */
  private async projectIdsBySlug(items: readonly AttentionItem[]): Promise<Map<string, string>> {
    const slugs = [...new Set(items.flatMap((item) => (item.projectSlug === null ? [] : [item.projectSlug])))];
    if (slugs.length === 0) return new Map();
    const rows = await this.db.project.findMany({ where: { slug: { in: slugs } }, select: { id: true, slug: true } });
    return new Map(rows.map((row) => [row.slug, row.id] as const));
  }
}
