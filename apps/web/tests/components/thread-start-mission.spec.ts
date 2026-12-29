import { describe, expect, test, jest } from '@jest/globals'
import * as Vue from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { nuxtUseState } from '../helpers/nuxt-use-state'
import { enI18n } from '../helpers/fleet-harness'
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

async function mount(held = ['fleet.mission.create'], repositories = [{ id: 'r1', name: 'Repo one', provider: 'github' }], inputThread = thread(), options: { records?: Array<{ id: string; name: string; state: string }>; listError?: boolean; reposError?: boolean } = {}) {
  const permissions = { value: { has: (key: string) => held.includes(key) } }
  const list = jest.fn(async () => {
    if (options.listError) throw new Error('missions unavailable')
    return { records: options.records ?? [], total: options.records?.length ?? 0, current: 1, size: 20, hasNext: false, hasPrev: false }
  })
  const loadRepos = jest.fn(async () => { if (options.reposError) throw new Error('repos unavailable') })
  const mounted = mountSfc(webFile('components', 'fleet', 'threads', 'ThreadStartMission.vue'), {
    props: { slug: 'web', thread: inputThread },
    globals: { useState: nuxtUseState(), watch: Vue.watch, onMounted: Vue.onMounted, useI18n: () => enI18n(), useProjectPermissions: () => ({ permissions }) },
    alias: {
      '~/composables/useFleetMissions': { useFleetMissions: () => ({ list }) },
      '~/composables/useProjectRepos': { useProjectRepos: () => ({ repos: Vue.ref(repositories), load: loadRepos }) },
    },
    components: { NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' }, Button: { props: ['disabled'], template: '<button :disabled="disabled"><slot /></button>' } },
  })
  await Vue.nextTick()
  await new Promise(resolve => setImmediate(resolve))
  await Vue.nextTick()
  return { mounted, list, loadRepos }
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

  test('AC-4: includes repository name when a PROJECT thread has multiple worktrees', async () => {
    const result = await mount(['fleet.mission.create'], [
      { id: 'r1', name: 'Repo one', provider: 'github' }, { id: 'r2', name: 'Repo two', provider: 'gitlab' },
    ], thread({ kind: 'PROJECT', worktrees: [worktree('r1'), worktree('r2')] }))
    expect(result.mounted.text()).toContain('Repo one')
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
})
