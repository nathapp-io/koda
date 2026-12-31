/**
 * Wire types of the heartbeat routes (US-003, US-010). Hand-written (the web has no generated
 * client); mirrors apps/api/src/fleet/heartbeats/dto/heartbeat.dto.ts.
 *
 * A heartbeat is the installation's own: it belongs to no project and only a global admin reads it.
 * `state` is `string` on the wire so a newer API value stays readable instead of breaking the row;
 * the known values are `HEARTBEAT_STATES`.
 */

/** Every state the API's `heartbeatStatus` answers. */
export const HEARTBEAT_STATES = ['waiting', 'ok', 'failed', 'late'] as const
export type HeartbeatState = (typeof HEARTBEAT_STATES)[number]

/** The units the form offers for the interval and the grace period, in the order it lists them. */
export const HEARTBEAT_UNITS = ['minutes', 'hours', 'days'] as const
export type HeartbeatUnit = (typeof HEARTBEAT_UNITS)[number]

/** Seconds in one of each unit. */
export const UNIT_SECONDS: Readonly<Record<HeartbeatUnit, number>> = {
  minutes: 60,
  hours: 3_600,
  days: 86_400,
}

/** The API's bounds (`HEARTBEAT_INTERVAL` / `HEARTBEAT_GRACE`). */
export const HEARTBEAT_INTERVAL = { min: 300, max: 31_622_400 } as const
export const HEARTBEAT_GRACE = { min: 60, max: 604_800 } as const
/** `name` is 1 to 80 characters after trimming. */
export const HEARTBEAT_NAME_MAX = 80

/** `HeartbeatDto`: one heartbeat as the admin routes answer it — never the token or its hash. */
export interface HeartbeatDto {
  id: string
  name: string
  /** How often the script pings, in seconds. */
  intervalSec: number
  /** How long after the due time the ping may still arrive, in seconds. */
  graceSec: number
  state: string
  /** When the next ping is due, plus the grace period. */
  dueAt: string
  lastPingAt: string | null
  lastPingOk: boolean | null
  createdAt: string
}

/** `GET /fleet/heartbeats`: every heartbeat, by name. */
export interface HeartbeatList {
  /** The server's time of the answer; every age is measured against it. */
  generatedAt: string
  heartbeats: HeartbeatDto[]
}

/** What the two routes that mint a token answer: the heartbeat, and the token shown once. */
export interface HeartbeatCreated {
  heartbeat: HeartbeatDto
  token: string
}

/** What the form sends: the name, and both periods in seconds. */
export interface HeartbeatFormValues {
  name: string
  intervalSec: number
  graceSec: number
}

/**
 * The line an operator adds to a script (US-010). `origin` is the address of the page, never a
 * stored value: a heartbeat is only ever pinged from a machine that already reaches koda.
 *
 * `your-command` is the operator's own command, to be replaced: a line with `set -e` belongs where
 * the script starts (a crontab, say), because a failing command would end the script before the
 * call. The `;` and the closing `$?` mean the call runs whatever the command's exit was, and sends
 * it on as `exit`.
 */
export function heartbeatLine(origin: string, token: string): string {
  const base = origin.replace(/\/+$/, '')
  return `your-command; curl -fsS -m 10 --retry 5 --retry-connrefused -X POST -H 'X-Heartbeat-Token: ${token}' "${base}/api/heartbeats/ping?exit=$?"`
}

/** The seconds of a typed amount: one day is 86400, two hours are 7200. */
export function toSec(amount: number, unit: HeartbeatUnit): number {
  return amount * UNIT_SECONDS[unit]
}

/**
 * A stored number of seconds as the largest unit that divides it exactly, so the form shows a
 * heartbeat that was created as "1 day" again as 1 day. Both bounds the API accepts are multiples
 * of a minute, so the fallback is always exact.
 */
export function splitDuration(sec: number): { amount: number; unit: HeartbeatUnit } {
  for (const unit of ['days', 'hours'] as const) {
    if (sec % UNIT_SECONDS[unit] === 0) return { amount: sec / UNIT_SECONDS[unit], unit }
  }
  return { amount: Math.round(sec / UNIT_SECONDS.minutes), unit: 'minutes' }
}

/** A whole positive number typed in a form field, or null when it is not one. */
export function parseAmount(raw: string): number | null {
  const text = raw.trim()
  if (!/^\d+$/.test(text)) return null
  const n = Number(text)
  return Number.isSafeInteger(n) && n > 0 ? n : null
}
