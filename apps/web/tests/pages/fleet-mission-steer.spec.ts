import { describe, expect, test, jest } from '@jest/globals'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { nextTick, shallowRef, triggerRef } from 'vue'
import type { MissionDetailDto, MissionItemDto } from '~/lib/fleet-missions'

function required<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`Expected ${label}`)
  return value
}
const item = (answer: string | null = null): MissionItemDto => ({ id: 'i1', phaseId: 'p1', kind: 'question', text: 'Question?', answer, answeredById: null, deliveredPhase: null })
const mission = (state: string, answer: string | null = null): MissionDetailDto => ({ id: 'm1', projectId: 'p1', repoId: 'r1', name: 'Mission', branch: 'b', planPath: 'PLAN.md', model: 'm', reviewModel: null, mergeAllowed: true, costCapUsd: '10', spentUsd: '1', maxPhases: 4, minutesPerPhase: 30, protectedPaths: [], state, stopReason: state === 'PAUSED' ? 'waiting_for_answers' : null, stopDetail: null, createdBy: { type: 'USER', id: 'u1' }, approvalRequestId: null, createdAt: '', repository: 'repo', openItems: answer ? 0 : 1, phases: [], checkpoints: [], items: [item(answer)] })

function mountSteer(value: MissionDetailDto, options: { requestStatus?: string; pending?: boolean } = {}) {
  const heldMap = shallowRef(new Map<string, { requestId: string; fingerprint: string }>())
  const pause = jest.fn(async () => options.pending ? { kind: 'pending', request: { id: 'r1' } } : { kind: 'done', value: {} })
  const resume = jest.fn(async () => ({ kind: 'done', value: {} }))
  const stop = jest.fn(async () => options.pending ? { kind: 'pending', request: { id: 'r1' } } : { kind: 'done', value: {} })
  let requestStatus = options.requestStatus ?? 'pending'
  const getRequest = jest.fn(async () => ({ status: requestStatus }))
  const refresh = jest.fn(async () => undefined)
  const toastError = jest.fn()
  const mounted = mountSfc(webFile('components', 'fleet', 'missions', 'MissionSteer.vue'), { props: { mission: value, slug: 'web', canSteer: true, refresh }, globals: { useFleetMissions: () => ({ pause, resume, stop }), useI18n: () => ({ t: (key: string) => key }), useAppToast: () => ({ error: toastError }), useConfirm: () => ({ confirm: async () => true }), useHeldRequests: () => ({ held: (key: string) => heldMap.get(key) ?? null, hold: (key: string, hold: { requestId: string; fingerprint: string }) => heldMap.set(key, hold), release: (key: string) => heldMap.delete(key) }), useApprovalInbox: () => ({ get: getRequest }) }, alias: { '~/composables/useApprovalInbox': { useApprovalInbox: () => ({ get: getRequest }) }, '~/composables/useApi': { extractApiError: (error: unknown) => error instanceof Error ? error.message : 'error' }, '~/composables/useHeldRequests': { requestFingerprint: () => '{}', useHeldRequests: () => ({ held: (key: string) => heldMap.value.get(key) ?? null, hold: (key: string, hold: { requestId: string; fingerprint: string }) => { heldMap.value.set(key, hold); triggerRef(heldMap) }, release: (key: string) => { heldMap.value.delete(key); triggerRef(heldMap) } }) } }, components: { NuxtLink: { template: '<a><slot/></a>' } } })
  return { mounted, pause, resume, stop, getRequest, refresh, toastError, heldMap, setRequestStatus: (status: string) => { requestStatus = status } }
}

describe('mission steering / answer behavior', () => {
  test('AC-2: request hold remains pending and releases after later rejected request read', async () => {
    const x = mountSteer(mission('RUNNING'), { pending: true })
    const pause = required(x.mounted.one('button'), 'Pause button')
    await (pause.props.onClick as () => Promise<void>)()
    expect(x.heldMap.value.has('fleet.mission.pause:m1')).toBe(true)
    x.mounted.setProps({ mission: mission('RUNNING') })
    await Promise.resolve(); await Promise.resolve()
    expect(x.getRequest).toHaveBeenCalledWith('r1')
    expect(x.heldMap.value.has('fleet.mission.pause:m1')).toBe(true)
    expect(x.mounted.one('button')?.props.disabled).toBe(true)
    x.setRequestStatus('rejected')
    x.mounted.setProps({ mission: mission('RUNNING') })
    await nextTick()
    expect(x.heldMap.value.has('fleet.mission.pause:m1')).toBe(false)
    x.mounted.unmount()
  })

  test('AC-7: resume refusal shows API text and refreshes mission', async () => {
    const x = mountSteer(mission('PAUSED'))
    x.resume.mockRejectedValue(new Error('API refused'))
    const button = required(x.mounted.one('button'), 'Resume button')
    await (button.props.onClick as () => Promise<void>)()
    expect(x.toastError).toHaveBeenCalledWith('API refused')
    expect(x.refresh).toHaveBeenCalled()
    x.mounted.unmount()
  })

  test('AC-6: pending stop is held and links to its request', async () => {
    const x = mountSteer(mission('RUNNING'), { pending: true })
    const stopButton = x.mounted.find('button')[1]
    await (stopButton?.props.onClick as () => Promise<void>)()
    expect(x.stop).toHaveBeenCalledWith('m1')
    expect(x.heldMap.value.has('fleet.mission.stop:m1')).toBe(true)
    expect(x.mounted.find('a')).toHaveLength(1)
    x.mounted.unmount()
  })

  test('AC-1: PENDING mission shows Stop', () => {
    const x = mountSteer(mission('PENDING'))
    expect(x.mounted.text()).toContain('fleet.missions.steer.stop')
    x.mounted.unmount()
  })

  test('AC-11: a pending answer is held under its mission and item key', async () => {
    const heldMap = new Map<string, { requestId: string; fingerprint: string }>()
    const answer = jest.fn(async () => ({ kind: 'pending', request: { id: 'r1' } }))
    const mounted = mountSfc(webFile('components', 'fleet', 'missions', 'MissionAnswerForm.vue'), { props: { missionId: 'm1', item: item(), slug: 'web', refresh: async () => undefined }, globals: { useI18n: () => ({ t: (key: string) => key }), useAppToast: () => ({ success: jest.fn(), error: jest.fn() }), useFleetMissions: () => ({ answer }), useApprovalInbox: () => ({ get: async () => ({ status: 'pending' }) }) }, alias: { '~/composables/useApi': { extractApiError: (error: unknown) => error instanceof Error ? error.message : 'error' }, '~/composables/useApprovalInbox': { useApprovalInbox: () => ({ get: async () => ({ status: 'pending' }) }) }, '~/composables/useHeldRequests': { requestFingerprint: () => '{}', useHeldRequests: () => ({ held: (key: string) => heldMap.get(key) ?? null, hold: (key: string, hold: { requestId: string; fingerprint: string }) => heldMap.set(key, hold), release: (key: string) => heldMap.delete(key) }) } }, components: { NuxtLink: { template: '<a><slot/></a>' } } })
    const textarea = required(mounted.one('textarea'), 'answer textarea')
    const updates = textarea.props.onInput as Array<(event: { target: { value: string } }) => void>
    for (const update of Array.isArray(updates) ? updates : [updates]) update({ target: { value: '  human answer  ' } })
    const form = required(mounted.one('form'), 'answer form')
    await (form.props.onSubmit as (event: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => undefined })
    for (let i = 0; i < 10; i++) await Promise.resolve()
    expect(answer).toHaveBeenCalledWith('m1', 'i1', 'human answer')
    expect(heldMap.has('fleet.mission.answer:m1:i1')).toBe(true)
    mounted.unmount()
  })

  test('AC-13: typed answer survives a poll returning the same open item', async () => {
    const mounted = mountSfc(webFile('components', 'fleet', 'missions', 'MissionAnswerForm.vue'), { props: { missionId: 'm1', item: item(), slug: 'web', refresh: async () => undefined }, globals: { useI18n: () => ({ t: (key: string) => key }), useAppToast: () => ({ success: jest.fn(), error: jest.fn() }), useFleetMissions: () => ({ answer: jest.fn() }), useApprovalInbox: () => ({ get: async () => ({ status: 'pending' }) }) }, alias: { '~/composables/useApi': { extractApiError: () => 'error' }, '~/composables/useApprovalInbox': { useApprovalInbox: () => ({ get: async () => ({ status: 'pending' }) }) }, '~/composables/useHeldRequests': { requestFingerprint: () => '{}', useHeldRequests: () => ({ held: () => null, hold: () => undefined, release: () => undefined }) } }, components: { NuxtLink: { template: '<a><slot/></a>' } } })
    const textarea = required(mounted.one('textarea'), 'answer textarea')
    const updates = textarea.props.onInput as Array<(event: { target: { value: string } }) => void>
    for (const update of Array.isArray(updates) ? updates : [updates]) update({ target: { value: 'draft survives' } })
    mounted.setProps({ item: item() })
    await Promise.resolve(); await Promise.resolve()
    expect((mounted.one('textarea')?.props.value)).toBe('draft survives')
    mounted.unmount()
  })
})
