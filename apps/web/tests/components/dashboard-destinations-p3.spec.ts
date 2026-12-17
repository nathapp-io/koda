import { describe, expect, test, jest } from '@jest/globals'
import * as Vue from 'vue'
import { computed, h, ref } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import type { HomeSnapshot } from '../../lib/home-types'
import type { FleetDashboard } from '../../lib/fleet-dashboard-types'
import { dashboardTiles } from '../../lib/fleet-dashboard'
import en from '../../i18n/locales/en.json'
import zh from '../../i18n/locales/zh.json'

const snapshot: HomeSnapshot = {
  generatedAt: '2026-10-06T12:00:00Z', needsYou: { tickets: [], ticketsTotal: 0, approvals: [], approvalsTotal: 0, jobs: [], jobsTotal: 0 },
  projects: [], activity: [],
}
const emptyDashboard: FleetDashboard = {
  generatedAt: '2026-10-05T12:00:00.000Z', counts: { runnersOnline: 0, runnersTotal: 0, queued: 1, running: 2, attention: 0 },
  runners: [], activeJobs: [], activeTruncated: false, recentJobs: [], recentTruncated: false, attention: [],
}
const emptyStateStub = {
  name: 'TestEmptyState', props: ['message', 'icon'],
  setup(props: { message: string }, { slots }: { slots: { action?: () => unknown } }) {
    return () => h('div', { 'data-stub': 'empty-state', message: props.message }, [h('p', props.message), ...(slots.action?.() as never[] ?? [])])
  },
}
function mountHome(canCreate: boolean) {
  const navigateTo = jest.fn()
  const app = mountSfc(webFile('pages', 'index.vue'), {
    components: {
      ...uiStubs, EmptyState: emptyStateStub,
      HomeNeedsYou: { setup: () => () => h('x-home-needs-you') },
      HomeProjectList: { setup: () => () => h('x-home-projects') },
      HomeActivityList: { setup: () => () => h('x-home-activity') },
    },
    globals: {
      ref, computed, onMounted: Vue.onMounted, onBeforeUnmount: Vue.onBeforeUnmount, definePageMeta: () => undefined,
      useI18n: () => enI18n(), useGlobalPermissions: () => ({ permissions: { value: { has: (key: string) => key === 'project.create' && canCreate } } }),
      navigateTo, useApi: () => ({ $api: { get: async () => snapshot } }),
      useAsyncData: (_key: string, run: () => Promise<HomeSnapshot>) => { const data = ref<HomeSnapshot | null>(null); const pending = ref(true); const error = ref(null); run().then((v) => { data.value = v; pending.value = false }); return { data, pending, error, refresh: jest.fn() } },
    },
  })
  return { app, navigateTo }
}
const settle = async () => { for (let i = 0; i < 4; i++) { await new Promise((resolve) => setImmediate(resolve)); await Vue.nextTick() } }

describe('US-002 dashboard destinations', () => {
  test('AC-1, AC-2: create-capable empty dashboard renders the action in EmptyState and navigates', async () => {
    const { app, navigateTo } = mountHome(true); await settle()
    const empty = app.one('[data-stub="empty-state"]')
    expect(empty).toBeDefined()
    expect(empty?.props.message).toBe(en.projects.noProjectsHint)
    const button = app.find('[data-stub="button"]', empty).find((node) => app.textOf(node).includes('New Project'))
    expect(button).toBeDefined()
    const onClick = button?.props.onClick
    expect(onClick).toEqual(expect.any(Function))
    ;(onClick as () => void)()
    expect(navigateTo).toHaveBeenCalledWith('/projects/new')
    app.unmount()
  })

  test('AC-3: read-only empty dashboard gets role-appropriate guidance and no create button', async () => {
    const { app } = mountHome(false); await settle()
    expect(app.one('[data-stub="empty-state"]')?.props.message).toBe(en.projects.noProjectsReadOnlyHint)
    expect(app.find('[data-stub="button"]').some((node) => app.textOf(node).includes('New Project'))).toBe(false)
    app.unmount()
  })

  test('AC-4, AC-5: only queued and running tiles identify the combined active-list destination', () => {
    const tiles = dashboardTiles({ runnersOnline: 1, runnersTotal: 1, queued: 2, running: 3, attention: 0 })
    expect(tiles.find((tile) => tile.id === 'queued')).toMatchObject({ hint: 'fleet.dashboard.activeListHint', href: '#fleet-dashboard-active' })
    expect(tiles.find((tile) => tile.id === 'running')).toMatchObject({ hint: 'fleet.dashboard.activeListHint', href: '#fleet-dashboard-active' })
    expect(tiles.filter((tile) => tile.id === 'runners' || tile.id === 'attention').every((tile) => !('hint' in tile))).toBe(true)
  })

  test('AC-6, AC-7: rendered tiles and real Overview explain the combined active list', () => {
    const expectedHint = en.fleet.dashboard.activeListHint
    const tiles = dashboardTiles(emptyDashboard.counts)
    const tilesApp = mountSfc(webFile('components', 'fleet', 'dashboard', 'Tiles.vue'), { props: { tiles }, globals: { useI18n: () => enI18n() } })
    for (const id of ['queued', 'running']) {
      const hint = tilesApp.one(`[data-testid="fleet-dashboard-tile-${id}-hint"]`)
      expect(hint).toBeDefined()
      if (hint) expect(tilesApp.textOf(hint)).toBe(expectedHint)
      expect(tilesApp.find('a').some((link) => tilesApp.find(`[data-testid="fleet-dashboard-tile-${id}-hint"]`, link).length > 0)).toBe(true)
    }
    expect(tilesApp.find('[data-testid="fleet-dashboard-tile-runners-hint"], [data-testid="fleet-dashboard-tile-attention-hint"]')).toHaveLength(0)
    tilesApp.unmount()

    const { FleetAge: _fleetAgeStub, ...overviewStubs } = uiStubs
    const overview = mountSfc(webFile('components', 'fleet', 'dashboard', 'Overview.vue'), {
      props: { snapshot: emptyDashboard, failed: false, staleSince: null, now: new Date('2026-10-05T12:00:01Z'), scope: 'global', analyticsTo: '/admin/fleet/analytics' },
      components: { ...overviewStubs }, fleetComponents: ['FleetAge', 'FleetDashboardTiles', 'FleetDashboardAttentionList', 'FleetDashboardActiveRunsTable', 'FleetDashboardRecentRunsList', 'FleetDashboardRunnerHealthList', 'FleetDashboardCredentialDigestChips'],
      globals: { useI18n: () => enI18n() },
    })
    const overviewHint = overview.one('[data-testid="fleet-dashboard-tile-queued-hint"]')
    const activeSection = overview.one('[data-testid="fleet-dashboard-section-active"]')
    expect(overviewHint).toBeDefined()
    expect(activeSection).toBeDefined()
    if (overviewHint) expect(overview.textOf(overviewHint)).toBe(expectedHint)
    if (activeSection) expect(overview.textOf(activeSection)).toContain(en.fleet.dashboard.sections.active)
    overview.unmount()
  })

  test('AC-8: locales define destination guidance and name both active states', () => {
    expect(en.projects.noProjectsReadOnlyHint).toBe('No projects yet. Ask an administrator to add you to a project.')
    expect(zh.projects.noProjectsReadOnlyHint).toBe('暂无项目。请联系管理员将你加入项目。')
    expect(en.fleet.dashboard.activeListHint).toBe('Listed under Active jobs')
    expect(zh.fleet.dashboard.activeListHint).toBe('列于“活动任务”')
    expect(en.fleet.dashboard.sections.active.toLowerCase()).toContain('queued')
    expect(en.fleet.dashboard.sections.active.toLowerCase()).toContain('running')
    expect(zh.fleet.dashboard.sections.active).toContain('排队中')
    expect(zh.fleet.dashboard.sections.active).toContain('运行中')
  })
})
