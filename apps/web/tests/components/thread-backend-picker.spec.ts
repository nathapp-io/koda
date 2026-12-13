import { describe, expect, test } from '@jest/globals'
import * as Vue from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { offeredModels, pickBackend } from '../helpers/thread-picker'
import { enLocale } from '../helpers/fleet-harness'
import zhLocale from '../../i18n/locales/zh.json'
import type { AgentChoice } from '~/lib/thread-create';

const file = webFile('components', 'fleet', 'threads', 'BackendPicker.vue')

type Tree = Record<string, unknown>

/** A `t` that resolves against a real locale tree, so an assertion sees the copy a browser would. */
function localeI18n(messages: Tree) {
  const lookup = (key: string): unknown =>
    key.split('.').reduce<unknown>((node, part) => (node as Tree | undefined)?.[part], messages)
  return {
    t: (key: string): string => {
      const value = lookup(key)
      return typeof value === 'string' ? value : key
    },
    te: (): boolean => true,
  }
}

const en = localeI18n(enLocale)
const zh = localeI18n(zhLocale as Tree)

const mountPicker = (props: Record<string, unknown>, globals: Record<string, unknown> = {}) => mountSfc(file, {
  props,
  globals: { useI18n: () => en, ...globals },
})

/** One agent option as `eligibleAgents` produces it. */
const choice = (agent: AgentChoice['agent'], over: Partial<AgentChoice> = {}): AgentChoice => ({
  agent,
  available: true,
  reason: null,
  models: [],
  efforts: agent === 'native' ? ['low', 'medium', 'high', 'xhigh'] : [],
  offers: [{ models: over.models ?? [], efforts: over.efforts ?? [] }],
  ...over,
})

function find(app: Mounted, selector: string): FakeNode {
  const node = app.one(selector)
  if (!node) throw new Error(`Missing picker control ${selector}`)
  return node
}

async function click(app: Mounted, testId: string): Promise<void> {
  const button = find(app, `[data-testid="thread-new-${testId}"]`)
  ;(button.props.onClick as () => void)()
  await Vue.nextTick()
}

const native = choice('native', { models: ['vendor/foo', 'other/bar'] })
const claude = choice('claude', { models: ['claude-sonnet-4-5', 'claude-opus-4'], efforts: ['low', 'high'] })
const props = { agents: [native, claude], agent: 'native', model: 'vendor/foo', effort: 'xhigh' }

function efforts(app: Mounted) {
  return app.find('option', find(app, '[data-testid="thread-new-effort"]')).map(option => option.props.value)
}

describe('BackendPicker', () => {
  test('renders available agents and explains disabled choices in both locales', () => {
    const agents = [
      native, claude,
      choice('codex', { available: false, reason: 'notLoggedIn' }),
      choice('cursor', { available: false, reason: 'notInstalled' }),
    ]
    const app = mountPicker({ ...props, agents })
    const agentGroup = find(app, '[data-testid="thread-new-agent"]')
    expect(agentGroup.props['aria-label']).toBe('Coding agent')
    const buttons = app.find('button', agentGroup)
    expect(buttons.map(b => b.props['data-agent'])).toEqual(['native', 'claude', 'codex', 'cursor'])
    expect(buttons.map(b => b.props.disabled)).toEqual([false, false, true, true])
    expect(app.text()).toContain('Not logged in')
    expect(app.text()).toContain('Not installed')
    app.unmount()

    const chinese = mountPicker({ ...props, agents }, { useI18n: () => zh })
    expect(chinese.text()).toContain('未登录')
    chinese.unmount()
  })

  test('native offers Auto and all real IDs, with the fixed effort choices', async () => {
    const app = mountPicker(props)
    expect(offeredModels(app)).toEqual(['', 'vendor/foo', 'other/bar'])
    expect(efforts(app)).toEqual(['', 'low', 'medium', 'high', 'xhigh'])
    await pickBackend(app, { model: '', effort: '' })
    expect(app.emitted('update:agent')).toEqual([['native']])
    expect(app.emitted('update:model')).toEqual([['']])
    expect(app.emitted('update:effort')).toEqual([['']])
    app.unmount()
  })

  test('search filters by provider or model without mutating the agent selection', async () => {
    const app = mountPicker(props)
    await click(app, 'picker')
    const search = find(app, '[data-testid="thread-new-search"]').props.onInput as (e: unknown) => void
    for (const text of ['VENDOR', 'Foo']) {
      search({ target: { value: text } })
      await Vue.nextTick()
      expect(offeredModels(app)).toEqual(['', 'vendor/foo'])
    }
    search({ target: { value: 'missing' } })
    await Vue.nextTick()
    expect(app.text()).toContain('No matching models')
    await click(app, 'cancel')
    expect(offeredModels(app)).toEqual(['', 'vendor/foo', 'other/bar'])
    expect(app.emitted('update:model')).toHaveLength(0)
    app.unmount()
  })

  test('stages an ACP switch with its own model/effort list, then applies or cancels atomically', async () => {
    const app = mountPicker(props)
    await click(app, 'picker')
    ;(find(app, '[data-agent="claude"]').props.onClick as () => void)()
    await Vue.nextTick()
    expect(offeredModels(app)).toEqual(['', ...claude.models])
    expect(efforts(app)).toEqual(['', 'low', 'high'])
    expect(find(app, '[data-model=""]').props['aria-pressed']).toBe(true)
    await click(app, 'cancel')
    expect(app.emitted('update:agent')).toHaveLength(0)
    expect(offeredModels(app)).toEqual(['', ...native.models])
    await pickBackend(app, { agent: 'claude', model: 'claude-opus-4', effort: 'high' })
    expect(app.emitted('update:agent')).toEqual([['claude']])
    expect(app.emitted('update:model')).toEqual([['claude-opus-4']])
    expect(app.emitted('update:effort')).toEqual([['high']])
    app.unmount()
  })

  test('changing model only offers efforts supported on the same runner and clears an incompatible effort', async () => {
    const codex = choice('codex', {
      models: ['a', 'b'], efforts: ['high', 'low'],
      offers: [{ models: ['a'], efforts: ['low'] }, { models: ['b'], efforts: ['high'] }],
    })
    const app = mountPicker({ agents: [codex], agent: 'codex', model: 'a', effort: 'low' })
    expect(efforts(app)).toEqual(['', 'low'])
    await click(app, 'picker')
    ;(find(app, '[data-model="b"]').props.onClick as () => void)()
    await Vue.nextTick()
    expect(efforts(app)).toEqual(['', 'high'])
    await click(app, 'apply')
    expect(app.emitted('update:agent')).toEqual([['codex']])
    expect(app.emitted('update:model')).toEqual([['b']])
    expect(app.emitted('update:effort')).toEqual([['']])
    app.unmount()
  })

  test('ready ACP with no catalog can still use Auto and choose effort', async () => {
    const app = mountPicker({ ...props, agents: [native, { ...claude, models: [] }], agent: 'claude', model: '', effort: '' })
    expect(app.text()).toContain('This agent has no model list')
    expect(offeredModels(app)).toEqual([''])
    await pickBackend(app, { effort: 'low' })
    expect(app.emitted('update:model')).toEqual([['']])
    expect(app.emitted('update:effort')).toEqual([['low']])
    app.unmount()
  })

  test('native with no available model cannot apply even on Auto', () => {
    const app = mountPicker({ ...props, agents: [choice('native')], model: '' })
    expect(app.text()).toContain('No online enabled runner offers a model')
    expect(offeredModels(app)).toEqual([])
    expect(find(app, '[data-testid="thread-new-apply"]').props.disabled).toBe(true)
    app.unmount()
  })

  test('runner changes invalidate an unavailable selection until the user chooses again', async () => {
    const app = mountPicker(props)
    await click(app, 'picker')
    app.setProps({ agents: [{ ...native, models: ['other/bar'] }] })
    await Vue.nextTick()
    expect(find(app, '[data-testid="thread-new-apply"]').props.disabled).toBe(true)
    expect(app.text()).toContain('Your selection is no longer available')
    await click(app, 'apply')
    expect(app.emitted('update:model')).toHaveLength(0)
    await pickBackend(app, { model: 'other/bar' })
    expect(app.emitted('update:model')).toEqual([['other/bar']])
    app.unmount()
  })
})
