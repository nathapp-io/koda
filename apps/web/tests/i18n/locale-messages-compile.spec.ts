import { createRequire } from 'node:module'
import en from '../../i18n/locales/en.json'
import zh from '../../i18n/locales/zh.json'

// `nuxt dev` refuses to serve a whole locale file to the browser when one message looks like HTML or
// does not compile, and every page then shows raw keys (#786). A production build only warns, so
// this is the check that catches it. Write a literal bracket as {'<'} or {'>'}.
interface MessageCompiler {
  detectHtmlTag: (source: string) => boolean
  baseCompile: (source: string, options: { onError: (error: Error) => void }) => unknown
}

// The compiler is a dependency of vue-i18n, not of this app, so it is reached through vue-i18n.
function loadCompiler(): MessageCompiler {
  const fromApp = createRequire(__filename)
  const fromVueI18n = createRequire(fromApp.resolve('vue-i18n'))
  const fromCoreBase = createRequire(fromVueI18n.resolve('@intlify/core-base'))
  return fromCoreBase('@intlify/message-compiler') as MessageCompiler
}

const compiler = loadCompiler()

function messages(node: unknown, path = ''): Array<[string, string]> {
  if (typeof node === 'string') return [[path, node]]
  if (typeof node !== 'object' || node === null) return []
  return Object.entries(node).flatMap(([key, value]) => messages(value, path ? `${path}.${key}` : key))
}

function problems(source: string): string[] {
  const errors: string[] = []
  compiler.baseCompile(source, { onError: (error) => { errors.push(error.message) } })
  return compiler.detectHtmlTag(source) ? ['looks like HTML', ...errors] : errors
}

describe('locale messages load in development', () => {
  test('the check reports a raw tag and a broken placeholder, and accepts escaped brackets', () => {
    expect(problems('feat/<feature>')).toEqual(['looks like HTML'])
    expect(problems('{count')).not.toEqual([])
    expect(problems("feat/{'<'}feature{'>'}")).toEqual([])
  })

  test.each([['en', en], ['zh', zh]])('every %s message compiles and holds no raw tag', (_locale, locale) => {
    const all = messages(locale)
    expect(all.length).toBeGreaterThan(1000)
    const bad = all.flatMap(([key, source]) => problems(source).map((problem) => `${key}: ${problem}`))
    expect(bad).toEqual([])
  })
})
