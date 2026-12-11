import { describe, expect, test, jest } from '@jest/globals'
import { h, nextTick, reactive, ref } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'

const page = webFile('pages', 'projects', 'new.vue')
const repo = (id: string, owner: string, name: string, provider = 'github', host = 'github.com') => ({ id, owner, name, provider, host, defaultBranch: 'main', autoReview: false })

async function flush() {
  await Promise.resolve(); await nextTick(); await Promise.resolve(); await nextTick(); await Promise.resolve(); await nextTick()
}

function mountRepos(options: { repos?: ReturnType<typeof repo>[]; read?: boolean; create?: boolean; fail?: boolean; hasMore?: boolean; nextPage?: ReturnType<typeof repo>[]; get?: jest.Mock } = {}) {
  const route = reactive({ query: { project: 'pulse', step: 'repos' } })
  const get = options.get ?? jest.fn().mockResolvedValue({ records: options.repos ?? [], hasNext: false })
  const repos = ref<ReturnType<typeof repo>[]>([])
  const loadFailed = ref(false)
  const pending = ref(false)
  const hasMore = ref(Boolean(options.hasMore))
  const loadingMore = ref(false)
  const shouldFail = ref(Boolean(options.fail))
  const append = jest.fn((item: ReturnType<typeof repo>) => { repos.value = [...repos.value, item] })
  const load = jest.fn(async () => {
    try {
      await get('/projects/pulse/fleet/repos')
      if (shouldFail.value) throw new Error('repos failed')
      repos.value = options.repos ?? []
    } catch (error) {
      loadFailed.value = true
      throw error
    }
  })
  // A later page is what "Load more" reaches: the page only has to ask the composable for it.
  const loadMore = jest.fn(async () => {
    repos.value = [...repos.value, ...(options.nextPage ?? [])]
    hasMore.value = false
  })
  const dialogProps = ref<Record<string, unknown>>({})
  const mounted = mountSfc(page, {
    globals: {
      useRoute: () => route,
      useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
      useI18n: () => ({ t: (key: string) => key }),
      useGlobalPermissions: () => ({ permissions: ref({ has: (key: string) => key === 'fleet.repo.create' && Boolean(options.create) }) }),
      useProjectPermissionsFor: (slug: () => string) => ({ permissions: ref({ has: (key: string) => key === 'fleet.repo.read' && slug() === 'pulse' && Boolean(options.read) }), pending: ref(false) }),
      useApi: () => ({ $api: { get } }),
      definePageMeta: () => undefined,
    },
    alias: {
      '~/composables/useCreateProject': { useCreateProject: () => ({ create: jest.fn() }) },
      '~/composables/useProjectRef': { useProjectRef: () => ({ name: ref('Pulse'), load: async () => undefined }) },
      // Passing an API mock exercises the real composable, including its request generations.
      ...(options.get ? {} : { '~/composables/useProjectRepos': { useProjectRepos: () => ({ repos, hasMore, loadingMore, loadFailed, pending, load, loadMore, append }) } }),
    },
    components: {
      ProjectMembersPanel: { render: () => null },
      ProjectInvitesPanel: { render: () => null },
      SettingsKnowledgeCard: { render: () => null },
      PageHeader: { props: ['title'], template: '<header>{{ title }}</header>' },
      Input: { template: '<input />' }, Textarea: { template: '<textarea />' },
      Button: { setup(_props: unknown, { attrs, slots }: { attrs: Record<string, unknown>; slots: { default?: () => unknown } }) { return () => h('button', attrs, slots.default?.() as never) } },
      ErrorState: { template: '<div data-testid="error-state"><button @click="$emit(\'retry\')">common.retry</button></div>' },
      LoadingState: { template: '<div />' }, EmptyState: { props: ['message'], template: '<div>{{ message }}</div>' },
      FleetAddRepoDialog: { props: ['open', 'projects', 'projectSlug'], setup(props: Record<string, unknown>, { attrs }: { attrs: Record<string, unknown> }) { dialogProps.value = props; return () => h('dialog-stub', { 'data-open': String(props.open), onCreated: attrs.onCreated }) } },
      Table: { template: '<table><slot /></table>' }, TableHeader: { template: '<thead><slot /></thead>' }, TableBody: { template: '<tbody><slot /></tbody>' },
      TableRow: { template: '<tr><slot /></tr>' }, TableHead: { template: '<th><slot /></th>' },
      TableCell: { template: '<td><slot /></td>' }, NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
    },
  })
  return { mounted, route, get, repos, load, loadMore, append, dialogProps, shouldFail }
}

describe('Project wizard repositories step', () => {
  test('AC-1 renders one owner/name row per repository', async () => {
    const { mounted } = mountRepos({ read: true, repos: [repo('r1', 'acme', 'app'), repo('r2', 'tools', 'cli')] })
    await flush()
    expect(mounted.find('tr').filter(row => mounted.textOf(row).includes('/'))).toHaveLength(2)
    expect(mounted.text()).toContain('acme/app')
    expect(mounted.text()).toContain('tools/cli')
  })

  test('AC-2 shows the host for a GitLab repository', async () => {
    const { mounted } = mountRepos({ read: true, repos: [repo('r1', 'git', 'tools', 'gitlab', 'git.example.test')] })
    await flush()
    expect(mounted.text()).toContain('git.example.test')
  })

  test('AC-3 and AC-4 gate the repositories request on project read permission', async () => {
    const { mounted, get } = mountRepos({ read: false })
    await flush()
    expect(mounted.text()).toContain('fleet.repos.project.noPermission')
    expect(get).not.toHaveBeenCalledWith('/projects/pulse/fleet/repos')
  })

  test('AC-5 and AC-6 add opens the fixed-project dialog with the expected props', async () => {
    const { mounted, dialogProps } = mountRepos({ read: true, create: true })
    await flush()
    const button = mounted.find('button').find(node => mounted.textOf(node).includes('fleet.repos.project.add'))
    ;(button?.props.onClick as (() => void) | undefined)?.()
    await nextTick()
    expect(dialogProps.value.open).toBe(true)
    expect(dialogProps.value.projectSlug).toBe('pulse')
    expect(dialogProps.value.projects).toEqual([])
  })

  test('AC-7 created dialog event appends a row without another GET', async () => {
    const { mounted, append, get } = mountRepos({ read: true, create: true })
    await flush()
    const added = repo('new', 'acme', 'new-repo')
    const dialog = mounted.one('dialog-stub')
    expect(dialog).toBeDefined()
    if (dialog) (dialog.props.onCreated as ((item: typeof added) => void) | undefined)?.(added)
    await flush()
    expect(append).toHaveBeenCalledWith(added)
    expect(mounted.text()).toContain('acme/new-repo')
    expect(get).toHaveBeenCalledTimes(1)
  })

  test('AC-8 and AC-9 hide Add and show the ask-admin notice without create permission', async () => {
    const { mounted } = mountRepos({ read: true, create: false })
    await flush()
    expect(mounted.text()).toContain('fleet.repos.project.askAdmin')
    expect(mounted.find('button').some(node => mounted.textOf(node).includes('fleet.repos.project.add'))).toBe(false)
  })

  test('a truncated list says so and links to the page that lists the rest', async () => {
    const { mounted } = mountRepos({ read: true, hasMore: true, repos: [repo('r1', 'acme', 'app')] })
    await flush()
    expect(mounted.text()).toContain('fleet.repos.project.more')
    const link = mounted.find('a').find(node => node.props.href === '/pulse/repos')
    expect(link).toBeDefined()
    if (!link) throw new Error('Expected the all-repositories link')
    expect(mounted.textOf(link)).toBe('nav.repositories')
  })

  test('B10: Load more adds the next page of repositories to the step', async () => {
    const { mounted, loadMore } = mountRepos({
      read: true,
      hasMore: true,
      repos: [repo('r1', 'acme', 'app')],
      nextPage: [repo('r101', 'acme', 'later')],
    })
    await flush()
    expect(mounted.text()).not.toContain('acme/later')

    const more = mounted.one('[data-testid="project-wizard-repos-load-more"]')
    expect(more).toBeDefined()
    await (more?.props.onClick as () => Promise<void>)()
    await flush()

    expect(loadMore).toHaveBeenCalledTimes(1)
    expect(mounted.text()).toContain('acme/later')
    // The list is complete now, so the truncation note goes away.
    expect(mounted.text()).not.toContain('fleet.repos.project.more')
  })

  test('D-3: returning to Repositories supersedes pending pagination and allows a fresh Load more', async () => {
    type RepoPage = { records: ReturnType<typeof repo>[]; hasNext: boolean }
    let resolveStale!: (page: RepoPage) => void
    let resolveReload!: (page: RepoPage) => void
    let resolveFresh!: (page: RepoPage) => void
    const get = jest.fn()
      .mockResolvedValueOnce({ records: [repo('r1', 'acme', 'app')], hasNext: true })
      .mockImplementationOnce(() => new Promise<RepoPage>(resolve => { resolveStale = resolve }))
      .mockImplementationOnce(() => new Promise<RepoPage>(resolve => { resolveReload = resolve }))
      .mockImplementationOnce(() => new Promise<RepoPage>(resolve => { resolveFresh = resolve }))
    const { mounted, route } = mountRepos({ read: true, get })
    const more = () => {
      const button = mounted.one('[data-testid="project-wizard-repos-load-more"]')
      if (!button) throw new Error('Expected the Load more button')
      return button
    }
    try {
      await flush()
      const staleRequest = (more().props.onClick as () => Promise<void>)()
      await flush()
      expect(more().props.disabled).toBe(true)

      route.query.step = 'people'
      await flush()
      route.query.step = 'repos'
      await flush()
      expect(get).toHaveBeenCalledTimes(3)
      expect(more().props.disabled).toBe(false)
      // Even if the button is clicked during the first-page reload, no pagination can start.
      await (more().props.onClick as () => Promise<void>)()
      expect(get).toHaveBeenCalledTimes(3)

      resolveReload({ records: [repo('r2', 'acme', 'reloaded')], hasNext: true })
      await flush()
      const freshRequest = (more().props.onClick as () => Promise<void>)()
      await flush()
      expect(get).toHaveBeenCalledTimes(4)
      expect(get).toHaveBeenLastCalledWith('/projects/pulse/fleet/repos', { query: { size: '100', current: '2' } })
      expect(more().props.disabled).toBe(true)

      resolveStale({ records: [repo('stale', 'acme', 'stale')], hasNext: false })
      await staleRequest
      await flush()
      expect(mounted.text()).not.toContain('acme/stale')
      // The superseded request cannot clear the fresh pagination request's loading state either.
      expect(more().props.disabled).toBe(true)
      resolveFresh({ records: [repo('fresh', 'acme', 'fresh')], hasNext: true })
      await freshRequest
      await flush()
      expect(mounted.text()).toContain('acme/reloaded')
      expect(mounted.text()).toContain('acme/fresh')
      expect(mounted.text()).not.toContain('acme/stale')
      expect(more().props.disabled).toBe(false)
    } finally {
      mounted.unmount()
    }
  })

  test('B10: a failed Load more keeps the listed rows and says so', async () => {
    const { mounted, loadMore } = mountRepos({ read: true, hasMore: true, repos: [repo('r1', 'acme', 'app')] })
    loadMore.mockRejectedValueOnce(new Error('nope'))
    await flush()

    const more = mounted.one('[data-testid="project-wizard-repos-load-more"]')
    await (more?.props.onClick as () => Promise<void>)()
    await flush()

    expect(mounted.text()).toContain('fleet.repos.project.loadMoreFailed')
    expect(mounted.text()).toContain('acme/app')
    expect(mounted.one('[data-testid="project-wizard-repos-load-more"]')).toBeDefined()
  })

  test('a complete list shows no truncation note', async () => {
    const { mounted } = mountRepos({ read: true, repos: [repo('r1', 'acme', 'app')] })
    await flush()
    expect(mounted.text()).not.toContain('fleet.repos.project.more')
  })

  test('a project switch closes the add-repository dialog left open for the previous project', async () => {
    const { mounted, dialogProps, route } = mountRepos({ read: true, create: true })
    await flush()
    const button = mounted.find('button').find(node => mounted.textOf(node).includes('fleet.repos.project.add'))
    ;(button?.props.onClick as (() => void) | undefined)?.()
    await flush()
    expect(dialogProps.value.open).toBe(true)

    route.query = { project: 'ops', step: 'repos' }
    await flush()
    expect(dialogProps.value.open).toBe(false)
  })

  test('AC-10 catches rejected initial repository load and shows ErrorState', async () => {
    const { mounted } = mountRepos({ read: true, fail: true })
    await flush()
    expect(mounted.one('[data-testid="error-state"]')).toBeDefined()
    expect(mounted.text()).not.toContain('repos failed')
  })

  test('AC-11 retry reissues the repositories load', async () => {
    const { mounted, load, get, shouldFail } = mountRepos({ read: true, fail: true })
    await flush()
    const retry = mounted.find('button').find(node => mounted.textOf(node).includes('common.retry'))
    shouldFail.value = false
    ;(retry?.props.onClick as (() => void) | undefined)?.()
    await flush()
    expect(load).toHaveBeenCalledTimes(2)
    expect(get).toHaveBeenCalledTimes(2)
  })
})
