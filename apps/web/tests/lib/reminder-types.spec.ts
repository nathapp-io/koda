import { describe, expect, test } from '@jest/globals'
import { isReminderDue, isReminderRepeat, reminderWhen } from '~/lib/reminder-types'
import type { ReminderDto } from '~/lib/reminder-types'

/**
 * operator-heartbeats-reminders US-011 — the pure parts of the reminders page: when a reminder is
 * due, which values of `repeat` the web knows, and the date and time of a reminder read in its own
 * time zone (never the browser's, and never the runner's).
 */
const reminder = (over: Partial<ReminderDto> = {}): ReminderDto => ({
  id: 'r1',
  text: 'Refresh the runner snapshot',
  date: '2027-01-30',
  time: '09:00',
  timezone: 'Asia/Kuala_Lumpur',
  repeat: 'monthly',
  project: { id: 'p1', slug: 'shop' },
  nextAt: '2027-01-30T01:00:00.000Z',
  dueAt: null,
  doneAt: null,
  ...over,
})

describe('reminder-types', () => {
  test('a reminder is due exactly when the ticker set dueAt', () => {
    expect(isReminderDue(reminder())).toBe(false)
    expect(isReminderDue(reminder({ dueAt: '2027-01-30T01:00:00.000Z' }))).toBe(true)
  })

  test('only the three repeats the route accepts are known', () => {
    expect(['none', 'monthly', 'quarterly'].map(isReminderRepeat)).toEqual([true, true, true])
    expect(['weekly', '', 'MONTHLY'].map(isReminderRepeat)).toEqual([false, false, false])
  })

  test('the next occurrence reads in the reminder’s own time zone, not in UTC', () => {
    // 01:00 UTC is 09:00 in Kuala Lumpur: a UTC rendering would read 01:00.
    expect(reminderWhen(reminder(), 'en')).toBe('30 Jan 2027, 09:00 (Asia/Kuala_Lumpur)')
    expect(reminderWhen(reminder({ timezone: 'UTC' }), 'en')).toBe('30 Jan 2027, 01:00 (UTC)')
  })

  test('the same reminder reads in Chinese when the locale is Chinese', () => {
    expect(reminderWhen(reminder(), 'zh')).toBe('2027年1月30日 09:00 (Asia/Kuala_Lumpur)')
  })

  test('a due repeating reminder reads the occurrence that became due, not the next one', () => {
    // The ticker set dueAt to the occurrence it made due and moved nextAt on to the following month.
    const due = reminder({ dueAt: '2027-01-30T01:00:00.000Z', nextAt: '2027-02-28T01:00:00.000Z' })
    expect(reminderWhen(due, 'en')).toBe('30 Jan 2027, 09:00 (Asia/Kuala_Lumpur)')
  })

  test('a reminder with no occurrence left shows the date and time its owner picked', () => {
    const done = reminder({ nextAt: null, doneAt: '2027-03-31T01:00:00.000Z', date: '2027-03-31', repeat: 'none' })
    expect(reminderWhen(done, 'en')).toBe('31 Mar 2027, 09:00 (Asia/Kuala_Lumpur)')
  })

  test('a schedule the browser cannot parse is shown as it was stored', () => {
    expect(reminderWhen(reminder({ nextAt: null, date: 'not-a-date' }), 'en')).toBe('not-a-date 09:00 (Asia/Kuala_Lumpur)')
  })
})
