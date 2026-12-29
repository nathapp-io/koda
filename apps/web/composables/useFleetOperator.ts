import { computed, ref, shallowRef } from 'vue'
import { isForbidden } from '~/composables/useFleetBudgetPage'
import { useVisiblePolling } from '~/composables/useVisiblePolling'
import type { PollingDeps } from '~/composables/useVisiblePolling'
import { apiPath } from '~/lib/api-path'
import { pendingApproval } from '~/lib/approval-requests'
import type { ApprovalRequestSummary } from '~/lib/approval-requests'
import { serverNow } from '~/lib/fleet-dashboard'
import { findingsQuery } from '~/lib/fleet-operator-types'
import type { FindingState, OperatorCheck, OperatorFinding, OperatorOverview } from '~/lib/fleet-operator-types'
import type { FleetPage } from '~/lib/fleet-types'

/** US-006: the page reads both routes every 15 s while the tab is visible. */
export const OPERATOR_POLL_MS = 15_000
/** The client clock that advances the ages between polls (the same 1 s tick as the fleet overview). */
export const OPERATOR_CLOCK_MS = 1_000
/** The permission key the switch's route needs; a pending approval answers under this key. */
export const OPERATOR_CHECK_UPDATE_KEY = 'fleet.operator.check.update'

/**
 * What switching a check answered: the switched check, or the approval request the gated route
 * opened instead (HTTP 202, `ApprovalPendingFilter`). A pending request changes nothing, so the
 * caller leaves its switch where it was and says so.
 */
export type OperatorCheckWrite = { kind: 'done'; value: OperatorCheck } | { kind: 'pending' }

/**
 * US-006: the operator page's reads and the state they feed.
 *
 * The overview carries `generatedAt` (the server's time every age is measured against) and the
 * projects the filter offers; the findings list is its own route, filtered and paged. Each route has
 * its own read sequence, so an answer that belongs to an earlier filter or page — or to a read that
 * started before a later read of that route — is dropped instead of replacing newer data.
 *
 * A read after a filter, a page or (US-007) a switch starts at once, directly, so it runs even while
 * a poll is under way (`useVisiblePolling.runNow` would skip it). A failed read keeps the last data
 * and marks it stale; a 403 stops the polling.
 */
export function useFleetOperator(deps: { polling?: PollingDeps; clock?: () => number } = {}) {
  const { $api } = useApi()
  const clock = deps.clock ?? ((): number => Date.now())

  const data = shallowRef<OperatorOverview | null>(null)
  const findings = shallowRef<FleetPage<OperatorFinding> | null>(null)
  const findingState = ref<FindingState>('open')
  const projectId = ref<string | null>(null)
  const page = ref(1)

  const forbidden = ref(false)
  const overviewFailed = ref(false)
  const findingsFailed = ref(false)
  const receivedAt = ref(0)
  const clientNow = ref(clock())

  let overviewSeq = 0
  let findingsSeq = 0

  /** A failed read keeps the last data and says so; a forbidden one replaces the page with the note. */
  const stale = computed(() => !forbidden.value && (overviewFailed.value || findingsFailed.value))

  /**
   * D416: server time now — the browser clock is never compared with the server's, only elapsed time is.
   * `null` until an overview has answered: before that there is no `generatedAt` to measure an age from,
   * and standing the browser's wall clock in for the server's would show every age wrong (B2).
   */
  const now = computed<Date | null>(() =>
    data.value ? serverNow(data.value.generatedAt, receivedAt.value, clientNow.value) : null)

  function fail(err: unknown): void {
    if (isForbidden(err)) {
      forbidden.value = true
      stop()
    }
  }

  async function readOverview(): Promise<void> {
    const seq = ++overviewSeq
    try {
      const next = await $api.get<OperatorOverview>('/fleet/operator')
      if (seq !== overviewSeq) return
      data.value = next
      overviewFailed.value = false
      const at = clock()
      receivedAt.value = at
      clientNow.value = at
    } catch (err: unknown) {
      if (seq !== overviewSeq) return
      fail(err)
      if (!forbidden.value) overviewFailed.value = true
    }
  }

  async function readFindings(): Promise<void> {
    const seq = ++findingsSeq
    const query = findingsQuery({ state: findingState.value, projectId: projectId.value, current: page.value })
    try {
      const next = await $api.get<FleetPage<OperatorFinding>>('/fleet/operator/findings', { query })
      if (seq !== findingsSeq) return
      findings.value = next
      findingsFailed.value = false
    } catch (err: unknown) {
      if (seq !== findingsSeq) return
      fail(err)
      if (!forbidden.value) findingsFailed.value = true
    }
  }

  /** Reads both routes; a call made by a filter, page or switch change runs beside a poll, not through it. */
  async function refresh(): Promise<void> {
    if (forbidden.value) return
    await Promise.all([readOverview(), readFindings()])
  }

  /**
   * US-007: switch one check. The route is approval-gated on `fleet.operator.check.update`, so the
   * answer is either the switched check or the request the gate opened. A done answer is applied to
   * the overview at once, so the switch shows its new state before the read that follows it lands;
   * a pending answer changes nothing. The caller reads both routes again after a done answer.
   */
  async function setCheckEnabled(id: string, enabled: boolean): Promise<OperatorCheckWrite> {
    const answer = await $api.patch<OperatorCheck | ApprovalRequestSummary>(
      apiPath`/fleet/operator/checks/${id}`, { enabled })
    if (pendingApproval(answer, OPERATOR_CHECK_UPDATE_KEY)) return { kind: 'pending' }
    const check = answer as OperatorCheck
    const current = data.value
    if (current !== null) {
      data.value = { ...current, checks: current.checks.map((row) => (row.id === check.id ? check : row)) }
    }
    return { kind: 'done', value: check }
  }

  const poller = useVisiblePolling(refresh, OPERATOR_POLL_MS, deps.polling)
  const ticker = useVisiblePolling(async () => { clientNow.value = clock() }, OPERATOR_CLOCK_MS, deps.polling)

  function start(): void {
    void refresh()
    poller.start()
    ticker.start()
  }

  function stop(): void {
    poller.stop()
    ticker.stop()
  }

  function setFindingState(next: FindingState): void {
    if (findingState.value === next) return
    findingState.value = next
    page.value = 1
    void refresh()
  }

  function setProjectId(next: string | null): void {
    if (projectId.value === next) return
    projectId.value = next
    page.value = 1
    void refresh()
  }

  function setPage(next: number): void {
    if (next < 1 || next === page.value) return
    page.value = next
    void refresh()
  }

  return {
    data, findings, findingState, projectId, page, forbidden, stale, now,
    refresh, start, stop, setFindingState, setProjectId, setPage, setCheckEnabled,
  }
}
