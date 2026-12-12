import { describe, test, expect } from '@jest/globals'
import { readFileSync } from 'fs'
import { join } from 'path'

const webDir = join(__dirname, '../..')
const componentPath = join(webDir, 'components', 'CreateAgentDialog.vue')

function getSource(): string {
  return readFileSync(componentPath, 'utf-8')
}

describe('US-001-B AC6: CreateAgentDialog key-reveal warning paragraph uses t("agents.rotateKey.apiKeyReveal.message")', () => {
  test('source uses t("agents.rotateKey.apiKeyReveal.message") for key-reveal warning paragraph', () => {
    const source = getSource()
    expect(source).toContain("t('agents.rotateKey.apiKeyReveal.message')")
  })

  test('source does not contain hardcoded "Copy this API key now. It will not be shown again." string', () => {
    const source = getSource()
    const hasHardcodedMessage = source.includes('Copy this API key now. It will not be shown again.')
    expect(hasHardcodedMessage).toBe(false)
  })
})

describe('US-001-B AC7: CreateAgentDialog key-reveal copy button idle label uses t("agents.rotateKey.apiKeyReveal.copy")', () => {
  test('source uses t("agents.rotateKey.apiKeyReveal.copy") for copy button when idle', () => {
    const source = getSource()
    expect(source).toContain("t('agents.rotateKey.apiKeyReveal.copy')")
  })

  test('source does not contain hardcoded "Copy" string for copy button initial state', () => {
    const source = getSource()
    const copyButtonInitialState = source.includes("ref('Copy')") || source.includes("ref(\"Copy\")")
    expect(copyButtonInitialState).toBe(false)
  })
})

describe('US-001-B AC8: CreateAgentDialog key-reveal copy button activated label uses t("agents.rotateKey.apiKeyReveal.copied")', () => {
  test('source uses t("agents.rotateKey.apiKeyReveal.copied") for copy button when activated', () => {
    const source = getSource()
    expect(source).toContain("t('agents.rotateKey.apiKeyReveal.copied')")
  })

  test('source does not contain hardcoded "Copied!" string for copy button activated state', () => {
    const source = getSource()
    const hasHardcodedCopied = source.includes("'Copied!'") || source.includes('"Copied!"')
    expect(hasHardcodedCopied).toBe(false)
  })
})

describe('US-001-B AC9: CreateAgentDialog key-reveal done button uses t("common.done")', () => {
  test('source uses t("common.done") for done button', () => {
    const source = getSource()
    expect(source).toContain("t('common.done')")
  })

  test('source does not contain hardcoded "Done" string in done button', () => {
    const source = getSource()
    // The dialog's Done controls are labelled from `common.done`; a literal label in the markup is
    // what this pins. (A regex over the whole button tag would also match `handleDone`.)
    const literalDone = />\s*Done\s*</.test(source)
    expect(literalDone).toBe(false)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// agent-accounts US-006: the Key step's connect copy and grant outcomes
// ──────────────────────────────────────────────────────────────────────────────

const CONNECT_KEYS = [
  ['agents.connect.title', "t('agents.connect.title')"],
  ['agents.connect.claudeCode', 'agents.connect.claudeCode'],
  ['agents.connect.codex', 'agents.connect.codex'],
  ['agents.connect.cli', 'agents.connect.cli'],
  ['agents.connect.copy', "t('agents.connect.copy')"],
  ['agents.connect.copied', "t('agents.connect.copied')"],
  ['agents.connect.unavailable', "t('agents.connect.unavailable')"],
  ['agents.connect.waiting', "t('agents.connect.waiting')"],
  ['agents.connect.signedIn', "t('agents.connect.signedIn')"],
  ['agents.connect.stillWaiting', "t('agents.connect.stillWaiting')"],
  ['agents.connect.checkAgain', "t('agents.connect.checkAgain')"],
] as const

const LOCALES = ['en', 'zh'] as const

function locale(locale: string): Record<string, unknown> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(`../../i18n/locales/${locale}.json`) as Record<string, unknown>
}

function at(tree: Record<string, unknown>, path: string): unknown {
  return path.split('.').reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], tree)
}

describe('US-006: the Key step copy comes from i18n, not from literals', () => {
  test('the dialog reads every connect key through t(), and the snippet labels as keys', () => {
    const source = getSource()
    for (const [key, usage] of CONNECT_KEYS) expect([key, source.includes(usage)]).toEqual([key, true])
  })

  test('the dialog uses the grant-result keys rather than wording them itself', () => {
    const source = getSource()
    expect(source).toContain("t('agents.create.grantFailed', ")
    expect(source).toContain("t('agents.create.grantPending', ")
    expect(source).not.toContain('Could not add to')
    expect(source).not.toContain('waits for approval')
    expect(source).not.toContain('Waiting for the first sign-in')
    expect(source).not.toContain('Sign-in check needs permission')
  })

  test.each(LOCALES)('%s defines every agents.connect key as a non-empty string', (name) => {
    const messages = locale(name)
    for (const [key] of CONNECT_KEYS) {
      const value = at(messages, key)
      expect([key, typeof value, String(value ?? '').trim().length > 0]).toEqual([key, 'string', true])
    }
  })

  test.each(LOCALES)('%s defines the grant results with their placeholders', (name) => {
    const messages = locale(name)
    expect(String(at(messages, 'agents.create.grantFailed'))).toContain('{project}')
    expect(String(at(messages, 'agents.create.grantFailed'))).toContain('{message}')
    expect(String(at(messages, 'agents.create.grantPending'))).toContain('{project}')
  })

  test('the English copy is the string the story specifies', () => {
    const messages = locale('en')
    expect(at(messages, 'agents.connect.unavailable')).toBe('Sign-in check needs permission to read agent accounts')
    expect(at(messages, 'agents.connect.waiting')).toBe('Waiting for the first sign-in…')
    expect(at(messages, 'agents.connect.signedIn')).toBe('Signed in')
    expect(at(messages, 'agents.connect.stillWaiting')).toBe('No sign-in yet')
    expect(at(messages, 'agents.create.grantFailed')).toBe('Could not add to {project}: {message}')
    expect(at(messages, 'agents.create.grantPending')).toBe('Adding to {project} waits for approval')
  })
})
