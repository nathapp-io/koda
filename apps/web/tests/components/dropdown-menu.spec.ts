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

const contentFile = webFile('components', 'ui', 'dropdown-menu', 'DropdownMenuContent.vue')

/** The props the radix content receives: its own default for `avoidCollisions` is `true`, so absent must stay absent. */
function contentPropsFor(props: Record<string, unknown>): Record<string, unknown> {
  let received: Record<string, unknown> = {}
  const DropdownMenuContent = Vue.defineComponent({
    inheritAttrs: false,
    setup(_props, { attrs }) {
      received = { ...attrs }
      return () => null
    },
  })
  const DropdownMenuPortal = Vue.defineComponent({
    setup(_props, { slots }) {
      return () => slots.default?.()
    },
  })
  mountSfc(contentFile, { props, alias: { 'radix-vue': { DropdownMenuContent, DropdownMenuPortal } } }).unmount()
  return received
}

describe('DropdownMenuContent', () => {
  test('leaves collision handling to the library when the caller says nothing', () => {
    const received = contentPropsFor({})

    expect(received.avoidCollisions).toBeUndefined()
    expect(received.sideOffset).toBe(4)
  })

  test('forwards collision handling the caller switches off or on', () => {
    expect(contentPropsFor({ avoidCollisions: false }).avoidCollisions).toBe(false)
    expect(contentPropsFor({ avoidCollisions: true }).avoidCollisions).toBe(true)
  })

  test('hands its close to the helper that leaves the focus in a dialog, after a listener the caller passes', () => {
    // The mount helper loads its own copy of the helper module, so a listener is known by its name.
    const names = (props: Record<string, unknown>): string[] =>
      [contentPropsFor(props).onCloseAutoFocus].flat().map(listener => (listener as { name: string }).name)

    expect(names({})).toEqual(['leaveFocusInDialog'])
    expect(names({ onCloseAutoFocus: function mine(): void {} })).toEqual(['mine', 'leaveFocusInDialog'])
  })
})
