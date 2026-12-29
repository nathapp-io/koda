import { describe, expect, test, jest } from '@jest/globals'
import * as Vue from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { nuxtUseState } from '../helpers/nuxt-use-state'
import { enI18n } from '../helpers/fleet-harness'
import { projectPermissionsStub } from '../helpers/permission-nav'
import type { ThreadDetailDto } from '~/lib/thread-types'

const worktree = (repoId: string, latestSpecVersion: number | null = 1) => ({
  id: `wt-${repoId}`, threadId: 't1', repoId, repo: null, feature: 'search', baseRef: 'main',
  specPath: 'spec.md', writtenPaths: [], publishedSha: null, specPublished: false, lastWrite: null,
  stale: false, latestSpecVersion, latestSpecUiImpact: null, mocksAhead: false, mockSkipReason: null,
  uiMockGap: null, prUrl: null, prNumber: null, prError: null, prReviewJobId: null, prReviewError: null,
  handoff: { plan: null, run: null },
})
const thread = (overrides: Partial<ThreadDetailDto> = {}): ThreadDetailDto => ({
  id: 't1', kind: 'REPO', repoId: 'r1', baseRef: 'main', feature: 'search', title: 'Thread title', createdById: 'u1',
  runnerId: null, backend: { kind: 'native' }, status: 'ACTIVE', archivedAt: null, skills: [], maxCostUsd: '5',
  costUsd: '0', tokens: null, specPath: 'spec.md', pendingQuestion: null, session: null, lastActivityAt: '',
  createdAt: '', activeJob: null, sendRefusal: null, worktrees: [worktree('r1')], handoff: { plan: null, run: null },
  preApproval: null, ...overrides,
})

type Record_ = { id: string; name: string; state: string }
type MissionPage_ = { records: Record_[]; hasNext: boolean }

interface MountOptions {
  records?: Record_[]
  listError?: boolean
  reposError?: boolean
  /** The pages the missions list answers, one per `current`; the default is one page of `records`. */
  pages?: MissionPage_[]
  /** The repositories of page two and later: `repositories` is page one. */
  repoPages?: Array<Array<{ id: string; name: string; provider: string }>>
  /** The permissions are still being read when the component mounts. */
  pendingPermissions?: boolean
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 3; i += 1) {
    await Vue.nextTick()
    await new Promise(resolve => setImmediate(resolve))
  }
  await Vue.nextTick()
}

async function mount(held = ['fleet.mission.create'], repositories = [{ id: 'r1', name: 'Repo one', provider: 'github' }], inputThread = thread(), options: MountOptions = {}) {
  const perms = projectPermissionsStub(held, { pending: options.pendingPermissions === true })
  const pages = options.pages ?? [{ records: options.records ?? [], hasNext: false }]
  const list = jest.fn(async (page: number, _threadId?: string) => {
    if (options.listError) throw new Error('missions unavailable')
    const held = pages[Math.min(page, pages.length) - 1]
    return { records: held.records, total: pages.length * held.records.length, current: page, size: 20, hasNext: held.hasNext, hasPrev: page > 1 }
  })
  const repoPages = [repositories, ...(options.repoPages ?? [])]
  const repos = Vue.ref<Array<{ id: string; name: string; provider: string }>>([])
  const hasMore = Vue.ref(false)
  const loadRepos = jest.fn(async () => {
    if (options.reposError) throw new Error('repos unavailable')
    repos.value = [...repoPages[0]]
    hasMore.value = repoPages.length > 1
  })
  const loadMoreRepos = jest.fn(async () => {
    repos.value = [...repos.value, ...(repoPages[1] ?? [])]
    hasMore.value = repoPages.length > 2
  })
  const mounted = mountSfc(webFile('components', 'fleet', 'threads', 'ThreadStartMission.vue'), {
    props: { slug: 'web', thread: inputThread },
    globals: { useState: nuxtUseState(), watch: Vue.watch, onMounted: Vue.onMounted, useI18n: () => enI18n(), useProjectPermissions: () => perms },
    alias: {
      '~/composables/useFleetMissions': { useFleetMissions: () => ({ list }) },
      '~/composables/useProjectRepos': { useProjectRepos: () => ({ repos, hasMore, load: loadRepos, loadMore: loadMoreRepos }) },
    },
    components: { NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' }, Button: { props: ['disabled'], template: '<button :disabled="disabled"><slot /></button>' } },
  })
  await flush()
  return { mounted, list, loadRepos, loadMoreRepos, perms }
}

describe('ThreadStartMission', () => {
  test('AC-1: links to the thread mission form for a GitHub worktree with a stored spec', async () => {
    const result = await mount()
    expect(result.mounted.one('a')?.props.href).toBe('/web/missions/new?thread=t1&repo=r1')
    result.mounted.unmount()
  })

  test('AC-2: disables starting when a worktree has no spec version', async () => {
    const result = await mount(['fleet.mission.create'], undefined, thread({ worktrees: [worktree('r1', null)] }))
    expect(result.mounted.one('button')?.props.disabled).toBe('')
    expect(result.mounted.text()).toContain('This worktree has no saved spec version.')
    result.mounted.unmount()
  })

  test('AC-3: hides controls for GitLab, viewers without create, and archived threads', async () => {
    const gitlab = await mount(['fleet.mission.create'], [{ id: 'r1', name: 'Repo one', provider: 'gitlab' }])
    expect(gitlab.mounted.find('a')).toHaveLength(0)
    gitlab.mounted.unmount()
    const denied = await mount(['fleet.mission.read'])
    expect(denied.mounted.find('a')).toHaveLength(0)
    denied.mounted.unmount()
    const archived = await mount(['fleet.mission.create'], undefined, thread({ archivedAt: '2025-01-01' }))
    expect(archived.mounted.find('a')).toHaveLength(0)
    archived.mounted.unmount()
  })

  test('AC-4: links each GitHub worktree of a PROJECT thread with its own repository name', async () => {
    const result = await mount(['fleet.mission.create'], [
      { id: 'r1', name: 'Repo one', provider: 'github' }, { id: 'r2', name: 'Repo two', provider: 'github' },
    ], thread({ kind: 'PROJECT', worktrees: [worktree('r1'), worktree('r2')] }))
    const links = result.mounted.find('a')
    expect(links).toHaveLength(2)
    expect(links.map(link => link.props.href)).toEqual([
      '/web/missions/new?thread=t1&repo=r1',
      '/web/missions/new?thread=t1&repo=r2',
    ])
    expect(result.mounted.textOf(links[0])).toContain('Repo one')
    expect(result.mounted.textOf(links[1])).toContain('Repo two')
    result.mounted.unmount()
  })

  test('AC-4: a mixed-forge PROJECT thread names and links only its GitHub worktree', async () => {
    const result = await mount(['fleet.mission.create'], [
      { id: 'r1', name: 'Repo one', provider: 'github' }, { id: 'r2', name: 'Repo two', provider: 'gitlab' },
    ], thread({ kind: 'PROJECT', worktrees: [worktree('r1'), worktree('r2')] }))
    const links = result.mounted.find('a')
    expect(links).toHaveLength(1)
    expect(links[0].props.href).toBe('/web/missions/new?thread=t1&repo=r1')
    expect(result.mounted.textOf(links[0])).toContain('Repo one')
    expect(result.mounted.text()).not.toContain('Repo two')
    result.mounted.unmount()
  })

  test('AC-5: reads and links thread missions only with read permission', async () => {
    const records = [{ id: 'm1', name: 'Search', state: 'RUNNING' }]
    const allowed = await mount(['fleet.mission.read'], undefined, thread(), { records })
    expect(allowed.list).toHaveBeenCalledWith(1, 't1')
    expect(allowed.mounted.find('a').some(anchor => anchor.props.href === '/web/missions/m1')).toBe(true)
    allowed.mounted.unmount()
    const denied = await mount(['fleet.mission.create'])
    expect(denied.list).not.toHaveBeenCalled()
    denied.mounted.unmount()
  })

  test('AC-14: repository read failure hides the start control', async () => {
    const result = await mount(['fleet.mission.create'], undefined, thread(), { reposError: true })
    expect(result.mounted.find('a')).toHaveLength(0)
    result.mounted.unmount()
  })

  test('F5: mission list failure has an explicit failure state, not an empty result', async () => {
    const result = await mount(['fleet.mission.read'], undefined, thread(), { listError: true })
    expect(result.mounted.text()).toContain('Could not load missions from this thread.')
    result.mounted.unmount()
  })

  // B3: the permission read fails closed until it answers, so a grant that lands after mount still reads the
  // repositories — checking the keys at mount alone left the start control missing for that viewer.
  test('B3: a create permission granted after mount reads the repositories and shows the start link', async () => {
    const result = await mount(['fleet.mission.create'], undefined, thread(), { pendingPermissions: true })
    expect(result.loadRepos).not.toHaveBeenCalled()
    expect(result.mounted.find('a')).toHaveLength(0)

    result.perms.pending.value = false
    await flush()

    expect(result.loadRepos).toHaveBeenCalledTimes(1)
    expect(result.mounted.one('a')?.props.href).toBe('/web/missions/new?thread=t1&repo=r1')
    result.mounted.unmount()
  })

  // B4: `useProjectRepos.load()` reads one page only; a worktree whose repository is on page two must still be
  // joined to it, or a GitHub repository there is wrongly called unavailable.
  test('B4: joins a worktree to a GitHub repository that is on the second page', async () => {
    const result = await mount(['fleet.mission.create'], [{ id: 'g1', name: 'Gitlab one', provider: 'gitlab' }], thread(), {
      repoPages: [[{ id: 'r1', name: 'Repo one', provider: 'github' }]],
    })
    expect(result.loadRepos).toHaveBeenCalledTimes(1)
    expect(result.loadMoreRepos).toHaveBeenCalledTimes(1)
    expect(result.mounted.one('a')?.props.href).toBe('/web/missions/new?thread=t1&repo=r1')
    result.mounted.unmount()
  })

  // B5: the thread's mission history stops at the newest 20 unless the pages after it can be read.
  test('B5: mission history pages past the newest 20, keeping the thread filter', async () => {
    const first = Array.from({ length: 20 }, (_, index) => ({
      id: `m${index + 1}`, name: `Mission ${index + 1}`, state: 'RUNNING',
    }))
    const result = await mount(['fleet.mission.read'], undefined, thread(), {
      pages: [{ records: first, hasNext: true }, { records: [{ id: 'm21', name: 'Mission 21', state: 'COMPLETED' }], hasNext: false }],
    })
    expect(result.list).toHaveBeenCalledWith(1, 't1')
    expect(result.mounted.find('a')).toHaveLength(20)
    const more = result.mounted.one('[data-testid="thread-missions-more"]')
    expect(more).toBeDefined()

    ;(more?.props.onClick as () => void)()
    await flush()

    expect(result.list).toHaveBeenLastCalledWith(2, 't1')
    expect(result.mounted.find('a').some(anchor => anchor.props.href === '/web/missions/m21')).toBe(true)
    expect(result.mounted.find('a')).toHaveLength(21)
    expect(result.mounted.one('[data-testid="thread-missions-more"]')).toBeUndefined()
    result.mounted.unmount()
  })
})
