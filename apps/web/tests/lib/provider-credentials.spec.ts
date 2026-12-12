import { describe, expect, test } from '@jest/globals'
import { OTHER_PROVIDER, isToolProvider, modelKeyFormSchema } from '~/lib/provider-credentials'

describe('isToolProvider', () => {
  test('AC-1: recognizes MCP providers', () => {
    expect(isToolProvider('mcp-x')).toBe(true)
  })

  test('AC-2: recognizes web-search providers', () => {
    expect(isToolProvider('exa')).toBe(true)
  })

  test('AC-3: does not classify a model provider as a tool', () => {
    expect(isToolProvider('openai')).toBe(false)
  })
})

/** US-008: the project Model keys form's rules, which the card renders through vee-validate's FormMessage. */
describe('modelKeyFormSchema', () => {
  const t = (key: string) => key
  const form = (overrides: Record<string, string> = {}) => ({
    scope: 'PROJECT', repoId: '', provider: 'openai', providerOtherId: '', name: 'Team key', key: 'sk-live-0123456789abcdef', ...overrides,
  })
  const issues = (values: Record<string, string>) => {
    const parsed = modelKeyFormSchema(t).safeParse(values)
    return parsed.success ? [] : parsed.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }))
  }

  test('a listed provider with a name and a key passes', () => {
    expect(issues(form())).toEqual([])
  })

  test('a REPO key without a repository is refused on the repository field', () => {
    expect(issues(form({ scope: 'REPO' }))).toEqual([{ path: 'repoId', message: 'fleet.providerKeys.validation.repoRequired' }])
  })

  test('a typed provider id is accepted for Other', () => {
    expect(issues(form({ provider: OTHER_PROVIDER, providerOtherId: 'my-provider' }))).toEqual([])
  })

  test('a typed provider id that is not a provider id is refused', () => {
    expect(issues(form({ provider: OTHER_PROVIDER, providerOtherId: 'My-Provider' })))
      .toEqual([{ path: 'providerOtherId', message: 'fleet.providerKeys.validation.providerId' }])
  })

  test('a typed tool provider is refused with the tool-token message', () => {
    expect(issues(form({ provider: OTHER_PROVIDER, providerOtherId: 'mcp-github' })))
      .toEqual([{ path: 'providerOtherId', message: 'fleet.providerKeys.validation.toolProvider' }])
    expect(issues(form({ provider: OTHER_PROVIDER, providerOtherId: 'tavily' })))
      .toEqual([{ path: 'providerOtherId', message: 'fleet.providerKeys.validation.toolProvider' }])
  })

  test('the name and key rules still apply', () => {
    expect(issues(form({ name: '', key: 'short' })).map(issue => issue.message))
      .toEqual(['fleet.providerKeys.validation.nameLength', 'fleet.providerKeys.validation.keyLength'])
  })

  /**
   * B1: a conditional `FormField` unmounts when its choice stops holding and vee-validate drops the
   * unmounted field's value. Neither inactive field may then be read as a missing required value.
   */
  test('a form whose inactive fields are absent still passes', () => {
    const values: Record<string, string> = form()
    delete values.repoId
    delete values.providerOtherId
    expect(issues(values)).toEqual([])
  })

  test('a REPO key whose repository field is absent is still refused', () => {
    const values: Record<string, string> = form({ scope: 'REPO' })
    delete values.repoId
    expect(issues(values)).toEqual([{ path: 'repoId', message: 'fleet.providerKeys.validation.repoRequired' }])
  })
})
