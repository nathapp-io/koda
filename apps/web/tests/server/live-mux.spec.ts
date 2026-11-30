import { describe, expect, jest, test } from '@jest/globals'
import { openLiveMux } from '~/server/utils/live-mux'

const API = 'http://api:3100'

/** An upstream SSE response the test pushes chunks into, ends, or errors. */
class Upstream {
  private controller!: ReadableStreamDefaultController<Uint8Array>

  private readonly body = new ReadableStream<Uint8Array>({
    start: (controller) => { this.controller = controller },
  })

  response(): Response {
    return new Response(this.body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }

  send(text: string): void {
    this.controller.enqueue(new TextEncoder().encode(text))
  }

  end(): void {
    this.controller.close()
  }

  fail(): void {
    this.controller.error(new Error('upstream reset'))
  }
}

/** A never-ending empty SSE response, for tests that only look at the request side. */
function openResponse(): Response {
  return new Response(new ReadableStream({ start() {} }), { status: 200 })
}

type FetchHandler = (url: string, init: RequestInit | undefined) => Response | Promise<Response>

function fetchStub(handler: FetchHandler): jest.Mock<Promise<Response>, [string | URL | Request, RequestInit?]> {
  return jest.fn(async (url: string | URL | Request, init?: RequestInit) => handler(String(url), init))
}

function asFetch(stub: jest.Mock<Promise<Response>, [string | URL | Request, RequestInit?]>): typeof fetch {
  return stub as unknown as typeof fetch
}

function settle(): Promise<void> {
  return new Promise((resolve) => { setImmediate(resolve) })
}

function withTimeout<T>(promise: Promise<T>, ms = 2000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      setTimeout(() => reject(new Error('timed out waiting for the merged stream')), ms)
    }),
  ])
}

/** Every complete `\n\n`-terminated frame of a merged-stream text. */
function framesOf(text: string): string[] {
  const frames: string[] = []
  let rest = text
  let boundary = rest.indexOf('\n\n')
  while (boundary >= 0) {
    frames.push(rest.slice(0, boundary + 2))
    rest = rest.slice(boundary + 2)
    boundary = rest.indexOf('\n\n')
  }
  return frames
}

/** Reads the merged stream, accumulating frames until a predicate holds. */
class Merged {
  text = ''
  done = false
  private readonly decoder = new TextDecoder()

  constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>) {}

  private async pull(): Promise<void> {
    const result = await withTimeout(this.reader.read())
    if (result.done) {
      this.done = true
      return
    }
    this.text += this.decoder.decode(result.value, { stream: true })
  }

  async until(predicate: (text: string) => boolean): Promise<string> {
    while (!predicate(this.text) && !this.done) await this.pull()
    return this.text
  }

  /** Wait for the next complete frame (at least `count`). */
  frames(count: number): Promise<string> {
    return this.until((text) => framesOf(text).length >= count)
  }

  /** Wait for the frame whose event line is `event: <name>`. */
  frame(name: string): Promise<string> {
    return this.until((text) => text.includes(`event: ${name}\n`))
  }

  /** Read until the merged stream closes. */
  async toEnd(): Promise<string> {
    while (!this.done) await this.pull()
    return this.text
  }

  async nextReadIsDone(): Promise<boolean> {
    const result = await withTimeout(this.reader.read())
    return result.done === true
  }
}

function open(req: {
  channels: readonly string[]
  cookie?: string | undefined
  onClientClose?: (cb: () => void) => void
  fetchImpl: jest.Mock<Promise<Response>, [string | URL | Request, RequestInit?]>
}): Merged {
  const stream = openLiveMux({
    channels: req.channels,
    cookie: req.cookie,
    apiInternalUrl: API,
    onClientClose: req.onClientClose ?? (() => undefined),
    fetchImpl: asFetch(req.fetchImpl),
  })
  return new Merged(stream.getReader())
}

describe('openLiveMux upstreams', () => {
  test('AC-1: opens one API events stream per channel', async () => {
    const fetchImpl = fetchStub(() => openResponse())

    open({ channels: ['me', 'project:web'], fetchImpl })
    await settle()

    expect(fetchImpl.mock.calls.map(([url]) => String(url)).sort()).toEqual([
      'http://api:3100/api/me/events',
      'http://api:3100/api/projects/web/events',
    ])
  })

  test('AC-2: forwards the cookie and asks for an event stream on every channel', async () => {
    const fetchImpl = fetchStub(() => openResponse())

    open({ channels: ['me', 'project:web'], cookie: 'koda_token=a', fetchImpl })
    await settle()

    expect(fetchImpl.mock.calls).toHaveLength(2)
    for (const [, init] of fetchImpl.mock.calls) {
      expect(init?.headers).toEqual({ accept: 'text/event-stream', cookie: 'koda_token=a' })
    }
  })
})

describe('openLiveMux control frames', () => {
  test('AC-3: a 200 upstream opens the channel before its first frame', async () => {
    const upstream = new Upstream()
    const mux = open({ channels: ['project:web'], fetchImpl: fetchStub(() => upstream.response()) })

    upstream.send('event: ticket\ndata: {"id":"e1"}\n\n')
    const frames = framesOf(await mux.frames(2))

    expect(frames[0]).toBe('event: project:web/@open\ndata: {}\n\n')
    expect(frames[1]).toBe('event: project:web/ticket\ndata: {"id":"e1"}\n\n')
  })

  test('AC-6: a refused upstream closes only its own channel, with the status', async () => {
    const upstream = new Upstream()
    const fetchImpl = fetchStub((url) => (
      url.endsWith('/projects/web/threads/th1/events') ? new Response('denied', { status: 403 }) : upstream.response()
    ))
    const mux = open({ channels: ['me', 'thread:web:th1'], fetchImpl })

    const text = await mux.frame('thread:web:th1/@closed')

    expect(text).toContain('event: thread:web:th1/@closed\ndata: {"status":403}\n\n')
  })

  test('AC-7: the other channels keep streaming after a refusal', async () => {
    const me = new Upstream()
    const fetchImpl = fetchStub((url) => (
      url.endsWith('/projects/web/threads/th1/events') ? new Response('denied', { status: 403 }) : me.response()
    ))
    const mux = open({ channels: ['me', 'thread:web:th1'], fetchImpl })

    await mux.frame('thread:web:th1/@closed')
    me.send('event: ticket\ndata: {"id":"e7"}\n\n')
    const text = await mux.frame('me/ticket')

    expect(text).toContain('event: me/ticket\ndata: {"id":"e7"}\n\n')
  })

  test('AC-8: an upstream whose fetch throws closes its channel with 502', async () => {
    const fetchImpl = fetchStub((url) => {
      if (url.endsWith('/me/events')) throw new Error('ECONNREFUSED')
      return openResponse()
    })
    const mux = open({ channels: ['me', 'project:web'], fetchImpl })

    const text = await mux.frame('me/@closed')

    expect(text).toContain('event: me/@closed\ndata: {"status":502}\n\n')
  })

  test('AC-9: an upstream that ends closes its channel with 502 after its frames', async () => {
    const upstream = new Upstream()
    const mux = open({ channels: ['project:web'], fetchImpl: fetchStub(() => upstream.response()) })

    upstream.send('event: ticket\ndata: {"id":"e1"}\n\n')
    upstream.end()
    const text = await mux.toEnd()

    expect(framesOf(text)).toEqual([
      'event: project:web/@open\ndata: {}\n\n',
      'event: project:web/ticket\ndata: {"id":"e1"}\n\n',
      'event: project:web/@closed\ndata: {"status":502}\n\n',
    ])
  })

  test('AC-13: an upstream body that errors closes its channel with 502', async () => {
    const upstream = new Upstream()
    const mux = open({ channels: ['project:web'], fetchImpl: fetchStub(() => upstream.response()) })

    await mux.frame('project:web/@open')
    upstream.fail()
    const text = await mux.toEnd()

    expect(framesOf(text)).toEqual([
      'event: project:web/@open\ndata: {}\n\n',
      'event: project:web/@closed\ndata: {"status":502}\n\n',
    ])
  })
})

describe('openLiveMux frames', () => {
  test('AC-4: renames the event line and leaves id and data alone', async () => {
    const upstream = new Upstream()
    const mux = open({ channels: ['project:web'], fetchImpl: fetchStub(() => upstream.response()) })

    upstream.send('event: ticket\nid: e1\ndata: {"id":"e1"}\n\n')
    const frames = framesOf(await mux.frames(2))

    expect(frames[1]).toBe('event: project:web/ticket\nid: e1\ndata: {"id":"e1"}\n\n')
  })

  test('AC-5: assembles a frame split across chunks into exactly one frame', async () => {
    const upstream = new Upstream()
    const mux = open({ channels: ['project:web'], fetchImpl: fetchStub(() => upstream.response()) })

    upstream.send('event: ticket\ndata: {"id":')
    // Only the control frame is complete; the partial data line must not frame yet.
    expect(framesOf(await mux.frames(1))).toEqual(['event: project:web/@open\ndata: {}\n\n'])

    upstream.send('"e2"}\n\n')
    const text = await mux.frames(2)

    expect(framesOf(text)).toEqual([
      'event: project:web/@open\ndata: {}\n\n',
      'event: project:web/ticket\ndata: {"id":"e2"}\n\n',
    ])
  })

  test('a frame without an event line is forwarded unchanged', async () => {
    const upstream = new Upstream()
    const mux = open({ channels: ['project:web'], fetchImpl: fetchStub(() => upstream.response()) })

    upstream.send(': ping\n\n')
    const text = await mux.frames(2)

    expect(framesOf(text)[1]).toBe(': ping\n\n')
  })
})

describe('openLiveMux lifetime', () => {
  test('AC-10: the merged stream closes once every channel has closed', async () => {
    const me = new Upstream()
    const project = new Upstream()
    const fetchImpl = fetchStub((url) => (url.endsWith('/me/events') ? me.response() : project.response()))
    const mux = open({ channels: ['me', 'project:web'], fetchImpl })

    me.end()
    project.end()
    const text = await mux.toEnd()

    expect(text).toContain('event: me/@closed\ndata: {"status":502}\n\n')
    expect(text).toContain('event: project:web/@closed\ndata: {"status":502}\n\n')
    expect(await mux.nextReadIsDone()).toBe(true)
  })

  test('AC-11: registers the client-close callback exactly once for all channels', async () => {
    const onClientClose = jest.fn((_cb: () => void) => undefined)
    const fetchImpl = fetchStub(() => openResponse())

    open({ channels: ['me', 'project:web'], onClientClose, fetchImpl })
    await settle()

    expect(onClientClose).toHaveBeenCalledTimes(1)
  })

  test('AC-12: the registered callback aborts every upstream request', async () => {
    const signals: Array<AbortSignal | null | undefined> = []
    const fetchImpl = fetchStub((_url, init) => {
      signals.push(init?.signal)
      return openResponse()
    })
    let clientClosed: () => void = () => undefined

    open({ channels: ['me', 'project:web'], onClientClose: (cb) => { clientClosed = cb }, fetchImpl })
    await settle()

    expect(signals.map((signal) => signal?.aborted)).toEqual([false, false])
    clientClosed()
    expect(signals.map((signal) => signal?.aborted)).toEqual([true, true])
  })

  test('cancelling the merged stream aborts every upstream request', async () => {
    const signals: Array<AbortSignal | null | undefined> = []
    const fetchImpl = fetchStub((_url, init) => {
      signals.push(init?.signal)
      return openResponse()
    })
    const stream = openLiveMux({
      channels: ['me', 'project:web'],
      cookie: undefined,
      apiInternalUrl: API,
      onClientClose: () => undefined,
      fetchImpl: asFetch(fetchImpl),
    })
    await settle()

    await stream.getReader().cancel()

    expect(signals.map((signal) => signal?.aborted)).toEqual([true, true])
  })

  test('no channels closes the merged stream at once', async () => {
    const onClientClose = jest.fn((_cb: () => void) => undefined)
    const fetchImpl = fetchStub(() => openResponse())

    const mux = open({ channels: [], onClientClose, fetchImpl })
    const text = await mux.toEnd()

    expect(text).toBe('')
    expect(await mux.nextReadIsDone()).toBe(true)
    expect(onClientClose).toHaveBeenCalledTimes(1)
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})
