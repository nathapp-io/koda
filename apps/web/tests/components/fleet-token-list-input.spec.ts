import { describe, expect, test } from '@jest/globals'
import { ref } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'

const component = webFile('components', 'fleet', 'FleetTokenListInput.vue')

function mount(suggestions: string[], groupByPrefix = false, extra: Record<string, unknown> = {}) {
  return mountSfc(component, {
    components: uiStubs,
    props: { modelValue: [], suggestions, testId: 'profiles', groupByPrefix, ...extra },
    globals: { ref, useI18n: () => enI18n() },
  })
}

const suggestions = (app: ReturnType<typeof mountSfc>) => app.find('[data-testid="profiles-suggestion"]')

describe('FleetTokenListInput suggestions', () => {
  test('filters suggestion buttons as the draft is typed', async () => {
    const app = mount(['native-ds', 'codex-review'])
    const input = app.find('[data-testid="profiles-input"]')[0]
    ;(input.props['onUpdate:modelValue'] as (value: string) => void)('native')
    await Promise.resolve()
    expect(suggestions(app).map(button => app.textOf(button))).toEqual(['+ native-ds'])
    app.unmount()
  })

  test('groups suggestions with sorted accessible names and translated Other heading', () => {
    const app = mount(['native-ds', 'codex-review', 'native-x', 'fast'], true)
    const groups = app.find('[role="group"]')
    expect(groups.map(group => group.props['aria-label'])).toEqual(['native', 'Other'])
    expect(groups.map(group => app.textOf(group).startsWith(String(group.props['aria-label'])))).toEqual([true, true])
    app.unmount()
  })

  test('puts a single-item prefix under Other rather than its own group', () => {
    const app = mount(['native-ds', 'codex-review', 'fast'], true)
    expect(app.find('[role="group"]').map(group => group.props['aria-label'])).toEqual(['Other'])
    app.unmount()
  })

  test('scrolls the suggestion list so a long catalogue does not push the form down', () => {
    const app = mount(['native-ds', 'codex-review'], true)
    const region = app.find('[data-testid="profiles-suggestions"]')
    expect(region).toHaveLength(1)
    expect(String(region[0].props.class)).toContain('max-h-')
    expect(String(region[0].props.class)).toContain('overflow-y-auto')
    app.unmount()
  })

  test('renders descriptions in flat suggestions and as chosen chip titles', () => {
    const app = mount(['native'], false, { descriptions: { native: 'Native Opus' }, modelValue: ['native'] })
    expect(app.find('[data-testid="profiles-item"]')[0].props.title).toBe('Native Opus')
    app.unmount()
    const suggestionsApp = mount(['native'], false, { descriptions: { native: 'Native Opus' } })
    expect(suggestionsApp.textOf(suggestions(suggestionsApp)[0])).toContain('Native Opus')
    suggestionsApp.unmount()
  })

  test('never resolves an inherited object method as a description', () => {
    // A profile name is untrusted runner input: `toString`/`valueOf` have no entry in the map, so a
    // bare `descriptions[name]` reaches Object.prototype and renders `function toString() { [native
    // code] }` where no description exists.
    const suggestionsApp = mount(['toString', 'native'], false, { descriptions: { native: 'Native Opus' } })
    const inherited = suggestions(suggestionsApp).find(item => suggestionsApp.textOf(item).includes('toString'))
    expect(suggestionsApp.textOf(inherited)).toBe('+ toString')
    suggestionsApp.unmount()
    const chipApp = mount([], false, { descriptions: {}, modelValue: ['valueOf'] })
    expect(chipApp.find('[data-testid="profiles-item"]')[0].props.title).toBeUndefined()
    chipApp.unmount()
  })

  test('renders descriptions in grouped suggestions', () => {
    const app = mount(['native-a', 'native-b'], true, { descriptions: { 'native-a': 'Alpha' } })
    const button = suggestions(app).find(item => app.textOf(item).includes('native-a'))
    expect(app.textOf(button)).toContain('Alpha')
    app.unmount()
  })

  test('collapsible suggestions start hidden and toggle on demand', async () => {
    const app = mount(['a', 'b', 'c'], false, { collapsible: true })
    expect(app.find('[data-testid="profiles-suggestions"]')).toHaveLength(0)
    const toggle = app.find('[data-testid="profiles-show-all"]')[0]
    expect(app.textOf(toggle)).toContain('Show all profiles (3)')
    ;(toggle.props.onClick as () => void)()
    await Promise.resolve()
    expect(app.find('[data-testid="profiles-suggestions"]')).toHaveLength(1)
    ;(app.find('[data-testid="profiles-show-all"]')[0].props.onClick as () => void)()
    await Promise.resolve()
    expect(app.find('[data-testid="profiles-suggestions"]')).toHaveLength(0)
    app.unmount()
  })

  test('collapsible suggestions filter while typing and hide toggle without unused suggestions', async () => {
    const app = mount(['native-a', 'codex'], false, { collapsible: true })
    ;(app.find('[data-testid="profiles-input"]')[0].props['onUpdate:modelValue'] as (value: string) => void)('nat')
    await Promise.resolve()
    expect(suggestions(app).map(button => app.textOf(button))).toEqual(['+ native-a'])
    expect(app.find('[data-testid="profiles-show-all"]')).toHaveLength(0)
    app.unmount()
    const empty = mount(['native'], false, { collapsible: true, modelValue: ['native'] })
    expect(empty.find('[data-testid="profiles-show-all"]')).toHaveLength(0)
    empty.unmount()
  })

  test('keeps suggestions visible by default and disables all controls when requested', () => {
    const ordinary = mount(['native'])
    expect(ordinary.find('[data-testid="profiles-suggestions"]')).toHaveLength(1)
    ordinary.unmount()
    const disabled = mount(['native'], false, { disabled: true, modelValue: ['chosen'], collapsible: true })
    expect(disabled.find('[data-testid="profiles-input"]')[0].props.disabled).toBe(true)
    expect(disabled.find('[data-testid="profiles-add"]')[0].props.disabled).toBe(true)
    expect(disabled.find('[data-testid="profiles-show-all"]')[0].props.disabled).toBe(true)
    expect(disabled.find('[aria-label="Remove chosen"]')[0].props.disabled).toBe(true)
    disabled.unmount()
  })

  test('keeps suggestions flat unless grouping is opted in', () => {
    const app = mount(['native-ds', 'codex-review'])
    expect(app.find('[role="group"]')).toHaveLength(0)
    app.unmount()
  })
})
