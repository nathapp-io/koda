import { describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { computed, ref, watch } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FleetComponentName } from '../helpers/mount-sfc'
import { enI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import { globalPermissionsStub } from '../helpers/permission-nav'
import * as apiModule from '../../composables/useApi'
import { ApiError } from '../../composables/useApi'
import type { FleetPage } from '~/lib/fleet-types'
import type { OperatorFinding, OperatorOverview } from '~/lib/fleet-operator-types'

/**
 * US-006 — the Operator page's Findings section: the two routes it reads, the open/closed and project
 * filters, paging, 403, the stale note and the server-time ages.
 */
const operatorPage = webFile('pages', 'admin', 'operator.vue')
const REAL: FleetComponentName[] = ['FleetOperatorFindingList', 'FleetOperatorCheckList', 'FleetOperatorActionList', 'FleetOperatorHeartbeatList', 'FleetNativeSelect']
/** The real FleetNativeSelect is mounted, so drop its uiStubs placeholder. */
const { FleetNativeSelect: _selectStub, ...stubs } = uiStubs

const GENERATED_AT = '2026-10-05T12:00:00.000Z'

const overview: OperatorOverview = {
  generatedAt: GENERATED_AT,
  checks: [{ id: 'runner_unhealthy', enabled: true, lastRunAt: GENERATED_AT, lastOutcome: 'ok', openFindings: 1 }],
  projects: [{ id: 'p1', slug: 'koda' }, { id: 'p2', slug: 'ops' }],
}

const runnerFinding: OperatorFinding = {
  id: 'f-runner', checkId: 'runner_unhealthy', severity: 'error',
  openedAt: '2026-10-05T11:48:00.000Z', lastSeenAt: '2026-10-05T11:59:50.000Z',
  closedAt: null, closeReason: null,
  item: {
    key: 'runner_unhealthy:r1', kind: 'runner_unhealthy', severity: 'error', subjectType: 'runner', subjectId: 'r1',
    subjectName: 'wk-mac', projectSlug: null, since: null, conditions: [{ type: 'offline', jobsHeld: 0 }],
  },
}

const projectFinding: OperatorFinding = {
  id: 'f-project', checkId: 'job_unplaceable', severity: 'warning',
  openedAt: '2026-10-05T11:58:00.000Z', lastSeenAt: '2026-10-05T11:59:50.000Z',
  closedAt: null, closeReason: null,
  item: {
    key: 'job_unplaceable:j2', kind: 'job_unplaceable', severity: 'warning', subjectType: 'job', subjectId: 'j2',
    subjectName: 'billing-export', projectSlug: 'koda', since: '2026-10-05T11:58:00.000Z',
    verdict: 'no_fit', reasons: [{ runnerName: 'wk-mac', reason: 'labels' }], reasonsTotal: 1,
  },
}

const closedFinding: OperatorFinding = {
  id: 'f-closed', checkId: 'runner_unhealthy', severity: 'warning',
  openedAt: '2026-10-05T11:40:00.000Z', lastSeenAt: '2026-10-05T11:54:00.000Z',
  closedAt: '2026-10-05T11:55:00.000Z', closeReason: 'cleared',
  item: {
    key: 'runner_unhealthy:r1', kind: 'runner_unhealthy', severity: 'warning', subjectType: 'runner', subjectId: 'r1',
    subjectName: 'wk-mac', projectSlug: null, since: null, conditions: [{ type: 'offline' }],
  },
}

type Query = Record<string, string>
type Page = FleetPage<OperatorFinding>
type Get = jest.Mock<(path: string, opts?: { query?: Query }) => Promise<unknown>>

const pageOf = (records: OperatorFinding[], over: Partial<Page> = {}): Page => ({
  records, total: records.length, current: 1, size: 20, hasNext: false, hasPrev: false, ...over,
})

/** A $api.get for the two operator routes; `onFindings` answers each findings query. */
function apiGet(
  onFindings: (query: Query) => Promise<unknown> | unknown,
  onOverview: () => Promise<unknown> | unknown = () => overview,
): Get {
  return jest.fn(async (path: string, opts?: { query?: Query }) => {
    if (path === '/fleet/operator') return await onOverview()
    if (path === '/fleet/operator/findings') return await onFindings(opts?.query ?? {})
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

function mountPage(get: Get, keys: string[] = ['fleet.operator.read', 'fleet.secret.read']) {
  const polling = fakePolling()
  const app = mountSfc(operatorPage, {
    components: stubs,
    fleetComponents: REAL,
    alias: { '~/composables/useApi': apiModule, '~/composables/useVisiblePolling': polling.module },
    globals: {
      ref, computed, watch, onMounted: Vue.onMounted, onBeforeUnmount: Vue.onBeforeUnmount,
      useI18n: () => enI18n(),
      // US-007 added the Checks section's write, which toasts; its spec (admin-operator-checks) drives it.
      useAppToast: () => toastRecorder(),
      useApi: () => ({ $api: { get } }),
      useGlobalPermissions: () => globalPermissionsStub(keys),
      definePageMeta: () => undefined,
    },
  })
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) {
      await new Promise((resolve) => { setImmediate(resolve) })
      await Vue.nextTick()
    }
  }
  const byId = (id: string) => app.find(`[data-testid="${id}"]`)
  const findingsCalls = (): Query[] =>
    get.mock.calls
      .filter(([path]) => path === '/fleet/operator/findings')
      .map(([, opts]) => (opts?.query ?? {}))
  const paths = (): string[] => get.mock.calls.map(([path]) => path)
  return { app, polling, settle, byId, findingsCalls, paths }
}

describe('admin operator page (US-006)', () => {
  test('reads both routes when it opens and every 15 s while visible', async () => {
    const p = mountPage(apiGet(() => pageOf([])))
    await p.settle()
    expect(new Set(p.paths())).toEqual(new Set(['/fleet/operator', '/fleet/operator/findings']))
    expect([...p.polling.started].sort((a, b) => a - b)).toEqual([1_000, 15_000])
    expect(p.app.find('[data-stub="page-header"]')[0].props.title).toBe('Operator')
    p.app.unmount()
    expect(p.polling.stopped).toContain(15_000)
  })

  test('AC-1: shows an open runner_unhealthy finding with severity, condition and opening time, and a project finding with its slug', async () => {
    const p = mountPage(apiGet(() => pageOf([runnerFinding, projectFinding])))
    await p.settle()
    const rows = p.byId('fleet-operator-finding')
    expect(rows).toHaveLength(2)

    const runner = p.app.textOf(rows[0])
    expect(runner).toContain('Error')
    expect(runner).toContain('Offline')
    expect(runner).toContain('opened 12m ago')

    const project = p.app.textOf(rows[1])
    expect(project).toContain('Warning')
    expect(project).toContain('billing-export')
    expect(project).toContain('koda')
    p.app.unmount()
  })

  test('AC-2: the runner finding subject links to /admin/fleet/runners with the runner name', async () => {
    const p = mountPage(apiGet(() => pageOf([runnerFinding])))
    await p.settle()
    const link = p.byId('fleet-operator-finding-link')
    expect(link).toHaveLength(1)
    expect(link[0].props.to).toBe('/admin/fleet/runners')
    expect(p.app.textOf(link[0])).toBe('wk-mac')
    p.app.unmount()
  })

  test('AC-3: a closed finding shows the text of its close reason and when it closed', async () => {
    const p = mountPage(apiGet(() => pageOf([closedFinding])))
    await p.settle()
    const row = p.app.textOf(p.byId('fleet-operator-finding')[0])
    expect(row).toContain('Condition over')
    expect(row).toContain('closed 5m ago')
    p.app.unmount()
  })

  test('AC-5: choosing closed asks GET /fleet/operator/findings with state=closed and current=1', async () => {
    const p = mountPage(apiGet(() => pageOf([])))
    await p.settle()
    ;(p.byId('fleet-operator-findings-closed')[0].props.onClick as () => void)()
    await p.settle()
    expect(p.findingsCalls().at(-1)).toMatchObject({ state: 'closed', current: '1' })
    p.app.unmount()
  })

  test('AC-6: choosing a project asks for its projectId, and All projects asks without one', async () => {
    const p = mountPage(apiGet(() => pageOf([])))
    await p.settle()
    const select = (): Record<string, unknown> => p.byId('fleet-operator-project')[0].props
    expect(p.app.textOf(p.byId('fleet-operator-project')[0])).toContain('All projects')
    expect(p.byId('fleet-operator-project')[0].options.map((o) => o.props.value)).toEqual(['', 'p1', 'p2'])

    ;(select().onChange as (e: { target: { value: string } }) => void)({ target: { value: 'p1' } })
    await p.settle()
    expect(p.findingsCalls().at(-1)).toMatchObject({ state: 'open', projectId: 'p1' })

    ;(select().onChange as (e: { target: { value: string } }) => void)({ target: { value: '' } })
    await p.settle()
    expect(p.findingsCalls().at(-1)).not.toHaveProperty('projectId')
    p.app.unmount()
  })

  test('AC-7: an answer for the open list that arrives after closed was chosen does not replace the closed list', async () => {
    const pending: Array<(value: unknown) => void> = []
    const get = apiGet((query) => {
      if (query.state === 'open') {
        return new Promise((resolve: (value: unknown) => void) => { pending.push(resolve) })
      }
      return pageOf([closedFinding])
    })
    const p = mountPage(get)
    await p.settle()
    expect(pending).toHaveLength(1)

    ;(p.byId('fleet-operator-findings-closed')[0].props.onClick as () => void)()
    await p.settle()
    expect(p.app.textOf(p.byId('fleet-operator-finding')[0])).toContain('Condition over')

    pending[0](pageOf([runnerFinding]))
    await p.settle()
    const rows = p.byId('fleet-operator-finding')
    expect(rows).toHaveLength(1)
    expect(rows[0].props['data-id']).toBe('f-closed')
    expect(p.app.textOf(rows[0])).toContain('Condition over')
    p.app.unmount()
  })

  test('AC-8: an empty open list shows emptyOpen and an empty closed list shows emptyClosed', async () => {
    const p = mountPage(apiGet(() => pageOf([])))
    await p.settle()
    expect(p.app.textOf(p.byId('fleet-operator-findings-empty')[0])).toBe('No open findings.')

    ;(p.byId('fleet-operator-findings-closed')[0].props.onClick as () => void)()
    await p.settle()
    expect(p.app.textOf(p.byId('fleet-operator-findings-empty')[0])).toBe('No closed findings.')
    p.app.unmount()
  })

  test('AC-9: the older button asks for the next page, and is disabled when hasNext is false', async () => {
    const p = mountPage(apiGet((query) => (query.current === '2'
      ? pageOf([runnerFinding], { current: 2, hasPrev: true, hasNext: false })
      : pageOf([projectFinding], { current: 1, hasPrev: false, hasNext: true }))))
    await p.settle()
    expect(p.byId('fleet-operator-findings-older')[0].props.disabled).toBe(false)

    ;(p.byId('fleet-operator-findings-older')[0].props.onClick as () => void)()
    await p.settle()
    expect(p.findingsCalls().at(-1)).toMatchObject({ state: 'open', current: '2' })
    expect(p.byId('fleet-operator-findings-older')[0].props.disabled).toBe(true)
    expect(p.byId('fleet-operator-findings-newer')[0].props.disabled).toBe(false)
    p.app.unmount()
  })

  test('the last page offers Newer, not Older, and goes back to the previous page', async () => {
    const p = mountPage(apiGet((query) => (query.current === '2'
      ? pageOf([projectFinding], { current: 2, total: 21, hasPrev: true, hasNext: false })
      : pageOf([runnerFinding], { current: 1, total: 21, hasPrev: false, hasNext: true }))))
    await p.settle()
    ;(p.byId('fleet-operator-findings-older')[0].props.onClick as () => void)()
    await p.settle()
    expect(p.byId('fleet-operator-findings-older')[0].props.disabled).toBe(true)
    expect(p.byId('fleet-operator-findings-newer')[0].props.disabled).toBe(false)

    ;(p.byId('fleet-operator-findings-newer')[0].props.onClick as () => void)()
    await p.settle()
    expect(p.findingsCalls().at(-1)).toMatchObject({ state: 'open', current: '1' })
    expect(p.byId('fleet-operator-finding')).toHaveLength(1)
    p.app.unmount()
  })

  test('a page that emptied steps back to the last page that has rows instead of saying nothing is open', async () => {
    let emptied = false
    const p = mountPage(apiGet((query) => {
      if (query.current === '2') {
        return emptied
          ? pageOf([], { current: 2, total: 20, hasPrev: true })
          : pageOf([runnerFinding], { current: 2, total: 21, hasPrev: true })
      }
      return pageOf([projectFinding], { total: emptied ? 20 : 21, hasNext: !emptied })
    }))
    await p.settle()
    ;(p.byId('fleet-operator-findings-older')[0].props.onClick as () => void)()
    await p.settle()
    emptied = true
    await p.polling.poll()
    await p.settle()

    expect(p.findingsCalls().at(-1)).toMatchObject({ current: '1' })
    expect(p.byId('fleet-operator-findings-empty')).toHaveLength(0)
    expect(p.byId('fleet-operator-finding')).toHaveLength(1)
    p.app.unmount()
  })

  test('a second click on Older before the answer does not skip a page', async () => {
    const held: Array<() => void> = []
    const p = mountPage(apiGet((query) => query.current === '1'
      ? pageOf([projectFinding], { total: 60, hasNext: true })
      : new Promise((resolve) => { held.push(() => resolve(pageOf([runnerFinding], { current: 2, total: 60, hasPrev: true, hasNext: true }))) })))
    await p.settle()
    const older = (): void => (p.byId('fleet-operator-findings-older')[0].props.onClick as () => void)()
    older()
    older()
    await p.settle()
    expect(p.findingsCalls().map((query) => query.current)).toEqual(['1', '2'])
    held[0]()
    await p.settle()
    p.app.unmount()
  })

  test('a filter change that fails does not leave the other list under the new filter', async () => {
    const p = mountPage(apiGet((query) => {
      if (query.state === 'closed') throw new ApiError(50000, 'bad gateway')
      return pageOf([runnerFinding])
    }))
    await p.settle()
    expect(p.byId('fleet-operator-finding')).toHaveLength(1)
    ;(p.byId('fleet-operator-findings-closed')[0].props.onClick as () => void)()
    await p.settle()

    expect(p.byId('fleet-operator-finding')).toHaveLength(0)
    expect(p.byId('fleet-operator-load-failed')).toHaveLength(1)
    expect(p.byId('fleet-operator-stale')).toHaveLength(0)
    p.app.unmount()
  })

  test('AC-10: a 403 from the findings read shows the admin-only note and stops the polling', async () => {
    const p = mountPage(apiGet(() => { throw new ApiError(40003, 'forbidden') }))
    await p.settle()
    expect(p.app.textOf(p.byId('fleet-operator-forbidden')[0])).toBe('Only global administrators can manage the fleet.')
    expect(p.byId('fleet-operator-findings')).toHaveLength(0)
    expect(p.polling.stopped).toContain(15_000)
    p.app.unmount()
  })

  test('AC-11: a failed refresh keeps the shown findings and says they are out of date', async () => {
    let fail = false
    const p = mountPage(apiGet(() => {
      if (fail) throw new ApiError(50000, 'bad gateway')
      return pageOf([runnerFinding])
    }))
    await p.settle()
    expect(p.byId('fleet-operator-finding')).toHaveLength(1)
    expect(p.byId('fleet-operator-stale')).toHaveLength(0)

    fail = true
    await p.polling.poll()
    await p.settle()
    expect(p.byId('fleet-operator-finding')).toHaveLength(1)
    expect(p.app.textOf(p.byId('fleet-operator-stale')[0])).toBe('Could not refresh. Showing the last data.')
    p.app.unmount()
  })

  test('AC-15: an open job_silent finding reads its silentSec plus the server time since lastSeenAt, though the browser clock is an hour ahead', async () => {
    const silent: OperatorFinding = {
      id: 'f-silent', checkId: 'job_silent', severity: 'error',
      openedAt: '2026-10-05T11:50:00.000Z', lastSeenAt: '2026-10-05T11:50:00.000Z',
      closedAt: null, closeReason: null,
      item: {
        key: 'job_silent:j1', kind: 'job_silent', severity: 'error', subjectType: 'job', subjectId: 'j1',
        subjectName: 'subtract', projectSlug: 'koda', since: null, stage: 'running', silentSec: 600, runnerName: 'wk-mac',
      },
    }
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => Date.parse(GENERATED_AT) + 3_600_000)
    try {
      const p = mountPage(apiGet(() => pageOf([silent])))
      await p.settle()
      expect(p.app.textOf(p.byId('fleet-operator-finding-summary')[0])).toBe('No heartbeat for 20m on wk-mac')
      p.app.unmount()
    } finally {
      spy.mockRestore()
    }
  })

  test('B2: findings that arrive before the initial overview render no row until the overview brings generatedAt', async () => {
    const pending: Array<(value: unknown) => void> = []
    const get = apiGet(() => pageOf([runnerFinding]), () => new Promise((resolve: (value: unknown) => void) => { pending.push(resolve) }))
    const p = mountPage(get)
    await p.settle()
    expect(p.findingsCalls()).toHaveLength(1)
    // The findings answer is in, but there is still no `generatedAt`: nothing is measured on the browser's clock.
    expect(p.byId('fleet-operator-finding')).toHaveLength(0)
    expect(p.byId('fleet-operator-findings-list')).toHaveLength(0)

    pending[0](overview)
    await p.settle()
    const rows = p.byId('fleet-operator-finding')
    expect(rows).toHaveLength(1)
    expect(p.app.textOf(rows[0])).toContain('opened 12m ago')
    p.app.unmount()
  })

  test('B2: when the initial overview fails, findings never render on the browser clock', async () => {
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => Date.parse(GENERATED_AT) + 3_600_000)
    try {
      const p = mountPage(apiGet(() => pageOf([runnerFinding]), () => { throw new ApiError(50000, 'bad gateway') }))
      await p.settle()
      expect(p.findingsCalls()).toHaveLength(1)
      // Without a `generatedAt` there is no server time reference, so no row can carry an age.
      expect(p.byId('fleet-operator-finding')).toHaveLength(0)
      // Nothing was ever read, so the page says the load failed instead of claiming to show old data.
      expect(p.byId('fleet-operator-stale')).toHaveLength(0)
      expect(p.byId('fleet-operator-load-failed')).toHaveLength(1)
      p.app.unmount()
    } finally {
      spy.mockRestore()
    }
  })
})
