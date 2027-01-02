import { computed, ref, shallowRef } from 'vue'
import { isForbidden } from '~/composables/useFleetBudgetPage'
import { useVisiblePolling } from '~/composables/useVisiblePolling'
import type { PollingDeps } from '~/composables/useVisiblePolling'
import { apiPath } from '~/lib/api-path'
import { pendingApproval } from '~/lib/approval-requests'
import type { ApprovalRequestSummary } from '~/lib/approval-requests'
import { serverNow } from '~/lib/fleet-dashboard'
import { actionsQuery, findingsQuery } from '~/lib/fleet-operator-types'
import type {
  FindingState, OperatorAction, OperatorActionSwitch, OperatorCheck, OperatorFinding, OperatorOverview,
} from '~/lib/fleet-operator-types'
import type { FleetPage } from '~/lib/fleet-types'

/** US-006: the page reads its routes every 15 s while the tab is visible. */
export const OPERATOR_POLL_MS = 15_000
/** The client clock that advances the ages between polls (the same 1 s tick as the fleet overview). */
export const OPERATOR_CLOCK_MS = 1_000
/** The permission key the switch's route needs; a pending approval answers under this key. */
export const OPERATOR_CHECK_UPDATE_KEY = 'fleet.operator.check.update'
/** US-013: the key the action switch's route needs. */
export const OPERATOR_ACTION_UPDATE_KEY = 'fleet.operator.action.update'

/**
 * What switching a check answered: the switched check, or the approval request the gated route
 * opened instead (HTTP 202, `ApprovalPendingFilter`). A pending request changes nothing, so the
 * caller leaves its switch where it was and says so.
 */
export type OperatorCheckWrite = { kind: 'done'; value: OperatorCheck } | { kind: 'pending' }

/** US-013: what switching an action answered — the switched action, or the approval request. */
export type OperatorActionWrite = { kind: 'done'; value: OperatorActionSwitch } | { kind: 'pending' }

/** The last page that can have rows, by the answer's own numbers. */
const lastPage = (answer: FleetPage<unknown>): number =>
  Math.max(1, Math.ceil(answer.total / Math.max(1, answer.size)))

/** Whether a page click still waits for its answer: a second one would skip a page nobody has seen. */
const turning = (shown: FleetPage<unknown> | null, wanted: number): boolean =>
  shown !== null && shown.current !== wanted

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
 *
 * US-013: the action log is its own route, read only once an overview has carried `actions`: an API
 * without that field never sees a request for it. The first page is read right after that overview,
 * and from then on the log is read with the page's other reads.
 */
export function useFleetOperator(deps: { polling?: PollingDeps; clock?: () => number } = {}) {
  const { $api } = useApi()
  const clock = deps.clock ?? ((): number => Date.now())

  const data = shallowRef<OperatorOverview | null>(null)
  const findings = shallowRef<FleetPage<OperatorFinding> | null>(null)
  const actionLog = shallowRef<FleetPage<OperatorAction> | null>(null)
  const findingState = ref<FindingState>('open')
  const projectId = ref<string | null>(null)
  const page = ref(1)
  const actionPage = ref(1)

  const forbidden = ref(false)
  const overviewFailed = ref(false)
  const findingsFailed = ref(false)
  const actionsFailed = ref(false)
  const receivedAt = ref(0)
  const clientNow = ref(clock())

  let overviewSeq = 0
  let findingsSeq = 0
  let actionsSeq = 0

  /** A part of the page could not be read yet, so it has no last data to show. */
  const loadFailed = computed(() => !forbidden.value
    && ((overviewFailed.value && data.value === null)
      || (findingsFailed.value && findings.value === null)
      || (actionsFailed.value && actionLog.value === null)))

  /** A failed read keeps the last data and says so; a forbidden one replaces the page with the note. */
  const stale = computed(() => !forbidden.value && !loadFailed.value
    && (overviewFailed.value || findingsFailed.value || actionsFailed.value))

  /** US-013: the overview carries the action switches, and only an overview that has them is read further. */
  const hasActions = computed(() => data.value?.actions !== undefined)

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
      // A page that emptied under the reader steps back to the last one that has rows: an empty page would
      // say that nothing is open while the pages before it still list findings.
      const last = lastPage(next)
      if (next.records.length === 0 && page.value > last) {
        page.value = last
        await readFindings()
        return
      }
      findings.value = next
      findingsFailed.value = false
    } catch (err: unknown) {
      if (seq !== findingsSeq) return
      fail(err)
      // The rows on screen stay, so the page number goes back to theirs.
      page.value = findings.value?.current ?? page.value
      if (!forbidden.value) findingsFailed.value = true
    }
  }

  /** US-013: one page of the action log, filtered by the page's project and paged on its own. */
  async function readActions(): Promise<void> {
    const seq = ++actionsSeq
    const query = actionsQuery({ projectId: projectId.value, current: actionPage.value })
    try {
      const next = await $api.get<FleetPage<OperatorAction>>('/fleet/operator/actions', { query })
      if (seq !== actionsSeq) return
      const last = lastPage(next)
      if (next.records.length === 0 && actionPage.value > last) {
        actionPage.value = last
        await readActions()
        return
      }
      actionLog.value = next
      actionsFailed.value = false
    } catch (err: unknown) {
      if (seq !== actionsSeq) return
      fail(err)
      actionPage.value = actionLog.value?.current ?? actionPage.value
      if (!forbidden.value) actionsFailed.value = true
    }
  }

  /**
   * Reads the page's routes; a call made by a filter, page or switch change runs beside a poll, not
   * through it. US-013: the log joins the other reads once an overview has carried `actions`, and
   * its first page is read after the overview that first brings the field.
   */
  async function refresh(): Promise<void> {
    if (forbidden.value) return
    if (hasActions.value) {
      await Promise.all([readOverview(), readFindings(), readActions()])
      return
    }
    await Promise.all([readOverview(), readFindings()])
    if (hasActions.value) await readActions()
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

  /**
   * US-013: switch one action. The route is approval-gated on `fleet.operator.action.update`, so the
   * answer is either the switched action or the request the gate opened. A done answer is applied to
   * the overview at once, so the switch shows its new state before the read that follows it lands; a
   * pending answer changes nothing. The caller reads the routes again after a done answer.
   */
  async function setActionEnabled(id: string, enabled: boolean): Promise<OperatorActionWrite> {
    const answer = await $api.patch<OperatorActionSwitch | ApprovalRequestSummary>(
      apiPath`/fleet/operator/actions/${id}`, { enabled })
    if (pendingApproval(answer, OPERATOR_ACTION_UPDATE_KEY)) return { kind: 'pending' }
    const switched = answer as OperatorActionSwitch
    const current = data.value
    if (current !== null && current.actions !== undefined) {
      data.value = {
        ...current,
        actions: current.actions.map((row) => (row.id === switched.id ? switched : row)),
      }
    }
    return { kind: 'done', value: switched }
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
    // The list of the other state is not this one's: nothing is shown until its own answer lands.
    findings.value = null
    void refresh()
  }

  function setProjectId(next: string | null): void {
    if (projectId.value === next) return
    projectId.value = next
    page.value = 1
    // US-013: the action log follows the page's project filter, so it starts at its first page too.
    actionPage.value = 1
    findings.value = null
    actionLog.value = null
    void refresh()
  }

  function setPage(next: number): void {
    if (next < 1 || next === page.value || turning(findings.value, page.value)) return
    page.value = next
    void refresh()
  }

  /** US-013: the action log's own pages, independent of the findings list. */
  function setActionPage(next: number): void {
    if (next < 1 || next === actionPage.value || turning(actionLog.value, actionPage.value)) return
    actionPage.value = next
    void refresh()
  }

  return {
    data, findings, actionLog, findingState, projectId, page, actionPage, forbidden, stale, loadFailed, now, hasActions,
    refresh, start, stop, setFindingState, setProjectId, setPage, setActionPage, setCheckEnabled, setActionEnabled,
  }
}
