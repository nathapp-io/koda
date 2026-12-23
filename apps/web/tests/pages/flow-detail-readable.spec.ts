import { describe, expect, test, jest } from '@jest/globals'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { nextTick } from 'vue'
import { formatDateTime } from '~/lib/format-date-time'
import type { FleetFlowDto, FleetFlowOverviewDto } from '~/lib/fleet-flows'

type LocaleValue = string | { [key: string]: LocaleValue }
const en = JSON.parse(readFileSync(join(__dirname, '../../i18n/locales/en.json'), 'utf8')) as LocaleValue
const zh = JSON.parse(readFileSync(join(__dirname, '../../i18n/locales/zh.json'), 'utf8')) as LocaleValue
const localeValue = (key: string): LocaleValue | undefined => key.split('.').reduce<LocaleValue | undefined>((value, part) => typeof value === 'object' ? value[part] : undefined, en)
const translate = (key: string): string => {
  const value = localeValue(key)
  return typeof value === 'string' ? value : key
}
const interpolate = (key: string, named: Record<string, unknown> = {}): string =>
  translate(key).replace(/\{(\w+)\}/g, (match, name: string) => name in named ? String(named[name]) : match)
const hasTranslation = (key: string): boolean => typeof localeValue(key) === 'string'
const flow = (overrides: Partial<FleetFlowDto> = {}): FleetFlowDto => ({
  id: 'flow-id', projectId: 'p', repoId: 'r', threadId: null, entry: 'THREAD', createdBy: { type: 'USER', id: 'u' }, branch: 'b', specSha: 'sha', pinnedRunnerId: null,
  roles: { reviewer: 'reviewer', supervisor: 'supervisor' }, costCapUsd: '1', spentUsd: '0', state: 'COMPLETED', approval: null, uiMockGap: null, uiMockGapAcked: false, stopReason: null, stopDetail: null, endedAt: null,
  createdAt: '2026-01-02T03:04:05.000Z', features: [], url: '/', ...overrides,
})
const overview = (jobs: FleetFlowOverviewDto['jobs'] = []): FleetFlowOverviewDto => ({ repo: null, ticketRef: null, jobs, truncated: false, unknownCostCount: 0 })
const mountPage = async (current: FleetFlowDto, overviewValue = overview()) => {
  const header = jest.fn()
  const mounted = mountSfc(webFile('pages', '[project]', 'flows', '[id].vue'), {
    globals: {
      useRoute: () => ({ params: { project: 'acme', id: current.id } }),
      useI18n: () => ({ t: interpolate, te: hasTranslation }),
      useAppToast: () => ({ success: jest.fn(), error: jest.fn() }),
      useFleetFlows: () => ({ get: async () => current, overview: async () => overviewValue }),
      useProjectMemberNames: () => ({ load: async () => undefined, nameOf: () => null }),
      useProjectPermissions: () => ({ permissions: { value: { has: () => false } } }),
    },
    alias: {
      '~/composables/useFleetFlows': { useFleetFlows: () => ({ get: async () => current, overview: async () => overviewValue }) },
      '~/composables/useVisiblePolling': { useVisiblePolling: () => ({ start: jest.fn(), stop: jest.fn() }) },
      '~/composables/useProjectMemberNames': { useProjectMemberNames: () => ({ load: async () => undefined, nameOf: () => null }) },
      '~/composables/usePermissions': { useProjectPermissions: () => ({ permissions: { value: { has: () => false } } }) },
    },
    components: { LoadingState: { template: '<div>Loading</div>' }, PageHeader: { props: ['title', 'subtitle'], setup(props: { title: string; subtitle: string }) { header(props); return () => null } }, FlowFeatureSection: { template: '<div />' }, NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' } },
  })
  for (let i = 0; i < 5; i++) await Promise.resolve()
  return { mounted, header }
}

const valueAt = (locale: LocaleValue, key: string): string | undefined => {
  const value = key.split('.').reduce<LocaleValue | undefined>((current, part) => typeof current === 'object' ? current[part] : undefined, locale)
  return typeof value === 'string' ? value : undefined
}

describe('flow detail readable labels', () => {
  test('AC-13 has a non-empty flow ID label in both locales', () => {
    expect(valueAt(en, 'fleet.flows.detail.id')?.trim()).toBeTruthy()
    expect(valueAt(zh, 'fleet.flows.detail.id')?.trim()).toBeTruthy()
  })
  test('uses feature names as title, removes id from subtitle, and displays id/date details', async () => {
    const { mounted, header } = await mountPage(flow({ features: [{ feature: 'f17-min3', specPath: '', branch: null, dependsOn: [], state: 'COMPLETED', currentStep: null, prNumber: null, questionsJobId: null, questions: null, answers: null, answeredAt: null, mockPaths: [], mockRefsMissing: [] }] }))
    expect(header.mock.calls[0]?.[0]).toMatchObject({ title: 'f17-min3', subtitle: expect.not.stringContaining('flow-id') })
    expect(mounted.text()).toContain(translate('fleet.flows.detail.id'))
    expect(mounted.text()).toContain('flow-id')
    await nextTick()
    expect(mounted.text()).toContain(formatDateTime('2026-01-02T03:04:05.000Z', undefined))
    mounted.unmount()
  })
  test('uses fallback title when there are no features and formats recorded date', async () => {
    const { mounted, header } = await mountPage(flow({ approval: { mode: 'REQUEST', approverId: null, approvedAt: '2026-01-02T03:04:05.000Z', approvalRequestId: null } }))
    expect(header.mock.calls[0]?.[0]).toMatchObject({ title: translate('fleet.flows.detail.title') })
    await nextTick()
    expect(mounted.text()).toContain(formatDateTime('2026-01-02T03:04:05.000Z', undefined))
    mounted.unmount()
  })
  test('labels flow jobs with localized command and state and preserves unknown command', async () => {
    const jobs = [
      { id: 'j1', feature: null, step: null, command: 'AGENT', state: 'COMPLETED', costUsd: '0', queuedAt: '', finishedAt: null },
      { id: 'j2', feature: null, step: null, command: 'FOO_COMMAND', state: 'COMPLETED', costUsd: '0', queuedAt: '', finishedAt: null },
    ]
    const { mounted } = await mountPage(flow(), overview(jobs))
    expect(mounted.text()).toContain(translate('fleet.command.AGENT'))
    expect(mounted.text()).toContain(translate('fleet.state.COMPLETED'))
    expect(mounted.text()).toContain('FOO_COMMAND')
    mounted.unmount()
  })
})

describe('R3-29: flow detail links the source thread, shows the id small and labels the roles', () => {
  test('the source thread is linked when the flow has one', async () => {
    const { mounted } = await mountPage(flow({ threadId: 'th1' }))
    const hrefs = mounted.find('a').map(a => a.props.href ?? a.props.to)
    expect(hrefs).toContain('/acme/threads/th1')
    mounted.unmount()
  })

  test('no thread link when the flow has no source thread', async () => {
    const { mounted } = await mountPage(flow({ threadId: null }))
    const hrefs = mounted.find('a').map(a => a.props.href ?? a.props.to)
    expect(hrefs.some(href => typeof href === 'string' && href.includes('/threads/'))).toBe(false)
    mounted.unmount()
  })

  test('the raw flow id is small monospace text', async () => {
    const { mounted } = await mountPage(flow())
    const idValue = mounted.find('dd').find(dd => mounted.textOf(dd) === 'flow-id')
    expect(idValue).toBeDefined()
    expect(String(idValue?.props.class)).toContain('font-mono')
    expect(String(idValue?.props.class)).toContain('text-xs')
    mounted.unmount()
  })

  test('each role shows a readable description and its model id as secondary monospace text', async () => {
    const { mounted } = await mountPage(flow())
    const model = mounted.one('[data-testid="flow-role-reviewer-model"]')
    expect(model).toBeDefined()
    expect(mounted.textOf(model as never)).toBe('reviewer')
    expect(String(model?.props.class)).toContain('font-mono')
    expect(mounted.text()).toContain(translate('fleet.flows.detail.roleDescription.reviewer'))
    expect(mounted.text()).toContain(translate('fleet.flows.detail.roleDescription.supervisor'))
    mounted.unmount()
  })
})

describe('mock-flow-checks: a flow started without a committed approved mock', () => {
  const feature = (currentStep: string | null): FleetFlowDto['features'][number] => ({
    feature: 'f', specPath: '', branch: null, dependsOn: [], state: 'PENDING', currentStep, prNumber: null,
    questionsJobId: null, questions: null, answers: null, answeredAt: null, mockPaths: [], mockRefsMissing: [],
  })
  const line = async (over: Partial<FleetFlowDto>, jobs: FleetFlowOverviewDto['jobs'] = []) => {
    const { mounted } = await mountPage(flow(over), overview(jobs))
    const node = mounted.one('[data-testid="flow-mock-gap"]')
    const text = node === undefined ? null : mounted.textOf(node)
    expect(mounted.text()).toContain('flow-id')
    mounted.unmount()
    return text
  }

  const CHANGES = 'the spec changes UI'
  const UNDECLARED = 'the spec does not say whether it changes UI'
  const STARTED = `Started without a committed approved mock: ${CHANGES}.`
  const WILL = `Will start without a committed approved mock: ${CHANGES}.`

  test.each([
    ['changes', false, `Started without a committed approved mock: ${CHANGES}.`],
    ['changes', true, `Started without a committed approved mock: ${CHANGES} (acknowledged at start).`],
    ['undeclared', false, `Started without a committed approved mock: ${UNDECLARED}.`],
    ['undeclared', true, `Started without a committed approved mock: ${UNDECLARED} (acknowledged at start).`],
  ])('gap %s (acknowledged: %s) is said with its reason', async (uiMockGap, uiMockGapAcked, sentence) => {
    expect(await line({ uiMockGap, uiMockGapAcked, state: 'RUNNING' })).toBe(sentence)
  })

  test.each(['PENDING', 'APPROVED'])('a %s flow has not started, so it will start without one', async (state) => {
    expect(await line({ uiMockGap: 'changes', state })).toBe(WILL)
    expect(await line({ uiMockGap: 'changes', uiMockGapAcked: true, state }))
      .toBe(`Will start without a committed approved mock: ${CHANGES} (acknowledged at start).`)
  })

  test.each(['RUNNING', 'WAITING_MERGE', 'WAITING_ANSWER', 'COMPLETED'])('a %s flow has started', async (state) => {
    expect(await line({ uiMockGap: 'changes', state })).toBe(STARTED)
  })

  test('a flow stopped before any step ran has not started', async () => {
    expect(await line({ uiMockGap: 'changes', state: 'STOPPED', features: [feature(null)] })).toBe(WILL)
  })

  test('a flow stopped after a step ran has started', async () => {
    expect(await line({ uiMockGap: 'changes', state: 'STOPPED', features: [feature('PLAN')] })).toBe(STARTED)
    const job = { id: 'j1', feature: 'f', step: 'PLAN', command: 'RUN', state: 'COMPLETED', costUsd: '0', queuedAt: '', finishedAt: null }
    expect(await line({ uiMockGap: 'changes', state: 'STOPPED', features: [feature(null)] }, [job])).toBe(STARTED)
  })

  test.each([
    ['no gap', { uiMockGap: null, uiMockGapAcked: false }],
    ['a newer gap', { uiMockGap: 'a_newer_gap', uiMockGapAcked: true }],
    ['an older answer without the fields', { uiMockGap: undefined, uiMockGapAcked: undefined }],
  ])('says nothing for %s', async (_name, over) => {
    expect(await line(over)).toBeNull()
  })

  test('has the wording in both locales', () => {
    const keys = ['committed', 'refsMissing', 'startedWithout', 'startedWithoutAcked', 'willStartWithout', 'willStartWithoutAcked', 'reason.changes', 'reason.undeclared']
    for (const key of keys) expect(valueAt(zh, `fleet.flows.mocks.${key}`)?.trim()).toBeTruthy()
  })
})
