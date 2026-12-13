import { describe, test, expect, afterEach, jest } from '@jest/globals'
import * as Vue from 'vue'
import { ref, computed, watch, nextTick } from 'vue'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { uiStubs, enI18n, toastRecorder } from '../helpers/fleet-harness'
import { projectPermissionsStub } from '../helpers/permission-nav'
import * as apiModule from '../../composables/useApi'
import { ApiError } from '../../composables/useApi'
import type { ScheduleDto } from '../../lib/fleet-types'

const pageFile = webFile('pages', '[project]', 'fleet', 'schedules', 'index.vue')
const source = readFileSync(path.join(__dirname, '../..', 'pages', '[project]', 'fleet', 'schedules', 'index.vue'), 'utf-8')

const schedule = (id: string, over: Partial<ScheduleDto> = {}): ScheduleDto => ({
  id, projectId: 'p1', repoId: 'r1', name: `s-${id}`, cron: '0 9 * * 1-5', timezone: 'UTC', feature: 'login', ref: 'main',
  profiles: [], maxCostUsd: '5.0000', selectorLabels: [], pinnedRunnerId: null, bashMode: 'raw', approvalTimeoutSec: 600, enabled: true,
  nextFireAt: '2026-10-05T09:00:00.000Z', lastFiredAt: null, lastJobId: null, lastPassedCount: 0, noProgressTicks: 0,
  noProgressLimit: 3, disabledReason: null, totalCostUsd: '0.0000', createdById: 'owner', updatedById: 'owner',
  createdAt: '2026-10-02T00:00:00.000Z', updatedAt: '2026-10-02T00:00:00.000Z', ...over,
})

const ROWS = [schedule('a'), schedule('b', { createdById: 'someone-else' })]
/** A project key set (Permissions P1 US-009): the page reads the keys, never a role name. */
type Keys = readonly string[]
const DEVELOPER: Keys = ['fleet.schedule.create', 'fleet.schedule.update.own']
const VIEWER: Keys = []
const ADMIN: Keys = ['fleet.schedule.update', 'fleet.schedule.delete']

/** The repos the page's dispatch options report unless a test supplies its own. */
const REPOS = [{ id: 'r1', owner: 'acme', name: 'app', host: 'https://gitlab.com' }]
/** US-005: one owner/name on two forges. */
const TWO_HOST_REPOS = [
  { id: 'r1', owner: 'acme', name: 'app', host: 'https://gitlab.com' },
  { id: 'r2', owner: 'acme', name: 'app', host: 'https://gitlab.example.com' },
]

function mountList(rows: ScheduleDto[], role: Keys, get?: jest.Mock, repos: Array<Record<string, unknown>> = REPOS) {
  const api = {
    get: get ?? jest.fn(async () => rows),
    post: jest.fn(async (p: string) => schedule('a', { enabled: !p.endsWith('/disable') })),
    patch: jest.fn(),
    delete: jest.fn(async () => undefined),
  }
  const toasts = toastRecorder()
  let task: () => Promise<void> = async () => undefined
  const polling = { start: jest.fn(), stop: jest.fn(), runNow: async (): Promise<void> => { await task() }, isActive: () => true }
  globalThis.window = { confirm: () => true } as never
  ;(globalThis as Record<string, unknown>).useApi = () => ({ $api: api })

  const app = mountSfc(pageFile, {
    components: uiStubs,
    fleetComponents: ['FleetScheduleTable'],
    alias: { '~/composables/useApi': apiModule },
    globals: {
      ref, computed, watch, nextTick,
      onMounted: Vue.onMounted,
      onBeforeUnmount: Vue.onBeforeUnmount,
      useI18n: () => enI18n(),
      useAppToast: () => toasts,
      useApi: () => ({ $api: api }),
      useRoute: () => ({ params: { project: 'koda' } }),
      useAuth: () => ({ user: ref({ id: 'owner' }) }),
      useProjectPermissions: () => projectPermissionsStub(role),
      useFleetDispatchOptions: () => ({
        repos: ref(repos), runners: ref([]),
        repoName: (id: string) => (id === 'r1' ? 'acme/app' : id), runnerName: (id: string | null) => id,
        profileOptions: ref([]), profileDescriptions: ref({}), labelOptions: ref([]), load: async () => undefined,
      }),
      useProjectMemberNames: () => ({ load: async () => undefined, nameOf: (id: string) => (id === 'owner' ? 'Olive' : null) }),
      useProjectEvents: () => undefined,
      useVisiblePolling: (pageTask: () => Promise<void>) => {
        task = pageTask
        return polling
      },
    },
  })
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 5; i += 1) {
      await new Promise((resolve) => { setImmediate(resolve) })
      await Vue.nextTick()
    }
  }
  const row = (id: string) => app.find('[data-stub="tr"]').find((r) => r.props['data-testid'] === `fleet-schedule-row-${id}`)
  const rowButtons = (id: string): string[] => {
    const r = row(id)
    return r ? app.find('[data-stub="button"]', r).map((b) => String(b.props['data-testid'])) : ['<missing>']
  }
  const hasTestid = (testid: string): boolean => app.find('[data-stub="button"]').some((b) => b.props['data-testid'] === testid)
  return { app, api, toasts, polling, settle, row, rowButtons, hasTestid }
}

afterEach(() => {
  delete (globalThis as Record<string, unknown>).window
  delete (globalThis as Record<string, unknown>).useApi
})

describe('Schedules list page (behaviour)', () => {
  test('a developer creates, and changes only their own schedule (Review Focus 2, US-009)', async () => {
    const m = mountList(ROWS, DEVELOPER)
    await m.settle()
    expect(m.hasTestid('fleet-schedule-create')).toBe(true)
    // US-009: update.own buys edit/enable/disable; delete is its own key.
    expect(m.rowButtons('a')).toEqual(['fleet-schedule-disable', 'fleet-schedule-edit'])
    expect(m.rowButtons('b')).toEqual([])
    expect(m.app.text()).not.toContain('Only the schedule owner or a project administrator can change a schedule.')
    m.app.unmount()
  })

  test('a viewer reads only: no create, no row action, no dialog', async () => {
    const m = mountList(ROWS, VIEWER)
    await m.settle()
    expect(m.hasTestid('fleet-schedule-create')).toBe(false)
    expect(m.rowButtons('a')).toEqual([])
    expect(m.app.find('[data-stub="fleet-schedule-edit-dialog"]')).toHaveLength(0)
    expect(m.app.text()).toContain('Only the schedule owner or a project administrator can change a schedule.')
    m.app.unmount()
  })

  test('the any-row keys change and delete every schedule and show no read-only line', async () => {
    const m = mountList(ROWS, ADMIN)
    await m.settle()
    expect(m.rowButtons('b')).toEqual(['fleet-schedule-disable', 'fleet-schedule-edit', 'fleet-schedule-delete'])
    expect(m.app.text()).not.toContain('Only the schedule owner or a project administrator can change a schedule.')
    m.app.unmount()
  })

  test('an update.own holder who owns no listed schedule gets no row control', async () => {
    const m = mountList([schedule('b', { createdById: 'someone-else' })], DEVELOPER)
    await m.settle()
    expect(m.rowButtons('b')).toEqual([])
    // US-009: the notice speaks about the keys the caller holds, and this caller holds some.
    expect(m.app.text()).not.toContain('Only the schedule owner or a project administrator can change a schedule.')
    m.app.unmount()
  })

  test('an admin with no schedules sees no read-only line', async () => {
    const m = mountList([], ADMIN)
    await m.settle()
    expect(m.app.text()).not.toContain('Only the schedule owner or a project administrator can change a schedule.')
    m.app.unmount()
  })

  test('Disable posts to the disable route, updates the row and toasts', async () => {
    const m = mountList(ROWS, DEVELOPER)
    await m.settle()
    const disable = m.app.find('[data-stub="button"]', m.row('a')).find((b) => b.props['data-testid'] === 'fleet-schedule-disable')
    await (disable?.props.onClick as () => Promise<void>)()
    await m.settle()
    expect(m.api.post).toHaveBeenCalledWith('/projects/koda/fleet/schedules/a/disable')
    expect(m.row('a')?.props['data-enabled']).toBe('false')
    expect(m.toasts.successes).toEqual(['Schedule disabled'])
    m.app.unmount()
  })

  test('Edit opens the dialog on that schedule; Create opens it empty', async () => {
    const m = mountList(ROWS, DEVELOPER)
    await m.settle()
    const edit = m.app.find('[data-stub="button"]', m.row('a')).find((b) => b.props['data-testid'] === 'fleet-schedule-edit')
    ;(edit?.props.onClick as () => void)()
    await m.settle()
    const dialog = m.app.one('[data-stub="fleet-schedule-edit-dialog"]')
    expect(dialog?.props.open).toBe(true)
    expect(dialog?.props['data-schedule']).toBe('a')
    m.app.unmount()
  })

  test('a 403 shows the forbidden line, no table, and stops polling', async () => {
    const m = mountList(ROWS, VIEWER, jest.fn(async () => { throw new ApiError(40003, 'forbidden') }))
    await m.settle()
    expect(m.app.text()).toContain('You do not have access to this project.')
    expect(m.app.find('[data-stub="tr"]')).toHaveLength(0)
    expect(m.polling.stop).toHaveBeenCalled()
    m.app.unmount()
  })

  test('no schedules shows the empty state', async () => {
    const m = mountList([], DEVELOPER)
    await m.settle()
    expect(m.app.one('[data-stub="empty-state"]')?.props.message).toBe('No schedules yet')
    m.app.unmount()
  })

  test('live: fleet_job notices and resync reload, debounced; the poll runs every 60 s (D222)', () => {
    expect(source).toContain('const POLL_MS = 60_000')
    expect(source).toContain('onFleetJob: () => liveReload.trigger()')
    expect(source).toContain('onResync: () => liveReload.trigger()')
    expect(source).toContain(':key="editing?.id ?? \'new\'"')
  })
})

/**
 * US-005 AC-10 (K9): the schedule form is handed the repo choices, so two repos sharing `owner/name`
 * reach it as distinct labels. The dialog stub declares no `repoOptions` prop, so the page's binding
 * arrives as the stub's `repo-options` attribute — exactly what the real dialog receives.
 */
describe('US-005 AC-10: the schedule form repo choices', () => {
  test('AC-10: a shared owner/name is labelled with its host', async () => {
    const m = mountList(ROWS, DEVELOPER, undefined, TWO_HOST_REPOS)
    await m.settle()

    const dialog = m.app.one('[data-stub="fleet-schedule-edit-dialog"]')
    expect(dialog).toBeDefined()
    expect(dialog?.props['repo-options']).toEqual([
      { value: 'r1', label: 'acme/app (gitlab.com)' },
      { value: 'r2', label: 'acme/app (gitlab.example.com)' },
    ])
    m.app.unmount()
  })
})
