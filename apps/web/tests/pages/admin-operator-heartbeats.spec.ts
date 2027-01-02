import { describe, expect, jest, test, afterEach, beforeAll, beforeEach } from '@jest/globals'
import * as Vue from 'vue'
import { computed, defineComponent, ref, watch } from 'vue'
import { useField } from 'vee-validate'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FleetComponentName } from '../helpers/mount-sfc'
import { enI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import { globalPermissionsStub } from '../helpers/permission-nav'
import * as apiModule from '../../composables/useApi'
import { ApiError } from '../../composables/useApi'
import type { ConfirmOptions } from '../../composables/useConfirm'
import type { FleetPage } from '~/lib/fleet-types'
import type { OperatorFinding, OperatorOverview } from '~/lib/fleet-operator-types'
import { heartbeatLine } from '~/lib/heartbeat-types'
import type { HeartbeatDto, HeartbeatList } from '~/lib/heartbeat-types'

/**
 * US-010 — the Heartbeats section of the Operator page: the rows and their ages (server time, never
 * the browser's clock), the permission gates, the create and edit form (typed as a number and a
 * unit, posted in seconds), the token shown once and only once, the confirmations before a new
 * token or a delete, and every refusal.
 */
const operatorPage = webFile('pages', 'admin', 'operator.vue')
const REAL: FleetComponentName[] = ['FleetOperatorFindingList', 'FleetOperatorCheckList', 'FleetOperatorActionList', 'FleetNativeSelect', 'FleetOperatorHeartbeatList']

/**
 * `FormField` hands its slot the vee-validate binding. The default stub is inert, so a spec that
 * submits a real form swaps in this one, whose `handleChange` is what the control's
 * `update:modelValue` reaches.
 */
const formFieldStub = defineComponent({
  props: { name: { type: String, required: true } },
  setup(props, { slots }) {
    const field = useField(props.name)
    return () => slots.default?.({ componentField: {
      name: props.name, modelValue: field.value.value,
      'onUpdate:modelValue': field.handleChange, onBlur: field.handleBlur,
    } }) as never
  },
})

const { FleetNativeSelect: _selectStub, FormField: _formFieldStub, ...stubs } = uiStubs

const GENERATED_AT = '2026-10-05T12:00:00.000Z'
const ORIGIN = 'https://koda.example.com'
const ALL_KEYS = [
  'fleet.operator.read', 'fleet.secret.read',
  'fleet.heartbeat.read', 'fleet.heartbeat.create', 'fleet.heartbeat.update',
  'fleet.heartbeat.token.rotate', 'fleet.heartbeat.delete',
]

/** A late heartbeat: due at 07:00 on the day of the answer, last pinged a day and a half before it. */
const heartbeatRow = (over: Partial<HeartbeatDto> = {}): HeartbeatDto => ({
  id: 'h1', name: 'Database backup', intervalSec: 86_400, graceSec: 7_200, state: 'late',
  dueAt: '2026-10-05T07:00:00.000Z', lastPingAt: '2026-10-04T06:30:00.000Z', lastPingOk: true,
  createdAt: '2026-10-01T00:00:00.000Z', ...over,
})

const listing = (heartbeats: readonly HeartbeatDto[]): HeartbeatList => ({
  generatedAt: GENERATED_AT, heartbeats: [...heartbeats],
})

const overview: OperatorOverview = { generatedAt: GENERATED_AT, checks: [], projects: [] }
const noFindings: FleetPage<OperatorFinding> = {
  records: [], total: 0, current: 1, size: 20, hasNext: false, hasPrev: false,
}

/** The approval request a gated write answers with instead of its result (HTTP 202). */
const pendingSummary = (permissionKey: string) => ({
  id: 'req-1', permissionKey, projectId: null,
  actorType: 'USER', actorId: 'u1', onBehalfOfType: null, onBehalfOfId: null,
  origin: 'rest', redeem: true, requiredMode: 'human', status: 'pending',
  satisfiedBy: null, approverType: null, approverId: null,
  expiresAt: null, decidedAt: null, settledAt: null, createdAt: GENERATED_AT,
})

interface Api {
  get: jest.Mock<(path: string, opts?: { query?: Record<string, string> }) => Promise<unknown>>
  post: jest.Mock<(path: string, body: Record<string, unknown>) => Promise<unknown>>
  patch: jest.Mock<(path: string, body: Record<string, unknown>) => Promise<unknown>>
  delete: jest.Mock<(path: string) => Promise<unknown>>
}

/** The composables' pollers get this instead of the browser poller: every task by its interval. */
function fakePolling() {
  const tasks = new Map<number, Array<() => Promise<void>>>()
  const module = {
    useVisiblePolling: (task: () => Promise<void>, ms: number) => {
      const list = tasks.get(ms) ?? []
      list.push(task)
      tasks.set(ms, list)
      return { start: () => undefined, stop: () => undefined, runNow: () => task(), isActive: () => true }
    },
  }
  /** One tick of every poller registered for that interval, as the browser would run them. */
  const tick = async (ms: number): Promise<void> => {
    for (const task of tasks.get(ms) ?? []) await task()
  }
  return { module, tick, count: (ms: number): number => (tasks.get(ms) ?? []).length }
}

interface PageOptions {
  /** What `GET /fleet/heartbeats` answers. */
  heartbeats?: () => Promise<unknown> | unknown
  post?: (path: string, body: Record<string, unknown>) => Promise<unknown>
  delete_?: (path: string) => Promise<unknown>
  keys?: string[]
  confirmAnswer?: boolean
}

function mountPage(o: PageOptions = {}) {
  const polling = fakePolling()
  const toasts = toastRecorder()
  const confirms: ConfirmOptions[] = []
  /** What the page did, in order — how a test proves a confirm came before its write. */
  const order: string[] = []
  const answer = o.confirmAnswer ?? true
  const api: Api = {
    get: jest.fn(async (path: string) => {
      if (path === '/fleet/operator') return overview
      if (path === '/fleet/operator/findings') return noFindings
      if (path === '/fleet/heartbeats') return await (o.heartbeats ?? (() => listing([])))()
      throw new Error(`unexpected ${path}`)
    }) as unknown as Api['get'],
    post: jest.fn(async (path: string, body: Record<string, unknown>) => {
      order.push('post')
      return await (o.post ?? (() => ({ heartbeat: heartbeatRow({ id: 'h2', state: 'waiting' }), token: 'kh_new' })))(path, body)
    }) as unknown as Api['post'],
    patch: jest.fn(async () => heartbeatRow()) as unknown as Api['patch'],
    delete: jest.fn(async (path: string) => {
      order.push('delete')
      return await (o.delete_ ?? (() => undefined))(path)
    }) as unknown as Api['delete'],
  }
  const app = mountSfc(operatorPage, {
    components: { ...stubs, FormField: formFieldStub },
    fleetComponents: REAL,
    alias: { '~/composables/useApi': apiModule, '~/composables/useVisiblePolling': polling.module },
    globals: {
      ref, computed, watch, onMounted: Vue.onMounted, onBeforeUnmount: Vue.onBeforeUnmount,
      useI18n: () => enI18n(),
      useApi: () => ({ $api: api }),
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
  const paths = (): string[] => api.get.mock.calls.map(([path]) => path)
  const heartbeatReads = (): number => paths().filter((path) => path === '/fleet/heartbeats').length
  const toastMessages = (): string[] => toasts.calls.map((call) => call.message)
  /** One control of a row, by the heartbeat it belongs to. */
  const rowControl = (testid: string, id = 'h1') =>
    byId(testid).find((node) => node.props['data-heartbeat'] === id)
  const field = (testid: string) => app.one(`[data-testid="${testid}"]`)
  /** The value a control shows: an input stub carries its modelValue, the real select its `value`. */
  const fieldValue = (testid: string): unknown => {
    const node = field(testid)
    return node?.props.modelValue ?? node?.props.value
  }
  /**
   * Types into a control the way the control does. An input stub receives `update:modelValue` as a
   * prop; the real `FleetNativeSelect` emits it from its own native `<select>`, so its change event
   * with the value chosen is what the form hears.
   */
  const set = (testid: string, value: string): void => {
    const node = field(testid)
    if (!node) throw new Error(`no form control ${testid}`)
    const update = node.props['onUpdate:modelValue']
    if (typeof update === 'function') {
      (update as (next: string) => void)(value)
      return
    }
    const onChange = node.props.onChange
    if (typeof onChange === 'function') {
      (onChange as (event: { target: { value: string } }) => void)({ target: { value } })
      return
    }
    throw new Error(`${testid} cannot be changed: no update:modelValue and no change handler`)
  }
  const click = (testid: string): void => {
    const node = field(testid)
    if (!node) throw new Error(`no ${testid}`)
    ;(node.props.onClick as () => void)()
  }
  const clickRow = (testid: string, id = 'h1'): void => {
    const node = rowControl(testid, id)
    if (!node) throw new Error(`no ${testid} on ${id}`)
    ;(node.props.onClick as () => void)()
  }
  const submit = async (): Promise<void> => {
    const form = app.one('form')
    if (!form) throw new Error('no form')
    await (form.props.onSubmit as () => Promise<void>)()
  }
  /** Fill the form in the way a person would: a name, and each period as a number and a unit. */
  const fillForm = (o2: { name?: string; amount?: string; unit?: string; graceAmount?: string; graceUnit?: string } = {}): void => {
    set('fleet-heartbeat-form-name', o2.name ?? 'Database backup')
    set('fleet-heartbeat-interval-amount', o2.amount ?? '1')
    set('fleet-heartbeat-interval-unit', o2.unit ?? 'days')
    set('fleet-heartbeat-grace-amount', o2.graceAmount ?? '2')
    set('fleet-heartbeat-grace-unit', o2.graceUnit ?? 'hours')
  }
  /** One tick of the heartbeat pollers (the page's own poll runs on the same interval). */
  const pollHeartbeats = async (): Promise<void> => {
    await polling.tick(15_000)
    await settle()
  }
  return {
    app, api, toasts, confirms, order, settle, byId, paths, heartbeatReads, toastMessages,
    rowControl, field, fieldValue, set, click, clickRow, submit, fillForm, pollHeartbeats,
    pollerCount: polling.count,
  }
}

/** The page reads `window.location.origin` for the line it shows, as the browser would. */
beforeEach(() => { (globalThis as Record<string, unknown>).window = { location: { origin: ORIGIN } } })
afterEach(() => { delete (globalThis as Record<string, unknown>).window })

/**
 * The first mount of the real page compiles it and every module it imports, which is slow on a loaded
 * machine (the repo gate runs every package's suite at once). The warm-up pays that cost in a hook with
 * its own budget, so no test's own budget carries it.
 */
beforeAll(async () => {
  const warm = mountPage()
  await warm.settle()
  warm.app.unmount()
}, 60_000)

describe('admin operator page — Heartbeats (US-010)', () => {
  test('AC-1: a row shows the name, the state in words and the age of its last ping, counted from generatedAt', async () => {
    // The browser's clock is a day ahead of the server's: an age measured on it would read 2d, not 1d.
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => Date.parse(GENERATED_AT) + 86_400_000)
    try {
      const p = mountPage({ heartbeats: () => listing([heartbeatRow()]) })
      await p.settle()

      expect(p.byId('fleet-heartbeat-row')).toHaveLength(1)
      expect(p.app.textOf(p.byId('fleet-heartbeat-name')[0])).toBe('Database backup')
      expect(p.app.textOf(p.byId('fleet-heartbeat-state')[0])).toBe('Late')
      expect(p.app.textOf(p.byId('fleet-heartbeat-ping')[0])).toBe('Last ping 1d ago')
      expect(p.app.textOf(p.byId('fleet-heartbeat-schedule')[0])).toBe('Expected every 1d, 2h grace')
      p.app.unmount()
    } finally {
      spy.mockRestore()
    }
  })

  test('a good ping, a failed ping and no ping at all each read in words', async () => {
    const p = mountPage({
      heartbeats: () => listing([
        heartbeatRow({ id: 'h1', name: 'On time', state: 'ok', lastPingAt: '2026-10-05T11:30:00.000Z', lastPingOk: true }),
        heartbeatRow({ id: 'h2', name: 'Failed', state: 'failed', lastPingAt: '2026-10-05T11:45:00.000Z', lastPingOk: false }),
        heartbeatRow({ id: 'h3', name: 'Never', state: 'waiting', lastPingAt: null, lastPingOk: null }),
      ]),
    })
    await p.settle()

    const rows = p.byId('fleet-heartbeat-row').map((row) => p.app.textOf(row))
    expect(rows).toHaveLength(3)
    expect(rows[0]).toContain('On time')
    expect(rows[0]).toContain('Last ping 30m ago')
    expect(rows[1]).toContain('Reported a failure')
    expect(rows[1]).toContain('Last ping 15m ago, and it failed')
    expect(rows[2]).toContain('Waiting for the first ping')
    expect(rows[2]).toContain('Never pinged')
    p.app.unmount()
  })

  test('AC-2: without fleet.heartbeat.read the page shows no Heartbeats section and calls no heartbeat route', async () => {
    const p = mountPage({ keys: ['fleet.operator.read'], heartbeats: () => listing([heartbeatRow()]) })
    await p.settle()

    expect(p.byId('fleet-operator-heartbeats')).toHaveLength(0)
    expect(p.byId('fleet-heartbeat-row')).toHaveLength(0)
    expect(p.paths()).not.toContain('/fleet/heartbeats')
    expect(p.app.text()).not.toContain('Database backup')
    p.app.unmount()
  })

  test('the section holds a poll of its own: it reads when it opens and again on its 15 s tick', async () => {
    const p = mountPage({ heartbeats: () => listing([heartbeatRow()]) })
    await p.settle()
    expect(p.heartbeatReads()).toBe(1)
    // Two pollers on 15 s: the page's own, and the section's — the section is not read through the page.
    expect(p.pollerCount(15_000)).toBe(2)

    await p.pollHeartbeats()
    expect(p.heartbeatReads()).toBe(2)
    p.app.unmount()
  })

  test('a failed read keeps the last rows and says they are out of date', async () => {
    let fail = false
    const p = mountPage({
      heartbeats: () => {
        if (fail) throw new ApiError(50000, 'bad gateway')
        return listing([heartbeatRow()])
      },
    })
    await p.settle()
    expect(p.byId('fleet-heartbeat-row')).toHaveLength(1)
    expect(p.byId('fleet-heartbeat-stale')).toHaveLength(0)

    fail = true
    await p.pollHeartbeats()
    expect(p.byId('fleet-heartbeat-row')).toHaveLength(1)
    expect(p.app.textOf(p.byId('fleet-heartbeat-stale')[0])).toBe('Could not refresh. Showing the last data.')
    p.app.unmount()
  })

  test('AC-3: submitting the form with 1 day and 2 hours posts intervalSec 86400 and graceSec 7200', async () => {
    const p = mountPage({ heartbeats: () => listing([heartbeatRow()]) })
    await p.settle()
    p.click('fleet-heartbeat-add')
    await p.settle()
    p.fillForm({ name: 'Nightly backup', amount: '1', unit: 'days', graceAmount: '2', graceUnit: 'hours' })
    await p.submit()
    await p.settle()

    expect(p.api.post.mock.calls).toEqual([
      ['/fleet/heartbeats', { name: 'Nightly backup', intervalSec: 86_400, graceSec: 7_200 }],
    ])
    p.app.unmount()
  })

  test('AC-4: an interval of 4 minutes shows an error and posts nothing', async () => {
    const p = mountPage({ heartbeats: () => listing([heartbeatRow()]) })
    await p.settle()
    p.click('fleet-heartbeat-add')
    await p.settle()
    p.fillForm({ name: 'Nightly backup', amount: '4', unit: 'minutes' })
    await p.submit()
    await p.settle()

    expect(p.api.post).not.toHaveBeenCalled()
    expect(p.app.textOf(p.byId('fleet-heartbeat-interval-error')[0]))
      .toBe('The interval must be from 5 minutes to 366 days.')
    p.app.unmount()
  })

  test('a grace period outside its bounds shows its own error and posts nothing', async () => {
    const p = mountPage({ heartbeats: () => listing([heartbeatRow()]) })
    await p.settle()
    p.click('fleet-heartbeat-add')
    await p.settle()
    p.fillForm({ name: 'Nightly backup', graceAmount: '8', graceUnit: 'days' })
    await p.submit()
    await p.settle()

    expect(p.api.post).not.toHaveBeenCalled()
    expect(p.app.textOf(p.byId('fleet-heartbeat-grace-error')[0]))
      .toBe('The grace period must be from 1 minute to 7 days.')
    p.app.unmount()
  })

  test('a blank name shows an error and posts nothing, and a name is trimmed before it is sent', async () => {
    const p = mountPage({ heartbeats: () => listing([heartbeatRow()]) })
    await p.settle()
    p.click('fleet-heartbeat-add')
    await p.settle()
    p.fillForm({ name: '   ' })
    await p.submit()
    await p.settle()

    expect(p.api.post).not.toHaveBeenCalled()
    expect(p.app.textOf(p.byId('fleet-heartbeat-form-name-error')[0])).toBe('Enter a name.')

    p.fillForm({ name: '  Nightly backup  ' })
    await p.submit()
    await p.settle()
    expect(p.api.post.mock.calls[0][1]).toMatchObject({ name: 'Nightly backup' })
    p.app.unmount()
  })

  test('AC-5: after creating, the dialog shows the line heartbeatLine answers and the section reads again', async () => {
    const p = mountPage({
      heartbeats: () => listing([heartbeatRow()]),
      post: () => ({ heartbeat: heartbeatRow({ id: 'h2', name: 'Nightly backup', state: 'waiting' }), token: 'kh_new' }),
    })
    await p.settle()
    p.click('fleet-heartbeat-add')
    await p.settle()
    p.fillForm({ name: 'Nightly backup' })
    await p.submit()
    await p.settle()

    expect(p.app.textOf(p.byId('fleet-heartbeat-token-line')[0])).toBe(heartbeatLine(ORIGIN, 'kh_new'))
    expect(p.byId('fleet-heartbeat-form')).toHaveLength(0)
    expect(p.heartbeatReads()).toBe(2)
    p.app.unmount()
  })

  test('AC-7: after closing the dialog the token is in no text of the page', async () => {
    const p = mountPage({
      heartbeats: () => listing([heartbeatRow()]),
      post: () => ({ heartbeat: heartbeatRow({ id: 'h2' }), token: 'kh_new' }),
    })
    await p.settle()
    p.click('fleet-heartbeat-add')
    await p.settle()
    p.fillForm()
    await p.submit()
    await p.settle()
    expect(p.app.text()).toContain('kh_new')

    p.click('fleet-heartbeat-token-close')
    await p.settle()

    expect(p.byId('fleet-heartbeat-token-line')).toHaveLength(0)
    expect(p.app.text()).not.toContain('kh_new')
    p.app.unmount()
  })

  test('AC-8: New token posts only after the confirmation, and shows the new token once', async () => {
    const p = mountPage({
      heartbeats: () => listing([heartbeatRow()]),
      post: () => ({ heartbeat: heartbeatRow(), token: 'kh_rotated' }),
    })
    await p.settle()
    p.clickRow('fleet-heartbeat-token')
    await p.settle()

    expect(p.confirms).toHaveLength(1)
    expect(p.confirms[0]).toMatchObject({ confirmLabel: 'New token', destructive: true })
    expect(p.confirms[0].title).toContain('Database backup')
    expect(p.order).toEqual(['confirm', 'post'])
    expect(p.api.post.mock.calls).toEqual([['/fleet/heartbeats/h1/token', {}]])
    expect(p.app.textOf(p.byId('fleet-heartbeat-token-line')[0])).toBe(heartbeatLine(ORIGIN, 'kh_rotated'))
    p.app.unmount()
  })

  test('AC-8: when the confirmation is refused nothing is posted', async () => {
    const p = mountPage({
      heartbeats: () => listing([heartbeatRow()]),
      confirmAnswer: false,
      post: () => ({ heartbeat: heartbeatRow(), token: 'kh_rotated' }),
    })
    await p.settle()
    p.clickRow('fleet-heartbeat-token')
    await p.settle()

    expect(p.confirms).toHaveLength(1)
    expect(p.api.post).not.toHaveBeenCalled()
    expect(p.byId('fleet-heartbeat-token-line')).toHaveLength(0)
    p.app.unmount()
  })

  test('AC-9: Delete sends DELETE only after the confirmation, and the section reads again', async () => {
    const p = mountPage({ heartbeats: () => listing([heartbeatRow()]) })
    await p.settle()
    p.clickRow('fleet-heartbeat-delete')
    await p.settle()

    expect(p.confirms).toHaveLength(1)
    expect(p.confirms[0]).toMatchObject({ confirmLabel: 'Delete', destructive: true })
    expect(p.confirms[0].title).toContain('Database backup')
    expect(p.order).toEqual(['confirm', 'delete'])
    expect(p.api.delete.mock.calls).toEqual([['/fleet/heartbeats/h1']])
    expect(p.heartbeatReads()).toBe(2)
    p.app.unmount()
  })

  test('AC-9: when the confirmation is refused no DELETE is sent', async () => {
    const p = mountPage({ heartbeats: () => listing([heartbeatRow()]), confirmAnswer: false })
    await p.settle()
    p.clickRow('fleet-heartbeat-delete')
    await p.settle()

    expect(p.confirms).toHaveLength(1)
    expect(p.api.delete).not.toHaveBeenCalled()
    p.app.unmount()
  })

  test('AC-10: without fleet.heartbeat.update the row has no Edit, and its own key shows it', async () => {
    const without = mountPage({
      keys: ['fleet.operator.read', 'fleet.heartbeat.read'],
      heartbeats: () => listing([heartbeatRow()]),
    })
    await without.settle()
    expect(without.byId('fleet-heartbeat-row')).toHaveLength(1)
    expect(without.byId('fleet-heartbeat-edit')).toHaveLength(0)
    // No write key at all: the row still reads, and every write control is gone.
    expect(without.byId('fleet-heartbeat-token')).toHaveLength(0)
    expect(without.byId('fleet-heartbeat-delete')).toHaveLength(0)
    expect(without.byId('fleet-heartbeat-add')).toHaveLength(0)
    without.app.unmount()

    const withKey = mountPage({
      keys: ['fleet.operator.read', 'fleet.heartbeat.read', 'fleet.heartbeat.update'],
      heartbeats: () => listing([heartbeatRow()]),
    })
    await withKey.settle()
    expect(withKey.byId('fleet-heartbeat-edit')).toHaveLength(1)
    expect(withKey.byId('fleet-heartbeat-token')).toHaveLength(0)
    withKey.app.unmount()
  })

  test('Edit opens the form on the stored values, in the largest unit that divides them', async () => {
    const p = mountPage({ heartbeats: () => listing([heartbeatRow()]) })
    await p.settle()
    p.clickRow('fleet-heartbeat-edit')
    await p.settle()

    expect(p.byId('fleet-heartbeat-form')).toHaveLength(1)
    expect(p.fieldValue('fleet-heartbeat-form-name')).toBe('Database backup')
    expect(p.fieldValue('fleet-heartbeat-interval-amount')).toBe('1')
    expect(p.fieldValue('fleet-heartbeat-interval-unit')).toBe('days')
    expect(p.fieldValue('fleet-heartbeat-grace-amount')).toBe('2')
    expect(p.fieldValue('fleet-heartbeat-grace-unit')).toBe('hours')
    p.app.unmount()
  })

  test('saving the edit sends PATCH /fleet/heartbeats/:id with all three fields, then reads again', async () => {
    const p = mountPage({ heartbeats: () => listing([heartbeatRow()]) })
    await p.settle()
    p.clickRow('fleet-heartbeat-edit')
    await p.settle()
    p.fillForm({ name: 'Nightly backup' })
    await p.submit()
    await p.settle()

    expect(p.api.patch.mock.calls).toEqual([
      ['/fleet/heartbeats/h1', { name: 'Nightly backup', intervalSec: 86_400, graceSec: 7_200 }],
    ])
    expect(p.byId('fleet-heartbeat-token-line')).toHaveLength(0)
    expect(p.byId('fleet-heartbeat-form')).toHaveLength(0)
    expect(p.heartbeatReads()).toBe(2)
    p.app.unmount()
  })

  /**
   * B4: the API stores whole seconds, the form offers minutes, hours and days. A stored 301 s and
   * 61 s show as 5 minutes and 1 minute, but a rename must send the stored seconds back — a rounded
   * 300 and 60 would change both periods and move `dueAt` (and so `expectedFrom`) on a write that
   * only renamed the heartbeat.
   */
  test('a rename of a heartbeat whose periods are not whole minutes sends the stored seconds back', async () => {
    const p = mountPage({ heartbeats: () => listing([heartbeatRow({ intervalSec: 301, graceSec: 61 })]) })
    await p.settle()
    p.clickRow('fleet-heartbeat-edit')
    await p.settle()

    expect(p.fieldValue('fleet-heartbeat-interval-amount')).toBe('5')
    expect(p.fieldValue('fleet-heartbeat-interval-unit')).toBe('minutes')
    expect(p.fieldValue('fleet-heartbeat-grace-amount')).toBe('1')
    expect(p.fieldValue('fleet-heartbeat-grace-unit')).toBe('minutes')

    p.set('fleet-heartbeat-form-name', 'Renamed backup')
    await p.submit()
    await p.settle()

    expect(p.api.patch.mock.calls).toEqual([
      ['/fleet/heartbeats/h1', { name: 'Renamed backup', intervalSec: 301, graceSec: 61 }],
    ])
    p.app.unmount()
  })

  test('a period the operator does change is sent as what they typed', async () => {
    const p = mountPage({ heartbeats: () => listing([heartbeatRow({ intervalSec: 301, graceSec: 61 })]) })
    await p.settle()
    p.clickRow('fleet-heartbeat-edit')
    await p.settle()

    p.set('fleet-heartbeat-interval-amount', '10')
    await p.submit()
    await p.settle()

    expect(p.api.patch.mock.calls).toEqual([
      ['/fleet/heartbeats/h1', { name: 'Database backup', intervalSec: 600, graceSec: 61 }],
    ])
    p.app.unmount()
  })

  test('AC-11: a create that answers a pending approval toasts the pending text and opens no dialog', async () => {
    const p = mountPage({
      heartbeats: () => listing([heartbeatRow()]),
      post: () => pendingSummary('fleet.heartbeat.create'),
    })
    await p.settle()
    p.click('fleet-heartbeat-add')
    await p.settle()
    p.fillForm()
    await p.submit()
    await p.settle()

    expect(p.toastMessages()).toContain(enI18n().t('fleet.operator.checks.pending'))
    expect(p.byId('fleet-heartbeat-token-line')).toHaveLength(0)
    p.app.unmount()
  })

  test('AC-11: New token that answers a pending approval toasts the pending text and opens no dialog', async () => {
    const p = mountPage({
      heartbeats: () => listing([heartbeatRow()]),
      post: () => pendingSummary('fleet.heartbeat.token.rotate'),
    })
    await p.settle()
    p.clickRow('fleet-heartbeat-token')
    await p.settle()

    expect(p.toastMessages()).toContain(enI18n().t('fleet.operator.checks.pending'))
    expect(p.byId('fleet-heartbeat-token-line')).toHaveLength(0)
    p.app.unmount()
  })

  test('AC-12: a write that fails toasts extractApiError and keeps the values of the form', async () => {
    const p = mountPage({
      heartbeats: () => listing([heartbeatRow()]),
      post: () => { throw new ApiError(40900, 'The name is taken') },
    })
    await p.settle()
    p.click('fleet-heartbeat-add')
    await p.settle()
    p.fillForm({ name: 'Database backup', amount: '3', unit: 'hours', graceAmount: '15', graceUnit: 'minutes' })
    await p.submit()
    await p.settle()

    expect(p.toasts.errors).toEqual(['The name is taken'])
    expect(p.byId('fleet-heartbeat-form')).toHaveLength(1)
    expect(p.fieldValue('fleet-heartbeat-form-name')).toBe('Database backup')
    expect(p.fieldValue('fleet-heartbeat-interval-amount')).toBe('3')
    expect(p.fieldValue('fleet-heartbeat-interval-unit')).toBe('hours')
    expect(p.fieldValue('fleet-heartbeat-grace-amount')).toBe('15')
    expect(p.byId('fleet-heartbeat-token-line')).toHaveLength(0)
    p.app.unmount()
  })

  /**
   * Review F1: a write the API has not answered yet must not be sent twice. A second click asks
   * nothing and posts nothing, the control is disabled while it runs, and the state clears in a
   * `finally` so it can be tried again when the answer lands (done, pending or failed).
   */
  test('F1: a New token click while a rotation is in flight asks nothing more and leaves the row disabled', async () => {
    const held: Array<(value: unknown) => void> = []
    const p = mountPage({
      heartbeats: () => listing([heartbeatRow()]),
      post: () => new Promise<unknown>((resolve) => { held.push(resolve) }),
    })
    await p.settle()
    p.clickRow('fleet-heartbeat-token')
    await p.settle()

    expect(p.api.post).toHaveBeenCalledTimes(1)
    expect(p.confirms).toHaveLength(1)
    // The row's own controls are unusable until the answer lands.
    expect(p.rowControl('fleet-heartbeat-token')?.props.disabled).toBe(true)
    expect(p.rowControl('fleet-heartbeat-delete')?.props.disabled).toBe(true)
    expect(p.rowControl('fleet-heartbeat-edit')?.props.disabled).toBe(true)

    p.clickRow('fleet-heartbeat-token')
    await p.settle()
    expect(p.confirms).toHaveLength(1)
    expect(p.api.post).toHaveBeenCalledTimes(1)

    held[0]({ heartbeat: heartbeatRow(), token: 'kh_rotated' })
    await p.settle()
    expect(p.app.textOf(p.byId('fleet-heartbeat-token-line')[0])).toBe(heartbeatLine(ORIGIN, 'kh_rotated'))
    expect(p.rowControl('fleet-heartbeat-token')?.props.disabled).toBe(false)
    p.app.unmount()
  })

  test('the two periods are named for assistive technology, and an error is tied to its field', async () => {
    const p = mountPage({ heartbeats: () => listing([]) })
    await p.settle()
    p.click('fleet-heartbeat-add')
    await p.settle()

    expect(p.field('fleet-heartbeat-interval-amount')?.props['aria-label']).toBe('Expected every: number')
    expect(p.field('fleet-heartbeat-interval-unit')?.props['aria-label']).toBe('Expected every: unit')
    expect(p.field('fleet-heartbeat-grace-amount')?.props['aria-label']).toBe('Grace period: number')
    expect(p.field('fleet-heartbeat-grace-unit')?.props['aria-label']).toBe('Grace period: unit')

    p.fillForm({ name: '', amount: '0' })
    await p.submit()
    await p.settle()
    for (const [control, error] of [
      ['fleet-heartbeat-form-name', 'fleet-heartbeat-form-name-error'],
      ['fleet-heartbeat-interval-amount', 'fleet-heartbeat-interval-error'],
    ] as const) {
      expect(p.field(control)?.props['aria-describedby']).toBe(error)
      expect(p.field(error)?.props.id).toBe(error)
    }
    p.app.unmount()
  })

  test('a period that is no whole number of hours or days is shown as it was set', async () => {
    const p = mountPage({ heartbeats: () => listing([
      heartbeatRow({ intervalSec: 5_400, graceSec: 600 }),
      heartbeatRow({ id: 'h2', name: 'Mail relay', intervalSec: 129_600, graceSec: 86_400 }),
    ]) })
    await p.settle()
    expect(p.byId('fleet-heartbeat-schedule').map((node) => p.app.textOf(node)))
      .toEqual(['Expected every 90m, 10m grace', 'Expected every 36h, 1d grace'])
    p.app.unmount()
  })

  test('two rotations that answer before the first dialog is closed show both tokens, one after the other', async () => {
    const held = new Map<string, (value: unknown) => void>()
    const p = mountPage({
      heartbeats: () => listing([heartbeatRow(), heartbeatRow({ id: 'h2', name: 'Mail relay' })]),
      post: (path) => new Promise<unknown>((resolve) => { held.set(path, resolve) }),
    })
    await p.settle()
    p.clickRow('fleet-heartbeat-token', 'h1')
    p.clickRow('fleet-heartbeat-token', 'h2')
    await p.settle()
    held.get('/fleet/heartbeats/h1/token')?.({ heartbeat: heartbeatRow(), token: 'kh_one' })
    await p.settle()
    held.get('/fleet/heartbeats/h2/token')?.({ heartbeat: heartbeatRow({ id: 'h2', name: 'Mail relay' }), token: 'kh_two' })
    await p.settle()

    expect(p.app.textOf(p.byId('fleet-heartbeat-token-line')[0])).toBe(heartbeatLine(ORIGIN, 'kh_one'))
    expect(p.app.textOf(p.byId('fleet-heartbeat-token-name')[0])).toBe('Database backup')

    p.click('fleet-heartbeat-token-close')
    await p.settle()
    expect(p.app.textOf(p.byId('fleet-heartbeat-token-line')[0])).toBe(heartbeatLine(ORIGIN, 'kh_two'))
    expect(p.app.textOf(p.byId('fleet-heartbeat-token-name')[0])).toBe('Mail relay')

    p.click('fleet-heartbeat-token-close')
    await p.settle()
    expect(p.byId('fleet-heartbeat-token-line')).toHaveLength(0)
    p.app.unmount()
  })

  test('a save that answers after another form was opened leaves that form and its input alone', async () => {
    const held: Array<(value: unknown) => void> = []
    const p = mountPage({
      heartbeats: () => listing([heartbeatRow(), heartbeatRow({ id: 'h2', name: 'Mail relay' })]),
    })
    p.api.patch.mockImplementation(() => new Promise<unknown>((resolve) => { held.push(resolve) }))
    await p.settle()
    p.clickRow('fleet-heartbeat-edit', 'h1')
    await p.settle()
    await p.submit()
    await p.settle()
    p.clickRow('fleet-heartbeat-edit', 'h2')
    await p.settle()
    p.set('fleet-heartbeat-form-name', 'Typed meanwhile')

    held[0](heartbeatRow())
    await p.settle()

    expect(p.byId('fleet-heartbeat-form')).toHaveLength(1)
    expect(p.fieldValue('fleet-heartbeat-form-name')).toBe('Typed meanwhile')
    p.app.unmount()
  })

  test('a first read that fails says so and offers a retry, not the last data', async () => {
    const p = mountPage({ heartbeats: () => { throw new ApiError(50000, 'bad gateway') } })
    await p.settle()

    expect(p.byId('fleet-heartbeat-load-failed')).toHaveLength(1)
    expect(p.byId('fleet-heartbeat-stale')).toHaveLength(0)
    p.app.unmount()
  })

  test('F1: a second Delete click while the delete is in flight sends one DELETE', async () => {
    const held: Array<(value: unknown) => void> = []
    const p = mountPage({
      heartbeats: () => listing([heartbeatRow()]),
      delete_: () => new Promise<unknown>((resolve) => { held.push(resolve) }),
    })
    await p.settle()
    p.clickRow('fleet-heartbeat-delete')
    await p.settle()
    expect(p.api.delete).toHaveBeenCalledTimes(1)

    p.clickRow('fleet-heartbeat-delete')
    await p.settle()
    expect(p.confirms).toHaveLength(1)
    expect(p.api.delete).toHaveBeenCalledTimes(1)

    held[0](undefined)
    await p.settle()
    expect(p.rowControl('fleet-heartbeat-delete')?.props.disabled).toBe(false)
    p.app.unmount()
  })

  test('F1: submitting the form again while the create is in flight posts once and disables the button', async () => {
    const held: Array<(value: unknown) => void> = []
    const p = mountPage({
      heartbeats: () => listing([heartbeatRow()]),
      post: () => new Promise<unknown>((resolve) => { held.push(resolve) }),
    })
    await p.settle()
    p.click('fleet-heartbeat-add')
    await p.settle()
    p.fillForm()
    await p.submit()
    await p.settle()

    expect(p.api.post).toHaveBeenCalledTimes(1)
    expect(p.field('fleet-heartbeat-form-submit')?.props.disabled).toBe(true)
    expect(p.field('fleet-heartbeat-add')?.props.disabled).toBe(true)

    await p.submit()
    await p.settle()
    expect(p.api.post).toHaveBeenCalledTimes(1)

    held[0]({ heartbeat: heartbeatRow({ id: 'h2', state: 'waiting' }), token: 'kh_new' })
    await p.settle()
    expect(p.app.textOf(p.byId('fleet-heartbeat-token-line')[0])).toBe(heartbeatLine(ORIGIN, 'kh_new'))
    p.app.unmount()
  })

  test('F1: a failed write clears the in-flight state, so the action can be tried again', async () => {
    let attempts = 0
    const p = mountPage({
      heartbeats: () => listing([heartbeatRow()]),
      post: () => {
        attempts += 1
        if (attempts === 1) throw new ApiError(50000, 'The token could not be rotated')
        return { heartbeat: heartbeatRow(), token: 'kh_rotated' }
      },
    })
    await p.settle()
    p.clickRow('fleet-heartbeat-token')
    await p.settle()

    expect(p.toasts.errors).toEqual(['The token could not be rotated'])
    expect(p.rowControl('fleet-heartbeat-token')?.props.disabled).toBe(false)

    p.clickRow('fleet-heartbeat-token')
    await p.settle()
    expect(p.api.post).toHaveBeenCalledTimes(2)
    expect(p.app.textOf(p.byId('fleet-heartbeat-token-line')[0])).toBe(heartbeatLine(ORIGIN, 'kh_rotated'))
    p.app.unmount()
  })
})
