import { Injectable } from '@nestjs/common';
import { Page } from '@nathapp/nestjs-common';
import type { IPageOption } from '@nathapp/nestjs-common';
import { Paginate, PrismaService } from '@nathapp/nestjs-prisma';
import type { IPageResult } from '@nathapp/nestjs-data';
import type { Prisma, PrismaClient } from '../generated/prisma/client';
import type {
  IReminderRepository,
  NewReminder,
  ReminderDueAt,
  ReminderPatch,
  ReminderRecord,
  ReminderState,
} from './domain/reminder.domain';

/** The columns every reminder read answers; the relations are never joined. */
const REMINDER_COLUMNS = {
  id: true,
  userId: true,
  projectId: true,
  text: true,
  date: true,
  time: true,
  timezone: true,
  repeat: true,
  nextAt: true,
  dueAt: true,
  doneAt: true,
  createdAt: true,
  updatedAt: true,
} as const satisfies Prisma.ReminderSelect;

type ReminderRow = Prisma.ReminderGetPayload<{ select: typeof REMINDER_COLUMNS }>;

const toRecord = (row: ReminderRow): ReminderRecord => ({
  id: row.id,
  userId: row.userId,
  projectId: row.projectId,
  text: row.text,
  date: row.date,
  time: row.time,
  timezone: row.timezone,
  repeat: row.repeat as ReminderRecord['repeat'],
  nextAt: row.nextAt,
  dueAt: row.dueAt,
  doneAt: row.doneAt,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

/** The `nextAt`, then `id`, order both open listings share. */
const OPEN_ORDER: Prisma.ReminderOrderByWithRelationInput[] = [{ nextAt: 'asc' }, { id: 'asc' }];

/**
 * The part of a page window `[start, end)` that falls inside the list `[from, from + count)`; null when
 * the two do not overlap, so the list is not read at all.
 */
function overlapWindow(
  from: number,
  count: number,
  start: number,
  end: number,
): { skip: number; take: number } | null {
  const first = Math.max(from, start);
  const last = Math.min(from + count, end);
  return last > first ? { skip: first - from, take: last - first } : null;
}

/**
 * US-006: the reminder rows. Deliberately not an `AbstractPrismaRepository`, like
 * `PrismaHeartbeatRepository`: every method is a filtered read or write over one user's rows, and the
 * date-guarded writes are the point — a reminder moves only while the date that was read still holds.
 */
@Injectable()
export class PrismaReminderRepository implements IReminderRepository {
  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

  private get db() {
    return this.prisma.client;
  }

  /** Open reminders: the due ones first, then the earliest `nextAt`, then by id. Done: newest first. */
  async page(userId: string, state: ReminderState, page: IPageOption): Promise<IPageResult<ReminderRecord>> {
    if (state === 'done') {
      const done = await Paginate(this.db.reminder, page, {
        where: { userId, doneAt: { not: null } },
        orderBy: [{ doneAt: 'desc' }, { id: 'asc' }],
      });
      return done.remap(toRecord);
    }
    return this.pageOpen(userId, page);
  }

  countOpen(userId: string): Promise<number> {
    return this.db.reminder.count({ where: { userId, doneAt: null } });
  }

  async find(userId: string, id: string): Promise<ReminderRecord | null> {
    const row = await this.db.reminder.findFirst({ where: { id, userId }, select: REMINDER_COLUMNS });
    return row === null ? null : toRecord(row);
  }

  async findById(id: string): Promise<ReminderRecord | null> {
    const row = await this.db.reminder.findUnique({ where: { id }, select: REMINDER_COLUMNS });
    return row === null ? null : toRecord(row);
  }

  async dueBefore(now: Date, limit: number): Promise<ReminderRecord[]> {
    const rows = await this.db.reminder.findMany({
      // `nextAt <= now` leaves out a reminder with no next occurrence, which is never due.
      where: { nextAt: { lte: now } },
      orderBy: OPEN_ORDER,
      take: limit,
      select: REMINDER_COLUMNS,
    });
    return rows.map(toRecord);
  }

  async shareLockedDueAt(id: string): Promise<ReminderDueAt | null> {
    const rows = await this.db.$queryRaw<Array<{ dueAt: Date | null }>>`
      SELECT "dueAt" FROM "Reminder" WHERE "id" = ${id} FOR SHARE
    `;
    return rows.length === 0 ? null : { dueAt: rows[0].dueAt };
  }

  async lockUser(userId: string): Promise<void> {
    await this.db.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
  }

  async lock(userId: string, id: string): Promise<ReminderRecord | null> {
    const rows = await this.db.$queryRaw<ReminderRow[]>`
      SELECT * FROM "Reminder" WHERE "id" = ${id} AND "userId" = ${userId} FOR UPDATE
    `;
    return rows[0] === undefined ? null : toRecord(rows[0]);
  }

  async create(data: NewReminder): Promise<ReminderRecord> {
    const row = await this.db.reminder.create({
      data: {
        userId: data.userId,
        projectId: data.projectId,
        text: data.text,
        date: data.date,
        time: data.time,
        timezone: data.timezone,
        repeat: data.repeat,
        nextAt: data.nextAt,
      },
      select: REMINDER_COLUMNS,
    });
    return toRecord(row);
  }

  async update(userId: string, id: string, patch: ReminderPatch): Promise<ReminderRecord | null> {
    // A guarded update rather than `update`, which throws P2025 on a row that is gone or someone else's.
    const rows = await this.db.reminder.updateManyAndReturn({
      where: { id, userId },
      data: patch,
      select: REMINDER_COLUMNS,
    });
    const row = rows[0];
    return row === undefined ? null : toRecord(row);
  }

  async delete(userId: string, id: string): Promise<boolean> {
    const result = await this.db.reminder.deleteMany({ where: { id, userId } });
    return result.count > 0;
  }

  async markDue(id: string, expectedNextAt: Date, dueAt: Date, nextAt: Date | null): Promise<boolean> {
    // One statement: the row takes the new due time and the next one only while `nextAt` is still the
    // value the ticker read, so a reminder another tick moved is left as that tick left it.
    const rows = await this.db.reminder.updateManyAndReturn({
      where: { id, nextAt: expectedNextAt },
      data: { dueAt, nextAt },
      select: { id: true },
    });
    return rows.length > 0;
  }

  async acknowledge(id: string, expectedDueAt: Date, doneAt: Date | null): Promise<boolean> {
    // One statement, guarded by the `dueAt` that was read: an acknowledgement that raced a later date
    // changes nothing.
    const rows = await this.db.reminder.updateManyAndReturn({
      where: { id, dueAt: expectedDueAt },
      data: { dueAt: null, doneAt },
      select: { id: true },
    });
    return rows.length > 0;
  }

  /**
   * The open page: the due reminders (they have a `dueAt`) first, then the earliest `nextAt`, then by id.
   * `dueAt` being set is the sort key, which no column order can express, so the two lists are counted
   * and read separately and joined at the window — the second list starts where the first one ends.
   */
  private async pageOpen(userId: string, page: IPageOption): Promise<IPageResult<ReminderRecord>> {
    const dueWhere: Prisma.ReminderWhereInput = { userId, doneAt: null, dueAt: { not: null } };
    const restingWhere: Prisma.ReminderWhereInput = { userId, doneAt: null, dueAt: null };
    const [dueCount, restingCount] = await Promise.all([
      this.db.reminder.count({ where: dueWhere }),
      this.db.reminder.count({ where: restingWhere }),
    ]);

    const start = (page.current - 1) * page.size;
    const end = start + page.size;
    const dueWindow = overlapWindow(0, dueCount, start, end);
    const restingWindow = overlapWindow(dueCount, restingCount, start, end);
    const [dueRows, restingRows] = await Promise.all([
      dueWindow === null
        ? []
        : this.db.reminder.findMany({ where: dueWhere, orderBy: OPEN_ORDER, select: REMINDER_COLUMNS, ...dueWindow }),
      restingWindow === null
        ? []
        : this.db.reminder.findMany({
            where: restingWhere,
            orderBy: OPEN_ORDER,
            select: REMINDER_COLUMNS,
            ...restingWindow,
          }),
    ]);

    const records = [...dueRows, ...restingRows].map(toRecord);
    return new Page<ReminderRecord>(page, dueCount + restingCount, records);
  }
}
