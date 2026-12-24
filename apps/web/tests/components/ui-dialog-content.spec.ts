import { describe, test, expect } from '@jest/globals'
import * as Vue from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'

const dialogContentFile = webFile('components', 'ui', 'dialog', 'DialogContent.vue')

/**
 * Stands in for radix-vue's dialog primitives (see ui-switch.spec.ts for the harness precedent).
 * DialogPortal is a pass-through so DialogContent's slot is reachable, and DialogContent forwards
 * its attrs — the class list the wrapper builds with `cn()` — onto a stub element a test can read.
 */
const radixStub = {
  DialogPortal: {
    name: 'RadixDialogPortal',
    setup: (_props: unknown, { slots }: { slots: Record<string, (() => unknown) | undefined> }) =>
      () => Vue.h('x-stub-stub', { 'data-stub': 'dialog-portal' }, slots.default?.() as never),
  },
  DialogOverlay: {
    name: 'RadixDialogOverlay',
    inheritAttrs: false,
    setup: (_props: unknown, { attrs }: { attrs: Record<string, unknown> }) =>
      () => Vue.h('x-stub-stub', { ...attrs, 'data-stub': 'dialog-overlay' }),
  },
  DialogContent: {
    name: 'RadixDialogContent',
    inheritAttrs: false,
    setup: (_props: unknown, { attrs, slots }: { attrs: Record<string, unknown>; slots: Record<string, (() => unknown) | undefined> }) =>
      () => Vue.h('x-stub-stub', { ...attrs, 'data-stub': 'dialog-content' }, slots.default?.() as never),
  },
}

function mountDialogContent(props: Record<string, unknown> = {}) {
  return mountSfc(dialogContentFile, {
    props,
    alias: { 'radix-vue': radixStub },
    globals: {},
  })
}

const classList = (app: ReturnType<typeof mountDialogContent>): string[] =>
  String(app.one('[data-stub="dialog-content"]')?.props.class ?? '').split(/\s+/).filter(Boolean)

describe('components/ui/dialog DialogContent (US-007)', () => {
  test('AC-4: the base class list constrains height and scrolls when the caller passes no class', () => {
    const app = mountDialogContent()

    const classes = classList(app)
    expect(classes).toContain('max-h-[calc(100dvh-2rem)]')
    expect(classes).toContain('overflow-y-auto')
    app.unmount()
  })

  test('AC-4 boundary: a caller max-h class replaces the base one through cn()', () => {
    const app = mountDialogContent({ class: 'max-h-[20rem]' })

    const classes = classList(app)
    expect(classes).toContain('max-h-[20rem]')
    expect(classes).not.toContain('max-h-[calc(100dvh-2rem)]')
    app.unmount()
  })

  test('renders its slot inside the dialog content', () => {
    const app = mountSfc(dialogContentFile, {
      alias: { 'radix-vue': radixStub },
      globals: {},
      components: {},
    })

    expect(app.find('[data-stub="dialog-content"]')).toHaveLength(1)
    expect(app.find('[data-stub="dialog-overlay"]')).toHaveLength(1)
    app.unmount()
  })
})

/** The mount helper loads its own copy of the helper module, so a listener is known by its name. */
const closeListeners = (app: ReturnType<typeof mountDialogContent>): string[] =>
  [app.one('[data-stub="dialog-content"]')?.props.onCloseAutoFocus].flat().map(listener => (listener as { name: string }).name)

describe('components/ui/dialog DialogContent: focus after a menu', () => {
  test('hands its close to the helper that gives the focus back to a menu button', () => {
    const app = mountDialogContent()

    expect(closeListeners(app)).toEqual(['returnFocusToMenuButton'])
    app.unmount()
  })

  test('runs a listener the caller passes before its own', () => {
    const app = mountDialogContent({ onCloseAutoFocus: function mine(): void {} })

    expect(closeListeners(app)).toEqual(['mine', 'returnFocusToMenuButton'])
    app.unmount()
  })
})

const dialogFile = webFile('components', 'ui', 'dialog', 'Dialog.vue')

/**
 * The props the radix root receives. Its own default for `modal` is `true`, and Vue casts an absent boolean prop to
 * `false`: a dialog with no overlay and no focus trap, which closes as soon as the focus moves outside it.
 */
function rootPropsFor(props: Record<string, unknown>): Record<string, unknown> {
  let received: Record<string, unknown> = {}
  const DialogRoot = Vue.defineComponent({
    inheritAttrs: false,
    setup(_props, { attrs }) {
      received = { ...attrs }
      return () => null
    },
  })
  mountSfc(dialogFile, { props, alias: { 'radix-vue': { DialogRoot } } }).unmount()
  return received
}

describe('components/ui/dialog Dialog', () => {
  test('leaves the root modal, and holding its own open state, when the caller says nothing', () => {
    const received = rootPropsFor({})

    expect(received.modal).toBeUndefined()
    expect(received.open).toBeUndefined()
  })

  test('forwards an open state and a modality the caller sets', () => {
    expect(rootPropsFor({ open: false, modal: false })).toMatchObject({ open: false, modal: false })
    expect(rootPropsFor({ open: true })).toMatchObject({ open: true })
  })
})
