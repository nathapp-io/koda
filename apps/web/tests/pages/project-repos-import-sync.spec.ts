import { describe, expect, test, jest } from '@jest/globals'
import * as Vue from 'vue'
import { readFileSync } from 'fs'
import { mountSfc, webFile } from '../helpers/mount-sfc'

const record = (repoId: string, extra: Record<string, unknown> = {}) => ({
  id: `import-${repoId}`, fleetRepoId: repoId, syncMode: 'polling' as const, pollingIntervalMs: 600000,
  allowedAuthors: [], lastSyncedAt: null, lastSync: null, ...extra,
})
const repo = { id: 'r1', provider: 'github', owner: 'acme', name: 'app', host: 'github.com', defaultBranch: 'main', autoReview: false }
async function flush() { await Vue.nextTick(); await Promise.resolve(); await Vue.nextTick(); await Promise.resolve(); await Vue.nextTick() }

function mountPage(options: { permissions?: string[]; imports?: Record<string, ReturnType<typeof record>>; sync?: jest.Mock; create?: jest.Mock; update?: jest.Mock }) {
  const imports = Vue.ref(options.imports ?? {})
  const sync = options.sync ?? jest.fn().mockResolvedValue({})
  const create = options.create ?? jest.fn().mockResolvedValue(record('r1'))
  const update = options.update ?? jest.fn().mockResolvedValue(record('r1'))
  const toast = { error: jest.fn() }
  const t = (key: string) => key
  const wrap = (tag: string) => ({ setup: (_p: unknown, { slots, attrs }: { slots: Record<string, (() => unknown) | undefined>; attrs: Record<string, unknown> }) => () => Vue.h(tag, attrs, slots.default?.() as never) })
  const app = mountSfc(webFile('pages', '[project]', 'repos.vue'), {
    alias: {
      '~/composables/useRepoImports': { useRepoImports: () => ({ imports, load: jest.fn().mockResolvedValue(undefined), create, update, sync }) },
      '~/composables/useProjectRepos': { useProjectRepos: () => ({ repos: Vue.ref([repo]), hasMore: Vue.ref(false), loadFailed: Vue.ref(false), pending: Vue.ref(false), loadingMore: Vue.ref(false), load: jest.fn(), loadMore: jest.fn(), append: jest.fn() }) },
    },
    globals: {
      useApi: () => ({ $api: {} }),
      useI18n: () => ({ t }), useAppToast: () => toast,
      useRoute: () => ({ params: { project: 'demo' } }),
      useProjectPermissionsFor: () => ({ permissions: Vue.ref({ has: (key: string) => (options.permissions ?? []).includes(key) }) }),
      useGlobalPermissions: () => ({ permissions: Vue.ref({ has: () => false }) }),
    },
    components: {
      PageHeader: wrap('header'), Button: wrap('button'), LoadingState: 'loading', ErrorState: 'error', EmptyState: wrap('empty'),
      FleetRepoReachabilityBadge: 'badge', FleetRepoAutoReview: 'review', FleetRepoFixChecks: 'checks',
      FleetRepoCommentCommands: 'commands', FleetRepoFixUnprotected: 'unprotected',
      Switch: { props: ['checked'], setup: (p: { checked: boolean }, { attrs }: { attrs: Record<string, unknown> }) => () => Vue.h('switch', { ...attrs, checked: p.checked, onUpdateChecked: attrs['onUpdate:checked'] }) },
      NuxtLink: { props: ['to'], setup: (p: { to: string }, { slots }: { slots: Record<string, (() => unknown) | undefined> }) => () => Vue.h('a', { href: p.to }, slots.default?.() as never) },
      FleetAddRepoDialog: { render: () => null },
      FleetRepoImportDialog: { props: ['open', 'record', 'repoLabel'], setup: (_p: unknown, { attrs }: { attrs: Record<string, unknown> }) => () => Vue.h('dialog-stub', { onSubmit: attrs.onSubmit }) },
    },
  })
  return { app, sync, create, update, toast, imports }
}

describe('project repo import sync and settings', () => {
  test('AC-1: authorized Sync now calls sync for its repo id', async () => {
    const page = mountPage({ permissions: ['fleet.repo.read', 'vcs.connection.read', 'vcs.sync.all'], imports: { r1: record('r1') } })
    await flush()
    const button = page.app.find('button').find((n) => page.app.textOf(n) === 'vcs.repoImport.syncNow')
    expect(button).toBeDefined()
    ;(button?.props.onClick as () => void)()
    await flush()
    expect(page.sync).toHaveBeenCalledWith('r1')
    page.app.unmount()
  })
  test('AC-2: no sync permission hides Sync now', async () => {
    const page = mountPage({ permissions: ['fleet.repo.read', 'vcs.connection.read'], imports: { r1: record('r1') } })
    await flush()
    expect(page.app.text()).not.toContain('vcs.repoImport.syncNow')
    page.app.unmount()
  })
  test('AC-3, AC-4: sync failure and pending approval show their toast', async () => {
    const failed = mountPage({ permissions: ['fleet.repo.read', 'vcs.connection.read', 'vcs.sync.all'], imports: { r1: record('r1') }, sync: jest.fn().mockRejectedValue(new Error()) })
    await flush()
    ;(failed.app.find('button').find((n) => failed.app.textOf(n) === 'vcs.repoImport.syncNow')?.props.onClick as () => void)()
    await flush()
    expect(failed.toast.error).toHaveBeenCalledWith('vcs.repoImport.failed')
    failed.app.unmount()
    const pending = mountPage({ permissions: ['fleet.repo.read', 'vcs.connection.read', 'vcs.sync.all'], imports: { r1: record('r1') }, sync: jest.fn().mockResolvedValue({ id: 'a1', status: 'pending', permissionKey: 'vcs.sync.all' }) })
    await flush()
    ;(pending.app.find('button').find((n) => pending.app.textOf(n) === 'vcs.repoImport.syncNow')?.props.onClick as () => void)()
    await flush()
    expect(pending.toast.error).toHaveBeenCalledWith('vcs.repoImport.pending')
    pending.app.unmount()
  })
  test('AC-5, AC-6: shows raw sync error and never-synced text', async () => {
    const page = mountPage({ permissions: ['fleet.repo.read', 'vcs.connection.read'], imports: { r1: record('r1', { lastSync: { errorMessage: 'app_permissions_insufficient' } }) } })
    await flush()
    expect(page.app.text()).toContain('app_permissions_insufficient')
    expect(page.app.text()).toContain('vcs.repoImport.never')
    page.app.unmount()
  })
  /**
   * B2 follow-through / B7 (branch fix): a row's last-sync time now comes from the newest sync log — the
   * polling cursor is not a completion stamp — and its error line uses the status token, not the
   * destructive fill (which fails the contrast guard on a page background).
   */
  test('shows the newest sync log time when the record has run', async () => {
    const page = mountPage({
      permissions: ['fleet.repo.read', 'vcs.connection.read'],
      imports: { r1: record('r1', { lastSync: { startedAt: '2026-03-02T00:00:00.000Z', completedAt: '2026-03-02T00:00:09.000Z', errorMessage: null } }) },
    })
    await flush()
    expect(page.app.text()).toContain('2026-03-02T00:00:09.000Z')
    expect(page.app.text()).not.toContain('vcs.repoImport.never')
    page.app.unmount()
  })
  test('B7: the sync error text is styled with the status token', () => {
    const source = readFileSync(webFile('pages', '[project]', 'repos.vue'), 'utf-8')
    expect(source).toContain('text-status-rejected')
    expect(source).not.toContain('text-destructive')
  })
  test('AC-7: no update permission hides Settings for an existing record', async () => {
    const page = mountPage({ permissions: ['fleet.repo.read', 'vcs.connection.read', 'vcs.connection.create'], imports: { r1: record('r1') } })
    await flush()
    expect(page.app.text()).not.toContain('vcs.repoImport.settings')
    page.app.unmount()
  })
  test('AC-11, AC-12: settings submission updates existing or creates absent record', async () => {
    for (const existing of [true, false]) {
      const page = mountPage({ permissions: ['fleet.repo.read', 'vcs.connection.read', existing ? 'vcs.connection.update' : 'vcs.connection.create'], imports: existing ? { r1: record('r1') } : {} })
      await flush()
      const settings = page.app.find('button').find((n) => page.app.textOf(n) === 'vcs.repoImport.settings')
      ;(settings?.props.onClick as () => void)()
      await flush()
      const dialog = page.app.one('dialog-stub')
      const body = { pollingIntervalMs: 900000, allowedAuthors: ['alice'] }
      ;(dialog?.props.onSubmit as (value: unknown) => void)(body)
      await flush()
      expect(existing ? page.update : page.create).toHaveBeenCalledWith('r1', body)
      page.app.unmount()
    }
  })
  test('AC-13, AC-14: pending and rejected sync preserve import ref', async () => {
    const before = record('r1')
    const page = mountPage({ permissions: ['fleet.repo.read', 'vcs.connection.read', 'vcs.sync.all'], imports: { r1: before }, sync: jest.fn().mockRejectedValue(new Error()) })
    await flush()
    const previous = page.imports.value.r1
    ;(page.app.find('button').find((n) => page.app.textOf(n) === 'vcs.repoImport.syncNow')?.props.onClick as () => void)()
    await flush()
    expect(page.imports.value.r1).toBe(previous)
    expect(page.app.one('switch')?.props.checked).toBe(true)
    page.app.unmount()

    const pending = mountPage({ permissions: ['fleet.repo.read', 'vcs.connection.read', 'vcs.sync.all'], imports: { r1: before }, sync: jest.fn().mockResolvedValue({ id: 'approval', status: 'pending', permissionKey: 'vcs.sync.all' }) })
    await flush()
    const pendingPrevious = pending.imports.value.r1
    ;(pending.app.find('button').find((n) => pending.app.textOf(n) === 'vcs.repoImport.syncNow')?.props.onClick as () => void)()
    await flush()
    expect(pending.imports.value.r1).toBe(pendingPrevious)
    pending.app.unmount()
  })
})
