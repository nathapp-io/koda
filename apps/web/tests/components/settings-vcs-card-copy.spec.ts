import { describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { mountSfc, webFile, type FakeNode, type Mounted } from '../helpers/mount-sfc'
import { i18nStub, uiStubs } from '../helpers/fleet-harness'
import * as apiModule from '../../composables/useApi'

// Renders the radio group as an element that exposes the selection it was given.
const radioGroupStub = {
  props: ['modelValue'],
  setup(props: { modelValue?: string }, { slots, attrs }: { slots: Record<string, (() => unknown) | undefined>; attrs: Record<string, unknown> }) {
    return () => Vue.h('x-radio-group', { ...attrs, 'data-selected': props.modelValue ?? '' }, slots.default?.() as never)
  },
}

// R3-48: spacing, the stored sync mode, the interval in minutes, sync buttons gated on a connection,
// and a note that points at the fleet repos.
const card = webFile('components', 'SettingsVcsCard.vue')
const connection = (over: Record<string, unknown> = {}) => ({
  provider: 'github', repoOwner: 'acme', repoName: 'app', syncMode: 'polling', pollingIntervalMs: 600000, allowedAuthors: [], ...over,
})

function mountCard(conn: unknown, patch = jest.fn(async () => ({}))): { app: Mounted; patch: jest.Mock } {
  const app = mountSfc(card, {
    props: { connection: conn },
    components: { ...uiStubs, RadioGroup: radioGroupStub },
    alias: { '~/composables/useApi': apiModule },
    globals: {
      useApi: () => ({ $api: { post: jest.fn(async () => ({})), patch, delete: jest.fn(async () => undefined) } }),
      useRoute: () => ({ params: { project: 'web' } }),
      useI18n: () => i18nStub(),
      useAppToast: () => ({ success: jest.fn(), error: jest.fn() }),
      useConfirm: () => ({ confirm: jest.fn(async () => false) }),
    },
  })
  return { app, patch }
}

const buttonFor = (app: Mounted, key: string): FakeNode | undefined =>
  app.find('[data-stub="button"]').find(node => app.textOf(node).includes(key))

describe('SettingsVcsCard copy and gating (R3-48)', () => {
  test('every field sits in its own form item, so its label is spaced from the field above', () => {
    const { app } = mountCard(connection())
    // provider, owner, repo, token, sync mode, polling interval, authors
    expect(app.find('[data-stub="form-item"]')).toHaveLength(7)
    app.unmount()
  })

  test('the stored sync mode is the selected one', () => {
    const { app } = mountCard(connection({ syncMode: 'polling' }))
    const radios = app.find('[data-testid="syncMode"]')[0]
    expect(radios.props['data-selected']).toBe('polling')
    app.unmount()
  })

  test('a connection with no usable sync mode defaults the selection to off', () => {
    const { app } = mountCard(connection({ syncMode: 'bogus' }))
    expect(app.find('[data-testid="syncMode"]')[0].props['data-selected']).toBe('off')
    app.unmount()
  })

  test('the polling interval is shown in minutes, not milliseconds', () => {
    const { app } = mountCard(connection({ pollingIntervalMs: 600000 }))
    const interval = app.find('[data-testid="pollingInterval"]')[0]
    // The element stub keeps the template's attribute name; the real Input maps it to its modelValue prop.
    expect(interval.props['model-value']).toBe(10)
    app.unmount()
  })

  test('saving converts the minutes back to the API milliseconds', async () => {
    const { app, patch } = mountCard(connection({ pollingIntervalMs: 600000 }))
    const form = app.one('form') as FakeNode
    await (form.props.onSubmit as (event: { preventDefault: () => void }) => Promise<void>)({ preventDefault: jest.fn() })
    await new Promise(resolve => setImmediate(resolve))
    expect(patch).toHaveBeenCalledWith('/projects/web/vcs', expect.objectContaining({ syncMode: 'polling', pollingIntervalMs: 600000 }))
    app.unmount()
  })

  test('Sync Now and Sync PR Status stay disabled until a connection exists', () => {
    const none = mountCard(null)
    expect(buttonFor(none.app, 'vcs.form.syncNow')?.props.disabled).toBe(true)
    expect(buttonFor(none.app, 'vcs.form.syncPr')?.props.disabled).toBe(true)
    none.app.unmount()

    const saved = mountCard(connection())
    expect(buttonFor(saved.app, 'vcs.form.syncNow')?.props.disabled).toBe(false)
    expect(buttonFor(saved.app, 'vcs.form.syncPr')?.props.disabled).toBe(false)
    saved.app.unmount()
  })

  test('a one-line note links to the fleet repos page', () => {
    const { app } = mountCard(connection())
    const link = app.find('[data-stub="nuxt-link"]').find(node => String(node.props.to) === '/web/fleet')
    expect(link).toBeDefined()
    app.unmount()
  })

  // Follow-up: the interval only matters for polling, so unrelated saves are not blocked by it.
  test('a webhook connection saves even with an empty interval field and a stored interval above the old maximum', async () => {
    const { app, patch } = mountCard(connection({ syncMode: 'webhook', pollingIntervalMs: 2592000000 }))
    await ((app.one('form') as FakeNode).props.onSubmit as (event: { preventDefault: () => void }) => Promise<void>)({ preventDefault: jest.fn() })
    await new Promise(resolve => setImmediate(resolve))
    expect(patch).toHaveBeenCalledWith('/projects/web/vcs', expect.objectContaining({ syncMode: 'webhook' }))
    expect((patch.mock.calls[0]?.[1] as { pollingIntervalMs?: unknown }).pollingIntervalMs).toBeUndefined()
    app.unmount()
  })

  test('polling with a stored interval above the old maximum still saves (the API only sets a one-minute floor)', async () => {
    const { app, patch } = mountCard(connection({ syncMode: 'polling', pollingIntervalMs: 2592000000 }))
    await ((app.one('form') as FakeNode).props.onSubmit as (event: { preventDefault: () => void }) => Promise<void>)({ preventDefault: jest.fn() })
    await new Promise(resolve => setImmediate(resolve))
    expect(patch).toHaveBeenCalledWith('/projects/web/vcs', expect.objectContaining({ pollingIntervalMs: 2592000000 }))
    app.unmount()
  })

  test('the interval input keeps the field blur handler, so the field validates when left', () => {
    const { app } = mountCard(connection({ syncMode: 'polling' }))
    const interval = app.find('[data-testid="pollingInterval"]')[0]
    expect(typeof interval.props.onBlur).toBe('function')
    app.unmount()
  })
})
