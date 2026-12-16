import { describe, test, expect } from '@jest/globals'
import * as Vue from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'

const selectFile = webFile('components', 'ui', 'select', 'Select.vue')

/**
 * Stands in for radix-vue's SelectRoot, following ui-switch.spec.ts: radix renders DOM and calls
 * DOM-only APIs the node harness does not provide, so this double records exactly what the wrapper
 * forwards to it — the props (notably `open`, which radix treats as an uncontrolled select when it
 * is absent and as a controlled one when it is a boolean) and the root's `emit`.
 */
const recordedRoot: { props: Record<string, unknown>; emit: ((event: string, value: unknown) => void) | null } = { props: {}, emit: null }

const radixStub = {
  SelectRoot: {
    name: 'RadixSelectRoot',
    props: ['open', 'defaultOpen', 'modelValue', 'defaultValue', 'dir', 'name', 'autocomplete', 'disabled', 'required'],
    emits: ['update:modelValue', 'update:open'],
    setup(props: Record<string, unknown>, { slots, emit }: { slots: Record<string, (() => unknown) | undefined>; emit: (event: string, value: unknown) => void }) {
      recordedRoot.props = { ...props }
      recordedRoot.emit = emit
      return () => Vue.h('x-stub-stub', { 'data-stub': 'select-root', 'data-open': String(props.open) }, slots.default?.() as never)
    },
  },
}

function mountSelect(props: Record<string, unknown>) {
  return mountSfc(selectFile, {
    props,
    alias: { 'radix-vue': radixStub },
    globals: {},
  })
}

describe('components/ui/select Select (US-007)', () => {
  test('AC-1: a Select mounted without an open prop forwards open as undefined', () => {
    const app = mountSelect({})

    // Passing `false` would make radix treat the select as controlled and it could never open.
    expect(recordedRoot.props.open).toBeUndefined()
    app.unmount()
  })

  test('AC-2: a Select mounted with open true forwards true', () => {
    const app = mountSelect({ open: true })

    expect(recordedRoot.props.open).toBe(true)
    app.unmount()
  })

  test('AC-3: the root update:open event is re-emitted with its new value', () => {
    const app = mountSelect({})

    recordedRoot.emit?.('update:open', true)

    expect(app.emitted('update:open')).toEqual([[true]])
    app.unmount()
  })

  test('AC-3 boundary: closing the select re-emits update:open false, not dropped', () => {
    const app = mountSelect({ open: true })

    recordedRoot.emit?.('update:open', false)

    expect(app.emitted('update:open')).toEqual([[false]])
    app.unmount()
  })

  test('the selected value is still forwarded to the root and its update:modelValue re-emitted', () => {
    const app = mountSelect({ modelValue: 'bug' })

    expect(recordedRoot.props.modelValue).toBe('bug')
    recordedRoot.emit?.('update:modelValue', 'feature')

    expect(app.emitted('update:modelValue')).toEqual([['feature']])
    app.unmount()
  })
})
