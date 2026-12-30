import { nextFireAfter } from '../fleet/schedules/cron-schedule';

/** The digest time a new link starts with, the `TelegramLink.digestTime` default. */
export const DEFAULT_DIGEST_TIME = '08:00';

/** `HH:MM` on a 24-hour clock: `08:00`, `7:30`, `23:59`. */
const DIGEST_TIME = /^([01]?\d|2[0-3]):([0-5]\d)$/;

/**
 * operator-telegram US-004: the first digest strictly after `after` for a `HH:MM` time in `timezone`.
 * The time becomes the cron `<minute> <hour> * * *` read in the zone, so a change of the clocks keeps
 * the local time instead of drifting an hour.
 */
export function nextDigestAt(digestTime: string, timezone: string, after: Date): Date {
  const match = DIGEST_TIME.exec(digestTime);
  if (match === null) throw new Error(`digestTime must be HH:MM, got ${JSON.stringify(digestTime)}`);
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  return nextFireAfter(`${minute} ${hour} * * *`, timezone, after);
}
