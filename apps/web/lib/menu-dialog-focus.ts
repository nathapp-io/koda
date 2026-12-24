/**
 * A menu item that opens a dialog. The menu finishes closing after the dialog has opened, and then gives the focus
 * back to its button; the dialog sees the focus leave and closes. So a closing menu leaves the focus alone when a
 * dialog has opened over it, and that dialog gives the focus to the menu's button when it closes in turn.
 *
 * Wired once, in `components/ui/dropdown-menu/DropdownMenuContent.vue` and `components/ui/dialog/DialogContent.vue`.
 */
const OPEN_DIALOG = '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]'

type Focusable = { focus: () => void; isConnected: boolean }
type Page = {
  querySelectorAll: (selector: string) => ArrayLike<{ contains: (other: never) => boolean }>
  getElementById: (id: string) => unknown
}
type CloseEvent = { target: unknown; defaultPrevented: boolean; preventDefault: () => void }

/** The dialog a menu yielded to, and the button the focus goes to when that dialog closes. One per tab. */
let handOff: { dialog: unknown; button: Focusable | null } | null = null

type Named = { getAttribute: (name: string) => string | null }

const closest = (target: unknown, selector: string): Named | null => {
  const element = target as { closest?: (selector: string) => unknown } | null
  return (element?.closest?.(selector) ?? null) as Named | null
}

/** The event comes from the element that holds the focus for the menu, which wraps the menu itself. */
const menuOf = (target: unknown): Named | null => {
  const element = target as { querySelector?: (selector: string) => unknown } | null
  return closest(target, '[role="menu"]') ?? (element?.querySelector?.('[role="menu"]') ?? null) as Named | null
}

/** For a menu's `close-auto-focus`. A close the caller has already handled is left alone. */
export function leaveFocusInDialog(event: CloseEvent, page: Page | undefined = globalThis.document as unknown as Page | undefined): void {
  if (event.defaultPrevented || !page) return
  const buttonId = menuOf(event.target)?.getAttribute('aria-labelledby')
  const button = (buttonId ? page.getElementById(buttonId) : null) as Focusable | null
  // A dialog that holds the menu was open before it; only one opened over the menu takes the focus.
  const dialog = Array.from(page.querySelectorAll(OPEN_DIALOG)).reverse().find(open => !button || !open.contains(button as never))
  if (!dialog) return
  event.preventDefault()
  handOff = { dialog, button }
}

/** For a dialog's `close-auto-focus`. Only the dialog a menu yielded to hands the focus on, and only once. */
export function returnFocusToMenuButton(event: CloseEvent): void {
  const dialog = closest(event.target, '[role="dialog"], [role="alertdialog"]')
  if (!handOff || handOff.dialog !== dialog) return
  const { button } = handOff
  handOff = null
  if (event.defaultPrevented || !button?.isConnected) return
  event.preventDefault()
  button.focus()
}
