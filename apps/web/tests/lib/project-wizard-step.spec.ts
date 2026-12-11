import { describe, expect, test } from '@jest/globals'
import { wizardStep } from '~/lib/project-create'

describe('US-002 wizardStep', () => {
  test("AC-1: without a project always selects basics", () => expect(wizardStep('people', false)).toBe('basics'))
  test('AC-2: uses the first array query value', () => expect(wizardStep(['ready'], true)).toBe('ready'))
  test('AC-3: created projects do not return to basics', () => expect(wizardStep('basics', true)).toBe('repos'))
  test('AC-4: missing query defaults to repos for an existing project', () => expect(wizardStep(undefined, true)).toBe('repos'))
})
