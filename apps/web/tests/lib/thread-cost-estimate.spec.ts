import { describe, expect, test } from '@jest/globals'
import { estimatedCostText } from '~/lib/thread-view'
import type { ThreadDto } from '~/lib/thread-types'

const acpThread = (estimatedCostUsd: string | null): Pick<ThreadDto, 'backend' | 'costUsd' | 'tokens' | 'estimatedCostUsd'> => ({
  backend: { kind: 'acp', agent: 'codex', model: 'gpt-6-luna' },
  costUsd: '0',
  tokens: { input: 24000, output: 10, cacheRead: 0, cacheWrite: 0 },
  estimatedCostUsd,
})

describe('estimatedCostText', () => {
  test("AC-1: rounds an estimate to two decimals", () => {
    expect(estimatedCostText(acpThread('0.0424'))).toBe('~$0.04')
  })

  test("AC-2: shows a positive amount below half a cent as less than one cent", () => {
    expect(estimatedCostText(acpThread('0.0024'))).toBe('<$0.01')
  })

  test("AC-3: rounds half a cent up", () => {
    expect(estimatedCostText(acpThread('0.005'))).toBe('~$0.01')
  })

  test.each([null, '0', 'abc'] as const)("AC-4/5/6: returns null for ineligible estimate %s", estimate => {
    expect(estimatedCostText(acpThread(estimate))).toBeNull()
  })

  test("AC-7: does not show an estimate for a native thread", () => {
    expect(estimatedCostText({ ...acpThread('0.04'), backend: { kind: 'native', model: 'gpt-5' }, costUsd: '0.12' })).toBeNull()
  })
})
