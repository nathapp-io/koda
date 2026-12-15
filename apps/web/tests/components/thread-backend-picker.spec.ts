import { describe, expect, test } from '@jest/globals'
import * as Vue from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { offeredModels, pickBackend } from '../helpers/thread-picker'
import { enLocale } from '../helpers/fleet-harness'
import zhLocale from '../../i18n/locales/zh.json'
import { eligibleAgents } from '~/lib/thread-create'
import type { AgentChoice } from '~/lib/thread-create'
import type { FleetRunnerSummary } from '~/lib/fleet-types';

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

const nativeChoice = (models: string[], configured?: string[]): AgentChoice => {
  const runner: FleetRunnerSummary = {
    id: 'catalog-runner', name: 'mac-1', os: 'linux', arch: 'x64', labels: [], enabled: true, online: true,
    profiles: [], threadBackends: { native: configured ?? [], nativeCatalog: models, acp: [] },
  }
  const produced = eligibleAgents([runner], 'REPO').find(option => option.agent === 'native')
  if (!produced) throw new Error('eligibleAgents did not produce the native choice')
  return produced
}

const groupHeadings = (app: Mounted): string[] => app.find('h3').map(node => app.textOf(node))

function efforts(app: Mounted) {
  return app.find('option', find(app, '[data-testid="thread-new-effort"]')).map(option => option.props.value)
}

describe('BackendPicker', () => {
  test('AC-6: Auto is first, followed by configured heading and configured model', () => {
    const produced = nativeChoice(['anthropic/c', 'openai/a', 'zai/b'], ['openai/a'])
    const app = mountPicker({ agents: [produced], agent: 'native', model: '', effort: '' })
    expect(offeredModels(app)).toEqual(['', 'openai/a', 'anthropic/c', 'zai/b'])
    expect(groupHeadings(app)).toEqual(['Configured', 'anthropic', 'zai'])
    app.unmount()
  })

  test('AC-7: native provider groups follow configured in sorted provider order', () => {
    const produced = nativeChoice(['anthropic/c', 'openai/a', 'zai/b'], ['openai/a'])
    const app = mountPicker({ agents: [produced], agent: 'native', model: '', effort: '' })
    expect(groupHeadings(app)).toEqual(['Configured', 'anthropic', 'zai'])
    app.unmount()
  })

  test('AC-8: configured model is rendered once and omitted from provider groups', () => {
    const produced = nativeChoice(['anthropic/c', 'openai/a', 'zai/b'], ['openai/a'])
    const app = mountPicker({ agents: [produced], agent: 'native', model: '', effort: '' })
    const configuredModel = app.find('[data-model="openai/a"]')
    expect(configuredModel).toHaveLength(1)
    expect(configuredModel[0]?.parent && app.textOf(configuredModel[0].parent)).toContain('Configured')
    expect(groupHeadings(app)).toEqual(['Configured', 'anthropic', 'zai'])
    expect(groupHeadings(app)).not.toContain('openai')
    app.unmount()
  })

  test('AC-9: search only shows matching provider group and omits nonmatching configured group', async () => {
    const produced = nativeChoice(['anthropic/c', 'openai/a', 'zai/b'], ['openai/a'])
    const app = mountPicker({ agents: [produced], agent: 'native', model: '', effort: '' })
    const input = find(app, '[data-testid="thread-new-search"]').props.onInput as (e: unknown) => void
    input({ target: { value: 'zai' } })
    await Vue.nextTick()
    expect(groupHeadings(app)).toEqual(['zai'])
    expect(offeredModels(app)).toEqual(['', 'zai/b'])
    app.unmount()
  })

  test('AC-10: choices without configured models render only provider groups', () => {
    const produced = nativeChoice(['openai/a', 'zai/b'])
    const app = mountPicker({ agents: [produced], agent: 'native', model: '', effort: '' })
    expect(groupHeadings(app)).toEqual(['openai', 'zai'])
    expect(app.text()).not.toContain('Configured')
    app.unmount()
  })

  test('AC-11: selecting a grouped model and applying emits the selected model', async () => {
    const produced = nativeChoice(['openai/a', 'zai/b'])
    const app = mountPicker({ agents: [produced], agent: 'native', model: '', effort: '' })
    await click(app, 'picker')
    ;(find(app, '[data-model="zai/b"]').props.onClick as () => void)()
    await Vue.nextTick()
    await click(app, 'apply')
    expect(app.emitted('update:model')).toEqual([['zai/b']])
    app.unmount()
  })

  test('AC-12: ACP models remain a flat list without headings', () => {
    const acp = choice('claude', { models: ['opus', 'sonnet'] })
    const app = mountPicker({ agents: [acp], agent: 'claude', model: '', effort: '' })
    expect(offeredModels(app)).toEqual(['', 'opus', 'sonnet'])
    expect(groupHeadings(app)).toEqual([])
    app.unmount()
  })

  test('AC-13: offeredModels preserves Auto then configured then catalog ordering', () => {
    const produced = nativeChoice(['anthropic/c', 'openai/a', 'zai/b'], ['openai/a'])
    const app = mountPicker({ agents: [produced], agent: 'native', model: '', effort: '' })
    expect(offeredModels(app)).toEqual(['', 'openai/a', 'anthropic/c', 'zai/b'])
    app.unmount()
  })

  test('AC-14: slashless catalog ids group by themselves and remain in offeredModels order', () => {
    const produced = nativeChoice(['m1', 'm2'])
    const app = mountPicker({ agents: [produced], agent: 'native', model: '', effort: '' })
    expect(groupHeadings(app)).toEqual(['m1', 'm2'])
    const headings = app.find('h3')
    const m1Heading = headings.find(node => app.textOf(node) === 'm1')
    const m2Heading = headings.find(node => app.textOf(node) === 'm2')
    expect(m1Heading).toBeDefined()
    expect(m2Heading).toBeDefined()
    expect(find(app, '[data-model="m1"]').parent).toBe(m1Heading?.parent)
    expect(find(app, '[data-model="m2"]').parent).toBe(m2Heading?.parent)
    expect(offeredModels(app)).toEqual(['', 'm1', 'm2'])
    app.unmount()
  })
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
    expect(offeredModels(app)).toEqual(['', 'other/bar', 'vendor/foo'])
    expect(efforts(app)).toEqual(['', 'low', 'medium', 'high', 'xhigh'])
    await pickBackend(app, { model: '', effort: '' })
    expect(app.emitted('update:agent')).toEqual([['native']])
    expect(app.emitted('update:model')).toEqual([['']])
    expect(app.emitted('update:effort')).toEqual([['']])
    app.unmount()
  })

  test('US-007 AC-8..AC-10: keyed model lists its efforts without Default and defaults to medium', async () => {
    const cursor = choice('cursor', {
      models: ['gpt-5.5'], efforts: [],
      offers: [{ models: ['gpt-5.5'], efforts: [] }],
      modelEfforts: { 'gpt-5.5': ['low', 'medium', 'high'] },
    })
    const app = mountPicker({ agents: [cursor], agent: 'cursor', model: '', effort: '' })
    await click(app, 'picker')
    ;(find(app, '[data-model="gpt-5.5"]').props.onClick as () => void)()
    await Vue.nextTick()
    const select = find(app, '[data-testid="thread-new-effort"]')
    expect(efforts(app)).toEqual(['low', 'medium', 'high'])
    expect(app.text()).not.toContain('Default')
    expect(select.props.value).toBe('medium')
    app.unmount()
  })

  test('US-007 AC-11: keyed model without medium defaults to its first effort', async () => {
    const cursor = choice('cursor', {
      models: ['gpt-5.5'], efforts: [],
      offers: [{ models: ['gpt-5.5'], efforts: [] }],
      modelEfforts: { 'gpt-5.5': ['low', 'high'] },
    })
    const app = mountPicker({ agents: [cursor], agent: 'cursor', model: '', effort: '' })
    await click(app, 'picker')
    ;(find(app, '[data-model="gpt-5.5"]').props.onClick as () => void)()
    await Vue.nextTick()
    expect(find(app, '[data-testid="thread-new-effort"]').props.value).toBe('low')
    app.unmount()
  })

  test('review L6: switching between keyed models keeps an effort the new model also offers', async () => {
    const cursor = choice('cursor', {
      models: ['gpt-5.5', 'gpt-6'], efforts: [],
      offers: [{ models: ['gpt-5.5', 'gpt-6'], efforts: [] }],
      modelEfforts: { 'gpt-5.5': ['low', 'medium', 'high'], 'gpt-6': ['medium', 'high'] },
    })
    const app = mountPicker({ agents: [cursor], agent: 'cursor', model: 'gpt-5.5', effort: 'high' })
    await click(app, 'picker')
    ;(find(app, '[data-model="gpt-6"]').props.onClick as () => void)()
    await Vue.nextTick()
    expect(find(app, '[data-testid="thread-new-effort"]').props.value).toBe('high')
    app.unmount()
  })

  test('review L6: an effort the new keyed model lacks falls back to medium', async () => {
    const cursor = choice('cursor', {
      models: ['gpt-5.5', 'gpt-6'], efforts: [],
      offers: [{ models: ['gpt-5.5', 'gpt-6'], efforts: [] }],
      modelEfforts: { 'gpt-5.5': ['low', 'medium'], 'gpt-6': ['medium', 'high'] },
    })
    const app = mountPicker({ agents: [cursor], agent: 'cursor', model: 'gpt-5.5', effort: 'low' })
    await click(app, 'picker')
    ;(find(app, '[data-model="gpt-6"]').props.onClick as () => void)()
    await Vue.nextTick()
    expect(find(app, '[data-testid="thread-new-effort"]').props.value).toBe('medium')
    app.unmount()
  })

  test('US-007 AC-12: unkeyed Cursor model retains the Default effort option', () => {
    const cursor = choice('cursor', { models: ['gpt-5.5'], efforts: [], offers: [{ models: ['gpt-5.5'], efforts: [] }] })
    const app = mountPicker({ agents: [cursor], agent: 'cursor', model: 'gpt-5.5', effort: '' })
    expect(efforts(app)).toEqual([''])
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
    expect(offeredModels(app)).toEqual(['', 'other/bar', 'vendor/foo'])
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
    expect(offeredModels(app)).toEqual(['', 'other/bar', 'vendor/foo'])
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
