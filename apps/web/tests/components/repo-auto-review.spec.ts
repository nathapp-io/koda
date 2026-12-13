import { describe, test, expect, jest } from '@jest/globals'
import * as Vue from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { uiStubs } from '../helpers/fleet-harness'
import { h, ref } from 'vue'
import { useField } from 'vee-validate'
import enLocale from '../../i18n/locales/en.json'
import zhLocale from '../../i18n/locales/zh.json'
import type { FleetRepo } from '../../lib/fleet-types'

const repo = (over: Partial<FleetRepo> = {}): FleetRepo => ({
  id: 'r1', projectId: 'p', provider: 'github', owner: 'org', name: 'repo', defaultBranch: 'main',
  githubInstallationId: '7', autoReview: false, autoReviewProfiles: [], autoReviewMaxCostUsd: '1.0000',
  autoReviewEnabledById: null, autoReviewEnabledByType: null, autoReviewEnabledAt: null, fixTrustDetectedChecks: false, createdAt: '', ...over,
})
const fieldStub = {
  props: ['name'],
  setup(props: { name: string }, { slots }: { slots: Record<string, ((arg: unknown) => unknown) | undefined> }) {
    const field = useField(props.name)
    return () => h('div', [
      slots.default?.({ componentField: { name: props.name, modelValue: field.value.value, 'onUpdate:modelValue': field.handleChange, onBlur: field.handleBlur } }) as never,
      field.errorMessage.value ? h('span', field.errorMessage.value) : null,
    ])
  },
}

const mounted = (options: { saved?: boolean; permitted?: boolean; fail?: unknown; current?: FleetRepo; settings?: import('../../lib/fleet-types').FleetReviewSettings; secret?: unknown; secretRequest?: () => Promise<unknown>; projectView?: boolean; credentialAllowed?: boolean } = {}) => {
  const patch = jest.fn(async () => { if (options.fail) throw options.fail; return options.saved ? { ...repo(), autoReview: true } : { permissionKey: 'fleet.repo.review.configure' } })
  const post = jest.fn(() => options.secretRequest ? options.secretRequest() : Promise.resolve(options.secret ?? { url: 'https://hooks.example/fleet/webhooks/gitlab/r1', secret: 'secret-once' }))
  const api = { patch, post }
  const app = mountSfc(webFile('components', 'fleet', 'RepoAutoReview.vue'), {
    components: { ...uiStubs, FormField: fieldStub }, props: { projectView: options.projectView, repo: options.current ?? repo(), reviewSettings: options.settings ?? { trigger: 'interval', intervalMinutes: 5, webhookBaseUrl: 'https://hooks.example', githubWebhookUrl: null, githubWebhookConfigured: false } },
    globals: {
      ref, computed: Vue.computed, useI18n: () => ({ t: (key: string, values?: Record<string, unknown>) => key === 'fleet.repos.reviewTiming.followDefault' ? `Follow default (${String(values?.trigger ?? '')})` : key === 'fleet.repos.reviewTiming.everyMinutes' ? `Every ${String(values?.minutes ?? '')} minutes` : key }),
      useGlobalPermissions: () => ({ permissions: { value: { has: (key: string) => key === 'fleet.repo.credentials.update' ? options.credentialAllowed ?? true : options.permitted ?? true } } }),
      useApi: () => ({ $api: api }),
    },
    alias: { '~/composables/useApi': { extractApiError: (err: unknown) => err instanceof Error ? err.message : 'API error' } },
  })
  return { app, patch, post }
}

describe('FleetRepoAutoReview', () => {
  test('English and Chinese define the same auto-review keys (AC-13)', () => {
    const en = (enLocale as Record<string, unknown>).fleet as Record<string, unknown>
    const zh = (zhLocale as Record<string, unknown>).fleet as Record<string, unknown>
    const enKeys = Object.keys(en.repos && (en.repos as Record<string, unknown>).autoReview as Record<string, unknown>).sort()
    const zhKeys = Object.keys(zh.repos && (zh.repos as Record<string, unknown>).autoReview as Record<string, unknown>).sort()
    expect(enKeys.length).toBeGreaterThan(0)
    expect(zhKeys).toEqual(enKeys)
  })
  test('R3-36: a short visible label names the switch', () => {
    const { app } = mounted()
    expect(app.text()).toContain('fleet.repos.autoReview.label'); app.unmount()
  })
  test('lists stored profiles when enabled (AC-4)', () => {
    const { app } = mounted({ current: repo({ autoReview: true, autoReviewProfiles: ['native-ds', 'review'] }) })
    expect(app.text()).toContain('native-ds'); expect(app.text()).toContain('review'); app.unmount()
  })
  test('switch is permission-disabled and enabled repo edit opens settings (AC-3, AC-7)', async () => {
    const { app } = mounted({ permitted: false })
    expect(app.one('[data-stub="switch"]')?.props.disabled).toBe(true); app.unmount()
    const edit = mounted({ current: repo({ autoReview: true, autoReviewProfiles: ['native-ds'], autoReviewMaxCostUsd: '2.5000' }) })
    const button = edit.app.find('[data-stub="button"]')[0]
    ;(button.props.onClick as () => void)(); await Vue.nextTick()
    expect(edit.app.text()).toContain('fleet.repos.autoReview.title')
    expect(edit.app.find('[data-stub="input"]').map((input) => input.props.modelValue)).toEqual(['native-ds', '2.5'])
    edit.app.unmount()
  })
  test('submits trimmed custom profiles and numeric max cost (AC-5)', async () => {
    const { app, patch } = mounted({ saved: true })
    ;(app.one('[data-stub="switch"]')?.props['onUpdate:checked'] as (value: boolean) => void)(true)
    await Vue.nextTick()
    const inputs = app.find('[data-stub="input"]')
    ;(inputs[0].props['onUpdate:modelValue'] as (value: string) => void)('native-ds, review')
    ;(inputs[1].props['onUpdate:modelValue'] as (value: string) => void)('2.5')
    await Vue.nextTick()
    const form = app.one('form')
    await (form?.props.onSubmit as (event: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => undefined })
    expect(patch).toHaveBeenCalledWith('/fleet/repos/r1/auto-review', { enabled: true, profiles: ['native-ds', 'review'], maxCostUsd: 2.5 })
    app.unmount()
  })
  test('rejects zero max cost without calling API (AC-6)', async () => {
    const { app, patch } = mounted()
    ;(app.one('[data-stub="switch"]')?.props['onUpdate:checked'] as (value: boolean) => void)(true)
    await Vue.nextTick()
    const inputs = app.find('[data-stub="input"]')
    ;(inputs[1].props['onUpdate:modelValue'] as (value: string) => void)('0')
    await Vue.nextTick()
    const form = app.one('form')
    await (form?.props.onSubmit as (event: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => undefined })
    expect(patch).not.toHaveBeenCalled()
    expect(app.text()).toContain('fleet.repos.autoReview.maxCostInvalid')
    app.unmount()
  })
  test('enable gesture opens dialog without patching; pending off retains persisted checked prop and notice (AC-11)', async () => {
    const enabling = mounted()
    ;(enabling.app.one('[data-stub="switch"]')?.props['onUpdate:checked'] as (v: boolean) => void)(true); await Vue.nextTick()
    expect(enabling.app.text()).toContain('fleet.repos.autoReview.title'); expect(enabling.patch).not.toHaveBeenCalled(); enabling.app.unmount()
    const onRepo = repo({ autoReview: true })
    const pending = mounted({ current: onRepo })
    await (pending.app.one('[data-stub="switch"]')?.props['onUpdate:checked'] as (v: boolean) => Promise<void>)(false)
    await Vue.nextTick()
    expect(pending.patch).toHaveBeenCalledWith('/fleet/repos/r1/auto-review', { enabled: false })
    expect(pending.app.one('[data-stub="switch"]')?.props.checked).toBe(true)
    expect(pending.app.text()).toContain('fleet.repos.autoReview.pending'); pending.app.unmount()
  })
  test('AC-1: inherited timing is selected and labelled with the instance interval', async () => {
    const { app } = mounted({ current: repo({ autoReview: true }), settings: { trigger: 'interval', intervalMinutes: 5, webhookBaseUrl: null, githubWebhookUrl: null, githubWebhookConfigured: false } })
    ;(app.find('[data-stub="button"]')[0].props.onClick as () => void)(); await Vue.nextTick()
    expect(app.text()).toContain('Follow default (Every 5 minutes)')
    expect(app.text()).toContain('Every 5 minutes')
    expect(app.one('[data-testid="review-trigger"]')?.props.value).toBe('default')
    app.unmount()
  })
  test('Follow default labels the instance interval despite a saved instant repo override', async () => {
    const { app } = mounted({ current: repo({ autoReview: true, autoReviewTrigger: 'instant' }), settings: { trigger: 'interval', intervalMinutes: 5, webhookBaseUrl: null, githubWebhookUrl: null, githubWebhookConfigured: false } })
    ;(app.find('[data-stub="button"]')[0].props.onClick as () => void)(); await Vue.nextTick()
    const defaultOption = app.find('option').find((option) => option.props.value === 'default')
    expect(defaultOption && app.textOf(defaultOption)).toBe('Follow default (Every 5 minutes)')
    expect(app.one('[data-testid="review-trigger"]')?.props.value).toBe('instant')
    app.unmount()
  })
  test.each([
    ['AC-2', 'interval', 30, 'interval', 30],
    ['AC-3', 'instant', null, 'instant', null],
    ['AC-4', 'default', 'instant', null, null],
  ])('%s: changed timing sends both override fields', async (_ac, choice, initialTrigger, expectedTrigger, expectedMinutes) => {
    const { app, patch } = mounted({ saved: true, current: repo({ autoReview: true, autoReviewTrigger: initialTrigger as 'interval' | 'instant' | null, autoReviewIntervalMinutes: initialTrigger === 'interval' ? 10 : null }) })
    ;(app.find('[data-stub="button"]')[0].props.onClick as () => void)(); await Vue.nextTick()
    const trigger = app.one('[data-testid="review-trigger"]')
    ;(trigger?.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: choice } })
    await Vue.nextTick()
    if (choice === 'interval') {
      const minuteInput = app.find('[data-stub="input"]').find((input) => input.props.type === 'number')
      ;(minuteInput?.props['onUpdate:modelValue'] as (value: string) => void)('30')
    }
    const form = app.one('form')
    await (form?.props.onSubmit as (event: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => undefined })
    expect(patch).toHaveBeenCalledWith('/fleet/repos/r1/auto-review', expect.objectContaining({ trigger: expectedTrigger, intervalMinutes: expectedMinutes }))
    app.unmount()
  })
  test('AC-5: saved effective instant timing shows GitLab webhook URL despite unsaved selection', async () => {
    const { app } = mounted({ current: repo({ provider: 'gitlab', autoReview: true, autoReviewTrigger: 'instant', autoReviewIntervalMinutes: null }) })
    ;(app.find('[data-stub="button"]')[0].props.onClick as () => void)(); await Vue.nextTick()
    ;(app.one('[data-testid="review-trigger"]')?.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: 'interval' } }); await Vue.nextTick()
    expect(app.text()).toContain('https://hooks.example/fleet/webhooks/gitlab/r1')
    app.unmount()
  })
  test('project automation keeps GitLab credential management in Admin', async () => {
    const { app } = mounted({ projectView: true, credentialAllowed: true, current: repo({ provider: 'gitlab', autoReview: true, autoReviewTrigger: 'instant' }) })
    ;(app.find('[data-stub="button"]')[0].props.onClick as () => void)()
    await Vue.nextTick()
    expect(app.one('[data-testid="review-trigger"]')).toBeDefined()
    expect(app.text()).not.toContain('https://hooks.example')
    expect(app.text()).not.toContain('fleet.repos.reviewTiming.createSecret')
    app.unmount()
  })
  test('AC-6: creates and displays one-time secret with copy control', async () => {
    const { app, post } = mounted({ current: repo({ provider: 'gitlab', autoReview: true, autoReviewTrigger: 'instant' }) })
    ;(app.find('[data-stub="button"]')[0].props.onClick as () => void)(); await Vue.nextTick()
    const create = app.find('[data-stub="button"]').find((button) => app.textOf(button).includes('fleet.repos.reviewTiming.createSecret'))
    await (create?.props.onClick as () => Promise<void>)()
    expect(post).toHaveBeenCalledWith('/fleet/repos/r1/gitlab-webhook-secret', {})
    expect(app.text()).toContain('secret-once')
    expect(app.text()).toContain('fleet.repos.reviewTiming.copySecret')
    app.unmount()
  })
  test('AC-7: creating the GitLab secret changes the button to rotate without reloading', async () => {
    const { app } = mounted({ current: repo({ provider: 'gitlab', autoReview: true, autoReviewTrigger: 'instant', gitlabWebhookSecretSet: false }) })
    ;(app.find('[data-stub="button"]')[0].props.onClick as () => void)(); await Vue.nextTick()
    const create = app.find('[data-stub="button"]').find((button) => app.textOf(button).includes('fleet.repos.reviewTiming.createSecret'))
    await (create?.props.onClick as () => Promise<void>)()
    expect(app.text()).toContain('fleet.repos.reviewTiming.regenerateSecret')
    expect(app.text()).not.toContain('fleet.repos.reviewTiming.createSecret')
    app.unmount()
  })

  test('AC-7: an existing GitLab hook secret offers regeneration', async () => {
    const { app } = mounted({ current: repo({ provider: 'gitlab', autoReview: true, autoReviewTrigger: 'instant', gitlabWebhookSecretSet: true }) })
    ;(app.find('[data-stub="button"]')[0].props.onClick as () => void)(); await Vue.nextTick()
    expect(app.text()).toContain('fleet.repos.reviewTiming.regenerateSecret')
    app.unmount()
  })
  test('AC-8: approval marker shows pending without revealing a secret', async () => {
    const { app } = mounted({ current: repo({ provider: 'gitlab', autoReview: true, autoReviewTrigger: 'instant' }), secret: { permissionKey: 'fleet.repo.credentials.update' } })
    ;(app.find('[data-stub="button"]')[0].props.onClick as () => void)(); await Vue.nextTick()
    const create = app.find('[data-stub="button"]').find((button) => app.textOf(button).includes('fleet.repos.reviewTiming.createSecret'))
    await (create?.props.onClick as () => Promise<void>)()
    expect(app.text()).toContain('fleet.repos.reviewTiming.pendingSecret')
    expect(app.text()).toContain('fleet.repos.reviewTiming.createSecret')
    expect(app.text()).not.toContain('secret-once')
    app.unmount()
  })
  test('AC-9: GitHub repo never shows the secret control', async () => {
    const gitlab = mounted({ current: repo({ provider: 'gitlab', autoReview: true, autoReviewTrigger: 'instant' }) })
    ;(gitlab.app.find('[data-stub="button"]')[0].props.onClick as () => void)(); await Vue.nextTick()
    expect(gitlab.app.text()).toContain('fleet.repos.reviewTiming.createSecret'); gitlab.app.unmount()
    const github = mounted({ current: repo({ autoReview: true, autoReviewTrigger: 'instant' }) })
    ;(github.app.find('[data-stub="button"]')[0].props.onClick as () => void)(); await Vue.nextTick()
    expect(github.app.text()).not.toContain('fleet.repos.reviewTiming.createSecret')
    github.app.unmount()
  })
  test('secret setup control is hidden without fleet.repo.credentials.update', async () => {
    const { app } = mounted({ credentialAllowed: false, current: repo({ provider: 'gitlab', autoReview: true, autoReviewTrigger: 'instant' }) })
    ;(app.find('[data-stub="button"]')[0].props.onClick as () => void)(); await Vue.nextTick()
    expect(app.text()).not.toContain('fleet.repos.reviewTiming.createSecret')
    app.unmount()
  })
  test('AC-10: closing and reopening clears the returned secret', async () => {
    const { app } = mounted({ current: repo({ provider: 'gitlab', autoReview: true, autoReviewTrigger: 'instant' }) })
    ;(app.find('[data-stub="button"]')[0].props.onClick as () => void)(); await Vue.nextTick()
    const create = app.find('[data-stub="button"]').find((button) => app.textOf(button).includes('fleet.repos.reviewTiming.createSecret'))
    await (create?.props.onClick as () => Promise<void>)()
    app.one('[data-stub="dialog"]')?.props['onUpdate:open']?.(false); await Vue.nextTick()
    ;(app.find('[data-stub="button"]')[0].props.onClick as () => void)(); await Vue.nextTick()
    expect(app.text()).not.toContain('secret-once')
    app.unmount()
  })
  test('AC-10: a response from a closed dialog session cannot reveal its secret after reopen', async () => {
    let resolveSecret!: (value: unknown) => void
    const { app } = mounted({ current: repo({ provider: 'gitlab', autoReview: true, autoReviewTrigger: 'instant' }), secretRequest: () => new Promise((resolve) => { resolveSecret = resolve }) })
    ;(app.find('[data-stub="button"]')[0].props.onClick as () => void)(); await Vue.nextTick()
    const create = app.find('[data-stub="button"]').find((button) => app.textOf(button).includes('fleet.repos.reviewTiming.createSecret'))
    const pendingRequest = (create?.props.onClick as () => Promise<void>)()
    await Vue.nextTick()
    app.one('[data-stub="dialog"]')?.props['onUpdate:open']?.(false); await Vue.nextTick()
    ;(app.find('[data-stub="button"]')[0].props.onClick as () => void)(); await Vue.nextTick()
    resolveSecret({ url: 'https://hooks.example/fleet/webhooks/gitlab/r1', secret: 'stale-session-secret' })
    await pendingRequest; await Vue.nextTick()
    expect(app.text()).not.toContain('stale-session-secret')
    app.unmount()
  })
  test('AC-11: untouched timing preserves the exact legacy auto-review body', async () => {
    const { app, patch } = mounted({ saved: true })
    ;(app.one('[data-stub="switch"]')?.props['onUpdate:checked'] as (value: boolean) => void)(true); await Vue.nextTick()
    const inputs = app.find('[data-stub="input"]')
    ;(inputs[0].props['onUpdate:modelValue'] as (value: string) => void)('native-ds, review')
    ;(inputs[1].props['onUpdate:modelValue'] as (value: string) => void)('2.5')
    await (app.one('form')?.props.onSubmit as (event: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => undefined })
    expect(patch).toHaveBeenCalledWith('/fleet/repos/r1/auto-review', { enabled: true, profiles: ['native-ds', 'review'], maxCostUsd: 2.5 })
    app.unmount()
  })
  /**
   * B6: a repo already on an interval override opens the dialog with that choice selected, so the minutes
   * input is visible without touching the select. Editing only those minutes is a timing edit: sending no
   * timing field at all silently discarded it.
   */
  test('B6: editing only the minutes of a saved interval override sends both timing fields', async () => {
    const { app, patch } = mounted({ saved: true, current: repo({ autoReview: true, autoReviewTrigger: 'interval', autoReviewIntervalMinutes: 5 }) })
    ;(app.find('[data-stub="button"]')[0].props.onClick as () => void)(); await Vue.nextTick()
    expect(app.one('[data-testid="review-trigger"]')?.props.value).toBe('interval')
    const minuteInput = app.find('[data-stub="input"]').find((input) => input.props.type === 'number')
    ;(minuteInput?.props['onUpdate:modelValue'] as (value: string) => void)('30')
    await Vue.nextTick()
    await (app.one('form')?.props.onSubmit as (event: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => undefined })
    expect(patch).toHaveBeenCalledWith('/fleet/repos/r1/auto-review', expect.objectContaining({ trigger: 'interval', intervalMinutes: 30 }))
    app.unmount()
  })
  test('B6: an interval override the admin never edited still sends no timing fields', async () => {
    const { app, patch } = mounted({ saved: true, current: repo({ autoReview: true, autoReviewTrigger: 'interval', autoReviewIntervalMinutes: 5 }) })
    ;(app.find('[data-stub="button"]')[0].props.onClick as () => void)(); await Vue.nextTick()
    // The minutes input is the number one; the profiles field is the plain text input beside it.
    const profiles = app.find('[data-stub="input"]').find((input) => input.props.type !== 'number' && input.props.inputmode !== 'decimal')
    ;(profiles?.props['onUpdate:modelValue'] as (value: string) => void)('native-ds')
    await (app.one('form')?.props.onSubmit as (event: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => undefined })
    const body = patch.mock.calls[0][1] as Record<string, unknown>
    expect(body).not.toHaveProperty('trigger')
    expect(body).not.toHaveProperty('intervalMinutes')
    app.unmount()
  })
  test('B6: an edited minute outside 1..1440 is refused inline, before any request', async () => {
    const { app, patch } = mounted({ saved: true, current: repo({ autoReview: true, autoReviewTrigger: 'interval', autoReviewIntervalMinutes: 5 }) })
    ;(app.find('[data-stub="button"]')[0].props.onClick as () => void)(); await Vue.nextTick()
    const minuteInput = app.find('[data-stub="input"]').find((input) => input.props.type === 'number')
    ;(minuteInput?.props['onUpdate:modelValue'] as (value: string) => void)('0')
    await Vue.nextTick()
    await (app.one('form')?.props.onSubmit as (event: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => undefined })
    expect(patch).not.toHaveBeenCalled()
    expect(app.text()).toContain('fleet.repos.reviewTiming.intervalInvalid')
    app.unmount()
  })
  test('switch-off API refusal is visible outside dialog (AC-12)', async () => {
    const { app } = mounted({ current: repo({ autoReview: true }), fail: new Error('denied by policy') })
    await (app.one('[data-stub="switch"]')?.props['onUpdate:checked'] as (v: boolean) => Promise<void>)(false); await Vue.nextTick()
    expect(app.text()).toContain('denied by policy'); expect(app.find('[role="alert"]')).toHaveLength(1); app.unmount()
  })
})
