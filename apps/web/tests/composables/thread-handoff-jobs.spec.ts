import { afterEach, expect, jest, test } from '@jest/globals'
import { effectScope, nextTick, ref } from 'vue'
import { useThreadHandoffJobs } from '~/composables/useThreadHandoffJobs'
import { buildThreadTimeline } from '~/lib/thread-timeline'
import type { ThreadDetailDto } from '~/lib/thread-types'

const previous = Object.getOwnPropertyDescriptor(globalThis, 'useApi')
afterEach(() => {
  if (previous) Object.defineProperty(globalThis, 'useApi', previous)
  else Reflect.deleteProperty(globalThis, 'useApi')
})

test('reactively loads and renders each worktree handoff when the aggregate is cleared', async () => {
  const get = jest.fn(async (path: string) => ({ id: path.split('/').pop(), state: 'RUNNING', queuedAt: '2026-10-14T10:00:00Z' }))
  Object.assign(globalThis, { useApi: () => ({ $api: { get } }) })
  const plan = { jobId: 'p1', state: 'RUNNING', stateReason: null }
  const run = { jobId: 'r2', state: 'RUNNING', stateReason: null }
  const first = { repoId: 'r1', lastWrite: null, handoff: { plan, run: null } }
  const second = { repoId: 'r2', lastWrite: null, handoff: { plan: null, run: null } }
  const thread = ref<ThreadDetailDto>({ handoff: first.handoff, worktrees: [first] } as ThreadDetailDto)
  const scope = effectScope()
  const controller = scope.run(() => useThreadHandoffJobs('web', thread))
  if (!controller) throw new Error('inactive test scope')
  const settle = async () => { await nextTick(); await Promise.resolve(); await nextTick() }
  const cards = () => buildThreadTimeline([], thread.value, controller.jobs.value).filter(entry => entry.kind === 'job')
  try {
    await settle()
    expect(cards().map(entry => entry.job?.id)).toEqual(['p1'])
    thread.value = { ...thread.value, handoff: { plan: null, run: null }, worktrees: [first, second] } as ThreadDetailDto
    await settle()
    expect(cards().map(entry => entry.job?.id)).toEqual(['p1'])
    const other = thread.value.worktrees?.[1]
    if (!other) throw new Error('second test worktree missing')
    other.handoff.run = run
    await settle()
    expect(cards().map(entry => entry.job?.id)).toEqual(['p1', 'r2'])
    expect(get).toHaveBeenCalledTimes(2)
    expect(controller.isHandoffJob('r2')).toBe(true)
  } finally { scope.stop() }
})
