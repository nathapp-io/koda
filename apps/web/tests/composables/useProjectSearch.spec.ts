import { describe, expect, test } from '@jest/globals'
import { shallowRef } from 'vue'
import { permissionSet } from '../../lib/permissions'
import { loadSourceModule, webFile } from '../helpers/mount-sfc'

const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() }

function setup(...keys: string[]) {
  const permissions = shallowRef(permissionSet(keys))
  const get = jest.fn()
  const post = jest.fn()
  const { useProjectSearch } = loadSourceModule(webFile('composables', 'useProjectSearch.ts'), {
    useApi: () => ({ $api: { get, post } }),
  }) as typeof import('../../composables/useProjectSearch')
  return { permissions, get, post, ...useProjectSearch('alpha', permissions) }
}

describe('project search', () => {
  test('fails closed and ignores empty or oversized queries', () => {
    const page = setup()
    page.search('test')
    page.permissions.value = permissionSet(['ticket.read'])
    page.search('  ')
    page.search('x'.repeat(101))
    expect(page.groups.value).toEqual([])
    expect(page.get).not.toHaveBeenCalled()
    expect(page.post).not.toHaveBeenCalled()
  })

  test('KB documents exclude mixed code and ticket hits even when returned by the API', async () => {
    const page = setup('kb.search')
    page.post.mockResolvedValue({ results: ['code', 'ticket', 'doc', 'manual'].map(source => ({ source, sourceId: source, content: '<b>text</b>' })) })
    page.search('  term ')
    await flush()
    expect(page.post).toHaveBeenCalledTimes(1)
    expect(page.post).toHaveBeenCalledWith('/projects/alpha/kb/search', { query: 'term', source: 'documents', limit: 20 })
    expect(page.get).not.toHaveBeenCalled()
    expect(page.groups.value[0].hits.map(hit => hit.title)).toEqual(['doc', 'manual'])
  })

  test('restricts memory to the active project and only links tickets with ticket.read', async () => {
    const page = setup('memory.read')
    page.get.mockResolvedValue({ records: [{ subject: 'ticket:id', ticketRef: 'A-2', predicate: 'reason', object: 'note' }], hasNext: true })
    page.search('note')
    await flush()
    expect(page.get).toHaveBeenCalledWith('/projects/alpha/memory', { query: {
      text: 'note', status: 'active', scope: 'project', excludePredicate: 'status', size: 20,
    } })
    expect(page.groups.value[0].limited).toBe(true)
    expect(page.groups.value[0].hits[0].href).toBeUndefined()
    page.permissions.value = permissionSet([])
    expect(page.groups.value).toEqual([])
  })

  test('keeps successes and retries only a failed source', async () => {
    const page = setup('fleet.knowledge.read', 'codeintel.read')
    page.get.mockResolvedValue({ items: [{ id: 'a/b::C', name: 'C', file: 'a/b' }], total: 1 })
    page.post.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue({ hits: [], lexicalOnly: true, empty: true })
    page.search('C & D')
    await flush()
    expect(page.groups.value.map(group => group.state)).toEqual(['failed', 'ready'])
    expect(page.groups.value[1].hits[0].href).toBe('/alpha/code-intel?q=C%20%26%20D&symbol=a%2Fb%3A%3AC')
    const group = page.groups.value[0]
    page.retry(group)
    page.retry(group)
    await flush()
    expect(page.post).toHaveBeenCalledWith('/projects/alpha/knowledge/search', { query: 'C & D', source: 'docs', limit: 20 })
    expect(page.post).toHaveBeenCalledTimes(2)
    expect(page.get).toHaveBeenCalledTimes(1)
    expect(group).toMatchObject({ state: 'ready', lexicalOnly: true, unindexed: true })
  })

  test('distinguishes disabled indexing from an unavailable store on a 409', async () => {
    const page = setup('fleet.knowledge.read')
    page.post.mockRejectedValue({ status: 409 })
    page.get.mockResolvedValueOnce({ enabled: false }).mockResolvedValueOnce({ enabled: true })
    page.search('login')
    await flush()
    expect(page.get).toHaveBeenCalledWith('/projects/alpha/knowledge/repos')
    expect(page.groups.value[0]).toMatchObject({ state: 'ready', disabled: true })
    page.search('logout')
    await flush()
    expect(page.groups.value[0].state).toBe('failed')
  })

  test('a slower old search cannot replace current results', async () => {
    const page = setup('ticket.read')
    let resolve!: (value: unknown) => void
    page.get.mockReturnValueOnce(new Promise(done => { resolve = done })).mockResolvedValue({ records: [{ ref: 'A-2', title: 'new' }] })
    page.search('old')
    page.search('new')
    await flush()
    resolve({ records: [] })
    await flush()
    expect(page.groups.value[0].hits[0].href).toBe('/alpha/tickets/A-2')
  })

  test('handles exact references, missing references and refusals independently', async () => {
    const page = setup('ticket.read')
    page.get.mockResolvedValueOnce({ ref: 'APP-3', title: 'Fix' }).mockRejectedValueOnce({ status: 404 })
      .mockResolvedValueOnce({ records: [] }).mockRejectedValueOnce({ status: 403 })
    page.search('app-3')
    await flush()
    expect(page.get).toHaveBeenCalledWith('/projects/alpha/tickets/APP-3')
    expect(page.groups.value[0].hits[0].title).toBe('APP-3 Fix')
    page.search('APP-4')
    await flush()
    expect(page.get).toHaveBeenCalledWith('/projects/alpha/tickets', { query: { search: 'APP-4', size: 20 } })
    page.search('APP-5')
    await flush()
    expect(page.groups.value[0].state).toBe('denied')
    expect(page.get).toHaveBeenCalledTimes(4)
  })
})
