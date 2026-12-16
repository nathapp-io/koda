/**
 * Focus helpers for an invalid form submission (US-001).
 *
 * A form whose submit was refused leaves the keyboard user where they were: the browser thinks
 * focus never moved, so these helpers put it on the first correction. Both are written against
 * shapes rather than the DOM types, because the server renders the app without a `document` and
 * the component-test harness renders plain records that have no `querySelector`.
 */

/** Anything that can be asked for its first invalid descendant — a form element, or a stand-in. */
export interface FocusRoot {
  querySelector(selector: string): { focus(): void } | null
}

/** The part of `document` `focusById` needs, so a test can pass its own. */
export interface FocusDocument {
  getElementById(id: string): { focus(): void } | null
}

/**
 * Focuses the first descendant carrying `aria-invalid="true"`; returns whether one was focused.
 *
 * A root without `querySelector` (SSR, the test harness's fake nodes) reports false instead of
 * throwing, and so does a root with nothing invalid in it.
 */
export function focusFirstInvalid(root: FocusRoot | null | undefined): boolean {
  if (!root || typeof root.querySelector !== 'function') return false
  const element = root.querySelector('[aria-invalid="true"]')
  if (!element || typeof element.focus !== 'function') return false
  element.focus()
  return true
}

/**
 * Focuses the element with this id in the document; returns whether one was found.
 *
 * `doc` defaults to `globalThis.document`; without one (SSR) the call reports false.
 */
export function focusById(id: string, doc: FocusDocument | undefined = globalThis.document): boolean {
  if (!doc || typeof doc.getElementById !== 'function') return false
  const element = doc.getElementById(id)
  if (!element || typeof element.focus !== 'function') return false
  element.focus()
  return true
}
