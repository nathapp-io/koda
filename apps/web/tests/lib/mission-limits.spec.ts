import { describe, expect, test } from '@jest/globals'
import { buildMissionLimitsSchema, limitsNeedApproval, toMissionLimitsBody } from '~/lib/mission-limits'
import type { MissionDetailDto } from '~/lib/fleet-missions'
import type { MissionLimitsValues } from '~/lib/mission-limits'

const t = (key: string): string => key
const mission = (over: Partial<MissionDetailDto> = {}): MissionDetailDto => ({
  id: 'm1', projectId: 'p1', repoId: 'r1', name: 'search', branch: 'mission/search', planPath: 'plan.md',
  model: 'openai/build', reviewModel: 'anthropic/review', mergeAllowed: false, costCapUsd: '12.0000',
  spentUsd: '5.0000', maxPhases: 10, minutesPerPhase: 60, protectedPaths: [], state: 'PAUSED',
  stopReason: null, stopDetail: null, createdBy: { type: 'USER', id: 'u1' }, approvalRequestId: null,
  createdAt: '2027-01-01T00:00:00Z', repository: 'org/repo', openItems: 0, phases: [], items: [], checkpoints: [],
  ...over,
})
const values = (over: Partial<MissionLimitsValues> = {}): MissionLimitsValues => ({
  costCapUsd: 12, maxPhases: 10, model: 'openai/build', reviewModel: 'anthropic/review', ...over,
})
const parsed = (m: MissionDetailDto, v: MissionLimitsValues) => buildMissionLimitsSchema(t, m).safeParse(v)
const message = (m: MissionDetailDto, v: MissionLimitsValues) => {
  const result = parsed(m, v)
  return result.success ? undefined : result.error.issues[0]?.message
}

describe('mission limits', () => {
  test('US-005 AC-2: sends only maxPhases when that is the only difference', () => {
    expect(toMissionLimitsBody(values({ maxPhases: 12 }), mission())).toEqual({ maxPhases: 12 })
  })

  test('US-005 AC-3: approval depends on raises and model changes', () => {
    const m = mission()
    expect(limitsNeedApproval(values({ costCapUsd: 8 }), m)).toBe(false)
    expect(limitsNeedApproval(values({ costCapUsd: 8, model: 'openai/other' }), m)).toBe(true)
    expect(limitsNeedApproval(values({ maxPhases: 11 }), m)).toBe(true)
  })

  test('US-005 AC-4: lowered budget below spend shows costCapBelowSpent', () => {
    expect(message(mission({ spentUsd: '10.3000' }), values({ costCapUsd: 10 }))).toBe('fleet.missions.limits.errors.costCapBelowSpent')
  })

  test('US-005 AC-5: refuses phases below the highest phase number', () => {
    expect(message(mission({ phases: [{ id: 'p', number: 8, attempt: 1, jobId: null, outcome: null, status: null, summary: null, unverified: [], progressed: false, headSha: null }] }), values({ maxPhases: 7 }))).toBe('fleet.missions.limits.errors.maxPhasesBelowDone')
  })

  test('US-005 AC-6: allows changing phases with an unchanged budget below spend', () => {
    expect(parsed(mission({ costCapUsd: '10.0000', spentUsd: '10.3000' }), values({ costCapUsd: 10, maxPhases: 12 })).success).toBe(true)
  })

  test('US-005 AC-7: rejects review model equal to build model ignoring option', () => {
    expect(message(mission(), values({ reviewModel: 'openai/build[high]' }))).toBe('fleet.missions.limits.errors.reviewModel')
  })

  test('US-005 AC-8: a model change is valid when mission has no review model', () => {
    expect(parsed(mission({ reviewModel: null }), values({ model: 'openai/other', reviewModel: '' })).success).toBe(true)
  })

  test('US-005 AC-10: both locales contain all mission limit error keys', async () => {
    const en = (await import('../../i18n/locales/en.json')).default
    const zh = (await import('../../i18n/locales/zh.json')).default
    for (const locale of [en, zh]) {
      expect(locale.fleet.missions.limits.errors).toEqual(expect.objectContaining({
        costCapUsd: expect.any(String), costCapBelowSpent: expect.any(String), maxPhases: expect.any(String),
        maxPhasesBelowDone: expect.any(String), model: expect.any(String), reviewModel: expect.any(String),
      }))
    }
  })

  test('US-005 AC-11: null review model is omitted and ignored for approval', () => {
    const m = mission({ reviewModel: null })
    const v = values({ costCapUsd: 9, reviewModel: '' })
    expect(toMissionLimitsBody(v, m)).toEqual({ costCapUsd: 9 })
    expect(limitsNeedApproval(v, m)).toBe(false)
  })
})
