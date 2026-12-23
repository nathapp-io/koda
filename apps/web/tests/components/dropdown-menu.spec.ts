import { describe, expect, test } from '@jest/globals'
import * as Vue from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'

const menuFile = webFile('components', 'ui', 'dropdown-menu', 'DropdownMenu.vue')

/**
 * The props the radix root receives. Its `open` makes the menu controlled as soon as it is not `undefined`, and Vue
 * casts an absent boolean prop to `false`: a menu that is then closed for good.
 */
function rootPropsFor(props: Record<string, unknown>): Record<string, unknown> {
  let received: Record<string, unknown> = {}
  const DropdownMenuRoot = Vue.defineComponent({
    inheritAttrs: false,
    setup(_props, { attrs }) {
      received = { ...attrs }
      return () => null
    },
  })
  mountSfc(menuFile, { props, alias: { 'radix-vue': { DropdownMenuRoot } } }).unmount()
  return received
}

describe('DropdownMenu', () => {
  test('leaves the root to hold its own open state and defaults when the caller says nothing', () => {
    const received = rootPropsFor({})

    expect(received.open).toBeUndefined()
    expect(received.modal).toBeUndefined()
  })

  test('forwards an open state and a modality the caller sets', () => {
    expect(rootPropsFor({ open: false, modal: false })).toMatchObject({ open: false, modal: false })
    expect(rootPropsFor({ open: true })).toMatchObject({ open: true })
  })
})
