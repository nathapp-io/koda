import { describe, expect, test } from '@jest/globals'
import * as Vue from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'

const rows = [
  { id: 'polling', provider: 'github', owner: 'acme', name: 'polling', host: 'github.com', defaultBranch: 'main', autoReview: false },
  { id: 'off', provider: 'github', owner: 'acme', name: 'off', host: 'github.com', defaultBranch: 'main', autoReview: false },
  { id: 'new', provider: 'github', owner: 'acme', name: 'new', host: 'github.com', defaultBranch: 'main', autoReview: false },
]
const records = [
  { id: 'i1', fleetRepoId: 'polling', syncMode: 'polling' },
  { id: 'i2', fleetRepoId: 'off', syncMode: 'off' },
]
type Config = {
  held?: string[]
  importError?: boolean
  createResult?: unknown
  createError?: boolean
  updateResult?: unknown
  updateError?: boolean
}
async function flush() { await Vue.nextTick(); await Promise.resolve(); await Vue.nextTick(); await Promise.resolve(); await Vue.nextTick() }
function mount(config: Config = {}) {
  const imports = Vue.ref(Object.fromEntries(records.map((record) => [record.fleetRepoId, record])))
  const calls: unknown[][] = []
  const toasts: string[] = []
  const load = jest.fn(async () => { if (config.importError) throw new Error('load failed') })
  const apiComposable = () => ({ imports,
    load,
    create: async (...args: unknown[]) => { calls.push(['create', ...args]); if (config.createError) throw new Error('create failed'); return config.createResult ?? {} },
    update: async (...args: unknown[]) => { calls.push(['update', ...args]); if (config.updateError) throw new Error('update failed'); return config.updateResult ?? {} },
    sync: async (...args: unknown[]) => { calls.push(['sync', ...args]); return {} },
  })
  const wrap = (tag: string) => ({ setup: (_: unknown, { slots, attrs }: { slots: Record<string, (() => unknown) | undefined>; attrs: Record<string, unknown> }) => () => Vue.h(tag, attrs, slots.default?.() as never) })
  const app = mountSfc(webFile('pages', '[project]', 'repos.vue'), {
    alias: { '~/composables/useRepoImports': { useRepoImports: apiComposable } },
    globals: {
      useI18n: () => ({ t: (key: string, params?: { repo?: string }) => key === 'vcs.repoImport.switchLabel' ? `${key} ${params?.repo}` : key }),
      useRoute: () => ({ params: { project: 'demo' } }),
      useProjectPermissionsFor: () => ({ permissions: Vue.ref({ has: (key: string) => key === 'fleet.repo.read' || Boolean(config.held?.includes(key)) }) }),
      useGlobalPermissions: () => ({ permissions: Vue.ref({ has: () => false }) }),
      useAppToast: () => ({ error: (key: string) => toasts.push(key) }),
      useApi: () => ({ $api: { get: jest.fn().mockResolvedValue({ records: rows, hasNext: false }) } }),
    },
    components: {
      PageHeader: wrap('header'), Button: wrap('button'), LoadingState: 'loading-state', ErrorState: 'error-state', EmptyState: wrap('empty-state'),
      FleetRepoReachabilityBadge: 'badge', FleetRepoAutoReview: 'review', FleetRepoFixChecks: 'checks',
      FleetRepoCommentCommands: 'commands', FleetRepoFixUnprotected: 'unprotected',
      NuxtLink: { props: ['to'], setup: (p: { to: string }, { slots }: { slots: { default?: () => unknown } }) => () => Vue.h('a', { href: p.to }, slots.default?.() as never) },
      FleetAddRepoDialog: { render: () => null }, FleetRepoImportDialog: { render: () => null },
      Switch: { props: ['checked', 'disabled'], setup: (p: { checked: boolean; disabled: boolean }, { attrs, emit }: { attrs: Record<string, unknown>; emit: (e: string, v: boolean) => void }) => () => Vue.h('button', { ...attrs, role: 'switch', 'aria-checked': String(p.checked), disabled: p.disabled, onClick: () => emit('update:checked', !p.checked) }) },
    },
  })
  return { app, imports, calls, toasts, load }
}
function switchFor(app: ReturnType<typeof mount>['app'], id: string) { return app.one(`[data-testid="repo-import-${id}"]`) }

describe('repository issue imports', () => {
  test('AC-2: no read permission does not show or load the issue import controls', async () => {
    const { app, calls, load } = mount({ held: [] }); await flush()
    expect(app.text()).not.toContain('vcs.repoImport.column')
    expect(calls).toHaveLength(0); expect(load).not.toHaveBeenCalled(); app.unmount()
  })
  test('AC-3: polling records render checked', async () => {
    const { app } = mount({ held: ['vcs.connection.read'] }); await flush()
    expect(switchFor(app, 'polling')?.props['aria-checked']).toBe('true')
    expect(switchFor(app, 'polling')?.props['aria-label']).toBe('vcs.repoImport.switchLabel acme/polling'); app.unmount()
  })
  test('AC-4: off records render unchecked', async () => {
    const { app } = mount({ held: ['vcs.connection.read'] }); await flush()
    expect(switchFor(app, 'off')?.props['aria-checked']).toBe('false'); app.unmount()
  })
  test('AC-5: enabling an unconfigured repo creates polling import', async () => {
    const { app, calls } = mount({ held: ['vcs.connection.read', 'vcs.connection.create'] }); await flush()
    switchFor(app, 'new')?.props.onClick(); await flush()
    expect(calls).toContainEqual(['create', 'new', { syncMode: 'polling' }]); app.unmount()
  })
  test('AC-6: enabling an off record updates it to polling', async () => {
    const { app, calls } = mount({ held: ['vcs.connection.read', 'vcs.connection.update'] }); await flush()
    switchFor(app, 'off')?.props.onClick(); await flush()
    expect(calls).toContainEqual(['update', 'off', { syncMode: 'polling' }]); app.unmount()
  })
  test('AC-7: disabling a polling record updates it to off', async () => {
    const { app, calls } = mount({ held: ['vcs.connection.read', 'vcs.connection.update'] }); await flush()
    switchFor(app, 'polling')?.props.onClick(); await flush()
    expect(calls).toContainEqual(['update', 'polling', { syncMode: 'off' }]); app.unmount()
  })
  test('AC-8: missing create permission disables an unconfigured repo switch', async () => {
    const { app } = mount({ held: ['vcs.connection.read'] }); await flush()
    expect(switchFor(app, 'new')?.props.disabled).toBe(true); app.unmount()
  })
  test('AC-9: missing update permission disables an existing record switch', async () => {
    const { app } = mount({ held: ['vcs.connection.read'] }); await flush()
    expect(switchFor(app, 'off')?.props.disabled).toBe(true); app.unmount()
  })
  test('AC-10: pending create toasts and leaves shared imports unchanged', async () => {
    const pending = { id: 'approval', permissionKey: 'vcs.connection.create', status: 'pending' }
    const { app, calls, imports, toasts } = mount({ held: ['vcs.connection.read', 'vcs.connection.create'], createResult: pending }); await flush()
    const before = { ...imports.value }; switchFor(app, 'new')?.props.onClick(); await flush()
    expect(toasts).toContain('vcs.repoImport.pending'); expect(imports.value).toEqual(before)
    expect(calls[0]).toEqual(['create', 'new', { syncMode: 'polling' }]); app.unmount()
  })
  test('AC-11: rejected updates and creates restore the previous checked states', async () => {
    const { app: first } = mount({ held: ['vcs.connection.read', 'vcs.connection.update'], updateError: true }); await flush()
    switchFor(first, 'polling')?.props.onClick(); await flush(); expect(switchFor(first, 'polling')?.props['aria-checked']).toBe('true'); first.unmount()
    const { app: second } = mount({ held: ['vcs.connection.read', 'vcs.connection.create'], createError: true }); await flush()
    switchFor(second, 'new')?.props.onClick(); await flush(); expect(switchFor(second, 'new')?.props['aria-checked']).toBe('false'); second.unmount()
  })
  test('AC-12: rejected create and update show failed toast', async () => {
    const create = mount({ held: ['vcs.connection.read', 'vcs.connection.create'], createError: true }); await flush()
    switchFor(create.app, 'new')?.props.onClick(); await flush()
    expect(create.toasts).toContain('vcs.repoImport.failed'); create.app.unmount()
    const update = mount({ held: ['vcs.connection.read', 'vcs.connection.update'], updateError: true }); await flush()
    switchFor(update.app, 'off')?.props.onClick(); await flush()
    expect(update.toasts).toContain('vcs.repoImport.failed'); update.app.unmount()
  })
  test('AC-13 and AC-14: failed import load shows row text and disables each switch', async () => {
    const config = { held: ['vcs.connection.read', 'vcs.connection.create'], importError: true }
    const { app, load } = mount(config); await flush()
    expect(app.text()).toContain('vcs.repoImport.loadFailed')
    for (const row of rows) expect(switchFor(app, row.id)?.props.disabled).toBe(true)
    config.importError = false
    const retry = app.find('button').find(node => app.textOf(node) === 'fleet.repos.project.retry')
    retry?.props.onClick()
    await flush()
    expect(load).toHaveBeenCalledTimes(2)
    expect(app.text()).not.toContain('vcs.repoImport.loadFailed')
    expect(switchFor(app, 'new')?.props.disabled).toBe(false)
    app.unmount()
  })
  test('AC-15: pending update toasts and leaves shared imports unchanged', async () => {
    const pending = { id: 'approval', permissionKey: 'vcs.connection.update', status: 'pending' }
    const { app, imports, toasts } = mount({ held: ['vcs.connection.read', 'vcs.connection.update'], updateResult: pending }); await flush()
    const before = { ...imports.value }; switchFor(app, 'polling')?.props.onClick(); await flush()
    expect(toasts).toContain('vcs.repoImport.pending'); expect(imports.value).toEqual(before); app.unmount()
  })
})
