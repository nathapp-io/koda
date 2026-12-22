/**
 * account-passkeys US-009 — the Nitro route POST /api/auth/login/passkey.
 * Same seam as login-two-factor-route.spec.ts: Nitro auto-imports are supplied on globalThis.
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals'
import { join } from 'path'
import { unwrapAuth } from '~/server/utils/api'

const routePath = join(__dirname, '..', '..', 'server', 'api', 'auth', 'login', 'passkey.post.ts')
const g = globalThis as Record<string, unknown>

type Handler = (event: unknown) => Promise<unknown>
const makeEvent = () => ({ context: {} })
const answer = { challengeId: 'c-1', credential: { id: 'cred' } }

beforeEach(() => {
  g.defineEventHandler = (handler: unknown) => handler
  g.readBody = async () => answer
  g.forwardToApi = jest.fn(async () => ({
    status: 200,
    body: { ret: 0, data: { accessToken: 'at-1', refreshToken: 'rt-1', user: { id: 'u1', email: 'a@b.test' } } },
  }))
  g.unwrapAuth = unwrapAuth
  g.setAuthCookies = jest.fn()
  g.createError = (input: unknown) => Object.assign(new Error('createError'), input)
})

describe('BFF POST /api/auth/login/passkey', () => {
  test('AC-1: an accepted answer sets the koda_token and koda_refresh cookies', async () => {
    const event = makeEvent()
    const { default: handler } = await import(routePath) as { default: Handler }
    await handler(event)
    expect((g.forwardToApi as jest.Mock).mock.calls[0]?.[1]).toBe('/auth/login/passkey')
    expect((g.forwardToApi as jest.Mock).mock.calls[0]?.[2]).toEqual({ method: 'POST', body: answer })
    expect((g.setAuthCookies as jest.Mock).mock.calls).toEqual([[event, { accessToken: 'at-1', refreshToken: 'rt-1' }]])
  })

  test('AC-2: an accepted answer returns exactly { user }', async () => {
    const { default: handler } = await import(routePath) as { default: Handler }
    expect(await handler(makeEvent())).toStrictEqual({ user: { id: 'u1', email: 'a@b.test' } })
  })

  test('AC-3: a 401 from the API answers 401', async () => {
    g.forwardToApi = jest.fn(async () => ({ status: 401, body: { ret: 40000, message: 'That passkey did not work' } }))
    const { default: handler } = await import(routePath) as { default: Handler }
    await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 401 })
  })

  test('AC-4: a 401 from the API sets no cookie', async () => {
    g.forwardToApi = jest.fn(async () => ({ status: 401, body: { ret: 40000, message: 'x' } }))
    const { default: handler } = await import(routePath) as { default: Handler }
    await expect(handler(makeEvent())).rejects.toBeDefined()
    expect(g.setAuthCookies as jest.Mock).not.toHaveBeenCalled()
  })
})
