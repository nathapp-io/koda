import { describe, expect, test } from '@jest/globals'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import * as Vue from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'

const root = path.join(__dirname, '../..')
const source = (file: string) => readFileSync(path.join(root, file), 'utf8')

function repo(id: string, name: string): Record<string, unknown> {
  return { id, provider: 'github', owner: 'acme', name, host: 'github.com', defaultBranch: 'main', autoReview: false }
}
async function flush(): Promise<void> {
  await Vue.nextTick(); await Promise.resolve(); await Vue.nextTick(); await Promise.resolve(); await Vue.nextTick()
}
function mountInteractive(options: { get: jest.Mock; route?: { params: { project: string } }; canRead: boolean; canCreate?: boolean; projectKeys?: string[]; globalKeys?: string[] }) {
  const route = options.route ?? Vue.reactive({ params: { project: 'koda' } })
  const projectScopes: string[] = []
  const app = mountSfc(webFile('pages', '[project]', 'repos.vue'), {
    alias: { '~/composables/useRepoImports': { useRepoImports: () => ({ imports: Vue.ref([]), load: jest.fn(), create: jest.fn(), update: jest.fn(), sync: jest.fn() }) } },
    globals: {
      useI18n: () => ({ t: (key: string) => key }),
      useAppToast: () => ({ error: jest.fn() }),
      useRoute: () => route,
      useProjectPermissionsFor: (getSlug: () => string) => {
        Vue.watch(getSlug, (slug) => projectScopes.push(slug), { immediate: true })
        return { permissions: Vue.computed(() => ({ has: (key: string) => (key === 'fleet.repo.read' && options.canRead) || (options.projectKeys ?? []).includes(key) })) }
      },
      useGlobalPermissions: () => ({ permissions: Vue.ref({ has: (key: string) => key === 'fleet.repo.create' ? Boolean(options.canCreate) : (options.globalKeys ?? []).includes(key) }) }),
      useApi: () => ({ $api: { get: options.get } }),
    },
    components: {
      PageHeader: { setup: (_props: unknown, { slots }: { slots: Record<string, (() => unknown) | undefined> }) => () => Vue.h('header', [slots.default?.(), slots.actions?.()] as never) },
      Button: { setup: (_props: unknown, { slots, attrs }: { slots: Record<string, (() => unknown) | undefined>; attrs: Record<string, unknown> }) => () => Vue.h('button', attrs, slots.default?.() as never) },
      LoadingState: 'loading-state',
      ErrorState: { setup: (_props: unknown, { attrs }: { attrs: Record<string, unknown> }) => () => Vue.h('error-state', { onRetry: attrs.onRetry }) },
      EmptyState: { props: ['message'], setup: (props: { message: string }, { slots }: { slots: Record<string, (() => unknown) | undefined> }) => () => Vue.h('empty-state', [props.message, slots.action?.()] as never) },
      FleetRepoReachabilityBadge: 'badge', FleetRepoAutoReview: 'review', FleetRepoFixChecks: 'checks',
      FleetRepoCommentCommands: 'commands', FleetRepoFixUnprotected: 'unprotected', FleetRepoMissionMerge: 'mission-merge',
      FleetRepoReleaseWatch: {
        props: ['repo', 'allowed'],
        setup: (props: { repo: { id: string }; allowed: boolean }) => () => Vue.h('button', {
          'data-testid': `release-watch-${props.repo.id}`, 'data-allowed': String(props.allowed), role: 'switch',
        }, 'Report unreleased work'),
      },
      FleetRepoCiRerun: {
        props: ['repo', 'allowed'],
        setup: (props: { repo: { id: string }; allowed: boolean }) => () => Vue.h('button', {
          'data-testid': `ci-rerun-${props.repo.id}`,
          'data-allowed': String(props.allowed),
          role: 'switch',
        }, 'Rerun CI after a timeout'),
      },
      Switch: 'switch',
      NuxtLink: { props: ['to'], setup: (props: { to: string }, { slots }: { slots: { default?: () => unknown } }) => () => Vue.h('a', { href: props.to }, slots.default?.() as never) },
      FleetAddRepoDialog: { props: ['open', 'projects', 'projectSlug'], setup: (props: { projectSlug: string; open: boolean }, { attrs }: { attrs: Record<string, unknown> }) => () => Vue.h('dialog-stub', { 'data-project-slug': props.projectSlug, 'data-open': String(props.open), onCreated: attrs.onCreated }) },
      FleetRepoImportDialog: { render: () => null },
    },
  })
  return { app, projectScopes }
}

describe('project repositories page', () => {
  test('AC-9: user with release-watch key sees control for installed GitHub repository only', async () => {
    const get = jest.fn().mockResolvedValue({ records: [
      { ...repo('gh', 'app'), githubInstallationId: '7' },
      { ...repo('gl', 'tools'), provider: 'gitlab', githubInstallationId: null },
    ], hasNext: false })
    const page = mountInteractive({ get, canRead: true, projectKeys: ['fleet.repo.release.watch'] })
    await flush()
    const automation = page.app.find('button').find((button) => page.app.textOf(button) === 'fleet.repos.project.automation')
    ;(automation?.props.onClick as () => void)()
    await flush()
    expect(page.app.find('[data-testid="release-watch-gh"]')).toHaveLength(1)
    expect(page.app.one('[data-testid="release-watch-gh"]')?.props['data-allowed']).toBe('true')
    expect(page.app.find('[data-testid="release-watch-gl"]')).toHaveLength(0)
    page.app.unmount()
  })

  test('AC-7: viewer with only the project CI rerun key sees the GitHub switch', async () => {
    const get = jest.fn().mockResolvedValue({ records: [
      { ...repo('gh', 'app'), githubInstallationId: '7' },
      { ...repo('gl', 'tools'), provider: 'gitlab', githubInstallationId: null },
    ], hasNext: false })
    const page = mountInteractive({ get, canRead: true, projectKeys: ['fleet.repo.ci.rerun'] })
    await flush()
    const automation = page.app.find('button').find((button) => page.app.textOf(button) === 'fleet.repos.project.automation')
    expect(automation).toBeDefined()
    ;(automation?.props.onClick as () => void)()
    await flush()
    expect(page.app.find('[data-testid="ci-rerun-gh"]')).toHaveLength(1)
    expect(page.app.one('[data-testid="ci-rerun-gh"]')?.props['data-allowed']).toBe('true')
    expect(page.app.find('[data-testid="ci-rerun-gl"]')).toHaveLength(0)
    expect(page.app.find('[data-testid="project-repo-gl"]')).toHaveLength(1)
    page.app.unmount()
  })

  test('project read alone grants no actions and makes no global requests', async () => {
    const get = jest.fn().mockResolvedValue({ records: [{ ...repo('r', 'app'), githubInstallationId: '7' }], hasNext: false })
    const { app } = mountInteractive({ get, canRead: true })
    await flush()
    expect(app.find('a')).toHaveLength(0)
    expect(app.text()).not.toContain('fleet.repos.project.check')
    expect(app.text()).not.toContain('fleet.repos.project.automation')
    expect(get).toHaveBeenCalledTimes(1)
    expect(get).toHaveBeenCalledWith('/projects/koda/fleet/repos', expect.anything())
    app.unmount()
  })

  test('AC-11: the mission merge key alone opens automation and renders the merge switch', async () => {
    const get = jest.fn().mockResolvedValue({ records: [{ ...repo('r1', 'app'), githubInstallationId: '7' }], hasNext: false })
    const page = mountInteractive({ get, canRead: true, globalKeys: ['fleet.repo.mission.merge'] })
    await flush()
    const automation = page.app.find('button').find((button) => page.app.textOf(button) === 'fleet.repos.project.automation')
    expect(automation).toBeDefined()
    ;(automation?.props.onClick as () => void)()
    await flush()
    expect(page.app.find('mission-merge')).toHaveLength(1)
    page.app.unmount()
  })

  test('AC-4 to AC-7: requests and renders project repos with their actions', async () => {
    const get = jest.fn().mockResolvedValue({ records: [
      { id: 'r1', provider: 'github', owner: 'acme', name: 'app', host: 'github.com', defaultBranch: 'main', autoReview: true },
      { id: 'r2', provider: 'gitlab', owner: 'git', name: 'tools', host: 'git.example.test', defaultBranch: 'trunk', autoReview: false },
    ], hasNext: false })
    const wrap = (tag: string) => ({ setup: (_props: unknown, { slots }: { slots: Record<string, (() => unknown) | undefined> }) => () => Vue.h(tag, slots.default?.() as never) })
    const app = mountSfc(webFile('pages', '[project]', 'repos.vue'), {
      alias: { '~/composables/useRepoImports': { useRepoImports: () => ({ imports: Vue.ref([]), load: jest.fn(), create: jest.fn(), update: jest.fn(), sync: jest.fn() }) } },
      globals: {
        useI18n: () => ({ t: (key: string) => key }),
        useAppToast: () => ({ error: jest.fn() }),
        useRoute: () => ({ params: { project: 'koda' } }),
        useProjectPermissionsFor: () => ({ permissions: Vue.ref({ has: (key: string) => ['fleet.repo.read', 'fleet.repo.config.read', 'fleet.job.dispatch'].includes(key) }) }),
        useGlobalPermissions: () => ({ permissions: Vue.ref({ has: () => false }) }),
        useApi: () => ({ $api: { get } }),
      },
      components: {
        PageHeader: wrap('header'), Button: wrap('button'), LoadingState: 'loading-state',
        ErrorState: 'error-state', EmptyState: wrap('empty-state'),
        FleetRepoReachabilityBadge: 'badge', FleetRepoAutoReview: 'review', FleetRepoFixChecks: 'checks',
        FleetRepoCommentCommands: 'commands', FleetRepoFixUnprotected: 'unprotected',
        Switch: 'switch',
        NuxtLink: { props: ['to'], setup: (props: { to: string }, { slots }: { slots: { default?: () => unknown } }) => () => Vue.h('a', { href: props.to }, slots.default?.() as never) },
        FleetAddRepoDialog: { render: () => null }, FleetRepoImportDialog: { render: () => null },
      },
    })
    await Vue.nextTick()
    await Promise.resolve()
    await Vue.nextTick()
    expect(get).toHaveBeenCalledWith('/projects/koda/fleet/repos', { query: { size: '100' } })
    expect(app.find('[data-testid="project-repo-r1"]')).toHaveLength(1)
    expect(app.find('[data-testid="project-repo-r2"]')).toHaveLength(1)
    expect(app.text()).toContain('git.example.test')
    expect(app.find('a').map((link) => link.props.href)).toEqual(expect.arrayContaining([
      '/koda/fleet/repos/r1/config', '/koda/fleet/dispatch?repoId=r1',
    ]))
    app.unmount()
  })
  test('AC-9 race: an in-flight list response cannot erase a newly created repository', async () => {
    let resolveList!: (page: { records: Record<string, unknown>[]; hasNext: boolean }) => void
    const get = jest.fn(() => new Promise((resolve) => { resolveList = resolve }))
    const route = Vue.reactive({ params: { project: 'koda' } })
    const page = mountInteractive({ get, route, canRead: true, canCreate: true })
    await Vue.nextTick()
    const dialog = page.app.one('dialog-stub')
    expect(dialog?.props['data-project-slug']).toBe('koda')
    const added = repo('created', 'new')
    ;(dialog?.props.onCreated as (repo: unknown) => void)(added)
    resolveList({ records: [], hasNext: false })
    await Vue.nextTick(); await Promise.resolve(); await Vue.nextTick()
    expect(page.app.find('[data-testid="project-repo-created"]')).toHaveLength(1)
    expect(get).toHaveBeenCalledTimes(1)
    page.app.unmount()
  })

  test('AC-12: no project read permission shows the notice and makes no request', async () => {
    const get = jest.fn()
    const page = mountInteractive({ get, canRead: false })
    await Vue.nextTick()
    expect(page.app.text()).toContain('fleet.repos.project.noPermission')
    expect(get).not.toHaveBeenCalled()
    page.app.unmount()
  })

  test('AC-8/10/11: Add opens the fixed-project dialog and create permission controls empty-state actions', async () => {
    const noCreate = mountInteractive({ get: jest.fn().mockResolvedValue({ records: [], hasNext: false }), canRead: true })
    await flush()
    expect(noCreate.app.text()).toContain('fleet.repos.project.askAdmin')
    expect(noCreate.app.text()).toContain('fleet.repos.project.empty')
    expect(noCreate.app.find('button')).toHaveLength(0)
    noCreate.app.unmount()
    const canCreate = mountInteractive({ get: jest.fn().mockResolvedValue({ records: [], hasNext: false }), canRead: true, canCreate: true })
    await flush()
    expect(canCreate.app.find('button')).toHaveLength(2)
    expect(canCreate.app.one('dialog-stub')?.props['data-project-slug']).toBe('koda')
    const addButton = canCreate.app.find('button')[0]
    ;(addButton.props.onClick as () => void)()
    await Vue.nextTick()
    expect(canCreate.app.one('dialog-stub')?.props['data-open']).toBe('true')
    canCreate.app.unmount()
  })

  test('AC-13: retrying an error performs another list request', async () => {
    const get = jest.fn().mockRejectedValueOnce(new Error('fail')).mockResolvedValue({ records: [], hasNext: false })
    const page = mountInteractive({ get, canRead: true })
    await flush()
    expect(page.app.one('error-state')).toBeDefined()
    const retry = page.app.one('error-state')?.props.onRetry as () => Promise<void>
    await retry()
    await flush()
    expect(get).toHaveBeenCalledTimes(2)
    expect(page.app.text()).toContain('fleet.repos.project.empty')
    page.app.unmount()
  })

  test('AC-14: hasNext response renders the 100-row notice', async () => {
    const page = mountInteractive({ get: jest.fn().mockResolvedValue({ records: [repo('r1', 'app')], hasNext: true }), canRead: true })
    await flush()
    expect(page.app.text()).toContain('fleet.repos.project.more')
    page.app.unmount()
  })

  test('B10: Load more reaches a repository that only the second page holds', async () => {
    const get = jest.fn()
      .mockResolvedValueOnce({ records: [repo('r1', 'app')], hasNext: true })
      .mockResolvedValueOnce({ records: [repo('r101', 'later')], hasNext: false })
    const page = mountInteractive({ get, canRead: true })
    await flush()
    expect(page.app.text()).toContain('fleet.repos.project.more')
    expect(page.app.find('[data-testid="project-repo-r101"]')).toHaveLength(0)

    const more = page.app.one('[data-testid="project-repos-load-more"]')
    expect(more).toBeDefined()
    await (more?.props.onClick as () => Promise<void>)()
    await flush()

    expect(get).toHaveBeenLastCalledWith('/projects/koda/fleet/repos', { query: { current: '2', size: '100' } })
    expect(page.app.find('[data-testid="project-repo-r101"]')).toHaveLength(1)
    // The kept rows stay listed, and a complete list drops the truncation note.
    expect(page.app.find('[data-testid="project-repo-r1"]')).toHaveLength(1)
    expect(page.app.text()).not.toContain('fleet.repos.project.more')
    expect(page.app.one('[data-testid="project-repos-load-more"]')).toBeUndefined()
    page.app.unmount()
  })

  test('B10: a failed Load more keeps the listed rows and says the page could not load', async () => {
    const get = jest.fn()
      .mockResolvedValueOnce({ records: [repo('r1', 'app')], hasNext: true })
      .mockRejectedValueOnce(new Error('nope'))
    const page = mountInteractive({ get, canRead: true })
    await flush()

    const more = page.app.one('[data-testid="project-repos-load-more"]')
    await (more?.props.onClick as () => Promise<void>)()
    await flush()

    expect(page.app.text()).toContain('fleet.repos.project.loadMoreFailed')
    expect(page.app.find('[data-testid="project-repo-r1"]')).toHaveLength(1)
    // The button stays, so the viewer can try the same page again.
    expect(page.app.one('[data-testid="project-repos-load-more"]')).toBeDefined()
    page.app.unmount()
  })

  test('AC-3: project changes refresh both permission scope and repository list', async () => {
    const route = Vue.reactive({ params: { project: 'one' } })
    const get = jest.fn().mockImplementation((url: string) => Promise.resolve({ records: [repo(url.includes('/two/') ? 'two-repo' : 'one-repo', 'app')], hasNext: false }))
    const page = mountInteractive({ get, route, canRead: true })
    await flush()
    route.params.project = 'two'
    await flush()
    expect(page.projectScopes).toEqual(['one', 'two'])
    expect(get).toHaveBeenLastCalledWith('/projects/two/fleet/repos', { query: { size: '100' } })
    expect(page.app.find('[data-testid="project-repo-two-repo"]')).toHaveLength(1)
    page.app.unmount()
  })

  test('loads the permission-gated project list at the shared page size', () => {
    const composable = source('composables/useProjectRepos.ts')
    // apiPath owns the encoding (tests/lib/api-path-guard.spec.ts): a hand-encoded slug would be
    // encoded twice, and the guard rejects the raw template form this line used to hold.
    expect(composable).toContain('apiPath`/projects/${slug}/fleet/repos`')
    expect(composable).not.toContain('encodeURIComponent')
    expect(composable).toContain('FLEET_LIST_SIZE')
    expect(composable).toContain("size: String(FLEET_LIST_SIZE)")
    const page = source('pages/[project]/repos.vue')
    expect(page).toContain("projectPermissions.value.has('fleet.repo.read')")
    expect(page).toContain('v-if="!canRead"')
    expect(page).toContain('<ErrorState v-else-if="loadFailed" @retry="load"')
  })

  test('renders repository/config and dispatch links, GitLab host and table fields', () => {
    const page = source('pages/[project]/repos.vue')
    expect(page).toContain('`/${slug.value}/fleet/repos/${encodeURIComponent(repo.id)}/config`')
    expect(page).toContain('`/${slug.value}/fleet/dispatch?repoId=${encodeURIComponent(repo.id)}`')
    expect(page).toContain('repo.provider === \'gitlab\'')
    expect(page).toContain('repo.host')
    for (const key of ['repository', 'defaultBranch', 'autoReview', 'on', 'off', 'dispatch']) {
      expect(page).toContain(`fleet.repos.project.${key}`)
    }
  })

  test('fixes project for add dialog and appends created row without reloading', () => {
    const page = source('pages/[project]/repos.vue')
    expect(page).toContain(':projects="[]"')
    expect(page).toContain(':project-slug="slug"')
    expect(page).toContain('@created="append"')
    const composable = source('composables/useProjectRepos.ts')
    expect(composable).toContain('function append')
  })

  test('shows create permission affordances, empty and more states', () => {
    const page = source('pages/[project]/repos.vue')
    expect(page).toContain("globalPermissions.value.has('fleet.repo.create')")
    expect(page).toContain('fleet.repos.project.askAdmin')
    expect(page).toContain('<EmptyState')
    expect(page).toContain('fleet.repos.project.empty')
    expect(page).toContain('fleet.repos.project.more')
    expect(page).toContain('hasMore')
  })
})
