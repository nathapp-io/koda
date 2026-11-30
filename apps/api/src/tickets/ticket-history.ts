import { Injectable } from '@nestjs/common';
import { ApiProperty } from '@nestjs/swagger';
import { PrismaService } from '@nathapp/nestjs-prisma';
import type { PrismaClient } from '../generated/prisma/client';
import { readPrincipalNames } from '../common/utils/event-labels';

/** The ticket events the Activity feed shows (R3-16), by their stored action. */
const HISTORY_ACTIONS = { TICKET_CREATED: 'created', status_changed: 'status', assigned: 'assigned' } as const;
type HistoryKind = (typeof HISTORY_ACTIONS)[keyof typeof HISTORY_ACTIONS];

/** The longest history one read answers; a ticket's own lifecycle stays far below it. */
export const TICKET_HISTORY_LIMIT = 200;

/** One row of a ticket's history (R3-16): what changed, who did it and when. Names never carry an email. */
export class TicketHistoryEntryDto {
  @ApiProperty() id!: string;
  @ApiProperty({ enum: ['created', 'status', 'assigned'] }) kind!: HistoryKind;
  @ApiProperty({ type: String, nullable: true }) fromStatus!: string | null;
  @ApiProperty({ type: String, nullable: true }) toStatus!: string | null;
  /** The new assignee's display name; null when the ticket was unassigned or the assignee no longer resolves. */
  @ApiProperty({ type: String, nullable: true }) assigneeName!: string | null;
  /** True only when an `assigned` event cleared the assignee; an unresolvable assignee is not an unassignment. */
  @ApiProperty() unassigned!: boolean;
  @ApiProperty({ type: String, nullable: true }) actorName!: string | null;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
}

@Injectable()
export class TicketHistoryReader {
  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

  /**
   * The ticket's newest `TICKET_HISTORY_LIMIT` events, oldest first, read inside its project only: a ticket
   * bounced through many transitions keeps its latest state in the feed rather than its first.
   */
  async read(projectId: string, ticketId: string): Promise<TicketHistoryEntryDto[]> {
    const newest = await this.prisma.client.ticketEvent.findMany({
      where: { projectId, ticketId, action: { in: Object.keys(HISTORY_ACTIONS) } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: TICKET_HISTORY_LIMIT,
      select: { id: true, action: true, actorId: true, data: true, createdAt: true },
    });
    const rows = [...newest].reverse();
    const parsed = rows.map((row) => ({ row, data: parseData(row.data) }));
    const names = await readPrincipalNames(this.prisma.client, [
      ...rows.map((row) => row.actorId),
      ...parsed.flatMap(({ data }) => (typeof data.assignedTo === 'string' ? [data.assignedTo] : [])),
    ]);
    return parsed.map(({ row, data }) => Object.assign(new TicketHistoryEntryDto(), {
      id: row.id,
      kind: HISTORY_ACTIONS[row.action as keyof typeof HISTORY_ACTIONS],
      fromStatus: typeof data.fromStatus === 'string' ? data.fromStatus : null,
      toStatus: typeof data.newStatus === 'string' ? data.newStatus : null,
      assigneeName: typeof data.assignedTo === 'string' ? names.get(data.assignedTo) ?? null : null,
      unassigned: row.action === 'assigned' && (data.assignedTo === null || data.assignedTo === undefined),
      actorName: names.get(row.actorId) ?? null,
      createdAt: row.createdAt.toISOString(),
    }));
  }
}

/** A stored event payload; an unreadable one is treated as empty rather than failing the whole history. */
function parseData(raw: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}
