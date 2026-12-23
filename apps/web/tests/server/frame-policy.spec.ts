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

  test.each([
    ["default-src 'self'", "default-src 'self'; frame-src 'none'"],
    ["default-src 'self'; child-src 'self'", "default-src 'self'; child-src 'self'; frame-src 'none'"],
  ])('adds the frame rule to a content policy without one: %s', async (set, expected) => {
    const headers = await run({ 'content-security-policy': set })
    expect([...headers]).toEqual([['content-security-policy', expected]])
  })

  test.each([
    "frame-src 'self'",
    "default-src 'self'; frame-src https://a.test",
    "default-src 'self';FRAME-SRC 'none'",
  ])('leaves a content policy that already has a frame rule: %s', async (set) => {
    const headers = await run({ 'content-security-policy': set })
    expect([...headers]).toEqual([['content-security-policy', set]])
  })
})
