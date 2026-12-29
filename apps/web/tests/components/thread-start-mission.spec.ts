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

async function mount(held = ['fleet.mission.create'], repositories = [{ id: 'r1', name: 'Repo one', provider: 'github' }], inputThread = thread()) {
  const permissions = { value: { has: (key: string) => held.includes(key) } }
  const list = jest.fn(async () => ({ records: [], total: 0, current: 1, size: 20, hasNext: false, hasPrev: false }))
  const mounted = mountSfc(webFile('components', 'fleet', 'threads', 'ThreadStartMission.vue'), {
    props: { slug: 'web', thread: inputThread },
    globals: { useState: nuxtUseState(), watch: Vue.watch, onMounted: Vue.onMounted, useI18n: () => enI18n(), useProjectPermissions: () => ({ permissions }) },
    alias: {
      '~/composables/useFleetMissions': { useFleetMissions: () => ({ list }) },
      '~/composables/useProjectRepos': { useProjectRepos: () => ({ repos: Vue.ref(repositories), load: jest.fn(async () => undefined) }) },
    },
    components: { NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' }, Button: { props: ['disabled'], template: '<button :disabled="disabled"><slot /></button>' } },
  })
  await Vue.nextTick()
  await new Promise(resolve => setImmediate(resolve))
  await Vue.nextTick()
  return { mounted, list }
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
})
