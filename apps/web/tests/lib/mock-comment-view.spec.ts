import { describe, expect, test } from '@jest/globals'
import { readFileSync } from 'fs'
import { join } from 'path'
import { anchorLabel, authorLabel, QUOTE_LIKE_CHARACTERS } from '~/lib/mock-comment-view'
import { enI18n } from '../helpers/fleet-harness'
import { anchor } from '../helpers/mock-comment-fixtures'

/** The label is shown between quotes koda writes, so nothing from the mock may close them. */

/** Every character a reader takes as closing (or opening) a quotation. */
const QUOTES = [
  0x22, 0x201C, 0x201D, 0x201E, 0x201F, 0xAB, 0xBB, 0x300C, 0x300D, 0x300E, 0x300F, 0xFF02, 0x301D, 0x301E, 0x301F,
  0xFF62, 0xFF63, 0xFE41, 0xFE42, 0xFE43, 0xFE44, 0x2033, 0x2036, 0x2BA, 0x2DD, 0x2EE, 0x3003, 0x5F4, 0x275D, 0x275E,
].map(code => String.fromCodePoint(code))

/** The string the API's source declares, read as text: the apps may not import each other. */
function apiQuoteLikeCharacters(): string {
  const file = join(__dirname, '..', '..', '..', 'api', 'src', 'fleet', 'mocks', 'mock-comment-rules.ts')
  const declared = /QUOTE_LIKE_CHARACTERS =([^;]+);/.exec(readFileSync(file, 'utf8'))?.[1] ?? ''
  return [...declared.matchAll(/'([^']*)'/g)]
    .map(match => (match[1] ?? '').replace(/\\u([0-9A-F]{4})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))))
    .join('')
}

describe('anchorLabel', () => {
  test.each(QUOTES)('turns %s into a single quote in the name and in the text', (quote) => {
    expect(anchorLabel(anchor({ text: `a${quote}b` }))).toBe("button: a'b")
    expect(anchorLabel(anchor({ mockElementId: `x${quote}y`, text: '' }))).toBe("x'y")
    expect(anchorLabel(anchor({ selector: `body > a${quote}:nth-of-type(1)`, text: '' }))).toBe("a'")
  })

  test('neutralises the same characters as the API', () => {
    expect([...QUOTE_LIKE_CHARACTERS]).toEqual(QUOTES)
    expect(QUOTE_LIKE_CHARACTERS).toBe(apiQuoteLikeCharacters())
  })

  test('collapses a run that holds a quote-like character, and leaves apostrophes alone otherwise', () => {
    expect(anchorLabel(anchor({ text: 'a\u2033\u2033"b' }))).toBe("button: a'b")
    expect(anchorLabel(anchor({ text: "a'\u201C'b" }))).toBe("button: a'b")
    expect(anchorLabel(anchor({ text: "a''b" }))).toBe("button: a''b")
  })

  test.each(['', '\u200B', ' \n '])('names the element by its selector step when the name %j is empty once cleaned', (name) => {
    expect(anchorLabel(anchor({ mockElementId: name, text: '' }))).toBe('button:nth-of-type(2)')
    expect(anchorLabel(anchor({ mockElementId: name }))).toBe('button:nth-of-type(2): Archive')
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

describe('authorLabel', () => {
  const { t } = enI18n()

  test.each(['USER', 'AGENT'] as const)('is the name of a %s author', (type) => {
    expect(authorLabel({ type, id: 'u1', name: 'Mei' }, t)).toBe('Mei')
  })

  test('says the assistant wrote it, and for whom', () => {
    expect(authorLabel({ type: 'ASSISTANT', id: 'u1', name: 'Mei' }, t)).toBe('Assistant, for Mei')
  })
})
