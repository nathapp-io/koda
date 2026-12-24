import { beforeEach, describe, expect, test } from '@jest/globals'
import { join } from 'path'

const helperPath = join(__dirname, '../..', 'lib', 'menu-dialog-focus.ts')

type Fake = {
  id: string
  isConnected: boolean
  focused: number
  inside: Fake[]
  labelledBy: string | null
  focus: () => void
  contains: (other: unknown) => boolean
  getAttribute: (name: string) => string | null
  closest: () => Fake | null
  querySelector?: () => Fake | null
}

const element = (id: string, over: Partial<Fake> = {}): Fake => {
  const self: Fake = {
    id,
    isConnected: true,
    focused: 0,
    inside: [],
    labelledBy: null,
    focus: () => { self.focused += 1 },
    contains: other => self.inside.includes(other as Fake),
    getAttribute: name => (name === 'aria-labelledby' ? self.labelledBy : null),
    closest: () => self,
    ...over,
  }
  return self
}

/** A page with the given open dialogs and the given elements by id. */
const page = (dialogs: Fake[], byId: Fake[]) => ({
  querySelectorAll: () => dialogs,
  getElementById: (id: string) => byId.find(found => found.id === id) ?? null,
})

const event = (target: Fake) => {
  const self = { target, defaultPrevented: false, preventDefault: () => { self.defaultPrevented = true } }
  return self
}

type Helper = {
  leaveFocusInDialog: (event: unknown, doc?: unknown) => void
  returnFocusToMenuButton: (event: unknown) => void
}
const load = async (): Promise<Helper> => (await import(helperPath)) as Helper

describe('a dialog opened from a menu item', () => {
  let helper: Helper
  beforeEach(async () => {
    helper = await load()
    // Clears a hand-off left by an earlier test.
    helper.returnFocusToMenuButton(event(element('none')))
  })

  test('a closing menu takes the focus back when no dialog is open', () => {
    const button = element('b1')
    const menu = element('m1', { labelledBy: 'b1' })
    const closing = event(menu)
    helper.leaveFocusInDialog(closing, page([], [button]))
    expect(closing.defaultPrevented).toBe(false)
  })

  test('a closing menu leaves the focus alone when its item opened a dialog', () => {
    const button = element('b1')
    const menu = element('m1', { labelledBy: 'b1' })
    const closing = event(menu)
    helper.leaveFocusInDialog(closing, page([element('d1')], [button]))
    expect(closing.defaultPrevented).toBe(true)
    expect(button.focused).toBe(0)
  })

  test('the dialog hands the focus to the menu button when it closes', () => {
    const button = element('b1')
    const dialog = element('d1')
    helper.leaveFocusInDialog(event(element('m1', { labelledBy: 'b1' })), page([dialog], [button]))
    const closing = event(dialog)
    helper.returnFocusToMenuButton(closing)
    expect(closing.defaultPrevented).toBe(true)
    expect(button.focused).toBe(1)
  })

  test('the hand-off is used once', () => {
    const button = element('b1')
    const dialog = element('d1')
    helper.leaveFocusInDialog(event(element('m1', { labelledBy: 'b1' })), page([dialog], [button]))
    helper.returnFocusToMenuButton(event(dialog))
    const again = event(dialog)
    helper.returnFocusToMenuButton(again)
    expect(again.defaultPrevented).toBe(false)
    expect(button.focused).toBe(1)
  })

  test('another dialog closing does not take the hand-off', () => {
    const button = element('b1')
    const dialog = element('d1')
    helper.leaveFocusInDialog(event(element('m1', { labelledBy: 'b1' })), page([dialog], [button]))
    const other = event(element('d2'))
    helper.returnFocusToMenuButton(other)
    expect(other.defaultPrevented).toBe(false)
    expect(button.focused).toBe(0)
    helper.returnFocusToMenuButton(event(dialog))
    expect(button.focused).toBe(1)
  })

  test('a menu inside a dialog takes the focus back as usual', () => {
    const button = element('b1')
    const dialog = element('d1')
    dialog.inside = [button]
    const closing = event(element('m1', { labelledBy: 'b1' }))
    helper.leaveFocusInDialog(closing, page([dialog], [button]))
    expect(closing.defaultPrevented).toBe(false)
  })

  test('a menu inside a dialog yields to a second dialog its item opened', () => {
    const button = element('b1')
    const outer = element('d1')
    outer.inside = [button]
    const inner = element('d2')
    const closing = event(element('m1', { labelledBy: 'b1' }))
    helper.leaveFocusInDialog(closing, page([outer, inner], [button]))
    expect(closing.defaultPrevented).toBe(true)
    helper.returnFocusToMenuButton(event(outer))
    expect(button.focused).toBe(0)
    helper.returnFocusToMenuButton(event(inner))
    expect(button.focused).toBe(1)
  })

  test('the menu is found inside the element that reports the close', () => {
    const button = element('b1')
    const dialog = element('d1')
    const menu = element('m1', { labelledBy: 'b1' })
    const wrapper = element('w1', { closest: () => null, querySelector: () => menu })
    helper.leaveFocusInDialog(event(wrapper), page([dialog], [button]))
    helper.returnFocusToMenuButton(event(dialog))
    expect(button.focused).toBe(1)
  })

  test('a close the caller already handled is left alone', () => {
    const button = element('b1')
    const closing = event(element('m1', { labelledBy: 'b1' }))
    closing.preventDefault()
    const dialog = element('d1')
    helper.leaveFocusInDialog(closing, page([dialog], [button]))
    const dialogClosing = event(dialog)
    helper.returnFocusToMenuButton(dialogClosing)
    expect(dialogClosing.defaultPrevented).toBe(false)
    expect(button.focused).toBe(0)
  })

  test('a menu button that has left the page is not focused', () => {
    const button = element('b1')
    const dialog = element('d1')
    helper.leaveFocusInDialog(event(element('m1', { labelledBy: 'b1' })), page([dialog], [button]))
    button.isConnected = false
    const closing = event(dialog)
    helper.returnFocusToMenuButton(closing)
    expect(closing.defaultPrevented).toBe(false)
    expect(button.focused).toBe(0)
  })

  test('a menu with no known button still leaves the focus in the dialog', () => {
    const dialog = element('d1')
    const closing = event(element('m1'))
    helper.leaveFocusInDialog(closing, page([dialog], []))
    expect(closing.defaultPrevented).toBe(true)
    const dialogClosing = event(dialog)
    helper.returnFocusToMenuButton(dialogClosing)
    expect(dialogClosing.defaultPrevented).toBe(false)
  })
})
