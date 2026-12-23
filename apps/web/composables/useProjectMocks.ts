/**
 * The mocks of a project, one page at a time, as the filters ask. It reads when told to (`load`, `setPage`):
 * the list follows no live events.
 *
 * A 403 (no `mock.read`) is `refused`, and nothing is read again.
 */
import { ref, type Ref } from 'vue'
import { extractErrorStatus } from '~/composables/useApi'
import { apiPath } from '~/lib/api-path'
import type { MockListDto, MockListItemDto } from '~/lib/mock-types'

/** The most one page of the API holds. */
export const PROJECT_MOCKS_PAGE_SIZE = 50

export const MOCK_STATUS_FILTERS = ['active', 'archived', 'all'] as const
export const MOCK_APPROVED_FILTERS = ['any', 'yes', 'no'] as const

export interface ProjectMockFilter {
  status: (typeof MOCK_STATUS_FILTERS)[number]
  approved: (typeof MOCK_APPROVED_FILTERS)[number]
  openComments: boolean
  ticketId?: string
}

export type ProjectMocksState = 'loading' | 'ready' | 'refused' | 'error'

export interface ProjectMocks {
  items: Ref<MockListItemDto[]>
  /** Mocks that match the filters, on all pages. */
  total: Ref<number>
  page: Ref<number>
  state: Ref<ProjectMocksState>
  load: () => Promise<void>
  setPage: (page: number) => Promise<void>
}

/** The list a page URL names. A value it does not know reads as the default. */
export function mockListFromQuery(query: Readonly<Record<string, unknown>>): { filter: ProjectMockFilter; page: number } {
  return {
    filter: {
      status: MOCK_STATUS_FILTERS.find(value => value === query.status) ?? 'active',
      approved: MOCK_APPROVED_FILTERS.find(value => value === query.approved) ?? 'any',
      openComments: query.openComments === 'true',
    },
    page: typeof query.page === 'string' && /^[1-9][0-9]{0,5}$/.test(query.page) ? Number(query.page) : 1,
  }
}

/** The page URL's query for a list: defaults are left out. */
export function mockListQuery(filter: ProjectMockFilter, page: number): Record<string, string> {
  return {
    ...(filter.status === 'active' ? {} : { status: filter.status }),
    ...(filter.approved === 'any' ? {} : { approved: filter.approved }),
    ...(filter.openComments ? { openComments: 'true' } : {}),
    ...(page > 1 ? { page: String(page) } : {}),
  }
}

/** The API refuses a value it does not know, and `openComments=false`: a filter that is off is left out. */
function apiQuery(filter: ProjectMockFilter, page: number): Record<string, string | number> {
  return {
    status: filter.status,
    ...(filter.approved === 'any' ? {} : { approved: filter.approved === 'yes' ? 'true' : 'false' }),
    ...(filter.openComments ? { openComments: 'true' } : {}),
    ...(filter.ticketId ? { ticketId: filter.ticketId } : {}),
    page,
    limit: PROJECT_MOCKS_PAGE_SIZE,
  }
}

export function useProjectMocks(slug: string, filter: Ref<ProjectMockFilter>): ProjectMocks {
  const { $api } = useApi()
  const items = ref<MockListItemDto[]>([])
  const total = ref(0)
  const page = ref(1)
  const state = ref<ProjectMocksState>('loading')
  let loading: Promise<void> | null = null
  let loadAgain = false

  const read = async (): Promise<void> => {
    state.value = 'loading'
    try {
      const answer = await $api.get<MockListDto>(apiPath`/projects/${slug}/mocks`, { query: apiQuery(filter.value, page.value) })
      // Overtaken: the filters or the page have moved on since this was asked.
      if (loadAgain) return
      items.value = answer.items ?? []
      total.value = answer.total ?? 0
      state.value = 'ready'
    } catch (error) {
      if (extractErrorStatus(error) === 403) {
        items.value = []
        total.value = 0
        state.value = 'refused'
      } else if (!loadAgain) {
        state.value = 'error'
      }
    }
  }

  /** One read at a time; calls that arrive during a read ask for exactly one more. */
  const load = (): Promise<void> => {
    if (state.value === 'refused') return Promise.resolve()
    if (loading) {
      loadAgain = true
      return loading
    }
    loading = (async () => {
      do {
        loadAgain = false
        await read()
      } while (loadAgain && state.value !== 'refused')
      loading = null
    })()
    return loading
  }

  const setPage = (next: number): Promise<void> => {
    page.value = next
    return load()
  }

  return { items, total, page, state, load, setPage }
}
