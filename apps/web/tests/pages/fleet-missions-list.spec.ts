import { describe, expect, test, jest } from '@jest/globals'
import { nextTick } from 'vue'
import { formatDateTime } from '~/lib/format-date-time'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, toastRecorder } from '../helpers/fleet-harness'
import { projectPermissionsStub } from '../helpers/permission-nav'
import type { MissionListItemDto, MissionPage } from '~/lib/fleet-missions'

const en = require('../../i18n/locales/en.json') as Record<string, unknown>
function at(path: string): unknown {
  return path.split('.').reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], en)
}

const mission = (over: Partial<MissionListItemDto> = {}): MissionListItemDto => ({
  id: 'm1', projectId: 'p1', repoId: 'r1', name: 'search', branch: 'mission/search', planPath: 'docs/PLAN.md',
  model: 'provider/model-a', reviewModel: 'provider/model-b', mergeAllowed: true, costCapUsd: '10.0000', spentUsd: '3.2000',
  maxPhases: 20, minutesPerPhase: 60, protectedPaths: [], state: 'PAUSED', stopReason: null, stopDetail: null,
  createdBy: { type: 'USER', id: 'u1' }, approvalRequestId: null, createdAt: '2026-01-01T00:00:00.000Z',
  repository: 'acme/app', openItems: 0, ...over,
})
const page = (records: MissionListItemDto[], over: Partial<MissionPage> = {}): MissionPage =>
  ({ records, total: records.length, current: 1, size: 20, hasNext: false, hasPrev: false, ...over })

const stub = (tag: string) => ({ name: `Stub${tag}`, template: `<div data-stub="${tag}" />` })

/**
 * US-006: the header carries the Start-mission link in its `actions` slot, so the stub renders the
 * slot — a viewer without `fleet.mission.create` gets no actions, exactly as the real header does.
 */
const headerStub = { name: 'StubPageHeader', template: '<div data-stub="page-header"><slot name="actions" /></div>' }

async function mountList(result: MissionPage | Error, rejectAfterFirst = false, permissions: string[] = []) {
  const list = jest.fn(async (current: number) => {
    if (result instanceof Error || (rejectAfterFirst && current > 1)) {
      throw result instanceof Error ? result : new Error('read failed')
    }
    return { ...result, current }
  })
  const toast = toastRecorder()
  const mounted = mountSfc(webFile('pages', '[project]', 'missions', 'index.vue'), {
    globals: {
      useRoute: () => ({ params: { project: 'web' } }),
      useI18n: () => enI18n(),
      useAppToast: () => toast,
      // US-006: the page gates its Start-mission link on the project key; the default holds none,
      // so the row's link stays the only one a test without `fleet.mission.create` sees.
      useProjectPermissions: () => projectPermissionsStub(permissions),
      useFleetMissions: () => ({ list }),
    },
    alias: { '~/composables/useFleetMissions': { useFleetMissions: () => ({ list }) } },
    components: {
      NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
      PageHeader: headerStub,
      LoadingState: stub('loading-state'),
      ErrorState: stub('error-state'),
    },
  })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  return { mounted, list, toast }
}

describe('project fleet missions list', () => {
  test('AC-1: the header links to /web/missions/new for a viewer with fleet.mission.create, and not without it', async () => {
    const allowed = await mountList(page([mission({ id: 'm1' })]), false, ['fleet.mission.create'])
    const start = allowed.mounted.find('a').filter(link => link.props.href === '/web/missions/new')
    expect(start).toHaveLength(1)
    expect(allowed.mounted.textOf(start[0])).toContain(String(at('fleet.missions.start.title')))
    allowed.mounted.unmount()

    const denied = await mountList(page([mission({ id: 'm1' })]))
    expect(denied.mounted.find('a').filter(link => link.props.href === '/web/missions/new')).toHaveLength(0)
    denied.mounted.unmount()
  })

  test('AC-6: a row shows the name, the repository and the state, linked to /web/missions/m1', async () => {
    const m = await mountList(page([mission({ id: 'm1' })]))
    const rows = m.mounted.find('[data-testid="fleet-mission-row"]')
    expect(rows).toHaveLength(1)
    const row = rows[0]
    const rowText = m.mounted.textOf(row)
    expect(rowText).toContain('search')
    expect(rowText).toContain('acme/app')
    expect(rowText).toContain('Paused')
    const link = m.mounted.find('a', row)[0]
    expect(link?.props.href).toBe('/web/missions/m1')
    m.mounted.unmount()
  })

  test('AC-7: a mission with 2 open items shows the number in its row', async () => {
    const m = await mountList(page([mission({ id: 'm1', openItems: 2 })]))
    const cell = m.mounted.one('[data-testid="fleet-mission-open-items"]')
    if (!cell) throw new Error('the row has no open items cell')
    expect(m.mounted.textOf(cell)).toBe('2')
    m.mounted.unmount()
  })

  test('AC-8: a mission with no open items shows no number in its row', async () => {
    const m = await mountList(page([mission({ id: 'm1', openItems: 0 })]))
    const cell = m.mounted.one('[data-testid="fleet-mission-open-items"]')
    if (!cell) throw new Error('the row has no open items cell')
    expect(m.mounted.textOf(cell)).toBe('')
    m.mounted.unmount()
  })

  test('AC-9: clicking next asks for page 2', async () => {
    const m = await mountList(page([mission({ id: 'm1' })], { hasNext: true }))
    expect(m.list).toHaveBeenCalledWith(1)
    const next = m.mounted.find('button').find(b => b.props['data-testid'] === 'missions-next')
    expect(next).toBeDefined()
    await (next?.props.onClick as () => Promise<void>)()
    expect(m.list).toHaveBeenLastCalledWith(2)
    m.mounted.unmount()
  })

  test('AC-10: a project without missions shows the empty copy that names the CLI command', async () => {
    const emptyCopy = at('fleet.missions.list.empty')
    expect(typeof emptyCopy).toBe('string')
    expect(String(emptyCopy)).toContain('koda fleet mission start')
    const m = await mountList(page([]))
    expect(m.mounted.find('[data-testid="fleet-mission-row"]')).toHaveLength(0)
    expect(m.mounted.text()).toContain(String(emptyCopy))
    m.mounted.unmount()
  })

  test('AC-11: a later read failure shows the error state and clears the rows', async () => {
    const m = await mountList(page([mission({ id: 'old' })], { hasNext: true }), true)
    expect(m.mounted.find('[data-testid="fleet-mission-row"]')).toHaveLength(1)
    const next = m.mounted.find('button').find(b => b.props['data-testid'] === 'missions-next')
    await (next?.props.onClick as () => Promise<void>)()
    expect(m.list).toHaveBeenLastCalledWith(2)
    expect(m.mounted.find('[data-testid="fleet-mission-row"]')).toHaveLength(0)
    expect(m.mounted.find('a')).toHaveLength(0)
    expect(m.mounted.find('[data-stub="error-state"]')).toHaveLength(1)
    expect(m.toast.errors).toContain('read failed')
    m.mounted.unmount()
  })

  test('a first read failure shows the error state without rows and toasts the message', async () => {
    const failed = await mountList(new Error('read failed'))
    expect(failed.mounted.find('[data-stub="error-state"]')).toHaveLength(1)
    expect(failed.mounted.find('[data-testid="fleet-mission-row"]')).toHaveLength(0)
    expect(failed.toast.errors).toContain('read failed')
    failed.mounted.unmount()
  })

  test('the created time is formatted in the viewer zone, never the raw ISO string', async () => {
    const m = await mountList(page([mission({ id: 'm1' })]))
    await nextTick()
    expect(m.mounted.text()).toContain(formatDateTime('2026-01-01T00:00:00.000Z', undefined))
    expect(m.mounted.text()).not.toContain('2026-01-01T00:00:00.000Z')
    m.mounted.unmount()
  })

  test('a row shows the spend and the cap, the state chip carries its state code, and the row is one click target', async () => {
    const m = await mountList(page([mission({ id: 'm1', state: 'RUNNING', spentUsd: '1.2500', costCapUsd: '5.0000' })]))
    const text = m.mounted.text()
    expect(text).toContain('$1.25')
    expect(text).toContain('$5.00')
    expect(text).toContain('Running')
    const chip = m.mounted.one('[data-testid="fleet-mission-state"]')
    expect(chip?.props['data-state']).toBe('RUNNING')
    const link = m.mounted.find('a')[0]
    expect(String(link?.props.class)).toContain('after:inset-0')
    m.mounted.unmount()
  })

  test('pagination names the current page and disables previous on the first page', async () => {
    const m = await mountList(page([mission({ id: 'm1' })], { hasNext: true }))
    const buttons = m.mounted.find('button')
    const prev = buttons.find(b => b.props['data-testid'] === 'missions-prev')
    const next = buttons.find(b => b.props['data-testid'] === 'missions-next')
    expect(prev?.props.disabled).toBe(true)
    expect(next?.props.disabled).toBe(false)
    expect(m.mounted.text()).toContain('Page 1')
    m.mounted.unmount()
  })
})
