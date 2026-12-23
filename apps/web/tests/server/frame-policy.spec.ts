import { join } from 'node:path'
import { APP_FRAME_POLICY } from '../../lib/frame-policy'

/**
 * server/middleware/frame-policy.ts restricts what a frame on a koda page may load, so that a mock
 * cannot navigate its own frame to an outside address.
 */

const middlewarePath = join(__dirname, '..', '..', 'server', 'middleware', 'frame-policy.ts')
const g = globalThis as Record<string, unknown>
type Handler = (event: unknown) => void
type FakeEvent = { headers: Map<string, string> }

async function run(headers: Record<string, string> = {}): Promise<Map<string, string>> {
  const { default: handler } = await import(middlewarePath) as { default: Handler }
  const event: FakeEvent = { headers: new Map(Object.entries(headers)) }
  handler(event)
  return event.headers
}

beforeEach(() => {
  g.defineEventHandler = (handler: unknown) => handler
  g.getResponseHeader = (event: FakeEvent, name: string) => event.headers.get(name.toLowerCase())
  g.setResponseHeader = (event: FakeEvent, name: string, value: string) => {
    event.headers.set(name.toLowerCase(), value)
  }
})

afterEach(() => {
  delete g.defineEventHandler
  delete g.getResponseHeader
  delete g.setResponseHeader
})

describe('frame-policy middleware', () => {
  test('the policy holds only a frame-src directive', () => {
    expect(APP_FRAME_POLICY).toBe("frame-src 'none'")
  })

  test('sets the content policy on a response that has none', async () => {
    expect((await run()).get('content-security-policy')).toBe(APP_FRAME_POLICY)
  })

  test('leaves a content policy that something else set', async () => {
    const headers = await run({ 'content-security-policy': "default-src 'self'" })
    expect([...headers]).toEqual([['content-security-policy', "default-src 'self'"]])
  })
})
