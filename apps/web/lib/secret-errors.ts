/** What a refused secret write means for the screens: which status, and which field it is about. */
import { ApiError, apiErrorText, extractErrorStatus, extractFieldError } from '~/composables/useApi'

export const SECRET_FORM_FIELDS = ['name', 'value', 'level', 'deliveries', 'maskHosts', 'repoId'] as const
export type SecretFormField = (typeof SECRET_FORM_FIELDS)[number]

/** A form refusal; without a field it belongs to the whole form. */
export interface SecretFormError {
  field?: SecretFormField
  message: string
}

/** A refusal the person can answer with another proof: the proof dialog stays open. */
export function isProofRefusal(err: unknown): boolean {
  const status = extractErrorStatus(err)
  return status === 401 || status === 403
}

/** The request limit's answer only names the status. */
const STATUS_ONLY = /^(?:ThrottlerException: )?Too Many Requests$/i

/**
 * What a 429 says for itself, such as too many wrong two-factor codes; undefined when it says nothing
 * beyond its status, as the request limit does, or never came from the API.
 */
export function limitReason(err: unknown): string | undefined {
  if (!(err instanceof ApiError)) return undefined
  const message = err.firstError.trim()
  return message !== '' && !STATUS_ONLY.test(message) ? message : undefined
}

/**
 * The API's own domain validation names the property inside its translated message only
 * ("name is not valid for a secret"), while the validation pipe keys its messages by field.
 */
const namedProperty = (fields: readonly string[]): RegExp => new RegExp(`(?:^|\\s)(${fields.join('|')})(?=\\s|$)`)
const NAMED_PROPERTY = namedProperty(SECRET_FORM_FIELDS)

export function secretFormError(err: unknown, adding: boolean, t: (key: string) => string): SecretFormError {
  const status = extractErrorStatus(err)
  // Only an add can collide by name; a rotation's 409 is a concurrent change, worded by the API.
  if (status === 409 && adding) return { field: 'name', message: t('secrets.errors.duplicate') }
  for (const field of SECRET_FORM_FIELDS) {
    const message = extractFieldError(err, field)
    if (message) return { field, message }
  }
  const message = apiErrorText(err, t)
  const named = status === 400 ? NAMED_PROPERTY.exec(message)?.[1] : undefined
  return named ? { field: named as SecretFormField, message } : { message }
}

export const CI_TARGET_FORM_FIELDS = ['repoId', 'kind', 'environment', 'name'] as const
export type CiTargetFormField = (typeof CI_TARGET_FORM_FIELDS)[number]

export interface CiTargetFormError {
  field?: CiTargetFormField
  message: string
}

const NAMED_TARGET_PROPERTY = namedProperty(CI_TARGET_FORM_FIELDS)

/**
 * The API names no field and no error key on these two refusals, only its translated words, so they are
 * recognised by them; a spec holds these to the API's locale files.
 */
export const DESTINATION_TAKEN: readonly string[] = ['Another CI target already writes to this destination', '已有其他 CI 目标写入该位置']
export const REPO_NOT_FOUND: readonly string[] = ['Fleet repository not found', '未找到舰队仓库']

/**
 * A refused add. A taken destination is shown beside the name and an unreachable repo beside the repo; a
 * refusal about the secret itself belongs to the whole form.
 */
export function ciTargetFormError(err: unknown, t: (key: string) => string): CiTargetFormError {
  for (const field of CI_TARGET_FORM_FIELDS) {
    const message = extractFieldError(err, field)
    if (message) return { field, message }
  }
  const status = extractErrorStatus(err)
  const message = apiErrorText(err, t)
  if (status === 409 && DESTINATION_TAKEN.includes(message)) return { field: 'name', message }
  if (status === 404 && REPO_NOT_FOUND.includes(message)) return { field: 'repoId', message }
  const named = status === 400 || status === 422 ? NAMED_TARGET_PROPERTY.exec(message)?.[1] : undefined
  return named ? { field: named as CiTargetFormField, message } : { message }
}

/** What a refused "Sync now" says: the API allows one every 30 seconds. */
export function syncErrorText(err: unknown, t: (key: string) => string): string {
  return extractErrorStatus(err) === 429 ? t('secrets.ci.syncTooSoon') : apiErrorText(err, t)
}
