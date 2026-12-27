import { isTerminalJobState } from '~/lib/fleet-jobs'
import type { FleetJobDto, FleetJobEventDto } from '~/lib/fleet-types'

/**
 * R3-30: the runner's readopt rejections reach the job as `readopt rejected: <detail>` (command-ack.processor).
 * The detail is internal wording, so the page shows plain copy from `fleet.jobs.reasons.readopt.*` and keeps
 * the raw reason as secondary text. Unknown details fall back to the generic `other` copy.
 */
const READOPT_PREFIX = 'readopt rejected: '

const READOPT_DETAIL_KEYS: Readonly<Record<string, string>> = {
  'thread session ended by a runner restart': 'threadSessionEnded',
  'config job interrupted by a runner restart': 'configInterrupted',
  'no process recorded': 'noProcess',
  'run id mismatch': 'runIdMismatch',
  'stale heartbeat': 'staleHeartbeat',
  'process gone': 'processGone',
}

/** The runner's fixed reasons for a job that could not get its secrets. */
const VARIABLE_REASON_KEYS: Readonly<Record<string, string>> = {
  'job variables: secret store unavailable': 'storeUnavailable',
  'job variables: too many or too large': 'limit',
  'job variables: timeout': 'timeout',
  'masked variables: secret store unavailable': 'maskedUnavailable',
  'masked variables: value not usable': 'maskedNotUsable',
  'masked variables: timeout': 'maskedTimeout',
  'masked variables: nax config not readable': 'maskedConfigUnreadable',
}

/** What the runner puts before the reason of a job that is not a thread's, whose process it could not start. */
const SPAWN_FAILURE_PREFIX = /^(?:fix )?spawn failed: /

/** The runner's line for masked variables a job started without. */
const WITHHELD_PREFIX = 'masked variables withheld: '
const WITHHELD_NOTICE = /^masked variables withheld: ([a-z_]+) \(([^()]+)\)$/
const WITHHELD_REASONS: readonly string[] = ['nax_version', 'no_helper', 'external_agent', 'open_network', 'repository_masks']

/** The words and names of a withheld notice, or null for any other line and for a reason this build does not know. */
export function maskedNotice(line: string): { key: string; names: string } | null {
  const [, reason, names] = WITHHELD_NOTICE.exec(line) ?? []
  if (reason === undefined || names === undefined || !WITHHELD_REASONS.includes(reason)) return null
  return { key: `fleet.jobs.reasons.masked.${reason}`, names }
}

/** A withheld notice in plain words with its names; any other line, an unknown reason included, as it is. */
export function noticeText(t: (key: string, params?: Record<string, unknown>) => string, line: string): string {
  const notice = maskedNotice(line)
  return notice ? `${t(notice.key)} ${t('fleet.jobs.timeline.maskedNames', { names: notice.names })}` : line
}

type NoticeEvent = Pick<FleetJobEventDto, 'type' | 'payload' | 'leaseEpoch'>

/**
 * The epochs of the job's current attempt. When the server ends a job that has a runner it adds one to the
 * epoch, so what the attempt wrote stays under the one before.
 */
function attemptEpochs(events: readonly NoticeEvent[], job: Pick<FleetJobDto, 'leaseEpoch' | 'runnerId'>): number[] {
  const endedByServer = job.runnerId !== null && events.some((event) => {
    if (event.type !== 'state' || event.leaseEpoch !== job.leaseEpoch) return false
    const { by, to } = (event.payload ?? {}) as { by?: unknown; to?: unknown }
    return by === 'server' && typeof to === 'string' && isTerminalJobState(to)
  })
  return endedByServer ? [job.leaseEpoch, job.leaseEpoch - 1] : [job.leaseEpoch]
}

/**
 * The newest withheld line among a job's loaded events, or null. Only the current attempt counts: an earlier one
 * may have gone without variables that this one has.
 */
export function latestWithheldLine(events: readonly NoticeEvent[], job: Pick<FleetJobDto, 'leaseEpoch' | 'runnerId'>): string | null {
  const epochs = attemptEpochs(events, job)
  const lines = events.flatMap((event) => {
    if (event.type !== 'lifecycle' || !epochs.includes(event.leaseEpoch)) return []
    const message = (event.payload as { message?: unknown } | null)?.message
    return typeof message === 'string' && message.startsWith(WITHHELD_PREFIX) ? [message] : []
  })
  return lines[lines.length - 1] ?? null
}

/** The i18n key for an internal job or timeline reason, or null when the reason is shown as it is. */
export function jobReasonKey(reason: string | null | undefined): string | null {
  if (!reason) return null
  const notice = maskedNotice(reason)
  if (notice) return notice.key
  const cause = reason.replace(SPAWN_FAILURE_PREFIX, '')
  if (Object.prototype.hasOwnProperty.call(VARIABLE_REASON_KEYS, cause)) return `fleet.jobs.reasons.variables.${VARIABLE_REASON_KEYS[cause]}`
  if (!reason.startsWith(READOPT_PREFIX)) return null
  const detail = reason.slice(READOPT_PREFIX.length)
  return `fleet.jobs.reasons.readopt.${READOPT_DETAIL_KEYS[detail] ?? 'other'}`
}
