import { describe, test, expect, jest } from '@jest/globals'
import * as Vue from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode } from '../helpers/mount-sfc'
import { uiStubs } from '../helpers/fleet-harness'
import type { FleetRepo } from '../../lib/fleet-types'
import { useFleetRepos } from '../../composables/useFleetRepos'
import enLocale from '../../i18n/locales/en.json'
import zhLocale from '../../i18n/locales/zh.json'

const repo = (over: Partial<FleetRepo> = {}): FleetRepo => ({
  id: 'r1', projectId: 'p', provider: 'github', owner: 'org', name: 'repo', defaultBranch: 'main',
  githubInstallationId: '7', autoReview: false, autoReviewProfiles: [], autoReviewMaxCostUsd: '1.0000',
  autoReviewEnabledById: null, autoReviewEnabledByType: null, autoReviewEnabledAt: null,
  fixTrustDetectedChecks: false, fixAllowUnprotected: false, createdAt: '', ...over,
})
function required(node: FakeNode | undefined, name: string): FakeNode {
  if (!node) throw new Error(`Expected ${name}`)
  return node
}

function mounted(options: { permitted?: boolean; current?: FleetRepo; outcome?: 'saved' | 'pending'; fail?: unknown } = {}) {
  const patch = jest.fn(async () => {
    if (options.fail) throw options.fail
    return options.outcome === 'pending' ? { kind: 'pending', request: { id: 'a1' } } : { kind: 'saved', repo: repo({ releaseWatch: true }) }
  })
  const app = mountSfc(webFile('components', 'fleet', 'RepoReleaseWatch.vue'), {
    components: uiStubs, props: { repo: options.current ?? repo() },
    globals: { ref: Vue.ref, computed: Vue.computed, useI18n: () => ({ t: (key: string) => key }),
      useGlobalPermissions: () => ({ permissions: Vue.ref({ has: (key: string) => key === 'fleet.repo.release.watch' && (options.permitted ?? true) }) }) },
    alias: { '~/composables/useApi': { extractApiError: (e: unknown) => e instanceof Error ? e.message : 'API error' }, '~/composables/useFleetRepos': { useFleetRepos: () => ({ setReleaseWatch: patch }) } },
  })
  return { app, patch }
}

describe('RepoReleaseWatch', () => {
  test('AC-1: enabling PATCHes enabled true', async () => {
    const m = mounted()
    await (m.app.one('[data-stub="switch"]')?.props['onUpdate:checked'] as (v: boolean) => Promise<void>)(true)
    expect(m.patch).toHaveBeenCalledWith('r1', { enabled: true })
    m.app.unmount()
  })
  test('AC-2: days are hidden while off and show the stored number while on', () => {
    const off = mounted()
    expect(off.app.one('input')).toBeUndefined()
    off.app.unmount()
    const m = mounted({ current: repo({ releaseWatch: true, releaseWatchDays: 14 }) })
    expect(m.app.one('input')?.props.value).toBe('14')
    m.app.unmount()
  })
  test('re-enabling restores the stored days after an unsaved edit', async () => {
    const current = repo({ releaseWatch: true, releaseWatchDays: 7 })
    const m = mounted({ current })
    ;(required(m.app.one('input'), 'days input').props.onInput as (event: { target: { value: string } }) => void)({ target: { value: '14' } })
    await Vue.nextTick()
    expect(m.app.one('input')?.props.value).toBe('14')

    m.app.setProps({ repo: { ...current, releaseWatch: false } })
    await Vue.nextTick()
    expect(m.app.one('input')).toBeUndefined()
    m.app.setProps({ repo: { ...current, releaseWatch: true } })
    await Vue.nextTick()
    expect(m.app.one('input')?.props.value).toBe('7')
    expect(m.patch).not.toHaveBeenCalled()
    m.app.unmount()
  })
  test('a changed stored threshold replaces an unsaved edit', async () => {
    const current = repo({ releaseWatch: true, releaseWatchDays: 7 })
    const m = mounted({ current })
    ;(required(m.app.one('input'), 'days input').props.onInput as (event: { target: { value: string } }) => void)({ target: { value: '14' } })
    await Vue.nextTick()
    expect(m.app.one('input')?.props.value).toBe('14')

    m.app.setProps({ repo: { ...current, releaseWatchDays: 21 } })
    await Vue.nextTick()
    expect(m.app.one('input')?.props.value).toBe('21')
    expect(m.patch).not.toHaveBeenCalled()
    m.app.unmount()
  })
  test('an unrelated repository refresh preserves an unsaved edit', async () => {
    const current = repo({ releaseWatch: true, releaseWatchDays: 7 })
    const m = mounted({ current })
    ;(required(m.app.one('input'), 'days input').props.onInput as (event: { target: { value: string } }) => void)({ target: { value: '14' } })
    m.app.setProps({ repo: { ...current, name: 'renamed' } })
    await Vue.nextTick()
    expect(m.app.one('input')?.props.value).toBe('14')
    expect(m.patch).not.toHaveBeenCalled()
    m.app.unmount()
  })
  test('AC-3: Save 14 sends enabled and days', async () => {
    const m = mounted({ current: repo({ releaseWatch: true, releaseWatchDays: 7 }) })
    const input = required(m.app.one('input'), 'days input')
    ;(input.props.onInput as (event: { target: { value: string } }) => void)({ target: { value: '14' } })
    const button = required(m.app.find('[data-stub="button"]').find(n => m.app.textOf(n) === 'common.save'), 'Save button')
    await (button.props.onClick as () => Promise<void>)()
    expect(m.patch).toHaveBeenCalledWith('r1', { enabled: true, days: 14 })
    m.app.unmount()
  })
  test.each([0, 91])('AC-4: invalid day %i errors without request', async (days) => {
    const m = mounted({ current: repo({ releaseWatch: true }) })
    ;(required(m.app.one('input'), 'days input').props.onInput as (event: { target: { value: string } }) => void)({ target: { value: String(days) } })
    const button = required(m.app.find('[data-stub="button"]').find(n => m.app.textOf(n) === 'common.save'), 'Save button')
    await (button.props.onClick as () => Promise<void>)()
    expect(m.patch).not.toHaveBeenCalled()
    expect(m.app.one('[role="alert"]')).toBeDefined()
    m.app.unmount()
  })
  test('AC-5: switch and field are disabled without permission', () => {
    const m = mounted({ permitted: false, current: repo({ releaseWatch: true }) })
    expect(m.app.one('[data-stub="switch"]')?.props.disabled).toBe(true)
    expect(m.app.one('input')?.props.disabled).toBe(true)
    m.app.unmount()
  })
  test('AC-6: pending approval gives notice and leaves switch off', async () => {
    const m = mounted({ outcome: 'pending' })
    const sw = required(m.app.one('[data-stub="switch"]'), 'release-watch switch')
    await (sw.props['onUpdate:checked'] as (v: boolean) => Promise<void>)(true)
    expect(m.app.text()).toContain('fleet.repos.releaseWatch.pending')
    expect(sw.props.checked).toBe(false)
    m.app.unmount()
  })
  test('AC-7: API refusal is displayed', async () => {
    const m = mounted({ fail: new Error('refused') })
    await (m.app.one('[data-stub="switch"]')?.props['onUpdate:checked'] as (v: boolean) => Promise<void>)(true)
    expect(m.app.one('[role="alert"]')).toBeDefined()
    expect(m.app.text()).toContain('refused')
    m.app.unmount()
  })
  test('release-watch copy is present in both locales', () => {
    const english = (enLocale as { fleet: { repos: { releaseWatch: Record<string, string> } } }).fleet.repos.releaseWatch
    const chinese = (zhLocale as { fleet: { repos: { releaseWatch: Record<string, string> } } }).fleet.repos.releaseWatch
    for (const locale of [english, chinese]) {
      for (const key of ['label', 'days', 'hint', 'pending', 'invalidDays']) expect(locale[key]?.trim()).toBeTruthy()
    }
    expect(english.label).toBe('Report unreleased work')
    expect(english.days).toBe('Days to wait')
    expect(english.hint).toMatch(/never releases or deploys/i)
  })
  test('AC-8: API composable calls the release-watch route', async () => {
    const patch = jest.fn(async () => repo())
    ;(globalThis as Record<string, unknown>).useApi = () => ({ $api: { patch } })
    const store = useFleetRepos()
    await store.setReleaseWatch('r1', { enabled: true, days: 14 })
    expect(patch).toHaveBeenCalledWith('/fleet/repos/r1/release-watch', { enabled: true, days: 14 })
    delete (globalThis as Record<string, unknown>).useApi
  })
})
