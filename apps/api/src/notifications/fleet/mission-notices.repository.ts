import { Injectable } from '@nestjs/common';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { PrismaClient } from '../../generated/prisma/client';
import type { TrackedNotice, TrackedNoticeKind } from './mission-notice-tracker.service';

const TRACKED_KINDS: readonly TrackedNoticeKind[] = ['items', 'paused', 'budget'];
const isTrackedKind = (kind: string): kind is TrackedNoticeKind =>
  (TRACKED_KINDS as readonly string[]).includes(kind);

/**
 * missions-attention US-003: the `FleetMissionNotice` rows. Transaction-scoped inside txManager.run (nestjs-prisma
 * ALS proxy). Not an `AbstractPrismaRepository`, as `FleetHealthAlertsRepository` beside it: every method is a
 * filtered write or raw SQL.
 */
@Injectable()
export class MissionNoticesRepository {
  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

  private get db() {
    return this.prisma.client;
  }

  /** A row with that id stays as it is: a budget notice keeps the id its mission and cap give it. */
  async open(notice: TrackedNotice): Promise<void> {
    await this.db.fleetMissionNotice.createMany({
      data: [{ id: notice.id, missionId: notice.missionId, kind: notice.kind, itemIds: [...notice.itemIds] }],
      skipDuplicates: true,
    });
  }

  async findOpen(missionId: string): Promise<TrackedNotice[]> {
    const rows = await this.db.fleetMissionNotice.findMany({
      where: { missionId, closedAt: null },
      select: { id: true, missionId: true, kind: true, itemIds: true },
    });
    return rows.flatMap((row) => (isTrackedKind(row.kind) ? [{ ...row, kind: row.kind }] : []));
  }

  /** Return only IDs changed by this close, so a replica that lost the close CAS resolves no notification. */
  async close(ids: readonly string[], now: Date): Promise<string[]> {
    if (ids.length === 0) return [];
    const rows = await this.db.fleetMissionNotice.updateManyAndReturn({
      where: { id: { in: [...ids] }, closedAt: null },
      data: { closedAt: now },
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }

  /** Wait for an in-flight close; an absent row is false (a notice that never clears). Call inside txManager.run. */
  async isClosed(noticeId: string): Promise<boolean> {
    const rows = await this.db.$queryRaw<Array<{ closedAt: Date | null }>>`
      SELECT "closedAt" FROM "FleetMissionNotice" WHERE "id" = ${noticeId} FOR SHARE`;
    return rows.length > 0 && rows[0].closedAt !== null;
  }
}
