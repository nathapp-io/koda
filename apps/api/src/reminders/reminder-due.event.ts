/**
 * US-008: the outbox event that tells a reminder's owner it is due. The ticker enqueues it inside the
 * transaction that makes the reminder due; `ReminderDueSubscriber` turns it into one notification.
 * Pure, so both sides can import it without pulling a Nest module in.
 */
export const REMINDER_DUE = 'reminder_due';

/** What the ticker records: the reminder and the date it went due (`dueAt` as ISO text). */
export interface ReminderDuePayload {
  reminderId: string;
  dueAt: string;
}

/** What the subscriber acts on: the same payload, with the date parsed. */
export interface ReminderDueEvent {
  reminderId: string;
  dueAt: Date;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/** A stored payload that is missing a field or carries an unreadable date is skipped, never fatal. */
export function parseReminderDuePayload(raw: unknown): ReminderDueEvent | null {
  if (!isObject(raw)) return null;
  const { reminderId, dueAt } = raw;
  if (typeof reminderId !== 'string' || reminderId.length === 0 || typeof dueAt !== 'string') return null;
  const date = new Date(dueAt);
  if (Number.isNaN(date.getTime())) return null;
  return { reminderId, dueAt: date };
}
