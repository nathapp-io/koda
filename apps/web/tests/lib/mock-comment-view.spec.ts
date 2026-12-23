import { describe, expect, test } from '@jest/globals'
import { anchorLabel } from '~/lib/mock-comment-view'
import { anchor } from '../helpers/mock-comment-fixtures'

/** The label is shown between quotes koda writes, so nothing from the mock may close them. */

/** Every character a reader in en or zh takes as closing (or opening) a quotation. */
const QUOTES = ['"', '\u201C', '\u201D', '\u201E', '\u201F', '\u00AB', '\u00BB', '\u300C', '\u300D', '\u300E', '\u300F']

describe('anchorLabel', () => {
  test.each(QUOTES)('turns %s into a single quote in the name and in the text', (quote) => {
    expect(anchorLabel(anchor({ text: `a${quote}b` }))).toBe("button: a'b")
    expect(anchorLabel(anchor({ mockElementId: `x${quote}y`, text: '' }))).toBe("x'y")
    expect(anchorLabel(anchor({ selector: `body > a${quote}:nth-of-type(1)`, text: '' }))).toBe("a'")
  })

  test('puts the label on one line', () => {
    expect(anchorLabel(anchor({ text: '  one \n two\t\u2028three\u0007 ' }))).toBe('button: one two three')
  })

  test('drops what a person cannot see or what reorders what they see', () => {
    expect(anchorLabel(anchor({ text: 'Ar\u202Echi\u200Bve' }))).toBe('button: Archive')
  })

  test('is the name alone when the text is only blanks', () => {
    expect(anchorLabel(anchor({ text: ' \n ' }))).toBe('button')
  })
})
