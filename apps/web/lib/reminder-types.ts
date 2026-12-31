import { formatInZone } from '~/lib/fleet-schedules'

/**
 * Wire types of the reminder routes (US-007, US-011). Hand-written (the web has no generated client);
 * mirrors `apps/api/src/reminders/dto/reminder.dto.ts`.
 *
 * A reminder is a user's own: `/me/reminders` answers only the caller's rows, and every signed-in
 * user may keep them, so nothing here is gated on a permission key.
 */

/** How a reminder repeats: once, or the same day every 1 or 3 months. */
export const REMINDER_REPEATS = ['none', 'monthly', 'quarterly'] as const
export type ReminderRepeat = (typeof REMINDER_REPEATS)[number]

/** The two listings of `/me/reminders`: the open ones (the default), or the done ones. */
export const REMINDER_STATES = ['open', 'done'] as const
export type ReminderState = (typeof REMINDER_STATES)[number]

/** `text` is 1 to 500 characters after trimming (the API's `CreateReminderDto`). */
export const REMINDER_TEXT_MAX = 500
/** The local time a new reminder starts with when the user does not pick another. */
export const REMINDER_DEFAULT_TIME = '09:00'

export const REMINDERS_PATH = '/me/reminders'

/** `ReminderDto.project`: null when the project is deleted or the user can no longer read it. */
export interface ReminderProject {
  id: string
  slug: string
}

/** One reminder as `/me/reminders` answers it. Times are ISO strings, `date`/`time` its own zone's. */
export interface ReminderDto {
  id: string
  text: string
  /** `YYYY-MM-DD`: the first occurrence, in `timezone`. */
  date: string
  /** `HH:MM`: the local time of every occurrence. */
  time: string
  timezone: string
  /** A `ReminderRepeat`; typed `string` so a value a newer API sends stays readable. */
  repeat: string
  project: ReminderProject | null
  /** When it is next due, or null when it has no occurrence left. */
  nextAt: string | null
  /** When it became due and was not acknowledged; null while it is not due. */
  dueAt: string | null
  /** When it was closed; null while it is open. */
  doneAt: string | null
}

/** The `@nathapp` Page<T> envelope the list returns. */
export interface ReminderPage {
  records: ReminderDto[]
  total: number
  size: number
  current: number
  hasNext: boolean
  hasPrev: boolean
}

/**
 * What the form sends: the route's five fields, and the project it chose.
 *
 * `projectId` is left out when the form's project selector was not changed: the API answers
 * `project: null` for a project the user can no longer read while keeping the stored `projectId`, so
 * an untouched selector must not send that empty selection back and clear it. `null` is *No project*
 * chosen by the user, which does take the project away.
 */
export interface ReminderFormValues {
  text: string
  date: string
  time: string
  timezone: string
  repeat: ReminderRepeat
  projectId?: string | null
}

/** A project the form may offer: the ones `GET /projects` answers for the signed-in user. */
export interface ReminderProjectChoice {
  id: string
  slug: string
}

/** A `repeat` the web knows; anything else is shown as the raw code the API sent. */
export function isReminderRepeat(value: string): value is ReminderRepeat {
  return (REMINDER_REPEATS as readonly string[]).includes(value)
}

/** A reminder the ticker made due and its owner has not acknowledged yet. */
export function isReminderDue(reminder: ReminderDto): boolean {
  return reminder.dueAt !== null
}

/** The Intl tag of a koda locale: Chinese reads its own dates, everything else reads en-GB (day first). */
function intlLocale(locale: string | undefined): string {
  return locale !== undefined && locale.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-GB'
}

/**
 * The date and time of a reminder read in its own time zone — never the browser's. The row names the
 * occurrence it is about: when the reminder is due that is `dueAt` (the ticker sets it to the
 * occurrence that became due and moves `nextAt` on to the following one, so a repeating reminder that
 * is due would otherwise show a date it is not due on yet), otherwise `nextAt`. A reminder with no
 * occurrence left (a done one-off) shows the `date` and `time` its owner picked, which are that zone's
 * own wall clock.
 */
export function reminderWhen(reminder: ReminderDto, locale?: string): string {
  const tag = intlLocale(locale)
  const zone = reminder.timezone
  const at = reminder.dueAt ?? reminder.nextAt
  if (at === null) {
    // The pair is a wall clock in `zone`, so read it as UTC and format it in UTC: the digits stay.
    const wall = new Date(`${reminder.date}T${reminder.time}:00Z`)
    const text = Number.isNaN(wall.getTime())
      ? `${reminder.date} ${reminder.time}`
      : formatInZone(wall.toISOString(), 'UTC', tag)
    return `${text} (${zone})`
  }
  return `${formatInZone(at, zone, tag)} (${zone})`
}
