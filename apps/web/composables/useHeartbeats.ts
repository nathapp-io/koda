import { computed, ref, shallowRef } from 'vue'
import { isForbidden } from '~/composables/useFleetBudgetPage'
import { useVisiblePolling } from '~/composables/useVisiblePolling'
import type { PollingDeps } from '~/composables/useVisiblePolling'
import { apiPath } from '~/lib/api-path'
import { pendingApproval } from '~/lib/approval-requests'
import type { ApprovalRequestSummary } from '~/lib/approval-requests'
import { serverNow } from '~/lib/fleet-dashboard'
import type { HeartbeatCreated, HeartbeatDto, HeartbeatFormValues, HeartbeatList } from '~/lib/heartbeat-types'

/** US-010: the section reads its route every 15 s while the tab is visible (the operator page's own cadence). */
export const HEARTBEAT_POLL_MS = 15_000
/** The client clock that advances the ages between polls (the same 1 s tick as the operator page). */
export const HEARTBEAT_CLOCK_MS = 1_000

/** The permission key each write's route needs; a pending approval answers under the same key. */
export const HEARTBEAT_KEYS = {
  create: 'fleet.heartbeat.create',
  update: 'fleet.heartbeat.update',
  rotate: 'fleet.heartbeat.token.rotate',
  remove: 'fleet.heartbeat.delete',
} as const

/**
 * What a write answered: its result, or the approval request the gated route opened instead
 * (HTTP 202, `ApprovalPendingFilter`). A pending request changes nothing, so the caller shows no
 * token and nothing else.
 */
export type HeartbeatWrite<T> = { kind: 'done'; value: T } | { kind: 'pending' }

/**
 * US-010: the Heartbeats section's reads and writes.
 *
 * The route answers `generatedAt` with the rows, and every age on the section is measured from it,
 * never from the browser's clock (D416): `now` is `serverNow(generatedAt, …)`, and it is null until
 * the first answer lands, so nothing renders an age before then.
 *
 * A failed read keeps the last rows and marks them stale; a 403 stops the polling. Both write routes
 * that mint a token answer `{ heartbeat, token }`, and the token is shown once.
 */
export function useHeartbeats(deps: { polling?: PollingDeps; clock?: () => number } = {}) {
  const { $api } = useApi()
  const clock = deps.clock ?? ((): number => Date.now())

  const data = shallowRef<HeartbeatList | null>(null)
  const failed = ref(false)
  const forbidden = ref(false)
  const receivedAt = ref(0)
  const clientNow = ref(clock())

  let seq = 0

  /** D416: server time now, from the answer's `generatedAt` plus the time elapsed since it arrived. */
  const now = computed<Date | null>(() =>
    data.value ? serverNow(data.value.generatedAt, receivedAt.value, clientNow.value) : null)

  /** A read failed while rows are shown; without any rows it is `loadFailed` instead. */
  const stale = computed(() => !forbidden.value && failed.value && data.value !== null)
  /** Nothing could be read yet, so there is no last data to show. */
  const loadFailed = computed(() => !forbidden.value && failed.value && data.value === null)

  async function read(): Promise<void> {
    const started = ++seq
    try {
      const next = await $api.get<HeartbeatList>('/fleet/heartbeats')
      if (started !== seq) return
      data.value = next
      failed.value = false
      const at = clock()
      receivedAt.value = at
      clientNow.value = at
    } catch (err: unknown) {
      if (started !== seq) return
      if (isForbidden(err)) {
        forbidden.value = true
        stop()
      } else {
        failed.value = true
      }
    }
  }

  const poller = useVisiblePolling(read, HEARTBEAT_POLL_MS, deps.polling)
  const ticker = useVisiblePolling(async () => { clientNow.value = clock() }, HEARTBEAT_CLOCK_MS, deps.polling)

  function start(): void {
    void read()
    poller.start()
    ticker.start()
  }

  function stop(): void {
    poller.stop()
    ticker.stop()
  }

  /** POST /fleet/heartbeats: a new heartbeat, and the one token it is shown with. */
  async function create(values: HeartbeatFormValues): Promise<HeartbeatWrite<HeartbeatCreated>> {
    const answer = await $api.post<HeartbeatCreated | ApprovalRequestSummary>('/fleet/heartbeats', { ...values })
    if (pendingApproval(answer, HEARTBEAT_KEYS.create)) return { kind: 'pending' }
    return { kind: 'done', value: answer as HeartbeatCreated }
  }

  /** PATCH /fleet/heartbeats/:id: the name, the interval or the grace period. */
  async function update(id: string, values: HeartbeatFormValues): Promise<HeartbeatWrite<HeartbeatDto>> {
    const answer = await $api.patch<HeartbeatDto | ApprovalRequestSummary>(
      apiPath`/fleet/heartbeats/${id}`, { ...values })
    if (pendingApproval(answer, HEARTBEAT_KEYS.update)) return { kind: 'pending' }
    return { kind: 'done', value: answer as HeartbeatDto }
  }

  /** POST /fleet/heartbeats/:id/token: a new token, which replaces the old one at once. */
  async function rotateToken(id: string): Promise<HeartbeatWrite<HeartbeatCreated>> {
    const answer = await $api.post<HeartbeatCreated | ApprovalRequestSummary>(
      apiPath`/fleet/heartbeats/${id}/token`, {})
    if (pendingApproval(answer, HEARTBEAT_KEYS.rotate)) return { kind: 'pending' }
    return { kind: 'done', value: answer as HeartbeatCreated }
  }

  /** DELETE /fleet/heartbeats/:id: 204 with no body. */
  async function remove(id: string): Promise<HeartbeatWrite<null>> {
    const answer = await $api.delete<null | ApprovalRequestSummary>(apiPath`/fleet/heartbeats/${id}`)
    if (pendingApproval(answer, HEARTBEAT_KEYS.remove)) return { kind: 'pending' }
    return { kind: 'done', value: null }
  }

  return {
    data, now, stale, loadFailed, forbidden,
    read, start, stop, create, update, rotateToken, remove,
  }
}
