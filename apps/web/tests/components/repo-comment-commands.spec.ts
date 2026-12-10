import { describe, expect, test, jest } from '@jest/globals'
import { computed, nextTick, ref } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { uiStubs, enI18n } from '../helpers/fleet-harness'
import type { FleetRepo } from '../../lib/fleet-types'

const repo = (over: Partial<FleetRepo> = {}): FleetRepo => ({
  id: 'repo-1', projectId: 'project-1', provider: 'github', owner: 'acme', name: 'app', host: '', defaultBranch: 'main',
  githubInstallationId: '7', autoReview: false, autoReviewProfiles: [], autoReviewMaxCostUsd: '1',
  autoReviewEnabledById: null, autoReviewEnabledByType: null, autoReviewEnabledAt: null,
  fixTrustDetectedChecks: false, fixAllowUnprotected: false, ruleOverride: null, gitlab: null, createdAt: '',
  commentCommands: false, commentCommandsEnabledAt: null, ...over,
})

function mount(options: { current?: FleetRepo; permitted?: boolean; result?: unknown } = {}) {
  const patch = jest.fn(async () => options.result ?? { kind: 'saved', repo: repo({ commentCommands: true }) })
  const app = mountSfc(webFile('components', 'fleet', 'RepoCommentCommands.vue'), {
    components: uiStubs,
    props: { repo: options.current ?? repo() },
    globals: {
      ref, computed, nextTick,
      useI18n: () => enI18n(),
      useGlobalPermissions: () => ({ permissions: computed(() => ({ has: (key: string) => key === 'fleet.repo.review.configure' && (options.permitted ?? true) })) }),
      useFleetRepos: () => ({ setCommentCommands: patch }),
    },
    alias: { '~/composables/useFleetRepos': { useFleetRepos: () => ({ setCommentCommands: patch }) } },
  })
  return { app, patch }
}

describe('RepoCommentCommands', () => {
  test('AC-1: false repo renders switch off', () => {
    const { app } = mount()
    expect(app.one('[data-stub="switch"]')?.props.checked).toBe(false)
    app.unmount()
  })

  test('AC-2: enabling saves comment commands through the API', async () => {
    const { app, patch } = mount()
    ;(app.one('[data-stub="switch"]')?.props['onUpdate:checked'] as (value: boolean) => Promise<void>)(true)
    await nextTick()
    expect(patch).toHaveBeenCalledWith('repo-1', { enabled: true })
    app.unmount()
  })

  test('AC-3: enabled repo displays its enabled-at date', () => {
    const { app } = mount({ current: repo({ commentCommands: true, commentCommandsEnabledAt: '2026-12-10T12:30:00.000Z' }) })
    expect(app.text()).toContain('Dec 10, 2026')
    app.unmount()
  })

  test('AC-4: setup note names both forge webhook events', () => {
    const { app } = mount()
    expect(app.text()).toContain('Issue comments')
    expect(app.text()).toContain('Comments')
    app.unmount()
  })

  test('AC-5: permission denial disables switch', () => {
    const { app } = mount({ permitted: false })
    expect(app.one('[data-stub="switch"]')?.props.disabled).toBe(true)
    app.unmount()
  })
})
