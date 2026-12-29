import { describe, expect, test, jest } from '@jest/globals'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ref, shallowRef, triggerRef } from 'vue'
import { createI18n } from 'vue-i18n'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { MissionDetailDto, MissionItemDto } from '~/lib/fleet-missions'
import { missionOutcomeDotClass } from '~/lib/fleet-missions'
import { ApiError } from '~/composables/useApi'

const webDir = join(__dirname, '../..')
const read = (...p: string[]): string => readFileSync(join(webDir, ...p), 'utf8')
const mission = (overrides: Partial<MissionDetailDto> = {}): MissionDetailDto => ({
  id: 'm1', projectId: 'p1', repoId: 'r1', name: 'Search', branch: 'mission/search', planPath: 'PLAN.md', model: 'build/model', reviewModel: null, mergeAllowed: true, costCapUsd: '10', spentUsd: '2', maxPhases: 8, minutesPerPhase: 30, protectedPaths: [], state: 'RUNNING', stopReason: null, stopDetail: null, createdBy: { type: 'USER', id: 'u1' }, approvalRequestId: null, createdAt: '2026-01-01', repository: 'acme/repo', openItems: 0, phases: [], items: [], checkpoints: [], ...overrides,
})
const item = (id: string, overrides: Partial<MissionItemDto> = {}): MissionItemDto => ({
  id, phaseId: 'ph1', kind: 'question', text: 'Which one?', answer: null, answeredById: null, deliveredPhase: null, ...overrides,
})
type Held = { requestId: string; fingerprint: string }
const ANSWER_HOLD = 'fleet.mission.answer:m1:i1'

function realWords(locale: 'en' | 'zh') {
  const { t, te } = createI18n({ legacy: false, locale, missingWarn: false, fallbackWarn: false, messages: { [locale]: JSON.parse(read('i18n', 'locales', `${locale}.json`)) } }).global
  return { t, te, locale: ref(locale) }
}
const phase = (outcome: MissionDetailDto['phases'][number]['outcome']): MissionDetailDto['phases'][number] => ({ id: `p-${outcome}`, number: 1, attempt: 1, jobId: null, outcome, status: null, summary: null, unverified: [], progressed: true, headSha: null })
const checkpoint = (overrides: Partial<MissionDetailDto['checkpoints'][number]> = {}): MissionDetailDto['checkpoints'][number] => ({ id: 'c1', number: 1, phaseNumber: 1, headSha: null, baseSha: null, prNumber: null, prUrl: null, changes: [], violations: [], reviewAttempt: 1, reviewJobId: null, reviewed: true, findings: [], ciState: 'green', preparedAt: null, outcome: 'clean', detail: null, mergeOutcome: null, mergeSha: null, createdAt: '', finishedAt: '', ...overrides })

/**
 * The page mounts its real children (MissionSteer, MissionItems, the answer form, checkpoints and
 * phases), so the harness supplies everything they read: the project keys through
 * `useProjectPermissions`, the member names, the tab-shared holds and the approval inbox they
 * reconcile those holds against.
 */
async function mountPage(options: {
  value?: MissionDetailDto
  error?: unknown
  pollValues?: MissionDetailDto[]
  pollError?: unknown
  /** The keys the viewer holds; empty (fail closed) unless a test names them. */
  keys?: readonly string[]
  /** Holds already in the tab when the page mounts (a remount or an in-app navigation). */
  held?: Record<string, Held>
  memberNames?: Readonly<Record<string, string>>
  memberLoad?: () => Promise<void>
  requestStatus?: string
  /** Renders the real texts of this locale instead of the keys. */
  words?: 'en' | 'zh'
} = {}) {
  let calls = 0
  let poll: (() => unknown) | null = null
  const get = jest.fn<() => Promise<MissionDetailDto>>(() => {
    calls++
    if (calls === 1 && options.error) return Promise.reject(options.error)
    if (calls > 1 && options.pollError) return Promise.reject(options.pollError)
    const next = calls > 1 ? options.pollValues?.shift() : options.value
    return Promise.resolve(next ?? mission())
  })
  const start = jest.fn(), stop = jest.fn()
  const heldMap = shallowRef(new Map<string, Held>(Object.entries(options.held ?? {})))
  const held = {
    held: (key: string) => heldMap.value.get(key) ?? null,
    hold: (key: string, request: Held) => { heldMap.value.set(key, request); triggerRef(heldMap) },
    release: (key: string) => { heldMap.value.delete(key); triggerRef(heldMap) },
  }
  const requestStatus = options.requestStatus ?? 'pending'
  const inbox = { get: jest.fn(async (_id: string) => ({ id: _id, status: requestStatus })) }
  const memberLoad = jest.fn(options.memberLoad ?? (async () => undefined))
  // Like the real composable, an id has no name until `load()` has answered: the signed-in user is
  // the only one it can name before that (here nobody is signed in).
  const loadedMembers = ref<{ userId: string; name: string }[]>([])
  const members = {
    members: loadedMembers,
    load: async () => {
      await memberLoad()
      loadedMembers.value = Object.entries(options.memberNames ?? {}).map(([userId, name]) => ({ userId, name }))
    },
    nameOf: (id: string) => loadedMembers.value.find(member => member.userId === id)?.name ?? null,
  }
  const keys = options.keys ?? []
  const permissionSet = { has: (key: string) => keys.includes(key), hasOwn: (key: string) => keys.includes(key) }
  const writes = { pause: jest.fn(), resume: jest.fn(), stop: jest.fn(), answer: jest.fn() }
  const missions = { get, ...writes }
  const mounted = mountSfc(webFile('pages', '[project]', 'missions', '[id].vue'), {
    globals: {
      useRoute: () => ({ params: { project: 'web', id: 'm1' } }),
      useI18n: () => options.words ? realWords(options.words) : ({ t: (key: string, params?: Record<string, unknown>) => key === 'fleet.missions.stopReason.review_rounds' ? 'Review rounds exhausted' : params ? `${key} ${Object.values(params).join(' ')}` : key, te: (key: string) => key === 'fleet.missions.stopReason.review_rounds', locale: ref('en') }),
      useFleetMissions: () => missions,
      useAppToast: () => ({ error: jest.fn(), success: jest.fn() }),
      useProjectPermissions: () => ({ permissions: ref(permissionSet), pending: ref(false), error: ref(null), refresh: jest.fn() }),
      useProjectMemberNames: () => members,
      useHeldRequests: () => held,
      useApprovalInbox: () => inbox,
      useConfirm: () => ({ confirm: async () => true }),
    },
    alias: {
      '~/composables/useFleetMissions': { useFleetMissions: () => missions },
      '~/composables/useVisiblePolling': { useVisiblePolling: (fn: () => unknown, ms: number) => { poll = fn; return { start: () => start(ms), stop, runNow: fn, isActive: () => false } } },
      '~/composables/useApi': { ApiError, extractApiError: (error: unknown) => error instanceof Error ? error.message : 'error' },
      '~/lib/safe-url': { safeHref: (url: unknown) => typeof url === 'string' && /^https?:/.test(url) ? url : '#' },
      '~/composables/useHeldRequests': { requestFingerprint: () => '{}', useHeldRequests: () => held },
      '~/composables/useApprovalInbox': { useApprovalInbox: () => inbox },
    },
    components: { LoadingState: { template: '<div>loading</div>' }, PageHeader: { props: ['title', 'subtitle'], template: '<header>{{title}} {{subtitle}}<slot name="actions"/></header>' }, NuxtLink: { props: ['to'], template: '<a :href="to"><slot/></a>' } },
  })
  for (let i = 0; i < 20; i++) await Promise.resolve()
  return { mounted, get, start, stop, poll: () => poll?.(), heldMap, inbox, memberLoad, writes }
}

describe('fleet mission detail page', () => {
  test('AC-1 shows mission name, branch, state and repository', async () => { const { mounted } = await mountPage(); expect(mounted.text()).toContain('Search'); expect(mounted.text()).toContain('mission/search'); expect(mounted.text()).toContain('fleet.missions.state.RUNNING'); expect(mounted.text()).toContain('acme/repo'); mounted.unmount() })
  test('AC-2 links pending approval', async () => { const { mounted } = await mountPage({ value: mission({ state: 'PENDING', approvalRequestId: 'a1' }) }); expect(mounted.find('a').some(n => n.props.href === '/web/approvals?id=a1')).toBe(true); mounted.unmount() })
  test('US-007 AC-12 links a mission with a plan thread and omits that link otherwise', async () => {
    const linked = await mountPage({ value: mission({ planThreadId: 't1', planThreadVersion: 4 }) })
    expect(linked.mounted.find('a').some(n => n.props.href === '/web/threads/t1')).toBe(true)
    expect(linked.mounted.text()).toContain('fleet.missions.start.version 4')
    linked.mounted.unmount()
    const plain = await mountPage({ value: mission({ planThreadId: null, planThreadVersion: null }) })
    expect(plain.mounted.find('a').some(n => n.props.href === '/web/threads/t1')).toBe(false)
    plain.mounted.unmount()
  })
  test('US-007 AC-13 includes branch_exists words in English and Chinese', () => {
    for (const locale of ['en', 'zh']) {
      const data = JSON.parse(read('i18n', 'locales', `${locale}.json`))
      expect(data.fleet.missions.stopReason.branch_exists).toBeTruthy()
    }
  })
  test('AC-3 shows localized stopped reason', async () => { const { mounted } = await mountPage({ value: mission({ state: 'STOPPED', stopReason: 'review_rounds' }) }); expect(mounted.text()).toContain('Review rounds exhausted'); mounted.unmount() })
  test('AC-4 shows detail alone for budget pause and omits empty pause reason section', async () => { const budget = await mountPage({ value: mission({ state: 'PAUSED', stopDetail: 'budget reached' }) }); expect(budget.mounted.text()).toContain('budget reached'); budget.mounted.unmount(); const empty = await mountPage({ value: mission({ state: 'PAUSED' }) }); expect(empty.mounted.text()).not.toContain('fleet.missions.detail.why'); empty.mounted.unmount() })
  test('AC-5 formats merged checkpoint sha', async () => { const { mounted } = await mountPage({ value: mission({ checkpoints: [{ id: 'c1', number: 1, phaseNumber: 1, headSha: null, baseSha: null, prNumber: null, prUrl: null, changes: [], violations: [], reviewAttempt: 1, reviewJobId: null, reviewed: true, findings: [], ciState: 'green', preparedAt: null, outcome: 'clean', detail: null, mergeOutcome: 'merged', mergeSha: '3f2a9c1b7d4e999', createdAt: '', finishedAt: '' }] }) }); expect(mounted.text()).toContain('3f2a9c1b7d4e'); mounted.unmount() })
  test('AC-6 shows blocked merge detail', async () => { const { mounted } = await mountPage({ value: mission({ checkpoints: [{ id: 'c1', number: 1, phaseNumber: 1, headSha: null, baseSha: null, prNumber: null, prUrl: null, changes: [], violations: [], reviewAttempt: 1, reviewJobId: null, reviewed: true, findings: [], ciState: null, preparedAt: null, outcome: 'clean', detail: 'needs review', mergeOutcome: 'blocked', mergeSha: null, createdAt: '', finishedAt: '' }] }) }); expect(mounted.text()).toContain('needs review'); mounted.unmount() })
  test('AC-7 lists finding severity and source', async () => { const { mounted } = await mountPage({ words: 'en', value: mission({ checkpoints: [{ id: 'c1', number: 1, phaseNumber: 1, headSha: null, baseSha: null, prNumber: null, prUrl: null, changes: [], violations: [], reviewAttempt: 1, reviewJobId: null, reviewed: true, findings: [{ severity: 'minor', source: 'review', text: 'check' }], ciState: null, preparedAt: null, outcome: 'findings', detail: null, mergeOutcome: null, mergeSha: null, createdAt: '', finishedAt: '' }] }) }); expect(mounted.text()).toContain('minor'); expect(mounted.text()).toContain('review'); expect(mounted.text()).toContain('check'); mounted.unmount() })
  test('AC-8 links safe PR urls and falls back for unsafe urls', async () => { const checkpoint = (prUrl: string) => ({ id: 'c1', number: 1, phaseNumber: 1, headSha: null, baseSha: null, prNumber: 4, prUrl, changes: [], violations: [], reviewAttempt: 1, reviewJobId: null, reviewed: true, findings: [], ciState: null, preparedAt: null, outcome: null, detail: null, mergeOutcome: null, mergeSha: null, createdAt: '', finishedAt: '' }); const safe = await mountPage({ value: mission({ checkpoints: [checkpoint('https://github.com/acme/repo/pull/4')] }) }); expect(safe.mounted.find('a').some(n => n.props.href === 'https://github.com/acme/repo/pull/4')).toBe(true); safe.mounted.unmount(); const unsafe = await mountPage({ value: mission({ checkpoints: [checkpoint('javascript:alert(1)')] }) }); expect(unsafe.mounted.find('a').some(n => n.props.href === '#')).toBe(true); unsafe.mounted.unmount() })
  test('AC-9 links phase job', async () => { const { mounted } = await mountPage({ value: mission({ phases: [{ id: 'p1', number: 1, attempt: 1, jobId: 'j1', outcome: 'green', status: 'done', summary: 'ok', unverified: [], progressed: true, headSha: null }] }) }); expect(mounted.find('a').some(n => n.props.href === '/web/fleet/jobs/j1')).toBe(true); mounted.unmount() })
  test('AC-10 renders phase summary as text', async () => { const { mounted } = await mountPage({ value: mission({ phases: [{ id: 'p1', number: 1, attempt: 1, jobId: null, outcome: 'green', status: 'done', summary: '<b>built</b>', unverified: [], progressed: true, headSha: null }] }) }); expect(mounted.text()).toContain('<b>built</b>'); expect(mounted.find('b')).toHaveLength(0); mounted.unmount() })
  test('AC-11 sorts phases and checkpoints newest first', async () => { const base = (id: string, number: number) => ({ id, number, phaseNumber: number, headSha: null, baseSha: null, prNumber: null, prUrl: null, changes: [], violations: [], reviewAttempt: 1, reviewJobId: null, reviewed: true, findings: [], ciState: null, preparedAt: null, outcome: null, detail: null, mergeOutcome: null, mergeSha: null, createdAt: '', finishedAt: null }); const { mounted } = await mountPage({ value: mission({ phases: [1, 2].map(n => ({ id: `p${n}`, number: n, attempt: 1, jobId: null, outcome: null, status: null, summary: `phase${n}`, unverified: [], progressed: false, headSha: null })), checkpoints: [base('c1', 1), base('c2', 2)] }) }); expect(mounted.text().indexOf('fleet.missions.phases.title 2 1')).toBeLessThan(mounted.text().indexOf('fleet.missions.phases.title 1 1')); expect(mounted.text().indexOf('fleet.missions.checkpoints.title 2')).toBeLessThan(mounted.text().indexOf('fleet.missions.checkpoints.title 1')); mounted.unmount() })
  test('AC-12 polls live state and stops after completed response', async () => { const { mounted, start, stop, poll } = await mountPage({ pollValues: [mission({ state: 'COMPLETED' })] }); expect(start).toHaveBeenCalledWith(15000); await poll(); for (let i = 0; i < 5; i++) await Promise.resolve(); expect(stop).toHaveBeenCalled(); mounted.unmount(); const ended = await mountPage({ value: mission({ state: 'COMPLETED' }) }); expect(ended.start).not.toHaveBeenCalled(); ended.mounted.unmount() })
  test('AC-13 failed poll retains loaded mission', async () => { const { mounted, poll } = await mountPage({ pollError: new Error('offline') }); await poll(); for (let i = 0; i < 5; i++) await Promise.resolve(); expect(mounted.text()).toContain('Search'); expect(mounted.text()).not.toContain('fleet.missions.detail.loadFailed'); mounted.unmount() })
  test('AC-14 maps first read errors', async () => { const missing = await mountPage({ error: new ApiError(404, 'missing') }); expect(missing.mounted.text()).toContain('fleet.missions.detail.notFound'); missing.mounted.unmount(); const failed = await mountPage({ error: new ApiError(500, 'failed') }); expect(failed.mounted.text()).toContain('fleet.missions.detail.loadFailed'); failed.mounted.unmount() })
  test('AC-15 stop reason words exist in both locales', () => { const keys = ['plan_complete','budget','max_phases','red_phases','review_rounds','no_progress','gates_unavailable','phase_failed','engine_failed','approval_rejected','stopped_by_person','creator_lost_access','branch_exists','waiting_for_answers','checkpoint_failed']; for (const locale of ['en', 'zh']) { const data = JSON.parse(read('i18n', 'locales', `${locale}.json`)); for (const key of keys) expect(data.fleet.missions.stopReason[key]).toBeTruthy() } })

  test('US-007 shows steering buttons and the answer form to a viewer with their keys', async () => {
    const { mounted } = await mountPage({ keys: ['fleet.mission.steer', 'fleet.mission.answer'], value: mission({ state: 'RUNNING', items: [item('i1')] }) })
    expect(mounted.text()).toContain('fleet.missions.steer.pause')
    expect(mounted.text()).toContain('fleet.missions.steer.stop')
    expect(mounted.text()).toContain('fleet.missions.answer.label')
    expect(mounted.find('form')).toHaveLength(1)
    mounted.unmount()
  })

  test('US-007 hides the steering buttons and the answer form from a viewer without their keys', async () => {
    const { mounted } = await mountPage({ value: mission({ state: 'RUNNING', items: [item('i1')] }) })
    expect(mounted.text()).not.toContain('fleet.missions.steer.pause')
    expect(mounted.text()).not.toContain('fleet.missions.answer.label')
    expect(mounted.find('form')).toHaveLength(0)
    mounted.unmount()
  })

  test('US-007 shows an answered item with its answer, its author and the phase that gets it', async () => {
    const { mounted } = await mountPage({
      value: mission({ items: [item('i1', { answer: 'The second', answeredById: 'u2', deliveredPhase: 3 })] }),
      memberNames: { u2: 'Dana' },
    })
    expect(mounted.text()).toContain('The second')
    expect(mounted.text()).toContain('Dana')
    expect(mounted.text()).toContain('fleet.missions.items.phase 3')
    mounted.unmount()
  })

  test('US-007 loads the project member names when it mounts', async () => {
    const { memberLoad, mounted } = await mountPage()
    expect(memberLoad).toHaveBeenCalled()
    mounted.unmount()
  })

  test('US-007 falls back to the id for an author who is no longer a member', async () => {
    const { mounted } = await mountPage({
      value: mission({ items: [item('i1', { answer: 'The second', answeredById: 'u9' })] }),
      memberNames: { u2: 'Dana' },
    })
    expect(mounted.text()).toContain('u9')
    expect(mounted.text()).toContain('fleet.missions.items.nextPhase')
    mounted.unmount()
  })

  test('US-007 keeps the page when the member-name read fails', async () => {
    const { mounted } = await mountPage({
      value: mission({ items: [item('i1', { answer: 'The second', answeredById: 'u2' })] }),
      memberLoad: async () => { throw new Error('members unavailable') },
    })
    expect(mounted.text()).toContain('The second')
    expect(mounted.text()).toContain('u2')
    mounted.unmount()
  })

  test('US-007 releases the answer hold of an item the first read already answers', async () => {
    const { mounted, heldMap } = await mountPage({
      value: mission({ items: [item('i1', { answer: 'yes', answeredById: 'u2' })] }),
      held: { [ANSWER_HOLD]: { requestId: 'r1', fingerprint: '{}' } },
    })
    expect(heldMap.value.has(ANSWER_HOLD)).toBe(false)
    mounted.unmount()
  })

  test('US-007 releases an answer hold when a poll answers its item, and keeps it while the request is pending', async () => {
    const x = await mountPage({
      value: mission({ state: 'RUNNING', items: [item('i1')] }),
      pollValues: [mission({ state: 'RUNNING', items: [item('i1', { answer: 'yes', answeredById: 'u2' })] })],
      held: { [ANSWER_HOLD]: { requestId: 'r1', fingerprint: '{}' } },
    })
    // The item is still open and its request is pending, so the first read keeps the hold.
    expect(x.inbox.get).toHaveBeenCalledWith('r1')
    expect(x.heldMap.value.has(ANSWER_HOLD)).toBe(true)
    await x.poll()
    for (let i = 0; i < 5; i++) await Promise.resolve()
    expect(x.heldMap.value.has(ANSWER_HOLD)).toBe(false)
    expect(x.mounted.text()).toContain('yes')
    x.mounted.unmount()
  })

  test('US-007 releases an answer hold whose request settled while its item is still open', async () => {
    const { mounted, heldMap } = await mountPage({
      value: mission({ state: 'RUNNING', items: [item('i1')] }),
      held: { [ANSWER_HOLD]: { requestId: 'r1', fingerprint: '{}' } },
      requestStatus: 'rejected',
    })
    expect(heldMap.value.has(ANSWER_HOLD)).toBe(false)
    mounted.unmount()
  })

  test.each([['en', 'Limits', 'Phases: 8 at most, 30 minutes each'], ['zh', '限制', '每阶段 30 分钟，最多 8 个阶段']] as const)('labels the limits without an unfilled text (%s)', async (words, label, value) => {
    const { mounted } = await mountPage({ words })
    const terms = mounted.find('dt').map(node => mounted.textOf(node).trim())
    expect(terms).toContain(label)
    expect(terms.filter(text => /phases of|分钟/.test(text))).toEqual([])
    expect(mounted.text()).toContain(value)
    mounted.unmount()
  })

  test('shows the state as a chip with the dot of the list page', async () => {
    const { mounted } = await mountPage({ words: 'en', value: mission({ state: 'PAUSED' }) })
    const chip = mounted.find('[data-testid="mission-state"]')[0]
    expect(chip && mounted.textOf(chip).trim()).toBe('Paused')
    expect(chip?.props.class).toContain('border')
    expect(mounted.find('span').some(node => String(node.props.class).includes('bg-status-review'))).toBe(true)
    mounted.unmount()
  })

  test('says why a mission is paused, and why it ended only when it has', async () => {
    const paused = await mountPage({ words: 'en', value: mission({ state: 'PAUSED', stopReason: 'waiting_for_answers' }) })
    expect(paused.mounted.text()).toContain('Why it is paused')
    expect(paused.mounted.text()).not.toContain('Why it ended')
    paused.mounted.unmount()
    const stopped = await mountPage({ words: 'en', value: mission({ state: 'STOPPED', stopReason: 'budget' }) })
    expect(stopped.mounted.text()).toContain('Why it ended')
    stopped.mounted.unmount()
  })

  test('words the outcomes, CI and findings in Chinese', async () => {
    const { mounted } = await mountPage({ words: 'zh', value: mission({
      phases: [phase('green'), phase('protected_paths')],
      checkpoints: [checkpoint({ outcome: 'findings', ciState: 'red', findings: [{ severity: 'major', source: 'protected', text: 'x' }] })],
    }) })
    const text = mounted.text()
    for (const word of ['通过', '受保护路径', '有问题', 'CI：未通过', '重要（受保护路径）：x']) expect(text).toContain(word)
    for (const code of ['green', 'red', 'protected_paths', 'findings', 'major']) expect(text).not.toContain(code)
    mounted.unmount()
  })

  test('shows an outcome this build has no words for in readable form', async () => {
    const { mounted } = await mountPage({ words: 'en', value: mission({ phases: [phase('timed_out' as 'failed')] }) })
    expect(mounted.text()).toContain('Timed out')
    expect(mounted.text()).not.toContain('timed_out')
    expect(mounted.text()).not.toContain('fleet.missions')
    mounted.unmount()
  })

  test.each([['RUNNING', 'In progress'], ['STOPPED', 'Not finished']])('words an open checkpoint of a %s mission', async (state, word) => {
    const { mounted } = await mountPage({ words: 'en', value: mission({ state, checkpoints: [checkpoint({ outcome: null, finishedAt: null })] }) })
    expect(mounted.text()).toContain(word)
    expect(mounted.find('span').some(node => String(node.props.class).includes('bg-status-active'))).toBe(state === 'RUNNING')
    mounted.unmount()
  })

  test.each([
    ['green', 'bg-status-done'], ['clean', 'bg-status-done'], ['findings', 'bg-status-review'], ['red', 'bg-status-rejected'],
    ['protected_paths', 'bg-status-rejected'], ['failed', 'bg-status-rejected'], [null, 'bg-status-active'], ['timed_out', 'bg-muted-foreground'],
  ])('gives the outcome %s its dot', (outcome, dot) => { expect(missionOutcomeDotClass(outcome)).toBe(dot) })

  test('US-006 AC-12 blocks Resume at a reached budget or phase limit only', async () => {
    for (const limitReached of ['budget', 'max_phases'] as const) {
      const blocked = await mountPage({ keys: ['fleet.mission.steer'], value: mission({ state: 'PAUSED', limitReached }) })
      const resume = blocked.mounted.find('button').find(button => blocked.mounted.textOf(button).includes('fleet.missions.steer.resume'))
      expect(resume?.props.disabled).toBe(true)
      expect(blocked.mounted.text()).toContain('fleet.missions.steer.raiseFirst')
      blocked.mounted.unmount()
    }
    const allowed = await mountPage({ keys: ['fleet.mission.steer'], value: mission({ state: 'PAUSED', limitReached: null }) })
    const resume = allowed.mounted.find('button').find(button => allowed.mounted.textOf(button).includes('fleet.missions.steer.resume'))
    expect(resume?.props.disabled).toBe(false)
    allowed.mounted.unmount()
  })

  test('US-006 AC-13 shows raised-limit notice only for cleared budget stop reasons', async () => {
    for (const stopReason of ['budget', 'max_phases']) {
      const raised = await mountPage({ keys: ['fleet.mission.steer'], value: mission({ state: 'PAUSED', stopReason, limitReached: null }) })
      expect(raised.mounted.text()).toContain('fleet.missions.detail.limitRaised')
      const text = raised.mounted.text()
      expect(text.indexOf('fleet.missions.detail.limitRaised')).toBeLessThan(text.indexOf('fleet.missions.limits.title'))
      raised.mounted.unmount()
    }
    const absent = await mountPage({ value: mission({ state: 'PAUSED', stopReason: 'budget' }) })
    expect(absent.mounted.text()).not.toContain('fleet.missions.detail.limitRaised')
    absent.mounted.unmount()
  })

  test('gives every action the look of a button', async () => {
    const { mounted } = await mountPage({ keys: ['fleet.mission.steer', 'fleet.mission.answer'], value: mission({ state: 'PAUSED', items: [item('i1')] }) })
    const buttons = mounted.find('button')
    expect(buttons).toHaveLength(4)
    for (const button of buttons) expect(String(button.props.class)).toMatch(/border.*min-h-11|min-h-11.*border/)
    mounted.unmount()
  })
})
