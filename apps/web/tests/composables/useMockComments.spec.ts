import { afterEach, describe, expect, jest, test } from '@jest/globals'
import { loadSourceModule, mountSetup, webFile } from '../helpers/mount-sfc'
import { enI18n } from '../helpers/fleet-harness'
import { ApiError } from '~/composables/useApi'
import { anchor, comment } from '../helpers/mock-comment-fixtures'
import type { MockComments } from '~/composables/useMockComments'
import { projectMockApi, type MockApi } from '~/lib/mock-api'
import type { MockCommentDto } from '~/lib/mock-comment-types'

const BASE = '/projects/acme/mocks/mk1/comments'
const apiError = (status: number, message = 'nope') => new ApiError(status, message, undefined, status)

let app: { unmount: () => void } | null = null
afterEach(() => { app?.unmount(); app = null })

function setup(initial: MockCommentDto[] = [comment('c1')]) {
  let list = initial
  const get = jest.fn(async (_path: string): Promise<unknown> => list)
  const post = jest.fn(async (_path: string, _body?: unknown): Promise<unknown> => ({ sent: 1, messageId: 'm' }))
  const patch = jest.fn(async (_path: string, _body?: unknown): Promise<unknown> => ({}))
  const put = jest.fn(async (_path: string, _body?: unknown): Promise<unknown> => ({}))
  const remove = jest.fn(async (_path: string): Promise<unknown> => undefined)
  const globals = { useI18n: enI18n, useApi: () => ({ $api: { get, post, patch, put, delete: remove } }) }
  const mod = loadSourceModule(webFile('composables', 'useMockComments.ts'), globals)
  let api!: MockComments
  app = mountSetup(() => { api = (mod.useMockComments as (api: MockApi, id: string) => MockComments)(projectMockApi('acme', 'th1'), 'mk1') })
  return { api, get, post, patch, put, remove, setList: (next: MockCommentDto[]) => { list = next } }
}

describe('useMockComments', () => {
  test('loads the comments and keeps them when a later read fails', async () => {
    const { api, get } = setup()
    await api.load()
    expect(get).toHaveBeenCalledWith(BASE)
    expect(api.comments.value.map(entry => entry.id)).toEqual(['c1'])
    get.mockRejectedValueOnce(apiError(500))
    await api.load()
    expect(api.comments.value).toHaveLength(1)
    expect(api.state.value).toBe('ready')
  })

  test('reports an error state when the first read fails', async () => {
    const { api, get } = setup()
    get.mockRejectedValueOnce(apiError(500))
    await api.load()
    expect(api.state.value).toBe('error')
  })

  test('only the newest read changes the list', async () => {
    const { api, get } = setup()
    let release: (value: unknown) => void = () => undefined
    get.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    const slow = api.load()
    await api.load()
    release([comment('old')])
    await slow
    expect(api.comments.value.map(entry => entry.id)).toEqual(['c1'])
  })

  test('writes go to the documented routes and reload', async () => {
    const { api, post, patch, put, remove, get } = setup()
    await api.load()
    const picked = anchor()
    expect(await api.create({ version: 2, body: 'hi', anchor: picked })).toEqual({ ok: true })
    expect(post).toHaveBeenLastCalledWith(BASE, { version: 2, body: 'hi', anchor: picked })
    await api.create({ version: 2, body: 'whole', anchor: null })
    expect(post).toHaveBeenLastCalledWith(BASE, { version: 2, body: 'whole' })
    await api.reply('c1', 'yes')
    expect(post).toHaveBeenLastCalledWith(BASE, { version: 2, body: 'yes', parentId: 'c1' })
    await api.edit('c1', 'new')
    expect(patch).toHaveBeenCalledWith(`${BASE}/c1`, { body: 'new' })
    await api.setResolved('c1', true)
    expect(put).toHaveBeenCalledWith(`${BASE}/c1/resolved`, { resolved: true })
    await api.remove('c1')
    expect(remove).toHaveBeenCalledWith(`${BASE}/c1`)
    expect(get).toHaveBeenCalledTimes(7)
  })

  test('a refused write answers the message and changes nothing', async () => {
    const { api, patch, get } = setup()
    await api.load()
    patch.mockRejectedValueOnce(apiError(403, 'This comment is not yours'))
    expect(await api.edit('c1', 'x')).toEqual({ ok: false, error: 'This comment is not yours' })
    expect(get).toHaveBeenCalledTimes(1)
    expect(api.comments.value[0]?.body).toBe('body of c1')
  })

  test('send answers what happened and reloads', async () => {
    const { api, post, get } = setup()
    await api.load()
    expect(await api.send()).toEqual({ kind: 'sent', n: 1, changed: 0 })
    expect(post).toHaveBeenCalledWith(`${BASE}/send`, {})
    expect(get).toHaveBeenCalledTimes(2)
    post.mockResolvedValueOnce({ sent: 0, messageId: 'm' })
    expect(await api.send()).toEqual({ kind: 'undelivered' })
  })

  test('send reports a held request', async () => {
    const { api, post } = setup()
    post.mockResolvedValueOnce({ id: 'req1', permissionKey: 'thread.message.send', status: 'pending' })
    expect(await api.send()).toEqual({ kind: 'held', requestId: 'req1' })
  })

  test('refuses a reply to a comment that is no longer listed', async () => {
    const { api, post } = setup()
    await api.load()
    expect(await api.reply('gone', 'yes')).toEqual({ ok: false, error: 'This comment no longer exists.' })
    expect(post).not.toHaveBeenCalled()
  })

  test('a held send whose reload failed says the list was not read', async () => {
    const { api, post, get } = setup()
    await api.load()
    post.mockResolvedValueOnce({ id: 'req1', permissionKey: 'thread.message.send', status: 'pending' })
    get.mockRejectedValueOnce(apiError(500))
    expect(await api.send()).toEqual({ kind: 'held', requestId: 'req1', unread: true })
  })

  test('a create answers the new comment id', async () => {
    const { api, post } = setup()
    post.mockResolvedValueOnce({ id: 'c9' })
    expect(await api.create({ version: 2, body: 'hi', anchor: null })).toEqual({ ok: true, id: 'c9' })
  })

  test('a held send reloads, so the pending flags show', async () => {
    const { api, post, setList } = setup()
    await api.load()
    post.mockImplementationOnce(async () => {
      setList([comment('c1', { pendingSend: true })])
      return { id: 'req1', permissionKey: 'thread.message.send', status: 'pending' }
    })
    await api.send()
    expect(api.comments.value[0]?.pendingSend).toBe(true)
  })

  test('a 409 with nothing left unsent is "nothing to send"', async () => {
    const { api, post, setList } = setup()
    await api.load()
    setList([comment('c1', { sentAt: '2026-12-23T01:00:00.000Z' })])
    post.mockRejectedValueOnce(apiError(409, 'This mock has no open comments to send'))
    expect(await api.send()).toEqual({ kind: 'nothing' })
  })

  test('another refusal carries the server message', async () => {
    const { api, post } = setup()
    await api.load()
    post.mockRejectedValueOnce(apiError(409, 'The earlier sends were discarded'))
    expect(await api.send()).toEqual({ kind: 'refused', error: 'The earlier sends were discarded' })
  })

  test('a send of the viewer\'s own comments says so in the body', async () => {
    const { api, post } = setup()
    await api.send({ mine: true })
    expect(post).toHaveBeenCalledWith(`${BASE}/send`, { mine: true })
  })

  test.each([
    // An API that does not count the changed comments answers without the field.
    [{ sent: 2, messageId: 'm' }, { kind: 'sent', n: 2, changed: 0 }],
    [{ sent: 2, changed: 1, messageId: 'm' }, { kind: 'sent', n: 2, changed: 1 }],
    [{ sent: 0, changed: 1, messageId: 'm' }, { kind: 'sent', n: 0, changed: 1 }],
    [{ sent: 0, changed: 0, messageId: 'm' }, { kind: 'undelivered' }],
    [{ sent: 0, changed: 0, messageId: null }, { kind: 'nothing' }],
    [{ sent: 0, messageId: null }, { kind: 'nothing' }],
    [{ sent: 0, messageId: 'm' }, { kind: 'undelivered' }],
    [{ id: 'req1', permissionKey: 'thread.message.send', status: 'pending' }, { kind: 'held', requestId: 'req1' }],
  ])('a send of one\'s own answered %j is %j', async (answer, outcome) => {
    const { api, post } = setup()
    post.mockResolvedValueOnce(answer)
    expect(await api.send({ mine: true })).toEqual(outcome)
  })

  test('every failure of a send of one\'s own is a refusal, a 409 with nothing unsent included', async () => {
    const { api, post } = setup([])
    post.mockRejectedValueOnce(apiError(409, 'This thread already holds five queued messages'))
    expect(await api.send({ mine: true }))
      .toEqual({ kind: 'refused', error: 'This thread already holds five queued messages' })
  })

  test('a load overtaken by a newer one resolves only once the list is current', async () => {
    const { api, get } = setup()
    let release: (value: unknown) => void = () => undefined
    get.mockImplementationOnce(async () => [comment('old')])
    get.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    let first = false
    const older = api.load().then(() => { first = true })
    const newer = api.load()
    for (let i = 0; i < 3; i += 1) await new Promise(resolve => setImmediate(resolve))
    expect(first).toBe(false)
    release([comment('new')])
    await Promise.all([older, newer])
    expect(api.comments.value.map(entry => entry.id)).toEqual(['new'])
  })
})
