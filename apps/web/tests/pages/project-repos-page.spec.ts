import { describe, expect, test } from '@jest/globals'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import * as Vue from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'

const root = path.join(__dirname, '../..')
const source = (file: string) => readFileSync(path.join(root, file), 'utf8')

describe('project repositories page', () => {
  test('AC-4 to AC-7: requests and renders project repos with their actions', async () => {
    const get = jest.fn().mockResolvedValue({ records: [
      { id: 'r1', provider: 'github', owner: 'acme', name: 'app', host: 'github.com', defaultBranch: 'main', autoReview: true },
      { id: 'r2', provider: 'gitlab', owner: 'git', name: 'tools', host: 'git.example.test', defaultBranch: 'trunk', autoReview: false },
    ], hasNext: false })
    const wrap = (tag: string) => ({ setup: (_props: unknown, { slots }: { slots: Record<string, (() => unknown) | undefined> }) => () => Vue.h(tag, slots.default?.() as never) })
    const app = mountSfc(webFile('pages', '[project]', 'repos.vue'), {
      globals: {
        useI18n: () => ({ t: (key: string) => key }),
        useRoute: () => ({ params: { project: 'koda' } }),
        useProjectPermissions: () => ({ permissions: Vue.ref({ has: (key: string) => key === 'fleet.repo.read' }) }),
        useGlobalPermissions: () => ({ permissions: Vue.ref({ has: () => false }) }),
        useApi: () => ({ $api: { get } }),
      },
      components: {
        PageHeader: wrap('header'), Button: wrap('button'), LoadingState: 'loading-state',
        ErrorState: 'error-state', EmptyState: wrap('empty-state'),
        Table: wrap('table'), TableHeader: wrap('thead'), TableBody: wrap('tbody'),
        TableRow: wrap('tr'), TableHead: wrap('th'), TableCell: wrap('td'),
        NuxtLink: { props: ['to'], setup: (props: { to: string }, { slots }: { slots: { default?: () => unknown } }) => () => Vue.h('a', { href: props.to }, slots.default?.() as never) },
        FleetAddRepoDialog: { render: () => null },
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
  test('loads the permission-gated project list at the shared page size', () => {
    const composable = source('composables/useProjectRepos.ts')
    expect(composable).toContain("`/projects/${encodeURIComponent(slug)}/fleet/repos`")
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
