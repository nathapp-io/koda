/**
 * Reminders (US-006): a note a user keeps for a date, once or repeated. `nextAt` is the next time it
 * is due, `dueAt` the time it became due and was not acknowledged yet, and `doneAt` the time it was
 * closed — an open reminder has no `doneAt`, a due one also has a `dueAt`. The Prisma mapping lives in
 * `prisma-reminder.repository.ts`.
 */
import type { IPageOption } from '@nathapp/nestjs-common';
import type { IPageResult } from '@nathapp/nestjs-data';

/** How a reminder repeats: once, or the same day every 1 or 3 months from its `date`. */
export type ReminderRepeat = 'none' | 'monthly' | 'quarterly';

/** The two listings of a user's reminders: the open ones (the default), or the done ones. */
export type ReminderState = 'open' | 'done';

/** The most open reminders one user may keep. */
export const REMINDERS_MAX_OPEN = 200;

export interface ReminderRecord {
  id: string;
  userId: string;
  /** The project the reminder was made for; null for a personal one or a deleted project. */
  projectId: string | null;
  text: string;
  /** `YYYY-MM-DD`: the first occurrence, in `timezone`. */
  date: string;
  /** `HH:MM`: the local time of every occurrence. */
  time: string;
  timezone: string;
  repeat: ReminderRepeat;
  /** When the reminder is next due, or null when it has no occurrence left. */
  nextAt: Date | null;
  /** When it became due and was not acknowledged; null while it is not due. */
  dueAt: Date | null;
  /** When it was closed; null while it is open. */
  doneAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** What a share-locked read of a reminder answers: its `dueAt`, still holding the lock of the transaction. */
export interface ReminderDueAt {
  dueAt: Date | null;
}

/** What `create` needs; the row's id and timestamps are the database's. */
export interface NewReminder {
  userId: string;
  projectId: string | null;
  text: string;
  date: string;
  time: string;
  timezone: string;
  repeat: ReminderRepeat;
  nextAt: Date | null;
}

/** What `update` changes: the fields a user may edit, and the dates worked out from them. */
export type ReminderPatch = Partial<
  Pick<ReminderRecord, 'projectId' | 'text' | 'date' | 'time' | 'timezone' | 'repeat' | 'nextAt' | 'dueAt' | 'doneAt'>
>;

/**
 * A user's reminders. Not an `AbstractPrismaRepository`, like `PrismaHeartbeatRepository`: every method
 * is a filtered read or write of one user's rows, the guarded date writes included.
 */
export interface IReminderRepository {
  /** One page of the user's reminders, and none of anyone else's. */
  page(userId: string, state: ReminderState, page: IPageOption): Promise<IPageResult<ReminderRecord>>;
  /** The open reminders the user keeps, against `REMINDERS_MAX_OPEN`. */
  countOpen(userId: string): Promise<number>;
  /** One reminder of this user; null when it is gone or belongs to someone else. */
  find(userId: string, id: string): Promise<ReminderRecord | null>;
  /** One reminder by id, whoever owns it: the system's read for the ticker's notification (US-008). */
  findById(id: string): Promise<ReminderRecord | null>;
  /**
   * The reminders the ticker has to make due: `nextAt` is not after `now`, the oldest first, at most
   * `limit` of them (US-008).
   */
  dueBefore(now: Date, limit: number): Promise<ReminderRecord[]>;
  /**
   * Reads the reminder's `dueAt` under `SELECT … FOR SHARE`, so the row cannot move while the caller
   * resolves its notification; null when the row is gone. Call inside `txManager.run` (US-008).
   */
  shareLockedDueAt(id: string): Promise<ReminderDueAt | null>;
  /** Serializes create/reopen quota checks for this user. Call inside the write transaction. */
  lockUser(userId: string): Promise<void>;
  /** Reads the owned row under SELECT FOR UPDATE in the caller's transaction. */
  lock(userId: string, id: string): Promise<ReminderRecord | null>;
  create(data: NewReminder): Promise<ReminderRecord>;
  /** Answers the updated row, or null when the user has no such reminder. */
  update(userId: string, id: string, patch: ReminderPatch): Promise<ReminderRecord | null>;
  /** Hard-deletes one of the user's reminders; true when a row was deleted. */
  delete(userId: string, id: string): Promise<boolean>;
  /**
   * Makes the reminder due, only while its `nextAt` is still `expectedNextAt`: the value that was read
   * decides, so a reminder that another tick already moved is left alone. True when the row still had it.
   */
  markDue(id: string, expectedNextAt: Date, dueAt: Date, nextAt: Date | null): Promise<boolean>;
  /**
   * Acknowledges the due reminder, only while its `dueAt` is still `expectedDueAt`, and clears `dueAt`.
   * `doneAt` closes it — a reminder with no occurrence left — and is null for one that repeats.
   */
  acknowledge(id: string, expectedDueAt: Date, doneAt: Date | null): Promise<boolean>;
}

/**
 * The source id of a reminder's notification: the reminder and the date it went due, so the message of
 * one date is not the message of the next (`<id>:<dueAt as ISO text>`).
 */
export function reminderSourceId(id: string, dueAt: Date): string {
  return `${id}:${dueAt.toISOString()}`;
}

/** Private to `RemindersModule`: a repository token is never exported. */
export const REMINDER_REPOSITORY = Symbol('REMINDER_REPOSITORY');
