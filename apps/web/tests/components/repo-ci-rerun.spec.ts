import { describe, test, expect, jest } from '@jest/globals'
import * as Vue from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { uiStubs } from '../helpers/fleet-harness'
import { ref } from 'vue'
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

function mounted(options: { permitted?: boolean; allowed?: boolean; outcome?: 'saved' | 'pending'; fail?: unknown; current?: FleetRepo } = {}) {
  const saved = { ...repo(), ciRerun: true }
  const patch = jest.fn(async () => {
    if (options.fail) throw options.fail
    return options.outcome === 'saved' ? { kind: 'saved', repo: saved } : { kind: 'pending', request: { id: 'ap1' } }
  })
  const props: Record<string, unknown> = { repo: options.current ?? repo() }
  // An absent `allowed` prop is the admin page's rendering: only the options that name one pass it.
  if ('allowed' in options) props.allowed = options.allowed
  const app = mountSfc(webFile('components', 'fleet', 'RepoCiRerun.vue'), {
    components: uiStubs, props,
    globals: {
      ref, computed: Vue.computed, useI18n: () => ({ t: (key: string) => key }),
      useGlobalPermissions: () => ({ permissions: { value: { has: (key: string) => key === 'fleet.repo.ci.rerun' && (options.permitted ?? true) } } }),
    },
    alias: {
      '~/composables/useApi': { extractApiError: (err: unknown) => err instanceof Error ? err.message : 'API error' },
      '~/composables/useFleetRepos': { useFleetRepos: () => ({ setCiRerun: patch }) },
    },
  })
  return { app, patch, saved }
}

describe('RepoCiRerun', () => {
  test('AC-1: enabling calls PATCH /fleet/repos/<id>/ci-rerun with enabled true', async () => {
    const patch = jest.fn(async () => repo({ ciRerun: true }))
    ;(globalThis as Record<string, unknown>).useApi = () => ({ $api: { patch } })
    const store = useFleetRepos()
    await store.setCiRerun('r1', { enabled: true })
    expect(patch).toHaveBeenCalledWith('/fleet/repos/r1/ci-rerun', { enabled: true })
    delete (globalThis as Record<string, unknown>).useApi

    const m = mounted({ outcome: 'saved' })
    await (m.app.one('[data-stub="switch"]')?.props['onUpdate:checked'] as (v: boolean) => Promise<void>)(true)
    expect(m.patch).toHaveBeenCalledWith('r1', { enabled: true })
    m.app.unmount()
  })
  test('AC-2: emits the repository returned by the save', async () => {
    const m = mounted({ outcome: 'saved' })
    await (m.app.one('[data-stub="switch"]')?.props['onUpdate:checked'] as (v: boolean) => Promise<void>)(true)
    expect(m.app.emitted('saved')).toEqual([[m.saved]])
    m.app.unmount()
  })
  test('AC-3: pending approval reports notice and switch remains off', async () => {
    const m = mounted()
    const sw = m.app.one('[data-stub="switch"]')
    await (sw?.props['onUpdate:checked'] as (v: boolean) => Promise<void>)(true)
    expect(m.app.text()).toContain('fleet.repos.ciRerun.pending')
    expect(sw?.props.checked).toBe(false)
    m.app.unmount()
  })
  test('AC-4: displays extracted API error in an alert', async () => {
    const m = mounted({ fail: new Error('Actions permission missing') })
    await (m.app.one('[data-stub="switch"]')?.props['onUpdate:checked'] as (v: boolean) => Promise<void>)(true)
    expect(m.app.one('[role="alert"]')).toBeDefined()
    expect(m.app.text()).toContain('Actions permission missing')
    m.app.unmount()
  })
  test('AC-5: disabled without the rerun key', () => {
    const m = mounted({ permitted: false })
    expect(m.app.one('[data-stub="switch"]')?.props.disabled).toBe(true)
    m.app.unmount()
  })
  test('B2: enabled without an allowed prop when the administrator holds the global rerun key', () => {
    // The admin page renders the switch with no `allowed` prop at all: the global permission decides.
    const m = mounted({ permitted: true })
    expect(m.app.one('[data-stub="switch"]')?.props.disabled).toBe(false)
    m.app.unmount()
  })
  test('B2: an explicit allowed prop decides over the global permission', () => {
    const denied = mounted({ permitted: true, allowed: false })
    expect(denied.app.one('[data-stub="switch"]')?.props.disabled).toBe(true)
    denied.app.unmount()
    const granted = mounted({ permitted: false, allowed: true })
    expect(granted.app.one('[data-stub="switch"]')?.props.disabled).toBe(false)
    granted.app.unmount()
  })
  test('the CI rerun hint is translated in both locales and explains the opt-in', () => {
    const en = (enLocale as { fleet: { repos: { ciRerun: Record<string, string> } } }).fleet.repos.ciRerun
    const zh = (zhLocale as { fleet: { repos: { ciRerun: Record<string, string> } } }).fleet.repos.ciRerun
    for (const locale of [en, zh]) for (const key of ['label', 'hint', 'pending']) expect(locale[key]?.trim().length).toBeGreaterThan(0)
    expect(en.label).toBe('Rerun CI after a timeout')
    expect(en.hint).toMatch(/GitHub Actions.*failed jobs once/i)
    expect(en.hint).toMatch(/CI minutes/i)
    expect(en.hint).toMatch(/Actions: write/i)
  })
})
