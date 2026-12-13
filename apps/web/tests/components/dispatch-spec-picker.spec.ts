import { describe, expect, test } from '@jest/globals'
import { nextTick } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'

const choose = (app: ReturnType<typeof mount>, value: string) => {
  const select = app.one('select')
  if (!select) throw new Error('Expected native select')
  ;(select.props.onChange as (event: unknown) => void)({ target: { value } })
}

const file = webFile('components', 'fleet', 'DispatchSpecPicker.vue')
const entries = [
  { path: '.nax/specs/auth.md', feature: null },
  { path: '.nax/features/login/spec.md', feature: 'login' },
]
const mount = (over: Record<string, unknown> = {}) => mountSfc(file, {
  props: { files: entries, status: 'ready', truncated: false, feature: 'login', modelValue: '', testId: 'dispatch-plan-from', id: 'dispatch-plan-from', ...over },
  fleetComponents: ['FleetNativeSelect'],
  globals: { useI18n: () => ({ t: (key: string) => ({
    'fleet.dispatch.specPlaceholder': 'Choose a spec',
    'fleet.dispatch.specOther': 'Other path…',
    'fleet.dispatch.specThisFeature': ' (Spec for this feature)',
  }[key] ?? key) }) },
})

describe('DispatchSpecPicker ready list', () => {
  test('AC-1: feature spec is first and gets its feature label suffix', () => {
    const app = mount()
    const options = app.find('option')
    expect(options.map((option) => option.props.value)).toEqual(['', '.nax/features/login/spec.md', '.nax/specs/auth.md', '__other__'])
    expect(app.textOf(options[1])).toBe('.nax/features/login/spec.md (Spec for this feature)')
    app.unmount()
  })

  test('AC-2: placeholder has the empty selected value', () => {
    const app = mount()
    expect(app.one('select')?.props.value).toBe('')
    expect(app.find('option')[0].props.value).toBe('')
    expect(app.textOf(app.find('option')[0])).toBe('Choose a spec')
    app.unmount()
  })

  test('AC-3: Other path is the last option', () => {
    const app = mount()
    const options = app.find('option')
    expect(options.at(-1)?.props.value).toBe('__other__')
    const other = options.at(-1)
    expect(other).toBeDefined()
    expect(other && app.textOf(other)).toBe('Other path…')
    app.unmount()
  })

  test('AC-4: choosing a listed spec emits its path as modelValue', () => {
    const app = mount()
    choose(app, '.nax/specs/auth.md')
    expect(app.emitted('update:modelValue')).toContainEqual(['.nax/specs/auth.md'])
    app.unmount()
  })

  test('AC-5: choosing a listed spec emits the selected entry', () => {
    const app = mount()
    choose(app, '.nax/specs/auth.md')
    expect(app.emitted('pick')).toContainEqual([entries[0]])
    app.unmount()
  })

  test('AC-6: choosing Other path shows the free-text input', async () => {
    const app = mount()
    choose(app, '__other__')
    await nextTick()
    expect(app.one('[data-testid="dispatch-plan-from-input"]')).toBeDefined()
    app.unmount()
  })

  test('AC-7: choosing Other path keeps it selected', async () => {
    const app = mount()
    choose(app, '__other__')
    await nextTick()
    expect(app.one('select')?.props.value).toBe('__other__')
    app.unmount()
  })

  test('AC-8: an unlisted modelValue selects Other path', () => {
    const app = mount({ modelValue: 'docs/x.md' })
    expect(app.one('select')?.props.value).toBe('__other__')
    app.unmount()
  })

  test('AC-9: an unlisted modelValue appears in the free-text input', () => {
    const app = mount({ modelValue: 'docs/x.md' })
    expect(app.one('[data-testid="dispatch-plan-from-input"]')?.props.value).toBe('docs/x.md')
    app.unmount()
  })
})
