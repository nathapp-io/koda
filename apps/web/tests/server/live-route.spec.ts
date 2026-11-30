import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals'
import { join } from 'path'

const routePath = join(__dirname, '..', '..', 'server', 'api', 'live.get.ts')
const g = globalThis as Record<string, unknown>
type Handler = (event: unknown) => Promise<unknown>
type Stream = ReadableStream<Uint8Array>

const status = jest.fn()
const setHeader = jest.fn()
const setHeaders = jest.fn()
const send = jest.fn(async (_event: unknown, stream: Stream) => {
  sentStream = stream
})
let sentStream: Stream | undefined
let query: Record<string, unknown>
let fetchStub: jest.Mock

beforeEach(() => {
  jest.resetModules()
  jest.clearAllMocks()
  sentStream = undefined
  query = {}
  fetchStub = jest.fn(async () => new Response('', { status: 200 }))
  g.defineEventHandler = (handler: unknown) => handler
  g.getQuery = () => query
  g.useRuntimeConfig = () => ({ apiInternalUrl: 'http://api:3100' })
  g.getRequestHeader = () => 'koda_token=a'
  g.setResponseStatus = status
  g.setResponseHeader = setHeader
  g.setResponseHeaders = setHeaders
  g.sendStream = send
  g.fetch = fetchStub
})

afterEach(() => {
  delete g.defineEventHandler
  delete g.getQuery
  delete g.useRuntimeConfig
  delete g.getRequestHeader
  delete g.setResponseStatus
  delete g.setResponseHeader
  delete g.setResponseHeaders
  delete g.sendStream
  delete g.fetch
})

async function loadHandler(): Promise<Handler> {
  const { default: handler } = await import(routePath) as { default: Handler }
  return handler
}

describe('GET /api/live', () => {
  test('rejects invalid query with status 400 and body without fetching', async () => {
    query = { channel: ['me', 'bad channel'] }
    const handler = await loadHandler()

    await expect(handler({ node: { res: { on: jest.fn() } } })).resolves.toBe('invalid live channel')

    expect(status).toHaveBeenCalledWith(expect.anything(), 400)
    expect(fetchStub).not.toHaveBeenCalled()
  })

  test('streams the merged live channel and sets the SSE content type', async () => {
    query = { channel: 'me' }
    const handler = await loadHandler()

    await handler({ node: { res: { on: jest.fn() } } })

    expect(setHeaders).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ 'content-type': 'text/event-stream' }))
    expect(fetchStub).toHaveBeenCalledTimes(1)
    const stream = sentStream
    expect(stream).toBeDefined()
    if (!stream) throw new Error('sendStream did not receive a stream')
    const reader = stream.getReader()
    await expect(reader.read()).resolves.toEqual({ value: new TextEncoder().encode('event: me/@open\ndata: {}\n\n'), done: false })
    await reader.cancel()
  })

  test.each([
    [undefined, 'no live channel'],
    [[], 'no live channel'],
    ['', 'invalid live channel'],
    ['project:Bad Slug', 'invalid live channel'],
    [['me', 'project:p1', 'project:p2', 'project:p3', 'project:p4', 'project:p5', 'project:p6'], 'too many live channels'],
  ])('rejects invalid channel query %j without fetching', async (channel, body) => {
    query = channel === undefined ? {} : { channel }
    const handler = await loadHandler()

    await expect(handler({ node: { res: { on: jest.fn() } } })).resolves.toBe(body)

    expect(status).toHaveBeenCalledWith(expect.anything(), 400)
    expect(fetchStub).not.toHaveBeenCalled()
  })
})
