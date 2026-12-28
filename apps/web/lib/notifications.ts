import type { NotificationDto } from '~/lib/notification-types'
import { humanizeCode } from '~/lib/humanize-code'
import { requestKeyLabel } from '~/lib/approval-requests'

export interface NotificationI18n {
  t: (key: string, named?: Record<string, unknown>) => string
  te: (key: string) => boolean
}

/** S4a §1: the web words a notification from `kind` + `params`; an unknown kind shows the API's English title. */
export function notificationText(n: NotificationDto, i18n: NotificationI18n): string {
  const key = `notifications.kinds.${n.kind}`
  if (!i18n.te(key)) return n.title
  const params = { ...n.params }
  if (n.kind === 'approval_request' && typeof params.key === 'string') {
    params.key = requestKeyLabel(i18n.t, i18n.te, params.key)
  }
  if (n.kind === 'ci_target_added') params.place = ciTargetPlace(n.params, i18n)
  return i18n.t(key, params)
}

/** Where on the forge a new CI copy went: its kind and, for an environment secret, the environment. */
function ciTargetPlace(params: NotificationDto['params'], i18n: NotificationI18n): string {
  const key = `notifications.ciTargetPlaces.${String(params.kind)}`
  return i18n.t(i18n.te(key) ? key : 'notifications.ciTargetPlaces.unknown', { environment: params.environment })
}

/** Localized details for flow and mission stops; other notification kinds keep their API-provided body. */
export function notificationDetail(n: NotificationDto, i18n: NotificationI18n): string | null {
  if (n.kind === 'mission_paused' || n.kind === 'mission_stopped') {
    const reason = typeof n.params.reason === 'string' ? n.params.reason : ''
    const detail = typeof n.params.detail === 'string' ? n.params.detail : ''
    const reasonKey = `fleet.missions.stopReason.${reason}`
    const reasonText = reason ? (i18n.te(reasonKey) ? i18n.t(reasonKey) : humanizeCode(reason)) : ''
    if (reasonText && detail) return `${reasonText}: ${detail}`
    return reasonText || detail || n.body
  }
  if (n.kind !== 'flow_stopped' || typeof n.params.stopReason !== 'string') return n.body
  const key = `fleet.flows.stopReason.${n.params.stopReason}`
  return i18n.te(key) ? i18n.t(key) : humanizeCode(n.params.stopReason)
}

/** A notification link is followed only when it is a same-origin path (never `//host` or a scheme). */
export function isInAppPath(link: unknown): link is string {
  return typeof link === 'string' && /^\/(?![/\\])/.test(link) && !/[\r\n\t]/.test(link)
}
