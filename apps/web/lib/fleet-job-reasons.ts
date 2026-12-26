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
}

/** What the runner puts before the reason of a job that is not a thread's, whose process it could not start. */
const SPAWN_FAILURE_PREFIX = /^(?:fix )?spawn failed: /

/** The i18n key for an internal job or timeline reason, or null when the reason is shown as it is. */
export function jobReasonKey(reason: string | null | undefined): string | null {
  if (!reason) return null
  const cause = reason.replace(SPAWN_FAILURE_PREFIX, '')
  if (Object.prototype.hasOwnProperty.call(VARIABLE_REASON_KEYS, cause)) return `fleet.jobs.reasons.variables.${VARIABLE_REASON_KEYS[cause]}`
  if (!reason.startsWith(READOPT_PREFIX)) return null
  const detail = reason.slice(READOPT_PREFIX.length)
  return `fleet.jobs.reasons.readopt.${READOPT_DETAIL_KEYS[detail] ?? 'other'}`
}
