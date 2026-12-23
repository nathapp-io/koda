import { describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import type { FleetFlowDto } from '~/lib/fleet-flows'

// R3-3 follow-up: a flows list cached in Nuxt state by an earlier user must not show to a user who
// cannot read flows. The cache is seeded here the way a previous session would leave it.
const flow = { id: 'f1', projectId: 'p1', repoId: 'r1', threadId: 't1', entry: 'THREAD', createdBy: { type: 'USER', id: 'u1' }, branch: 'main', specSha: 'sha', pinnedRunnerId: null, roles: { reviewer: 'r', supervisor: 's' }, costCapUsd: '9', spentUsd: '1', state: 'RUNNING', approval: null, uiMockGap: null, uiMockGapAcked: false, stopReason: null, stopDetail: null, endedAt: null, createdAt: '', features: [], url: '' } as unknown as FleetFlowDto

/** A useState that hands back the same seeded ref for every key, as Nuxt does for one cached key. */
const seededUseState = () => (_key: string, _init: () => unknown) => Vue.ref([flow])
/** thread-grow-in-place US-015: a REPO thread's published spec is its worktree's (`worktrees[0].specPublished`). */
const worktree = { id: 'tw1', threadId: 't1', repoId: 'r1', repo: 'acme/app', feature: 'f-min', baseRef: 'main', specPath: '.nax/features/f-min/spec.md', writtenPaths: [], publishedSha: 'sha', mocksAhead: false, mockSkipReason: null, uiMockGap: null, latestSpecUiImpact: null, specPublished: true, lastWrite: null, stale: false, prUrl: null, prNumber: null, prError: null, prReviewJobId: null, prReviewError: null, handoff: { plan: null, run: null } }
const thread = { id: 't1', kind: 'REPO', repoId: 'r1', baseRef: 'main', feature: 'f-min', title: 'Thread', createdById: 'u1', runnerId: null, backend: { kind: 'native' }, status: 'ACTIVE', archivedAt: null, skills: [], maxCostUsd: '5', costUsd: '0', tokens: null, specPath: '.nax/features/f-min/spec.md', pendingQuestion: null, session: null, lastActivityAt: '', createdAt: '', activeJob: null, sendRefusal: null, worktrees: [worktree], handoff: { plan: null, run: null }, preApproval: null }
const noRead = { permissions: { value: { has: (key: string) => key === 'fleet.flow.create' } } }
const read = { permissions: { value: { has: (key: string) => key === 'fleet.flow.read' || key === 'fleet.flow.create' } } }

describe('cached flows are not shown without fleet.flow.read (R3-3 follow-up)', () => {
  test('ThreadFlowsPanel renders nothing from a cached list when the user cannot read flows', () => {
    const mounted = mountSfc(webFile('components', 'fleet', 'threads', 'ThreadFlowsPanel.vue'), {
      props: { slug: 'web', threadId: 't1' },
      components: { NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' } },
      globals: { useState: seededUseState(), onMounted: Vue.onMounted, watch: Vue.watch, useI18n: () => enI18n(), useProjectPermissions: () => noRead, useFleetFlows: () => ({ list: jest.fn(async () => ({ records: [] })) }) },
      alias: { '~/composables/useFleetFlows': { useFleetFlows: () => ({ list: jest.fn(async () => ({ records: [] })) }) } },
    })
    expect(mounted.text()).toBe('')
    expect(mounted.find('[data-testid="thread-flows-panel"]')).toHaveLength(0)
    mounted.unmount()
  })

  test('ThreadStartFlow does not treat a cached live flow as blocking when the user cannot read flows', () => {
    const toast = toastRecorder()
    const mounted = mountSfc(webFile('components', 'fleet', 'threads', 'ThreadStartFlow.vue'), {
      props: { slug: 'web', thread },
      globals: { useState: seededUseState(), watch: Vue.watch, onMounted: Vue.onMounted, useI18n: () => enI18n(), useProjectPermissions: () => noRead, useAppToast: () => toast },
      alias: {
        '~/composables/useFleetFlows': { useFleetFlows: () => ({ list: jest.fn(async () => ({ records: [] })) }) },
        '~/composables/useAuth': { useAuth: () => ({ user: Vue.ref({ id: 'u2' }) }) },
        '~/composables/useApi': { extractApiError: String },
        '~/composables/useAppToast': { useAppToast: () => toast },
      },
      components: { ...uiStubs, FleetThreadsThreadStartFlowDialog: { props: ['open', 'thread', 'viewerId'], template: '<div />' } },
    })
    expect(mounted.text()).not.toContain('A flow is already active for this thread.')
    mounted.unmount()
  })

  test('control: a user who can read flows is blocked by the live flow it lists', () => {
    const toast = toastRecorder()
    const mounted = mountSfc(webFile('components', 'fleet', 'threads', 'ThreadStartFlow.vue'), {
      props: { slug: 'web', thread },
      globals: { useState: seededUseState(), watch: Vue.watch, onMounted: Vue.onMounted, useI18n: () => enI18n(), useProjectPermissions: () => read, useAppToast: () => toast },
      alias: {
        '~/composables/useFleetFlows': { useFleetFlows: () => ({ list: jest.fn(async () => ({ records: [] })) }) },
        '~/composables/useAuth': { useAuth: () => ({ user: Vue.ref({ id: 'u2' }) }) },
        '~/composables/useApi': { extractApiError: String },
        '~/composables/useAppToast': { useAppToast: () => toast },
      },
      components: { ...uiStubs, FleetThreadsThreadStartFlowDialog: { props: ['open', 'thread', 'viewerId'], template: '<div />' } },
    })
    expect(mounted.text()).toContain('A flow is already active for this thread.')
    mounted.unmount()
  })
})
