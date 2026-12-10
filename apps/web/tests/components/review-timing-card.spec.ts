import { describe, expect, test, jest } from '@jest/globals'
import { ref, computed, nextTick } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { uiStubs, enI18n } from '../helpers/fleet-harness'
import type { FleetReviewSettings } from '../../lib/fleet-types'

const settings: FleetReviewSettings = {
  trigger: 'interval', intervalMinutes: 5, githubWebhookUrl: null,
  githubWebhookConfigured: true, webhookBaseUrl: 'https://hooks.example/api',
}

function mount(over: { value?: FleetReviewSettings; permitted?: boolean; result?: { kind: 'saved'; settings: FleetReviewSettings } | { kind: 'pending'; request: object } } = {}) {
  const save = jest.fn(async () => over.result ?? { kind: 'saved' as const, settings: settings })
  const app = mountSfc(webFile('components', 'fleet', 'ReviewTimingCard.vue'), {
    components: uiStubs,
    props: { reviewSettings: over.value ?? settings },
    globals: {
      ref, computed, nextTick,
      useI18n: () => enI18n(),
      useGlobalPermissions: () => ({ permissions: computed(() => ({ has: (key: string) => key === 'fleet.repo.review.configure' && (over.permitted ?? true) })) }),
      useFleetRepos: () => ({ setReviewSettings: save }),
    },
    alias: { '~/composables/useFleetRepos': { useFleetRepos: () => ({ setReviewSettings: save }) } },
  })
  return { app, save }
}

describe('ReviewTimingCard', () => {
  test('AC-2: instant shows the configured backup interval', () => {
    const { app } = mount({ value: { ...settings, trigger: 'instant', intervalMinutes: 17 } })
    expect(app.text()).toContain('Repos still check every 17 minutes as a backup.')
    app.unmount()
  })

  test('AC-8: GitHub webhook URL is copyable text, not a link', () => {
    const url = 'https://hooks.example/api/fleet/webhooks/github'
    const { app } = mount({ value: { ...settings, githubWebhookUrl: url } })
    expect(app.find('a[href]')).toHaveLength(0)
    expect(app.text()).toContain(url)
    expect(app.find('[data-testid="copy-github-webhook-url"]')).toHaveLength(1)
    app.unmount()
  })

  test('AC-9: review timing controls are disabled without permission', () => {
    const { app } = mount({ permitted: false })
    expect(app.find('input').filter((node) => node.props.type === 'radio').every((node) => node.props.disabled === true)).toBe(true)
    expect(app.find('input').find((node) => node.props.type === 'number')?.props.disabled).toBe(true)
    app.unmount()
  })

  test('AC-3: displays the configured GitHub webhook URL', () => {
    const { app } = mount({ value: { ...settings, githubWebhookUrl: 'https://hooks.example/api/fleet/webhooks/github' } })
    expect(app.text()).toContain('https://hooks.example/api/fleet/webhooks/github')
    app.unmount()
  })

  test('AC-4: Instant save sends the selected trigger and backup interval', async () => {
    const { app, save } = mount()
    const radios = app.find('input').filter((node) => node.props.type === 'radio')
    const instant = radios.find((node) => node.props.value === 'instant')
    if (!instant) throw new Error('Instant radio not found')
    ;(instant.props.onChange as () => void)()
    await nextTick()
    const button = app.find('[data-stub="button"]').find((node) => app.textOf(node).includes('Save'))
    if (!button) throw new Error('Save button not found')
    await (button.props.onClick as () => Promise<void>)()
    expect(save).toHaveBeenCalledWith({ trigger: 'instant', intervalMinutes: 5 })
    app.unmount()
  })

  test('AC-5: refuses zero minutes inline and does not save', async () => {
    const { app, save } = mount()
    const input = app.find('input').find((node) => node.props.type === 'number')
    if (!input) throw new Error('Minutes input not found')
    ;(input.props.onInput as (event: { target: { value: string } }) => void)({ target: { value: '0' } })
    await nextTick()
    const button = app.find('[data-stub="button"]').find((node) => app.textOf(node).includes('Save'))
    if (!button) throw new Error('Save button not found')
    await (button.props.onClick as () => Promise<void>)()
    expect(app.text()).toContain('Enter a whole number from 1 to 1440.')
    expect(save).not.toHaveBeenCalled()
    app.unmount()
  })

  test('AC-6: pending approval shows the pending notice', async () => {
    const { app } = mount({ result: { kind: 'pending', request: { id: 'approval', permissionKey: 'fleet.repo.review.configure' } } })
    const button = app.find('[data-stub="button"]').find((node) => app.textOf(node).includes('Save'))
    if (!button) throw new Error('Save button not found')
    await (button.props.onClick as () => Promise<void>)()
    expect(app.text()).toContain('Approval is pending')
    app.unmount()
  })

  test('AC-7: hides Save without the review configuration permission', () => {
    const { app } = mount({ permitted: false })
    expect(app.find('[data-stub="button"]').some((node) => app.textOf(node).includes('Save'))).toBe(false)
    app.unmount()
  })

  test('AC-8: explains that Instant needs a public URL when unavailable', () => {
    const { app } = mount({ value: { ...settings, webhookBaseUrl: null } })
    expect(app.text()).toContain('Instant needs a public webhook URL (FLEET_WEBHOOK_PUBLIC_URL, including /api)')
    app.unmount()
  })

  test('AC-9: explains how to configure the GitHub webhook secret', () => {
    const { app } = mount({ value: { ...settings, githubWebhookConfigured: false } })
    expect(app.text()).toContain('Set GITHUB_APP_WEBHOOK_SECRET to receive GitHub events')
    app.unmount()
  })
})
