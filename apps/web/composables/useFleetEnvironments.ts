import { computed, ref, shallowRef } from 'vue'
import { isForbidden } from '~/composables/useFleetBudgetPage'
import { useVisiblePolling } from '~/composables/useVisiblePolling'
import type { PollingDeps } from '~/composables/useVisiblePolling'
import { apiPath } from '~/lib/api-path'
import { pendingApproval } from '~/lib/approval-requests'
import type { ApprovalRequestSummary } from '~/lib/approval-requests'
import type {
  FleetEnvironmentDto, FleetEnvironmentList, FleetEnvironmentPatch, NewFleetEnvironment,
} from '~/lib/fleet-environment-types'

/** US-011: the section reads its route every 15 s while the tab is visible (the heartbeats' cadence). */
export const ENVIRONMENT_POLL_MS = 15_000
/** The clock that advances the ages between polls (the heartbeats' 1 s tick). */
export const ENVIRONMENT_CLOCK_MS = 1_000

/** The permission key each write's route needs; a pending approval answers under the same key. */
export const ENVIRONMENT_KEYS = {
  create: 'fleet.environment.create',
  update: 'fleet.environment.update',
  remove: 'fleet.environment.delete',
} as const

/**
 * What a write answered: its result, or the approval request the gated route opened instead
 * (HTTP 202, `ApprovalPendingFilter`). A pending request changes nothing.
 */
export type EnvironmentWrite<T> = { kind: 'done'; value: T } | { kind: 'pending' }

/**
 * US-011: the Environments section's reads and writes (the model of `useHeartbeats`).
 *
 * `GET /fleet/environments` answers no server time — only the rows — so the ages of a row's last
 * read run on the client clock, advanced by a 1 s tick and re-read every 15 s while the tab is
 * visible. A failed read keeps the last rows and marks them stale; a 403 stops the polling.
 */
export function useFleetEnvironments(deps: { polling?: PollingDeps; clock?: () => number } = {}) {
  const { $api } = useApi()
  const clock = deps.clock ?? ((): number => Date.now())

  const data = shallowRef<FleetEnvironmentList | null>(null)
  const failed = ref(false)
  const forbidden = ref(false)
  const clientNow = ref(clock())

  let seq = 0

  /** The instant the rows' ages are measured against; the tick moves it on between reads. */
  const now = computed<Date>(() => new Date(clientNow.value))

  /** A read failed while rows are shown; without any rows it is `loadFailed` instead. */
  const stale = computed(() => !forbidden.value && failed.value && data.value !== null)
  /** Nothing could be read yet, so there is no last data to show. */
  const loadFailed = computed(() => !forbidden.value && failed.value && data.value === null)

  async function read(): Promise<void> {
    const started = ++seq
    try {
      const next = await $api.get<FleetEnvironmentList>('/fleet/environments')
      if (started !== seq) return
      data.value = next
      failed.value = false
      clientNow.value = clock()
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

  const poller = useVisiblePolling(read, ENVIRONMENT_POLL_MS, deps.polling)
  const ticker = useVisiblePolling(async () => { clientNow.value = clock() }, ENVIRONMENT_CLOCK_MS, deps.polling)

  function start(): void {
    void read()
    poller.start()
    ticker.start()
  }

  function stop(): void {
    poller.stop()
    ticker.stop()
  }

  /** POST /fleet/environments: a new environment of a GitHub repository with an installation. */
  async function create(values: NewFleetEnvironment): Promise<EnvironmentWrite<FleetEnvironmentDto>> {
    const answer = await $api.post<FleetEnvironmentDto | ApprovalRequestSummary>('/fleet/environments', { ...values })
    if (pendingApproval(answer, ENVIRONMENT_KEYS.create)) return { kind: 'pending' }
    return { kind: 'done', value: answer as FleetEnvironmentDto }
  }

  /** PATCH /fleet/environments/:id: only the fields the person changed. */
  async function update(id: string, patch: FleetEnvironmentPatch): Promise<EnvironmentWrite<FleetEnvironmentDto>> {
    const answer = await $api.patch<FleetEnvironmentDto | ApprovalRequestSummary>(
      apiPath`/fleet/environments/${id}`, { ...patch })
    if (pendingApproval(answer, ENVIRONMENT_KEYS.update)) return { kind: 'pending' }
    return { kind: 'done', value: answer as FleetEnvironmentDto }
  }

  /** DELETE /fleet/environments/:id: 204 with no body. */
  async function remove(id: string): Promise<EnvironmentWrite<null>> {
    const answer = await $api.delete<null | ApprovalRequestSummary>(apiPath`/fleet/environments/${id}`)
    if (pendingApproval(answer, ENVIRONMENT_KEYS.remove)) return { kind: 'pending' }
    return { kind: 'done', value: null }
  }

  return {
    data, now, stale, loadFailed, forbidden,
    read, start, stop, create, update, remove,
  }
}
