import { describe, expect, test } from '@jest/globals'
import { computed, ref } from 'vue'
import enJson from '../../i18n/locales/en.json'
import zhJson from '../../i18n/locales/zh.json'
import {
  buildMissionStartSchema, missionModels, suggestMissionName, toMissionStartBody,
} from '~/lib/mission-start'
import type { MissionStartValues } from '~/lib/mission-start'
import type { FleetRunnerSummary } from '~/lib/fleet-types'

const t = (key: string): string => key

const values = (over: Partial<MissionStartValues> = {}): MissionStartValues => ({
  repoId: 'r1',
  planPath: 'docs/plan.md',
  name: 'search-2',
  model: 'openai/gpt-5',
  reviewModel: 'anthropic/claude-x',
  costCapUsd: 5,
  maxPhases: 50,
  minutesPerPhase: 60,
  protectedPaths: '',
  ...over,
})

const parse = (over: Partial<MissionStartValues> = {}, fromThread = false) =>
  buildMissionStartSchema(t, fromThread).safeParse(values(over))

const firstMessage = (over: Partial<MissionStartValues> = {}, fromThread = false): string | undefined => {
  const result = parse(over, fromThread)
  return result.success ? undefined : result.error.issues[0]?.message
}

describe('buildMissionStartSchema', () => {
  test('accepts a filled form', () => {
    expect(parse().success).toBe(true)
  })

  test('US-005 AC-9: a computed start-form schema uses the current locale after a language switch', () => {
    const locale = ref<'en' | 'zh'>('en')
    const translated = computed(() => buildMissionStartSchema(key => {
      const bundle: Record<string, unknown> = locale.value === 'en' ? enJson : zhJson
      return key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], bundle) as string
    }, false))
    expect(translated.value.safeParse(values({ name: 'Search' })).success).toBe(false)
    locale.value = 'zh'
    const result = translated.value.safeParse(values({ name: 'Search' }))
    expect(result.success).toBe(false)
    expect(!result.success && result.error.issues[0]?.message).toBe(zhJson.fleet.missions.start.errors.name)
  })

  test('US-005 AC-5: refuses the name Search and accepts search-2', () => {
    expect(parse({ name: 'Search' }).success).toBe(false)
    expect(firstMessage({ name: 'Search' })).toBe('fleet.missions.start.errors.name')
    expect(parse({ name: 'search-2' }).success).toBe(true)
  })

  test('refuses a name that is empty, too long or starts with a hyphen', () => {
    expect(firstMessage({ name: '' })).toBe('fleet.missions.start.errors.name')
    expect(firstMessage({ name: 'a'.repeat(49) })).toBe('fleet.missions.start.errors.name')
    expect(firstMessage({ name: '-search' })).toBe('fleet.missions.start.errors.name')
    expect(parse({ name: 'a'.repeat(48) }).success).toBe(true)
  })

  test('US-005 AC-6: refuses a review model that differs from the build model only by an option', () => {
    expect(parse({ model: 'openai/gpt-5', reviewModel: 'openai/gpt-5[high]' }).success).toBe(false)
    expect(firstMessage({ model: 'openai/gpt-5', reviewModel: 'openai/gpt-5[high]' })).toBe('fleet.missions.start.errors.reviewModel')
    expect(parse({ model: 'openai/gpt-5[high]', reviewModel: 'openai/gpt-5' }).success).toBe(false)
  })

  test('accepts a review model that differs from the build model', () => {
    expect(parse({ model: 'openai/gpt-5', reviewModel: 'anthropic/claude-x[high]' }).success).toBe(true)
  })

  test('US-005 AC-7: refuses a review model without a /, and a build model that starts with acp:', () => {
    expect(parse({ reviewModel: 'claude-x' }).success).toBe(false)
    expect(firstMessage({ reviewModel: 'claude-x' })).toBe('fleet.missions.start.errors.reviewModel')
    expect(parse({ model: 'acp:claude' }).success).toBe(false)
    expect(firstMessage({ model: 'acp:claude' })).toBe('fleet.missions.start.errors.model')
  })

  test('refuses a model that is empty or holds white space', () => {
    expect(firstMessage({ model: '' })).toBe('fleet.missions.start.errors.model')
    expect(firstMessage({ model: 'openai/gpt 5' })).toBe('fleet.missions.start.errors.model')
    expect(firstMessage({ model: 'openai/gpt\t5' })).toBe('fleet.missions.start.errors.model')
    expect(firstMessage({ reviewModel: '' })).toBe('fleet.missions.start.errors.reviewModel')
    expect(firstMessage({ reviewModel: 'anthropic/claude x' })).toBe('fleet.missions.start.errors.reviewModel')
  })

  test('US-005 AC-8: refuses a budget of 0 and of 1000.01, and accepts 1000', () => {
    expect(parse({ costCapUsd: 0 }).success).toBe(false)
    expect(firstMessage({ costCapUsd: 0 })).toBe('fleet.missions.start.errors.costCapUsd')
    expect(parse({ costCapUsd: 1000.01 }).success).toBe(false)
    expect(parse({ costCapUsd: 1000 }).success).toBe(true)
  })

  test('refuses a budget with more than four decimal places', () => {
    expect(parse({ costCapUsd: 1.23456 }).success).toBe(false)
    expect(parse({ costCapUsd: 0.0001 }).success).toBe(true)
  })

  // Fix round 1 (F1): the API checks the decimal string it is sent (`COST_RE` in
  // `apps/api/src/fleet/flows/flow-input.ts`: `^\d+(?:\.\d{1,4})?$`), so a value whose extra digits sit below
  // any tolerance on the scaled number must still be refused here — the API refuses it.
  test('refuses a budget of more than four decimal places however small the extra digits are', () => {
    expect(parse({ costCapUsd: 1.00000000001 }).success).toBe(false)
    expect(firstMessage({ costCapUsd: 1.00000000001 })).toBe('fleet.missions.start.errors.costCapUsd')
    expect(parse({ costCapUsd: 1e-13 }).success).toBe(false)
    expect(parse({ costCapUsd: 0.00001 }).success).toBe(false)
    expect(parse({ costCapUsd: 0.0001 }).success).toBe(true)
    expect(parse({ costCapUsd: 999.9999 }).success).toBe(true)
  })

  test('US-005 AC-9: refuses an empty plan path unless the plan comes from a thread', () => {
    expect(parse({ planPath: '' }).success).toBe(false)
    expect(firstMessage({ planPath: '' })).toBe('fleet.missions.start.errors.planPath')
    expect(parse({ planPath: '' }, true).success).toBe(true)
  })

  test('phases are 1 to 200 and minutes are 5 to 240', () => {
    expect(parse({ maxPhases: 1 }).success).toBe(true)
    expect(parse({ maxPhases: 200 }).success).toBe(true)
    expect(parse({ maxPhases: 0 }).success).toBe(false)
    expect(parse({ maxPhases: 201 }).success).toBe(false)
    expect(parse({ maxPhases: 1.5 }).success).toBe(false)
    expect(parse({ minutesPerPhase: 5 }).success).toBe(true)
    expect(parse({ minutesPerPhase: 240 }).success).toBe(true)
    expect(parse({ minutesPerPhase: 4 }).success).toBe(false)
    expect(parse({ minutesPerPhase: 241 }).success).toBe(false)
  })

  test('a filled form needs a repository', () => {
    expect(parse({ repoId: '' }).success).toBe(false)
    expect(firstMessage({ repoId: '' })).toBe('fleet.missions.start.errors.repoId')
  })

  test('the schema fills the defaults of the phases and the minutes', () => {
    const result = buildMissionStartSchema(t, false).safeParse({
      repoId: 'r1', planPath: 'docs/plan.md', name: 'search-2', model: 'openai/gpt-5',
      reviewModel: 'anthropic/claude-x', costCapUsd: 5,
    })
    expect(result.success && [result.data.maxPhases, result.data.minutesPerPhase]).toEqual([50, 60])
  })
})

describe('toMissionStartBody', () => {
  const thread = { threadId: 't1', version: 3 }

  test('US-005 AC-10: with a plan thread the body carries planThread and no planPath', () => {
    const body = toMissionStartBody(values(), thread)

    expect(body.planThread).toEqual({ threadId: 't1', version: 3 })
    expect(typeof body.planThread).toBe('object')
    expect('planPath' in body).toBe(false)
    expect(body).toMatchObject({
      repoId: 'r1', name: 'search-2', model: 'openai/gpt-5', reviewModel: 'anthropic/claude-x',
      costCapUsd: 5, maxPhases: 50, minutesPerPhase: 60,
    })
  })

  test('US-005 AC-10: without a plan thread the body carries planPath and no planThread', () => {
    const body = toMissionStartBody(values(), null)

    expect(body.planPath).toBe('docs/plan.md')
    expect('planThread' in body).toBe(false)
  })

  test('US-005 AC-11: the protected paths are one pattern per line, empty lines dropped', () => {
    const body = toMissionStartBody(values({ protectedPaths: 'deploy/**\n\ninfra/x' }), null)

    expect(body.protectedPaths).toEqual(['deploy/**', 'infra/x'])
  })

  test('US-005 AC-11: only empty lines leave the key out', () => {
    for (const protectedPaths of ['', '\n\n', '   \n \n']) {
      const body = toMissionStartBody(values({ protectedPaths }), null)
      expect('protectedPaths' in body).toBe(false)
    }
  })
})

describe('suggestMissionName', () => {
  test('US-005 AC-12: names a file from its own name, a plan file from its folder, and nothing from a name of no letters', () => {
    expect(suggestMissionName('docs/Search_v2.md')).toBe('search-v2')
    expect(suggestMissionName('.nax/features/billing/spec.md')).toBe('billing')
    expect(suggestMissionName('docs/计划.md')).toBe('')
  })

  test('reads spec, plan and readme in any case as the folder name', () => {
    expect(suggestMissionName('docs/PLAN.md')).toBe('docs')
    expect(suggestMissionName('a/b/ReadMe.MD')).toBe('b')
  })

  test('a plan file without a folder is named after itself', () => {
    expect(suggestMissionName('spec.md')).toBe('spec')
  })

  test('US-005 AC-13: cuts at 48 characters and trims the hyphen at either end', () => {
    const name = suggestMissionName(`docs/${'a'.repeat(47)}-${'b'.repeat(12)}.md`)

    expect(name).toHaveLength(47)
    expect(name.length).toBeLessThanOrEqual(48)
    expect(name.startsWith('-')).toBe(false)
    expect(name.endsWith('-')).toBe(false)
    expect(name).toBe('a'.repeat(47))
  })

  test('cuts a longer name at 48 characters without a hyphen at an end', () => {
    const name = suggestMissionName(`docs/${'a1'.repeat(40)}.md`)

    expect(name).toBe('a1'.repeat(24))
  })

  test('answers the empty text when nothing is left', () => {
    expect(suggestMissionName('')).toBe('')
    expect(suggestMissionName('docs/---.md')).toBe('')
  })
})

describe('missionModels', () => {
  const runner = (over: Partial<FleetRunnerSummary> = {}): FleetRunnerSummary => ({
    id: 'r1', name: 'runner', os: 'linux', arch: 'x64', labels: [], enabled: true, online: true, profiles: [],
    threadBackends: { native: [], acp: [] }, projectThreads: false, workspaceThreads: false,
    ...over,
  })

  test('US-005 AC-14: answers the sorted models of an online, enabled runner, each once', () => {
    const models = missionModels([
      runner({ threadBackends: { native: ['openai/gpt-5', 'anthropic/claude-x'], acp: [] } }),
    ])

    expect(models).toEqual(['anthropic/claude-x', 'openai/gpt-5'])
  })

  test('US-005 AC-14: leaves out a runner that is offline or disabled', () => {
    const offline = runner({ id: 'r2', online: false, threadBackends: { native: ['offline/model'], acp: [] } })
    const disabled = runner({ id: 'r3', enabled: false, threadBackends: { native: ['disabled/model'], acp: [] } })
    const online = runner({ id: 'r1', threadBackends: { native: ['openai/gpt-5'], acp: [] } })

    expect(missionModels([offline, disabled, online])).toEqual(['openai/gpt-5'])
  })

  test('includes the native catalog and drops the duplicates of two runners', () => {
    const first = runner({ id: 'r1', threadBackends: { native: ['openai/gpt-5'], nativeCatalog: ['openai/gpt-5', 'z/model'], acp: [] } })
    const second = runner({ id: 'r2', threadBackends: { native: ['openai/gpt-5', 'a/model'], acp: [] } })

    expect(missionModels([first, second])).toEqual(['a/model', 'openai/gpt-5', 'z/model'])
  })

  test('answers no model when no runner reports any', () => {
    expect(missionModels([])).toEqual([])
    expect(missionModels([runner()])).toEqual([])
    expect(missionModels([runner({ online: false })])).toEqual([])
  })
})
