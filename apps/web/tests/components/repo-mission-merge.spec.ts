import { describe, test, expect, jest } from '@jest/globals'
import * as Vue from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { uiStubs } from '../helpers/fleet-harness'
import { ref } from 'vue'
import enLocale from '../../i18n/locales/en.json'
import zhLocale from '../../i18n/locales/zh.json'
import type { FleetRepo } from '../../lib/fleet-types'

const repo = (over: Partial<FleetRepo> = {}): FleetRepo => ({
  id: 'r1', projectId: 'p', provider: 'github', owner: 'org', name: 'repo', defaultBranch: 'main',
  githubInstallationId: '7', autoReview: false, autoReviewProfiles: [], autoReviewMaxCostUsd: '1.0000',
  autoReviewEnabledById: null, autoReviewEnabledByType: null, autoReviewEnabledAt: null,
  fixTrustDetectedChecks: false, fixAllowUnprotected: false, createdAt: '', ...over,
})

function mounted(options: { permitted?: boolean; outcome?: 'saved' | 'pending'; fail?: unknown; current?: FleetRepo } = {}) {
  const saved = { ...repo(), missionMerge: true }
  const patch = jest.fn(async () => {
    if (options.fail) throw options.fail
    return options.outcome === 'saved' ? { kind: 'saved', repo: saved } : { kind: 'pending', request: { id: 'ap1' } }
  })
  const app = mountSfc(webFile('components', 'fleet', 'RepoMissionMerge.vue'), {
    components: uiStubs, props: { repo: options.current ?? repo() },
    globals: {
      ref, computed: Vue.computed, useI18n: () => ({ t: (key: string) => key }),
      useGlobalPermissions: () => ({ permissions: { value: { has: (key: string) => key === 'fleet.repo.mission.merge' && (options.permitted ?? true) } } }),
    },
    alias: {
      '~/composables/useApi': { extractApiError: (err: unknown) => err instanceof Error ? err.message : 'API error' },
      '~/composables/useFleetRepos': { useFleetRepos: () => ({ setMissionMerge: patch }) },
    },
  })
  return { app, patch, saved }
}

describe('FleetRepoMissionMerge', () => {
  test('AC-1/AC-2: renders off by default and on from missionMerge', () => {
    const off = mounted()
    expect(off.app.one('[data-stub="switch"]')?.props.checked).toBe(false)
    off.app.unmount()
    const on = mounted({ current: repo({ missionMerge: true }) })
    expect(on.app.one('[data-stub="switch"]')?.props.checked).toBe(true)
    on.app.unmount()
  })

  test('AC-3: disables without the global mission merge key', () => {
    const m = mounted({ permitted: false })
    expect(m.app.one('[data-stub="switch"]')?.props.disabled).toBe(true)
    m.app.unmount()
  })

  test('AC-4/AC-5: enabling calls the API and emits the saved repository', async () => {
    const m = mounted({ outcome: 'saved' })
    await (m.app.one('[data-stub="switch"]')?.props['onUpdate:checked'] as (v: boolean) => Promise<void>)(true)
    expect(m.patch).toHaveBeenCalledWith('r1', { enabled: true })
    expect(m.app.emitted('saved')).toEqual([[m.saved]])
    m.app.unmount()
  })

  test('AC-6/AC-7: pending is noticed and API errors are shown', async () => {
    const pending = mounted()
    await (pending.app.one('[data-stub="switch"]')?.props['onUpdate:checked'] as (v: boolean) => Promise<void>)(true)
    expect(pending.app.text()).toContain('fleet.repos.missionMerge.pending')
    pending.app.unmount()
    const failed = mounted({ fail: new Error('denied by policy') })
    await (failed.app.one('[data-stub="switch"]')?.props['onUpdate:checked'] as (v: boolean) => Promise<void>)(true)
    expect(failed.app.one('[role="alert"]')).toBeDefined()
    expect(failed.app.text()).toContain('denied by policy')
    failed.app.unmount()
  })

  test('AC-12: mission merge copy exists in both locales and explains merge consequences', () => {
    const en = (enLocale as { fleet: { repos: { missionMerge: Record<string, string> } } }).fleet.repos.missionMerge
    const zh = (zhLocale as { fleet: { repos: { missionMerge: Record<string, string> } } }).fleet.repos.missionMerge
    for (const locale of [en, zh]) for (const key of ['label', 'hint', 'pending']) expect(locale[key]?.trim().length).toBeGreaterThan(0)
    expect(en.hint).toMatch(/reviewed mission pull requests.*without a person/i)
    expect(en.hint).toMatch(/default branch.*deploy/i)
    expect(en.hint).toMatch(/does not affect running missions/i)
  })
})
