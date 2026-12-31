import { describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { computed, ref, watch } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FleetComponentName } from '../helpers/mount-sfc'
import { enI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import { globalPermissionsStub } from '../helpers/permission-nav'
import * as apiModule from '../../composables/useApi'
import { ApiError } from '../../composables/useApi'
import type { ConfirmOptions } from '../../composables/useConfirm'
import type { FleetPage } from '~/lib/fleet-types'
import type { OperatorCheck, OperatorFinding, OperatorOverview } from '~/lib/fleet-operator-types'

/**
 * US-007 — switching a check on the Operator page: the confirm before switching off, the PATCH, the
 * toast of a pending approval and of a failure, the permission gate, and the reads that follow the
 * switch (also beside a poll whose answer is still out).
 */
const operatorPage = webFile('pages', 'admin', 'operator.vue')
const REAL: FleetComponentName[] = ['FleetOperatorFindingList', 'FleetOperatorCheckList', 'FleetOperatorActionList', 'FleetOperatorHeartbeatList', 'FleetNativeSelect']
/** The real FleetNativeSelect is mounted, so drop its uiStubs placeholder. */
const { FleetNativeSelect: _selectStub, ...stubs } = uiStubs

const GENERATED_AT = '2026-10-05T12:00:00.000Z'
const ALL_KEYS = ['fleet.operator.read', 'fleet.secret.read', 'fleet.operator.check.update']

type Query = Record<string, string>
type Page = FleetPage<OperatorFinding>
type Get = jest.Mock<(path: string, opts?: { query?: Query }) => Promise<unknown>>
type Patch = jest.Mock<(path: string, body: Record<string, unknown>) => Promise<unknown>>

const pageOf = (records: OperatorFinding[]): Page => ({
  records, total: records.length, current: 1, size: 20, hasNext: false, hasPrev: false,
})

const checkRow = (id: string, over: Partial<OperatorCheck> = {}): OperatorCheck => ({
  id, enabled: true, lastRunAt: '2026-10-05T11:59:50.000Z', lastOutcome: 'ok', openFindings: 0, ...over,
})

const readings = (checks: readonly OperatorCheck[]): OperatorOverview => ({
  generatedAt: GENERATED_AT, checks: [...checks], projects: [],
})

/** The approval request a gated write answers with instead of its result (HTTP 202). */
const pendingSummary = {
  id: 'req-1', permissionKey: 'fleet.operator.check.update', projectId: null,
  actorType: 'USER', actorId: 'u1', onBehalfOfType: null, onBehalfOfId: null,
  origin: 'rest', redeem: false, requiredMode: 'human', status: 'pending',
  satisfiedBy: null, approverType: null, approverId: null,
  expiresAt: null, decidedAt: null, settledAt: null, createdAt: GENERATED_AT,
}

/** A GET for the two operator routes; `onOverview` answers every /fleet/operator read. */
function apiGet(
  onOverview: () => Promise<unknown> | unknown,
  onFindings?: () => Promise<unknown> | unknown,
): Get {
  return jest.fn(async (path: string) => {
    if (path === '/fleet/operator') return await onOverview()
    if (path === '/fleet/operator/findings') return await (onFindings ?? (() => pageOf([])))()
    throw new Error(`unexpected ${path}`)
  }) as unknown as Get
}

/** The composable's poller gets this instead of the browser poller: tasks by interval, start/stop calls. */
function fakePolling() {
  const tasks = new Map<number, () => Promise<void>>()
  const started: number[] = []
  const stopped: number[] = []
  const module = {
    useVisiblePolling: (task: () => Promise<void>, ms: number) => {
      tasks.set(ms, task)
      return { start: () => { started.push(ms) }, stop: () => { stopped.push(ms) }, runNow: () => task(), isActive: () => true }
    },
  }
  return {
    module, started, stopped,
    poll: async (ms = 15_000): Promise<void> => { await tasks.get(ms)?.() },
  }
}

interface PageOptions {
  get: Get
  patch?: Patch
  keys?: string[]
  confirmAnswer?: boolean
}

function mountPage(o: PageOptions) {
  const polling = fakePolling()
  const toasts = toastRecorder()
  const confirms: ConfirmOptions[] = []
  /** What the page did, in order — how a test proves the confirm came before the write. */
  const order: string[] = []
  const answer = o.confirmAnswer ?? true
  const patch = o.patch ?? (jest.fn(async () => checkRow('runner_unhealthy', { enabled: false })) as unknown as Patch)
  const app = mountSfc(operatorPage, {
    components: stubs,
    fleetComponents: REAL,
    alias: { '~/composables/useApi': apiModule, '~/composables/useVisiblePolling': polling.module },
    globals: {
      ref, computed, watch, onMounted: Vue.onMounted, onBeforeUnmount: Vue.onBeforeUnmount,
      useI18n: () => enI18n(),
      useApi: () => ({
        $api: {
          get: o.get,
          patch: async (path: string, body: Record<string, unknown>): Promise<unknown> => {
            order.push('patch')
            return await patch(path, body)
          },
        },
      }),
      useAppToast: () => toasts,
      useConfirm: () => ({
        confirm: async (options: ConfirmOptions): Promise<boolean> => {
          confirms.push(options)
          order.push('confirm')
          return answer
        },
        settle: () => undefined,
        current: { value: null },
      }),
      useGlobalPermissions: () => globalPermissionsStub(o.keys ?? ALL_KEYS),
      definePageMeta: () => undefined,
    },
  })
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 8; i += 1) {
      await new Promise((resolve) => { setImmediate(resolve) })
      await Vue.nextTick()
    }
  }
  const byId = (id: string) => app.find(`[data-testid="${id}"]`)
  const paths = (): string[] => o.get.mock.calls.map(([path]) => path)
  const overviewCalls = (): number => paths().filter((path) => path === '/fleet/operator').length
  const findingsCalls = (): number => paths().filter((path) => path === '/fleet/operator/findings').length
  /** One check's switch, by the check it belongs to. */
  const switchOf = (id: string) =>
    byId('fleet-operator-check-switch').find((node) => node.props['data-check'] === id)
  /** Flip one check's switch the way the real Switch does: it emits the value it asks for. */
  const flip = (id: string, value: boolean): void => {
    const node = switchOf(id)
    if (!node) throw new Error(`no switch for ${id}`)
    ;(node.props['onUpdate:checked'] as (next: boolean) => void)(value)
  }
  const toastMessages = (): string[] => toasts.calls.map((call) => call.message)
  return { app, polling, settle, byId, paths, overviewCalls, findingsCalls, switchOf, flip, toasts, toastMessages, confirms, order, patch }
}

describe('admin operator page checks (US-007)', () => {
  test('AC-5: switching a check off asks first, then sends PATCH /fleet/operator/checks/:id with enabled false', async () => {
    const checks = ref([checkRow('runner_unhealthy')])
    const p = mountPage({ get: apiGet(() => readings(checks.value)), confirmAnswer: true })
    await p.settle()
    expect(p.switchOf('runner_unhealthy')?.props.checked).toBe(true)

    checks.value = [checkRow('runner_unhealthy', { enabled: false })]
    p.flip('runner_unhealthy', false)
    await p.settle()

    expect(p.order).toEqual(['confirm', 'patch'])
    expect(p.confirms).toHaveLength(1)
    expect(p.confirms[0]).toMatchObject({
      title: 'Switch off "Runner health"?',
      confirmLabel: 'Switch off',
      destructive: true,
    })
    expect(p.confirms[0].body).toContain('The fleet overview still shows')
    expect(p.patch.mock.calls).toEqual([['/fleet/operator/checks/runner_unhealthy', { enabled: false }]])
    expect(p.switchOf('runner_unhealthy')?.props.checked).toBe(false)
    p.app.unmount()
  })

  test('AC-6: when useConfirm answers false, no PATCH is sent and the switch stays on', async () => {
    const p = mountPage({ get: apiGet(() => readings([checkRow('runner_unhealthy')])), confirmAnswer: false })
    await p.settle()

    p.flip('runner_unhealthy', false)
    await p.settle()

    expect(p.confirms).toHaveLength(1)
    expect(p.patch).not.toHaveBeenCalled()
    expect(p.paths().filter((path) => path.startsWith('/fleet/operator/checks'))).toEqual([])
    expect(p.switchOf('runner_unhealthy')?.props.checked).toBe(true)
    p.app.unmount()
  })

  test('AC-7: switching a check on sends enabled true without asking', async () => {
    const checks = ref([checkRow('runner_unhealthy', { enabled: false })])
    const p = mountPage({
      get: apiGet(() => readings(checks.value)),
      patch: jest.fn(async () => checkRow('runner_unhealthy', { enabled: true })) as unknown as Patch,
    })
    await p.settle()
    expect(p.switchOf('runner_unhealthy')?.props.checked).toBe(false)

    checks.value = [checkRow('runner_unhealthy', { enabled: true })]
    p.flip('runner_unhealthy', true)
    await p.settle()

    expect(p.confirms).toHaveLength(0)
    expect(p.patch.mock.calls).toEqual([['/fleet/operator/checks/runner_unhealthy', { enabled: true }]])
    expect(p.switchOf('runner_unhealthy')?.props.checked).toBe(true)
    p.app.unmount()
  })

  test('AC-8: after a switch the page asks both routes again, also while a poll still waits for its answer', async () => {
    const checks = ref([checkRow('runner_unhealthy')])
    /** The poll's own overview read is held; the reads the page makes beside it are not. */
    const held: Array<(value: unknown) => void> = []
    let holdNext = false
    const get = jest.fn(async (path: string) => {
      if (path === '/fleet/operator') {
        if (holdNext) {
          holdNext = false
          return await new Promise<unknown>((resolve) => { held.push(resolve as (value: unknown) => void) })
        }
        return readings(checks.value)
      }
      if (path === '/fleet/operator/findings') return pageOf([])
      throw new Error(`unexpected ${path}`)
    }) as unknown as Get
    const p = mountPage({ get })
    await p.settle()
    expect([p.overviewCalls(), p.findingsCalls()]).toEqual([1, 1])

    holdNext = true
    const pollDone = p.polling.poll()
    await p.settle()
    expect(held).toHaveLength(1)
    expect([p.overviewCalls(), p.findingsCalls()]).toEqual([2, 2])

    checks.value = [checkRow('runner_unhealthy', { enabled: false })]
    p.flip('runner_unhealthy', false)
    await p.settle()
    expect([p.overviewCalls(), p.findingsCalls()]).toEqual([3, 3])

    // Let the poll finish so nothing is left pending when the page unmounts.
    held[0](readings([checkRow('runner_unhealthy')]))
    await pollDone
    await p.settle()
    p.app.unmount()
  })

  test('AC-9: a PATCH that answers a pending approval toasts the pending text and leaves the switch as it was', async () => {
    const p = mountPage({
      get: apiGet(() => readings([checkRow('runner_unhealthy')])),
      patch: jest.fn(async () => pendingSummary) as unknown as Patch,
    })
    await p.settle()

    p.flip('runner_unhealthy', false)
    await p.settle()

    expect(p.patch).toHaveBeenCalledTimes(1)
    expect(p.toastMessages()).toContain(enI18n().t('fleet.operator.checks.pending'))
    expect(p.switchOf('runner_unhealthy')?.props.checked).toBe(true)
    p.app.unmount()
  })

  test('AC-10: a failed PATCH toasts extractApiError and leaves the switch as it was', async () => {
    const p = mountPage({
      get: apiGet(() => readings([checkRow('runner_unhealthy')])),
      patch: jest.fn(async () => { throw new ApiError(50000, 'The check could not be switched') }) as unknown as Patch,
    })
    await p.settle()

    p.flip('runner_unhealthy', false)
    await p.settle()

    expect(p.toastMessages()).toContain('The check could not be switched')
    expect(p.switchOf('runner_unhealthy')?.props.checked).toBe(true)
    p.app.unmount()
  })

  test('AC-11: without fleet.operator.check.update the switches are disabled', async () => {
    const p = mountPage({
      get: apiGet(() => readings([checkRow('runner_unhealthy'), checkRow('job_silent')])),
      keys: ['fleet.operator.read'],
    })
    await p.settle()

    const switches = p.byId('fleet-operator-check-switch')
    expect(switches).toHaveLength(2)
    expect(switches.map((node) => node.props.disabled)).toEqual([true, true])
    p.app.unmount()
  })

  test('AC-11: with fleet.operator.check.update the switches are enabled', async () => {
    const p = mountPage({
      get: apiGet(() => readings([checkRow('runner_unhealthy')])),
      keys: ['fleet.operator.read', 'fleet.operator.check.update'],
    })
    await p.settle()
    expect(p.switchOf('runner_unhealthy')?.props.disabled).toBe(false)
    p.app.unmount()
  })

  test('AC-12: a poll answer that started before a switch and arrives after the read following it does not change the switch', async () => {
    const checks = ref([checkRow('runner_unhealthy')])
    const held: Array<(value: unknown) => void> = []
    let holdNext = false
    const get = jest.fn(async (path: string) => {
      if (path === '/fleet/operator') {
        if (holdNext) {
          holdNext = false
          return await new Promise<unknown>((resolve) => { held.push(resolve as (value: unknown) => void) })
        }
        return readings(checks.value)
      }
      if (path === '/fleet/operator/findings') return pageOf([])
      throw new Error(`unexpected ${path}`)
    }) as unknown as Get
    const p = mountPage({ get })
    await p.settle()
    expect(p.switchOf('runner_unhealthy')?.props.checked).toBe(true)

    holdNext = true
    const pollDone = p.polling.poll()
    await p.settle()
    expect(held).toHaveLength(1)

    checks.value = [checkRow('runner_unhealthy', { enabled: false })]
    p.flip('runner_unhealthy', false)
    await p.settle()
    expect(p.switchOf('runner_unhealthy')?.props.checked).toBe(false)

    // The poll's answer still carries the old state; the read after the switch has already landed.
    held[0](readings([checkRow('runner_unhealthy', { enabled: true })]))
    await pollDone
    await p.settle()
    expect(p.switchOf('runner_unhealthy')?.props.checked).toBe(false)
    p.app.unmount()
  })
})
