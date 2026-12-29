import { describe, test, expect, beforeEach, jest } from '@jest/globals'
import { join } from 'path'
import { isLiveMission, missionStateDotClass, missionStateKey } from '~/lib/fleet-missions'
import type { MissionDetailDto, MissionDto, MissionItemDto, MissionPage } from '~/lib/fleet-missions'
import type { ApprovalRequestSummary } from '~/lib/approval-requests'
import type { MissionStartBody } from '~/lib/mission-start'

const composablePath = join(__dirname, '../..', 'composables', 'useFleetMissions.ts')
const mission = { id: 'm1', state: 'PAUSED' } as MissionDto
const detail = { id: 'm1', name: 'search' } as MissionDetailDto
const item = { id: 'i1', answer: 'yes' } as MissionItemDto
const page: MissionPage = { records: [], total: 0, current: 1, size: 20, hasNext: false, hasPrev: false }
const request = { id: 'a1', permissionKey: 'fleet.mission.steer' } as ApprovalRequestSummary

function withApi(api: Record<string, jest.Mock>): void {
  (globalThis as Record<string, unknown>).useApi = () => ({ $api: api })
}

describe('useFleetMissions', () => {
  beforeEach(() => { (globalThis as Record<string, unknown>).useApi = undefined })

  test('AC-1: list gets one page of 20 at the requested page', async () => {
    const get = jest.fn(async () => page)
    withApi({ get })
    const { useFleetMissions } = await import(composablePath)

    expect(await useFleetMissions('web').list(2)).toBe(page)
    expect(get).toHaveBeenCalledWith('/projects/web/fleet/missions?current=2&size=20')
    await useFleetMissions('web').list(1)
    expect(get).toHaveBeenLastCalledWith('/projects/web/fleet/missions?current=1&size=20')
  })

  test('AC-2: answer posts the answer to the item route', async () => {
    const post = jest.fn(async () => item)
    withApi({ post })
    const { useFleetMissions } = await import(composablePath)

    expect(await useFleetMissions('web').answer('m1', 'i1', 'yes')).toEqual({ kind: 'done', value: item })
    expect(post).toHaveBeenCalledWith('/projects/web/fleet/missions/m1/items/i1/answer', { answer: 'yes' })
  })

  test('AC-3: stop answers pending when the API answers with an approval request', async () => {
    const post = jest.fn(async () => request)
    withApi({ post })
    const { useFleetMissions } = await import(composablePath)

    expect(await useFleetMissions('web').stop('m1')).toEqual({ kind: 'pending', request })
    expect(post).toHaveBeenCalledWith('/projects/web/fleet/missions/m1/stop')
  })

  test('AC-4: pause answers done with the mission the API answers', async () => {
    const post = jest.fn(async () => mission)
    withApi({ post })
    const { useFleetMissions } = await import(composablePath)

    expect(await useFleetMissions('web').pause('m1')).toEqual({ kind: 'done', value: mission })
    expect(post).toHaveBeenCalledWith('/projects/web/fleet/missions/m1/pause')
  })

  test('resume posts to its own route and maps both answers', async () => {
    const post = jest.fn(async () => mission)
    withApi({ post })
    const { useFleetMissions } = await import(composablePath)
    const api = useFleetMissions('web')

    expect(await api.resume('m1')).toEqual({ kind: 'done', value: mission })
    expect(post).toHaveBeenCalledWith('/projects/web/fleet/missions/m1/resume')
    post.mockImplementation(async () => request)
    expect(await api.resume('m1')).toEqual({ kind: 'pending', request })
  })

  test('US-005 AC-1: start posts the body to the missions route and answers done with the mission', async () => {
    const post = jest.fn(async () => mission)
    withApi({ post })
    const { useFleetMissions } = await import(composablePath)
    const body: MissionStartBody = {
      repoId: 'r1', name: 'search-2', planPath: 'docs/plan.md', model: 'openai/gpt-5',
      reviewModel: 'anthropic/claude-x', costCapUsd: 5, maxPhases: 50, minutesPerPhase: 60,
    }

    expect(await useFleetMissions('web').start(body)).toEqual({ kind: 'done', value: mission })
    expect(post).toHaveBeenCalledWith('/projects/web/fleet/missions', body)
  })

  test('US-005 AC-1: changeLimits posts its body to the limits route and answers done', async () => {
    const value = { mission, change: { id: 'c1' } }
    const post = jest.fn(async () => value)
    withApi({ post })
    const { useFleetMissions } = await import(composablePath)
    const body = { maxPhases: 12 }

    expect(await useFleetMissions('web').changeLimits('m1', body)).toEqual({ kind: 'done', value })
    expect(post).toHaveBeenCalledWith('/projects/web/fleet/missions/m1/limits', body)
  })

  test('US-005 AC-2: start answers pending when the API answers an approval request', async () => {
    const post = jest.fn(async () => request)
    withApi({ post })
    const { useFleetMissions } = await import(composablePath)
    const body: MissionStartBody = {
      repoId: 'r1', name: 'search-2', planPath: 'docs/plan.md', model: 'openai/gpt-5',
      reviewModel: 'anthropic/claude-x', costCapUsd: 5,
    }

    expect(await useFleetMissions('web').start(body)).toEqual({ kind: 'pending', request })
    expect(post).toHaveBeenCalledWith('/projects/web/fleet/missions', body)
  })

  test('US-005 AC-3: planFiles reads the plan-files route with the repoId', async () => {
    const files = { ref: 'main', files: ['docs/plan.md'], truncated: false }
    const get = jest.fn(async () => files)
    withApi({ get })
    const { useFleetMissions } = await import(composablePath)

    expect(await useFleetMissions('web').planFiles('r1')).toBe(files)
    expect(get).toHaveBeenCalledWith('/projects/web/fleet/missions/plan-files?repoId=r1')
  })

  test('planFiles keeps the repoId one query value', async () => {
    const get = jest.fn(async () => ({ ref: 'main', files: [], truncated: false }))
    withApi({ get })
    const { useFleetMissions } = await import(composablePath)

    await useFleetMissions('web').planFiles('a&b=c')
    expect(get).toHaveBeenCalledWith('/projects/web/fleet/missions/plan-files?repoId=a%26b%3Dc')
  })

  test('US-005 AC-4: list adds threadId only when it is given', async () => {
    const get = jest.fn(async () => page)
    withApi({ get })
    const { useFleetMissions } = await import(composablePath)
    const api = useFleetMissions('web')

    await api.list(1, 't1')
    expect(get).toHaveBeenLastCalledWith('/projects/web/fleet/missions?current=1&size=20&threadId=t1')
    await api.list(1)
    expect(get).toHaveBeenLastCalledWith('/projects/web/fleet/missions?current=1&size=20')
  })

  test('get reads the mission detail route and returns the API data unchanged', async () => {
    const get = jest.fn(async () => detail)
    withApi({ get })
    const { useFleetMissions } = await import(composablePath)

    expect(await useFleetMissions('web').get('m1')).toBe(detail)
    expect(get).toHaveBeenCalledWith('/projects/web/fleet/missions/m1')
  })

  test('a write treats a plain mission as done even when it carries no permission key', async () => {
    const post = jest.fn(async () => mission)
    withApi({ post })
    const { useFleetMissions } = await import(composablePath)

    expect(await useFleetMissions('web').stop('m1')).toEqual({ kind: 'done', value: mission })
  })

  test('ids stay one path segment', async () => {
    const get = jest.fn(async () => detail)
    withApi({ get })
    const { useFleetMissions } = await import(composablePath)

    await useFleetMissions('web').get('a/b')
    expect(get).toHaveBeenCalledWith('/projects/web/fleet/missions/a%2Fb')
  })

  test('all API errors reject with the identical error object', async () => {
    const error = new Error('failure')
    const get = jest.fn(async () => { throw error })
    const post = jest.fn(async () => { throw error })
    withApi({ get, post })
    const { useFleetMissions } = await import(composablePath)
    const api = useFleetMissions('web')

    for (const call of [
      () => api.list(1), () => api.list(1, 't1'), () => api.get('m1'), () => api.pause('m1'), () => api.resume('m1'),
      () => api.stop('m1'), () => api.answer('m1', 'i1', 'yes'), () => api.planFiles('r1'),
      () => api.start({ repoId: 'r1', name: 'search-2', planPath: 'docs/plan.md', model: 'm/x', reviewModel: 'm/y', costCapUsd: 1 }),
    ]) {
      await expect(call()).rejects.toBe(error)
    }
  })
})

describe('fleet mission state helpers', () => {
  test('AC-5: isLiveMission is true for PENDING, RUNNING and PAUSED and false for STOPPED and COMPLETED', () => {
    expect(['PENDING', 'RUNNING', 'PAUSED'].map(isLiveMission)).toEqual([true, true, true])
    expect(['STOPPED', 'COMPLETED'].map(isLiveMission)).toEqual([false, false])
  })

  test('isLiveMission is false for a state it does not know', () => {
    expect(isLiveMission('BOGUS')).toBe(false)
    expect(isLiveMission('')).toBe(false)
  })

  test('missionStateKey maps the five states and leaves an unknown state unmapped', () => {
    expect(['PENDING', 'RUNNING', 'PAUSED', 'STOPPED', 'COMPLETED'].map(missionStateKey)).toEqual([
      'fleet.missions.state.PENDING',
      'fleet.missions.state.RUNNING',
      'fleet.missions.state.PAUSED',
      'fleet.missions.state.STOPPED',
      'fleet.missions.state.COMPLETED',
    ])
    expect(missionStateKey('BOGUS')).toBeNull()
    expect(missionStateKey('toString')).toBeNull()
  })

  test.each([
    ['PENDING', 'bg-status-todo'],
    ['RUNNING', 'bg-status-active'],
    ['PAUSED', 'bg-status-review'],
    ['COMPLETED', 'bg-status-done'],
    // The mock paints a stopped mission with the neutral dot, as the flows table does for a stopped flow.
    ['STOPPED', 'bg-muted-foreground'],
    ['SOMETHING_NEW', 'bg-muted-foreground'],
  ])('missionStateDotClass maps %s to %s', (state, dot) => {
    expect(missionStateDotClass(state)).toBe(dot)
  })
})
