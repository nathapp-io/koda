import { describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { loadSourceModule, webFile } from '../helpers/mount-sfc'
import { mockList, mockListItem } from '../helpers/mock-fixtures'
import { ApiError } from '~/composables/useApi'
import type { ProjectMockFilter, ProjectMocks } from '~/composables/useProjectMocks'
import type * as ProjectMocksModule from '~/composables/useProjectMocks'

const PATH = '/projects/web/mocks'
const ALL_OFF: ProjectMockFilter = { status: 'active', approved: 'any', openComments: false }

type Get = (path: string, options?: unknown) => Promise<unknown>

function setup(get: jest.Mock<Get>, initial: ProjectMockFilter = ALL_OFF) {
  const loaded = loadSourceModule(
    webFile('composables', 'useProjectMocks.ts'),
    { useApi: () => ({ $api: { get } }) },
  ) as unknown as typeof ProjectMocksModule
  const filter = Vue.ref<ProjectMockFilter>(initial)
  const state: ProjectMocks = loaded.useProjectMocks('web', filter)
  return { ...loaded, filter, state }
}

const listing = () => jest.fn<Get>(async () => mockList([mockListItem('a')], { total: 51 }))

describe('useProjectMocks', () => {
  test('is loading, then holds the page the route answered', async () => {
    const get = listing()
    const { state } = setup(get)
    expect(state.state.value).toBe('loading')

    await state.load()

    expect(state.state.value).toBe('ready')
    expect(state.items.value.map(item => item.id)).toEqual(['a'])
    expect(state.total.value).toBe(51)
    expect(get).toHaveBeenCalledWith(PATH, { query: { status: 'active', page: 1, limit: 50 } })
  })

  test.each([
    [{ status: 'all', approved: 'yes', openComments: true }, { status: 'all', approved: 'true', openComments: 'true' }],
    [{ status: 'archived', approved: 'no', openComments: false }, { status: 'archived', approved: 'false' }],
    [{ status: 'active', approved: 'any', openComments: false, ticketId: 't1' }, { status: 'active', ticketId: 't1' }],
  ] as const)('asks for %j', async (initial, query) => {
    const get = listing()
    const { state } = setup(get, initial)
    await state.load()
    expect(get).toHaveBeenCalledWith(PATH, { query: { ...query, page: 1, limit: 50 } })
  })

  test('setPage asks for that page', async () => {
    const get = listing()
    const { state } = setup(get)
    await state.setPage(2)
    expect(state.page.value).toBe(2)
    expect(get).toHaveBeenLastCalledWith(PATH, { query: { status: 'active', page: 2, limit: 50 } })
  })

  test('a call during a read asks once more and never shows the overtaken answer', async () => {
    const answers: ((value: unknown) => void)[] = []
    const get = jest.fn<Get>(() => new Promise((resolve) => { answers.push(resolve) }))
    const { state, filter } = setup(get)
    const first = state.load()
    filter.value = { ...ALL_OFF, status: 'all' }
    void state.load()
    void state.load()

    answers[0]?.(mockList([mockListItem('old')]))
    await new Promise(resolve => setImmediate(resolve))
    expect(state.items.value).toEqual([])
    expect(state.state.value).toBe('loading')
    answers[1]?.(mockList([mockListItem('new')]))
    await first

    expect(get).toHaveBeenCalledTimes(2)
    expect(state.items.value.map(item => item.id)).toEqual(['new'])
  })

  test('a 403 is refused and nothing is read again', async () => {
    const get = jest.fn<Get>(async () => { throw new ApiError(403, 'no', undefined, 403) })
    const { state } = setup(get)
    await state.load()
    await state.load()
    await state.setPage(2)
    expect(state.state.value).toBe('refused')
    expect(state.items.value).toEqual([])
    expect(get).toHaveBeenCalledTimes(1)
  })

  test('another failure is an error that a retry can clear', async () => {
    const get = listing()
    get.mockRejectedValueOnce(new ApiError(500, 'boom', undefined, 500))
    const { state } = setup(get)
    await state.load()
    expect(state.state.value).toBe('error')
    await state.load()
    expect(state.state.value).toBe('ready')
  })

  test('reads the filters and the page from a URL query, taking an unknown value as unfiltered', () => {
    const { mockListFromQuery } = setup(listing())
    expect(mockListFromQuery({ status: 'archived', approved: 'no', openComments: 'true', page: '3' }))
      .toEqual({ filter: { status: 'archived', approved: 'no', openComments: true }, page: 3 })
    expect(mockListFromQuery({ status: 'constructor', approved: ['yes'], openComments: 'false', page: '0' }))
      .toEqual({ filter: ALL_OFF, page: 1 })
  })

  test('writes only what differs from the default into the URL', () => {
    const { mockListQuery } = setup(listing())
    expect(mockListQuery(ALL_OFF, 1)).toEqual({})
    expect(mockListQuery({ status: 'all', approved: 'yes', openComments: true }, 2))
      .toEqual({ status: 'all', approved: 'yes', openComments: 'true', page: '2' })
  })
})
