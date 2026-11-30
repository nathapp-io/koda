/** Local midnight of a calendar day; an out-of-range day normalizes (day 32 is the next month's first). */
function localDayStart(year: number, month: number, day: number): Date {
  const date = new Date(0)
  date.setFullYear(year, month - 1, day)
  date.setHours(0, 0, 0, 0)
  return date
}

/**
 * The UTC instant a `YYYY-MM-DD` local calendar day starts (`isEnd` false) or ends (`isEnd` true). The end is the
 * last millisecond before the following local day starts; that day's start is built from its own date rather than
 * by adding a day, because a zone that jumps forward at midnight has no 00:00 on the transition day.
 * Any other value is returned unchanged.
 */
export function localDayBound(value: string, isEnd: boolean): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) return value

  const [, year, month, day] = match
  const start = localDayStart(Number(year), Number(month), Number(day))
  if (!isEnd) return start.toISOString()
  const nextDayStart = localDayStart(Number(year), Number(month), Number(day) + 1)
  return new Date(nextDayStart.getTime() - 1).toISOString()
}
