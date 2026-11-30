import { describe, expect, jest, test } from '@jest/globals'
import { mountSfc, webFile } from '../helpers/mount-sfc'

// R3-56: one visible swatch (the native picker sits on it), a widened hex field, and a live label chip.
const pickerFile = webFile('components', 'ColorPicker.vue')
const chipFile = webFile('components', 'LabelChip.vue')

describe('ColorPicker (R3-56)', () => {
  test('shows one swatch: the native colour input is laid over the swatch, not beside it', () => {
    const mounted = mountSfc(pickerFile, { props: { modelValue: '#123456', label: 'Colour' } })
    const swatches = mounted.find('[id="color-swatch"]')
    expect(swatches).toHaveLength(1)
    expect(mounted.find('input', swatches[0])).toHaveLength(1)
    expect(mounted.find('[type="color"]')).toHaveLength(1)
    const visibleSwatches = mounted.find('div').filter(node => JSON.stringify(node.props.style ?? {}).includes('background'))
    expect(visibleSwatches).toHaveLength(1)
    mounted.unmount()
  })

  test('the hex field is wide enough for a full six-digit value', () => {
    const mounted = mountSfc(pickerFile, { props: { modelValue: '#6366F1', label: 'Colour' } })
    const hex = mounted.find('[type="text"]')[0]
    expect(String(hex.props.class)).toContain('w-28')
    expect(String(hex.props.class)).not.toContain('w-20')
    mounted.unmount()
  })
})

describe('LabelChip (R3-56)', () => {
  test('previews the label name in its colour', () => {
    const onChange = jest.fn()
    const mounted = mountSfc(chipFile, { props: { name: 'Bug', color: '#EF4444' }, globals: { onChange } })
    expect(mounted.text()).toContain('Bug')
    const dot = mounted.find('span').find(node => JSON.stringify(node.props.style ?? {}).includes('#EF4444'))
    expect(dot).toBeDefined()
    mounted.unmount()
  })

  test('shows a placeholder name when the name is empty, and never a raw invalid colour', () => {
    const mounted = mountSfc(chipFile, { props: { name: '', color: 'not-a-colour' } })
    expect(mounted.text()).toContain('…')
    expect(mounted.find('span').some(node => JSON.stringify(node.props.style ?? {}).includes('not-a-colour'))).toBe(false)
    mounted.unmount()
  })
})
