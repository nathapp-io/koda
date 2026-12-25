/** What a refused secret write means for the screens: which status, and which field it is about. */
import { ApiError, apiErrorText, extractErrorStatus, extractFieldError } from '~/composables/useApi'

export const SECRET_FORM_FIELDS = ['name', 'value', 'level', 'deliveries', 'repoId'] as const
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
const NAMED_PROPERTY = new RegExp(`(?:^|\\s)(${SECRET_FORM_FIELDS.join('|')})(?=\\s|$)`)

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
