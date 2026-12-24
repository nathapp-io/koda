import type { Mock } from 'vitest';
import { FastifyAdapter } from '@nestjs/platform-fastify'
import { Readable } from 'stream'
import { DEFAULT_RAW_BODY_LIMIT_BYTES, registerRawBodyHook } from './raw-body.hook'
import { registerRouteBodyLimitHook } from './route-body-limit.hook'

type HookRequest = Record<string, unknown> & { headers: Record<string, string>; rawBody?: Buffer }

type CapturedPayload = {
  hook: (request: HookRequest, reply: unknown, payload: AsyncIterable<Buffer>) => Promise<unknown>
}

function makeFastify(recorder: CapturedPayload): {
  addHook: (
    name: 'preParsing',
    fn: (request: HookRequest, reply: unknown, payload: AsyncIterable<Buffer>) => Promise<unknown>,
  ) => void
} {
  return {
    addHook: (_name, fn) => {
      recorder.hook = fn
    },
  }
}

function asPayload(buffer: Buffer): AsyncIterable<Buffer> {
  return Readable.from([buffer])
}

function replySpy(): { code: Mock; send: Mock } {
  return { code: vi.fn().mockReturnThis(), send: vi.fn() }
}

/** What the hook hands the JSON parser, as text. */
async function drain(stream: AsyncIterable<Buffer>): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8')
}

function makeRequest(headers: Record<string, string>): HookRequest {
  return { headers } as unknown as HookRequest
}

describe('registerRawBodyHook', () => {
  it('passes through non-JSON content types without buffering', async () => {
    const recorder: CapturedPayload = { hook: async () => undefined }
    registerRawBodyHook(makeFastify(recorder) as never)
    const passthrough = asPayload(Buffer.from('hello'))

    const request = makeRequest({ 'content-type': 'text/plain' })
    const result = await recorder.hook(request, replySpy(), passthrough)

    expect(result).toBe(passthrough)
    expect(request).not.toHaveProperty('rawBody')
  })

  it('captures rawBody bytes from JSON content and exposes them on the request', async () => {
    const recorder: CapturedPayload = { hook: async () => undefined }
    registerRawBodyHook(makeFastify(recorder) as never)

    const request = makeRequest({ 'content-type': 'application/json' })
    const payload = asPayload(Buffer.from('{"a":1}'))
    const result = await recorder.hook(request, replySpy(), payload)

    expect(request.rawBody).toEqual(Buffer.from('{"a":1}'))
    expect(request.headers?.['content-length']).toBe('7')
    expect(Buffer.isBuffer(result) || result instanceof Readable).toBe(true)
  })

  it('records the zero-length wire body and still hands the parser {} when no JSON body is sent', async () => {
    const recorder: CapturedPayload = { hook: async () => undefined }
    registerRawBodyHook(makeFastify(recorder) as never)

    const request = makeRequest({ 'content-type': 'application/json' })
    const result = await recorder.hook(request, replySpy(), Readable.from([]))

    // v2 signs the bytes that were sent, and here none were: storing the synthetic `{}` parser input
    // as rawBody would verify bytes the sender never wrote (webhook signature v2, review B1).
    expect(request.rawBody).toEqual(Buffer.alloc(0))
    expect(request.rawBody?.length).toBe(0)
    // The JSON parser still needs a document, so it keeps receiving the `{}` fallback (unchanged).
    expect(request.headers?.['content-length']).toBe('2')
    expect(await drain(result as AsyncIterable<Buffer>)).toBe('{}')
  })

  it('hands the parser the wire bytes when a JSON body is sent', async () => {
    const recorder: CapturedPayload = { hook: async () => undefined }
    registerRawBodyHook(makeFastify(recorder) as never)

    const request = makeRequest({ 'content-type': 'application/json' })
    const result = await recorder.hook(request, replySpy(), asPayload(Buffer.from('{"a":1}')))

    expect(request.rawBody).toEqual(Buffer.from('{"a":1}'))
    expect(await drain(result as AsyncIterable<Buffer>)).toBe('{"a":1}')
  })

  it('default limit is 1 MiB', () => {
    expect(DEFAULT_RAW_BODY_LIMIT_BYTES).toBe(1024 * 1024)
  })

  it('rejects with 413 and drains the rest of the stream when body exceeds the configured cap', async () => {
    const recorder: CapturedPayload = { hook: async () => undefined }
    registerRawBodyHook(makeFastify(recorder) as never, { maxBytes: 8 })

    const request = makeRequest({ 'content-type': 'application/json' })
    const reply = replySpy()

    // The first chunk is 4 bytes (passes), the second 4 bytes would push past
    // the 8-byte cap and the rest of the stream is consumed to avoid leaks.
    async function* chunks() {
      yield Buffer.from('1234')
      yield Buffer.from('5678')
      yield Buffer.from('9012')
    }

    await expect(
      recorder.hook(request, reply, chunks() as unknown as AsyncIterable<Buffer>),
    ).rejects.toMatchObject({
      statusCode: 413,
      fatal: true,
    })
    expect(reply.code).toHaveBeenCalledWith(413)
    expect(reply.send).toHaveBeenCalledWith('Request body too large')
  })

  it('respects a custom maxBytes option', async () => {
    const recorder: CapturedPayload = { hook: async () => undefined }
    registerRawBodyHook(makeFastify(recorder) as never, { maxBytes: 4 })

    const request = makeRequest({ 'content-type': 'application/json' })
    await recorder.hook(request, replySpy(), asPayload(Buffer.from('12')))
    expect(request.rawBody).toEqual(Buffer.from('12'))

    const rejected = recorder.hook(
      makeRequest({ 'content-type': 'application/json' }),
      replySpy(),
      asPayload(Buffer.from('12345')),
    )
    await expect(rejected).rejects.toMatchObject({ statusCode: 413 })
  })
})

describe('registerRawBodyHook: a route with its own body limit', () => {
  const SERVER_LIMIT = DEFAULT_RAW_BODY_LIMIT_BYTES * 4
  const ROUTE_LIMIT = DEFAULT_RAW_BODY_LIMIT_BYTES * 2
  // A real Fastify instance, so the hooks see the request shape it produces: `routeOptions.bodyLimit` is filled in
  // for every route from the server's own limit, and only `routeOptions.config` says what a route declared.
  const createServer = () => new FastifyAdapter({ bodyLimit: SERVER_LIMIT }).getInstance()
  let server: ReturnType<typeof createServer>

  beforeAll(async () => {
    server = createServer()
    registerRouteBodyLimitHook(server as never)
    registerRawBodyHook(server as never)
    server.post('/declared', { config: { bodyLimit: ROUTE_LIMIT } }, async () => 'ok')
    server.post('/plain', async () => 'ok')
    server.post('/fastify-option-only', { bodyLimit: ROUTE_LIMIT }, async () => 'ok')
    await server.ready()
  })

  afterAll(async () => {
    await server.close()
  })

  /** The status of posting a JSON body of exactly `bytes`. */
  const post = async (url: string, bytes: number) => {
    const payload = JSON.stringify('a'.repeat(bytes - 2))
    const res = await server.inject({ method: 'POST', url, payload, headers: { 'content-type': 'application/json' } })
    return res.statusCode
  }

  it('accepts a body over the default cap on a route that declares a larger one', async () => {
    await expect(post('/declared', ROUTE_LIMIT)).resolves.toBe(200)
  })

  it('refuses a body over the declared limit', async () => {
    await expect(post('/declared', ROUTE_LIMIT + 1)).resolves.toBe(413)
  })

  it.each(['/plain', '/fastify-option-only'])('keeps the default cap on %s, whatever Fastify allows', async (url) => {
    await expect(post(url, DEFAULT_RAW_BODY_LIMIT_BYTES)).resolves.toBe(200)
    await expect(post(url, DEFAULT_RAW_BODY_LIMIT_BYTES + 1)).resolves.toBe(413)
  })
})
