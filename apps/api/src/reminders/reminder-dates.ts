import { canonicalTimezone, nextFireAfter } from '../fleet/schedules/cron-schedule';
import type { ReminderRepeat } from './domain/reminder.domain';

/** The stored schedule of a reminder: its first date in `timezone`, at `time`, and whether it repeats. */
export interface ReminderSchedule {
  /** `YYYY-MM-DD`, the first occurrence. */
  date: string;
  /** `HH:MM`, the local time of every occurrence. */
  time: string;
  timezone: string;
  repeat: ReminderRepeat;
}

interface CivilDate {
  year: number;
  month: number;
  day: number;
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
/** `HH:MM` on a 24-hour clock, as the reminder's `time` column holds it. */
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const HOUR_MS = 60 * 60 * 1000;
/** Every occurrence is asked of cron-parser from 48 hours before its date (spec §Reminders and their dates). */
const ASK_BEFORE_MS = 48 * HOUR_MS;
/** How many months an occurrence step adds; `none` has one occurrence and no step. */
const MONTH_STEP: Record<ReminderRepeat, number> = { none: 0, monthly: 1, quarterly: 3 };

const daysInMonth = (year: number, month: number): number => new Date(Date.UTC(year, month, 0)).getUTCDate();

const pad = (value: number): string => String(value).padStart(2, '0');

const isoDate = (day: CivilDate): string => `${day.year}-${pad(day.month)}-${pad(day.day)}`;

/** The civil date of `date`; a date that does not exist is refused with an error naming it. */
function parseDate(date: string): CivilDate {
  const match = DATE.exec(date);
  if (match === null) throw new Error(`date must be YYYY-MM-DD, got ${JSON.stringify(date)}`);
  const value: CivilDate = { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
  if (value.month < 1 || value.month > 12 || value.day < 1 || value.day > daysInMonth(value.year, value.month)) {
    throw new Error(`date ${date} does not exist`);
  }
  return value;
}

/** `HH:MM` as an hour and a minute; anything else is refused with an error naming it. */
function parseTime(time: string): { hour: number; minute: number } {
  const match = TIME.exec(time);
  if (match === null) throw new Error(`time must be HH:MM, got ${JSON.stringify(time)}`);
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

/**
 * The civil date `months` after `base`. The day is `base.day`, or the month's last day when the month
 * is too short for it, so the 31st of January is followed by the 28th of February and then the 31st of
 * March again (spec §Reminders and their dates).
 */
function occurrenceDate(base: CivilDate, months: number): CivilDate {
  const index = base.year * 12 + (base.month - 1) + months;
  const year = Math.floor(index / 12);
  const month = (index % 12) + 1;
  return { year, month, day: Math.min(base.day, daysInMonth(year, month)) };
}

/** The civil date `days` after `day`. */
function addDays(day: CivilDate, days: number): CivilDate {
  const date = new Date(Date.UTC(day.year, day.month - 1, day.day + days));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

/** The date an instant has in `timezone`, as `YYYY-MM-DD`. */
function localDate(instant: Date, timezone: string): string {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const parts = new Map(format.formatToParts(instant).map((part) => [part.type, part.value]));
  return `${parts.get('year')}-${parts.get('month')}-${parts.get('day')}`;
}

/**
 * The instant of one occurrence, at `hour`:`minute` local time on `day` in `timezone`.
 *
 * A change of the clocks can skip that local time: cron-parser then answers the same date of a later
 * year. So the local date of its answer is compared with the wanted one, and when they differ the
 * occurrence is the first minute of the wanted date from `hour` on — that date still has its reminder.
 * When the skipped time runs up to midnight no such minute is left, and it is the start of the next date.
 * A local time that occurs twice counts once, the first time, which is what cron-parser answers.
 */
function occurrenceAt(day: CivilDate, hour: number, minute: number, timezone: string): Date {
  const from = new Date(Date.UTC(day.year, day.month - 1, day.day) - ASK_BEFORE_MS);
  const at = nextFireAfter(`${minute} ${hour} ${day.day} ${day.month} *`, timezone, from);
  if (localDate(at, timezone) === isoDate(day)) return at;
  const later = nextFireAfter(`* ${hour}-23 ${day.day} ${day.month} *`, timezone, from);
  if (localDate(later, timezone) === isoDate(day)) return later;
  return occurrenceAt(addDays(day, 1), 0, 0, timezone);
}

/**
 * The first `HH:MM` strictly after `after` of a schedule that repeats every day. A day whose change of the
 * clocks skips that time still has its occurrence, as `occurrenceAt` says. The walk starts a day early, because
 * the occurrence of yesterday may be the start of today.
 */
export function nextDaily(time: string, timezone: string, after: Date): Date {
  const { hour, minute } = parseTime(time);
  const zone = canonicalTimezone(timezone);
  const today = parseDate(localDate(after, zone));
  for (let days = -1; ; days += 1) {
    const at = occurrenceAt(addDays(today, days), hour, minute, zone);
    if (at.getTime() > after.getTime()) return at;
  }
}

/**
 * US-006: the first occurrence strictly after `after`, or null when there is none — a one-off
 * reminder whose date is passed. The occurrences are the date itself and, for `monthly` and
 * `quarterly`, the same day 1, 2, 3… or 3, 6, 9… months later, always counted from `date`.
 */
export function nextOccurrence(schedule: ReminderSchedule, after: Date): Date | null {
  const base = parseDate(schedule.date);
  const { hour, minute } = parseTime(schedule.time);
  const timezone = canonicalTimezone(schedule.timezone);
  // The record is the exhaustive list of repeats; the cast is what lets an unknown one be refused.
  const step: number | undefined = (MONTH_STEP as Record<string, number | undefined>)[schedule.repeat];
  if (step === undefined) {
    throw new Error(`repeat must be none, monthly or quarterly, got ${JSON.stringify(schedule.repeat)}`);
  }
  if (step === 0) {
    const once = occurrenceAt(base, hour, minute, timezone);
    return once.getTime() > after.getTime() ? once : null;
  }

  // Start two months before `after`'s month: an occurrence that early is certainly passed, so the walk
  // only looks at the few months around `after` instead of every one since `date`. Occurrences strictly
  // increase, so the walk always reaches the first one after `after`.
  const afterMonths = after.getUTCFullYear() * 12 + after.getUTCMonth();
  const baseMonths = base.year * 12 + (base.month - 1);
  let months = Math.max(0, Math.floor((afterMonths - baseMonths) / step) - 2) * step;
  for (;;) {
    const at = occurrenceAt(occurrenceDate(base, months), hour, minute, timezone);
    if (at.getTime() > after.getTime()) return at;
    months += step;
  }
}
