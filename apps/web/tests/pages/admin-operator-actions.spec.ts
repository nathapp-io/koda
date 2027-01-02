import { beforeAll, describe, expect, jest, test } from '@jest/globals'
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
import type { OperatorAction, OperatorActionSwitch, OperatorOverview } from '~/lib/fleet-operator-types'

/**
 * US-013 — the Actions section of the Operator page: the switches of the operator's actions (neither
 * direction asks first), the permission gate, the pending approval and the failure of a write, and
 * the action log with its project filter, paging, links and sentences.
 */
const operatorPage = webFile('pages', 'admin', 'operator.vue')
const REAL: FleetComponentName[] = [
  'FleetOperatorFindingList', 'FleetOperatorCheckList', 'FleetOperatorActionList',
  'FleetOperatorHeartbeatList', 'FleetNativeSelect',
]
/** The real FleetNativeSelect is mounted, so drop its uiStubs placeholder. */
const { FleetNativeSelect: _selectStub, ...stubs } = uiStubs

const GENERATED_AT = '2026-10-05T12:00:00.000Z'
const ALL_KEYS = [
  'fleet.operator.read', 'fleet.secret.read',
  'fleet.operator.check.update', 'fleet.operator.action.update',
]

type Query = Record<string, string>
type Page = FleetPage<OperatorAction>
type Get = jest.Mock<(path: string, opts?: { query?: Query }) => Promise<unknown>>
type Patch = jest.Mock<(path: string, body: Record<string, unknown>) => Promise<unknown>>

const pageOf = (records: OperatorAction[], over: Partial<Page> = {}): Page => ({
  records, total: records.length, current: 1, size: 20, hasNext: false, hasPrev: false, ...over,
})

const ACTIONS: OperatorActionSwitch[] = [
  { id: 'stop_job', enabled: true },
  { id: 'restart_runner', enabled: true },
]

/** The overview US-013 reads; `null` stands for an API that sends no `actions` field at all. */
function overview(actions: OperatorActionSwitch[] | null = ACTIONS): OperatorOverview {
  return {
    generatedAt: GENERATED_AT,
    checks: [],
    ...(actions === null ? {} : { actions: [...actions] }),
    projects: [{ id: 'p1', slug: 'koda' }, { id: 'p2', slug: 'ops' }],
  }
}

const stoppedJob: OperatorAction = {
  id: 'a1', kind: 'stop_job', outcome: 'stopped',
  subjectId: 'j1', subjectName: 'add-search', projectSlug: 'acme',
  startedAt: '2026-10-05T11:58:00.000Z', finishedAt: '2026-10-05T11:58:30.000Z',
  silentSec: 1920, ignoredCancels: null, url: null, ciJobs: null, processes: null, programs: null,
}

const failedRestart: OperatorAction = {
  id: 'a2', kind: 'restart_runner', outcome: 'not_restarted',
  subjectId: 'r3', subjectName: 'runner-3', projectSlug: null,
  startedAt: '2026-10-04T12:00:00.000Z', finishedAt: '2026-10-04T12:00:20.000Z',
  silentSec: null, ignoredCancels: 2, url: null, ciJobs: null, processes: null, programs: null,
}

/** A CI rerun that passed: the run's page on GitHub and the two jobs that hit their time limit. */
const passedRerun: OperatorAction = {
  id: 'a6', kind: 'rerun_ci', outcome: 'passed',
  subjectId: 'c1', subjectName: 'CI on #11', projectSlug: 'acme',
  startedAt: '2026-10-05T09:00:00.000Z', finishedAt: '2026-10-05T09:20:00.000Z',
  silentSec: null, ignoredCancels: null,
  url: 'https://github.com/acme/web/actions/runs/42', ciJobs: ['test', 'build'], processes: null, programs: null,
}

/** The approval request a gated write answers with instead of its result (HTTP 202). */
const pendingSummary = {
  id: 'req-1', permissionKey: 'fleet.operator.action.update', projectId: null,
  actorType: 'USER', actorId: 'u1', onBehalfOfType: null, onBehalfOfId: null,
  origin: 'rest', redeem: false, requiredMode: 'human', status: 'pending',
  satisfiedBy: null, approverType: null, approverId: null,
  expiresAt: null, decidedAt: null, settledAt: null, createdAt: GENERATED_AT,
}

interface ApiOptions {
  onOverview?: () => Promise<unknown> | unknown
  onFindings?: () => Promise<unknown> | unknown
  onActions?: (query: Query) => Promise<unknown> | unknown
}

/** A GET for the three operator routes. */
function apiGet(o: ApiOptions = {}): Get {
  return jest.fn(async (path: string, opts?: { query?: Query }) => {
    if (path === '/fleet/operator') return await (o.onOverview ?? (() => overview()))()
    if (path === '/fleet/operator/findings') return await (o.onFindings ?? (() => pageOf([])))()
    if (path === '/fleet/operator/actions') return await (o.onActions ?? (() => pageOf([])))(opts?.query ?? {})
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
}

function mountPage(o: PageOptions) {
  const polling = fakePolling()
  const toasts = toastRecorder()
  const confirms: ConfirmOptions[] = []
  const patch = o.patch ?? (jest.fn(async () => ({ id: 'stop_job', enabled: false })) as unknown as Patch)
  const app = mountSfc(operatorPage, {
    components: stubs,
    fleetComponents: REAL,
    alias: { '~/composables/useApi': apiModule, '~/composables/useVisiblePolling': polling.module },
    globals: {
      ref, computed, watch, onMounted: Vue.onMounted, onBeforeUnmount: Vue.onBeforeUnmount,
      useI18n: () => enI18n(),
      useApi: () => ({ $api: { get: o.get, patch } }),
      useAppToast: () => toasts,
      useConfirm: () => ({
        confirm: async (options: ConfirmOptions): Promise<boolean> => {
          confirms.push(options)
          return true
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
  /** The queries the log was read with, in order. */
  const actionCalls = (): Query[] =>
    o.get.mock.calls
      .filter(([path]) => path === '/fleet/operator/actions')
      .map(([, opts]) => (opts?.query ?? {}))
  /** One action's switch, by the action it belongs to. */
  const switchOf = (id: string) =>
    byId('fleet-operator-action-switch').find((node) => node.props['data-action'] === id)
  /** Flip one action's switch the way the real Switch does: it emits the value it asks for. */
  const flip = (id: string, value: boolean): void => {
    const node = switchOf(id)
    if (!node) throw new Error(`no switch for ${id}`)
    ;(node.props['onUpdate:checked'] as (next: boolean) => void)(value)
  }
  const toastMessages = (): string[] => toasts.calls.map((call) => call.message)
  return { app, polling, settle, byId, paths, actionCalls, switchOf, flip, toasts, toastMessages, confirms, patch }
}

/**
 * The first mount of the real page compiles it and every module it imports, which is slow on a loaded
 * machine (the repo gate runs every package's suite at once). The warm-up pays that cost in a hook with
 * its own budget, so no test's own budget carries it.
 */
beforeAll(async () => {
  const warm = mountPage({ get: apiGet() })
  await warm.settle()
  warm.app.unmount()
}, 60_000)

describe('admin operator page actions (US-013)', () => {
  test('AC-1: the Actions section sits between Findings and Checks, with one switch for each action of the overview', async () => {
    const p = mountPage({ get: apiGet() })
    await p.settle()

    const sections = p.app.find('section').map((node) => node.props['data-testid'])
    const actions = sections.indexOf('fleet-operator-actions')
    expect(actions).toBeGreaterThan(sections.indexOf('fleet-operator-findings'))
    expect(actions).toBeLessThan(sections.indexOf('fleet-operator-checks'))

    const switches = p.byId('fleet-operator-action-switch')
    expect(switches.map((node) => node.props['data-action'])).toEqual(['stop_job', 'restart_runner'])
    expect(switches.map((node) => node.props.checked)).toEqual([true, true])

    const rows = p.byId('fleet-operator-action').map((node) => p.app.textOf(node))
    expect(rows[0]).toContain('Stop a silent job')
    expect(rows[0]).toContain('A nax run without a sign of life for a long time is cancelled.')
    expect(rows[1]).toContain('Restart a runner')
    expect(rows[1]).toContain('A runner that is connected but ignores a cancel is restarted')
    // The first page of the log is read after the first overview that carries `actions`.
    expect(p.actionCalls()).toEqual([{ current: '1' }])
    p.app.unmount()
  })

  test('AC-2: an overview without `actions` shows no Actions section and never requests /fleet/operator/actions', async () => {
    const p = mountPage({ get: apiGet({ onOverview: () => overview(null) }) })
    await p.settle()
    expect(p.byId('fleet-operator-actions')).toHaveLength(0)
    expect(p.paths()).not.toContain('/fleet/operator/actions')

    await p.polling.poll()
    await p.settle()
    expect(p.byId('fleet-operator-actions')).toHaveLength(0)
    expect(p.paths()).not.toContain('/fleet/operator/actions')
    p.app.unmount()
  })

  test('AC-3: the stop_job switch sends PATCH /fleet/operator/actions/stop_job with enabled false without asking, and shows off from the answer', async () => {
    /** The overview read the page makes after the write is held: the switch must show the answer itself. */
    const held: Array<(value: unknown) => void> = []
    let holdNextOverview = false
    const get = jest.fn(async (path: string) => {
      if (path === '/fleet/operator') {
        if (holdNextOverview) {
          holdNextOverview = false
          return await new Promise<unknown>((resolve) => { held.push(resolve as (value: unknown) => void) })
        }
        return overview()
      }
      if (path === '/fleet/operator/findings') return pageOf([])
      if (path === '/fleet/operator/actions') return pageOf([])
      throw new Error(`unexpected ${path}`)
    }) as unknown as Get
    const p = mountPage({ get, patch: jest.fn(async () => ({ id: 'stop_job', enabled: false })) as unknown as Patch })
    await p.settle()
    expect(p.switchOf('stop_job')?.props.checked).toBe(true)

    holdNextOverview = true
    p.flip('stop_job', false)
    await p.settle()

    expect(p.confirms).toHaveLength(0)
    expect(p.patch.mock.calls).toEqual([['/fleet/operator/actions/stop_job', { enabled: false }]])
    expect(p.switchOf('stop_job')?.props.checked).toBe(false)

    // Let the read the page made after the write finish so nothing is left pending.
    const land = held.shift()
    land?.(overview([{ id: 'stop_job', enabled: false }, ACTIONS[1]]))
    await p.settle()
    p.app.unmount()
  })

  test('AC-4: without fleet.operator.action.update the action switches are disabled, and with it they are not', async () => {
    const denied = mountPage({ get: apiGet(), keys: ['fleet.operator.read'] })
    await denied.settle()
    expect(denied.switchOf('stop_job')?.props.disabled).toBe(true)
    expect(denied.switchOf('restart_runner')?.props.disabled).toBe(true)
    denied.app.unmount()

    const allowed = mountPage({ get: apiGet(), keys: ['fleet.operator.read', 'fleet.operator.action.update'] })
    await allowed.settle()
    expect(allowed.switchOf('stop_job')?.props.disabled).toBe(false)
    allowed.app.unmount()
  })

  test('AC-5: a PATCH that answers a pending approval keeps the switch and toasts that an approval is pending', async () => {
    const p = mountPage({
      get: apiGet(),
      patch: jest.fn(async () => pendingSummary) as unknown as Patch,
    })
    await p.settle()

    p.flip('restart_runner', false)
    await p.settle()

    expect(p.patch.mock.calls).toEqual([['/fleet/operator/actions/restart_runner', { enabled: false }]])
    expect(p.switchOf('restart_runner')?.props.checked).toBe(true)
    expect(p.toastMessages()).toContain(enI18n().t('fleet.operator.actions.pending'))
    expect(p.toastMessages().join(' ')).toContain('approval')
    p.app.unmount()
  })

  test('AC-6: a failed PATCH keeps the switch and toasts the message of the error', async () => {
    const p = mountPage({
      get: apiGet(),
      patch: jest.fn(async () => { throw new ApiError(50000, 'The action could not be switched') }) as unknown as Patch,
    })
    await p.settle()

    p.flip('stop_job', false)
    await p.settle()

    expect(p.switchOf('stop_job')?.props.checked).toBe(true)
    expect(p.toastMessages()).toContain('The action could not be switched')
    p.app.unmount()
  })

  test('AC-7: a stopped job row links to the job page, names its project and shows the stopped sentence with the silent time', async () => {
    const p = mountPage({ get: apiGet({ onActions: () => pageOf([stoppedJob]) }) })
    await p.settle()

    const row = p.byId('fleet-operator-action-log-row')[0]
    expect(row.props['data-kind']).toBe('stop_job')
    expect(row.props['data-outcome']).toBe('stopped')

    const link = p.byId('fleet-operator-action-log-link')[0]
    expect(link.props.to).toBe('/acme/fleet/jobs/j1')
    expect(p.app.textOf(link)).toBe('add-search')
    expect(p.app.textOf(p.byId('fleet-operator-action-log-project')[0])).toBe('acme')
    expect(p.app.textOf(p.byId('fleet-operator-action-log-age')[0])).toBe('2m ago')
    expect(p.app.textOf(p.byId('fleet-operator-action-log-sentence')[0])).toBe('Job stopped. No sign of life for 32m.')
    expect(p.byId('fleet-operator-action-log-error')).toHaveLength(0)
    p.app.unmount()
  })

  test('AC-8: a not_restarted row is marked as an error, links to /admin/fleet/runners and shows its own sentence', async () => {
    const p = mountPage({ get: apiGet({ onActions: () => pageOf([failedRestart]) }) })
    await p.settle()

    const error = p.byId('fleet-operator-action-log-error')
    expect(error).toHaveLength(1)
    expect(p.app.textOf(error[0])).toBe('Error')

    const link = p.byId('fleet-operator-action-log-link')[0]
    expect(link.props.to).toBe('/admin/fleet/runners')
    expect(p.app.textOf(link)).toBe('runner-3')
    expect(p.byId('fleet-operator-action-log-project')).toHaveLength(0)
    // Review B6: the sentence carries the evidence of the failure — the cancels the runner ignored.
    expect(p.app.textOf(p.byId('fleet-operator-action-log-sentence')[0]))
      .toBe('The runner did not restart. Ignored cancels: 2.')
    p.app.unmount()
  })

  test('review B6: an ended and a not_stopped row show the silent time too', async () => {
    const ended: OperatorAction = { ...stoppedJob, id: 'a4', outcome: 'ended' }
    const notStopped: OperatorAction = { ...stoppedJob, id: 'a5', outcome: 'not_stopped' }
    const p = mountPage({ get: apiGet({ onActions: () => pageOf([ended, notStopped]) }) })
    await p.settle()

    const sentences = p.byId('fleet-operator-action-log-sentence').map((node) => p.app.textOf(node))
    expect(sentences).toEqual([
      'The job ended by itself before it was stopped. No sign of life for 32m.',
      'The job did not stop. No sign of life for 32m.',
    ])
    // Only the failure is marked as an error.
    expect(p.byId('fleet-operator-action-log-error')).toHaveLength(1)
    p.app.unmount()
  })

  test('a restarted runner row shows the number of ignored cancels', async () => {
    const restarted: OperatorAction = { ...failedRestart, id: 'a3', outcome: 'restarted' }
    const p = mountPage({ get: apiGet({ onActions: () => pageOf([restarted]) }) })
    await p.settle()

    expect(p.app.textOf(p.byId('fleet-operator-action-log-sentence')[0])).toBe('Runner restarted. Ignored cancels: 2.')
    expect(p.byId('fleet-operator-action-log-error')).toHaveLength(0)
    p.app.unmount()
  })

  test('AC-9: a row with an outcome the web does not know shows its code in readable words', async () => {
    const unknown: OperatorAction = { ...stoppedJob, id: 'a9', outcome: 'gone_fishing' }
    const p = mountPage({ get: apiGet({ onActions: () => pageOf([unknown]) }) })
    await p.settle()

    expect(p.app.textOf(p.byId('fleet-operator-action-log-sentence')[0])).toBe('Outcome: Gone fishing.')
    p.app.unmount()
  })

  test('AC-10: choosing a project reads the log again with that projectId and the first page', async () => {
    const p = mountPage({
      get: apiGet({
        onActions: (query) => (query.current === '2'
          ? pageOf([failedRestart], { current: 2, total: 21, hasPrev: true, hasNext: false })
          : pageOf([stoppedJob], { current: 1, total: 21, hasPrev: false, hasNext: true })),
      }),
    })
    await p.settle()
    expect(p.actionCalls().at(-1)).toEqual({ current: '1' })

    // Older is the log's own pager: it asks for page 2.
    ;(p.byId('fleet-operator-actions-older')[0].props.onClick as () => void)()
    await p.settle()
    expect(p.actionCalls().at(-1)).toEqual({ current: '2' })

    const select = p.byId('fleet-operator-project')[0]
    ;(select.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'p1' } })
    await p.settle()
    expect(p.actionCalls().at(-1)).toEqual({ current: '1', projectId: 'p1' })
    p.app.unmount()
  })

  test('US-013 AC-9: the CI rerun switch sits after the other two and says what it does', async () => {
    const withRerun: OperatorActionSwitch[] = [...ACTIONS, { id: 'rerun_ci', enabled: true }]
    const p = mountPage({ get: apiGet({ onOverview: () => overview(withRerun) }) })
    await p.settle()

    expect(p.byId('fleet-operator-action-switch').map((node) => node.props['data-action']))
      .toEqual(['stop_job', 'restart_runner', 'rerun_ci'])
    const rows = p.byId('fleet-operator-action').map((node) => p.app.textOf(node))
    expect(rows[2]).toContain('Rerun timed-out CI')
    expect(rows[2]).toContain('When a CI job of a pull request hit its time limit, the failed jobs run once more.')
    p.app.unmount()
  })

  test('US-013 AC-10: a passed rerun links to its run and names the jobs that hit the time limit', async () => {
    const p = mountPage({ get: apiGet({ onActions: () => pageOf([passedRerun]) }) })
    await p.settle()

    const row = p.byId('fleet-operator-action-log-row')[0]
    expect(row.props['data-kind']).toBe('rerun_ci')
    expect(row.props['data-outcome']).toBe('passed')

    const link = p.byId('fleet-operator-action-log-link')[0]
    expect(link.props.to).toBe('https://github.com/acme/web/actions/runs/42')
    expect(p.app.textOf(link)).toBe('CI on #11')
    expect(p.app.textOf(p.byId('fleet-operator-action-log-sentence')[0]))
      .toBe('CI passed after a rerun. Hit the time limit: test, build.')
    expect(p.byId('fleet-operator-action-log-error')).toHaveLength(0)
    p.app.unmount()
  })

  test('US-013 AC-11: a failed_again and a not_rerun rerun are marked as errors', async () => {
    const again: OperatorAction = { ...passedRerun, id: 'a7', outcome: 'failed_again' }
    const refused: OperatorAction = { ...passedRerun, id: 'a8', outcome: 'not_rerun' }
    const p = mountPage({ get: apiGet({ onActions: () => pageOf([again, refused]) }) })
    await p.settle()

    expect(p.byId('fleet-operator-action-log-error')).toHaveLength(2)
    expect(p.byId('fleet-operator-action-log-sentence').map((node) => p.app.textOf(node))).toEqual([
      'CI failed again after a rerun. Hit the time limit: test, build.',
      'GitHub did not rerun CI. Hit the time limit: test, build.',
    ])
    p.app.unmount()
  })

  test('US-013: a rerun whose url is not https keeps its subject as plain text, and one still running says so', async () => {
    const unsafe: OperatorAction = { ...passedRerun, id: 'a10', outcome: 'pending', url: 'javascript:alert(1)' }
    const p = mountPage({ get: apiGet({ onActions: () => pageOf([unsafe]) }) })
    await p.settle()

    expect(p.byId('fleet-operator-action-log-link')).toHaveLength(0)
    expect(p.app.textOf(p.byId('fleet-operator-action-log-subject')[0])).toBe('CI on #11')
    expect(p.app.textOf(p.byId('fleet-operator-action-log-sentence')[0]))
      .toBe('Rerunning CI. Hit the time limit: test, build.')
    p.app.unmount()
  })

  test('AC-11: an empty log says that there are no actions yet', async () => {
    const p = mountPage({ get: apiGet({ onActions: () => pageOf([]) }) })
    await p.settle()

    expect(p.byId('fleet-operator-actions-log')).toHaveLength(0)
    expect(p.app.textOf(p.byId('fleet-operator-actions-empty')[0])).toBe('No actions yet.')
    p.app.unmount()
  })
})
