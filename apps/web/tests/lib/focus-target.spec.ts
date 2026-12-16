/**
 * US-001: the two focus helpers an invalid submission calls. Both are DOM-optional on purpose: the
 * web app renders on the server, and the component-test harness renders plain records that have no
 * `querySelector` — neither may throw.
 */
import { describe, expect, jest, test } from '@jest/globals'
import { focusById, focusFirstInvalid } from '../../lib/focus-target'
import type { FocusRoot } from '../../lib/focus-target'

describe('focusFirstInvalid', () => {
  test('AC-8: focuses the first descendant carrying aria-invalid="true" and returns true', () => {
    const element = { focus: jest.fn() }
    const querySelector = jest.fn(() => element)
    const root: FocusRoot = { querySelector }

    expect(focusFirstInvalid(root)).toBe(true)

    expect(querySelector).toHaveBeenCalledTimes(1)
    expect(querySelector).toHaveBeenCalledWith('[aria-invalid="true"]')
    expect(element.focus).toHaveBeenCalledTimes(1)
  })

  test('AC-9: returns false for no root, for a root that finds nothing and for a root without querySelector', () => {
    expect(focusFirstInvalid(null)).toBe(false)
    expect(focusFirstInvalid(undefined)).toBe(false)
    expect(focusFirstInvalid({ querySelector: () => null })).toBe(false)
    // The mount-sfc harness renders plain records: no querySelector, no focus, no DOM.
    expect(focusFirstInvalid({} as unknown as FocusRoot)).toBe(false)
    expect(focusFirstInvalid({ querySelector: 'nope' } as unknown as FocusRoot)).toBe(false)
  })

  test('a found element without a focus function is not focused and reports false', () => {
    const element = {} as { focus(): void }
    const root: FocusRoot = { querySelector: () => element }

    expect(focusFirstInvalid(root)).toBe(false)
  })
})

describe('focusById', () => {
  test('AC-10: focuses the element the document returns for the id and returns true', () => {
    const element = { focus: jest.fn() }
    const doc = { getElementById: jest.fn(() => element) }

    expect(focusById('x', doc)).toBe(true)

    expect(doc.getElementById).toHaveBeenCalledWith('x')
    expect(element.focus).toHaveBeenCalledTimes(1)
  })

  test('AC-10: returns false when the element is missing, has no focus function, or there is no document', () => {
    expect(focusById('x', { getElementById: () => null })).toBe(false)
    expect(focusById('x', { getElementById: () => ({}) as { focus(): void } })).toBe(false)
    // SSR: this Jest environment is node, so there is no global document at all.
    expect(focusById('x')).toBe(false)
    expect(focusById('x', undefined)).toBe(false)
  })
})
