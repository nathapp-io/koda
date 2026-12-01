/**
 * account-2fa US-011 — the two Nitro sign-in routes.
 *
 * `server/api/auth/login.post.ts` must pass a two-factor challenge through to the browser without
 * setting any cookie, and `server/api/auth/login/2fa.post.ts` completes that challenge: it forwards
 * the code (or a recovery code) upstream, and only a success sets the httpOnly cookies.
 *
 * The routes rely on Nitro auto-imports (defineEventHandler, readBody, forwardToApi, unwrapAuth,
 * setAuthCookies, createError), so the test supplies those on globalThis — the same seam
 * tests/server/invite-accept-route.spec.ts uses. `unwrapAuth` is the real implementation, because
 * "the unwrapped data has twoFactorRequired" is exactly what these routes must read.
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals'
import { join } from 'path'
import { unwrapAuth } from '~/server/utils/api'

const authDir = join(__dirname, '..', '..', 'server', 'api', 'auth')
const loginRoutePath = join(authDir, 'login.post.ts')
const verifyRoutePath = join(authDir, 'login', '2fa.post.ts')
const g = globalThis as Record<string, unknown>

type Handler = (event: unknown) => Promise<unknown>
const makeEvent = () => ({ context: {} })

const challengeBody = {
  ret: 0,
  data: {
    twoFactorRequired: true,
    enrollmentRequired: false,
    challengeToken: 'ch-1',
    expiresAt: '2026-12-01T00:05:00.000Z',
  },
}

const sessionBody = (user: Record<string, unknown> = { id: 'u1', email: 'a@b.test' }) => ({
  ret: 0,
  data: { accessToken: 'at-1', refreshToken: 'rt-1', user },
})

beforeEach(() => {
  g.defineEventHandler = (handler: unknown) => handler
  g.readBody = async () => ({ email: 'a@b.test', password: 'pw' })
  g.forwardToApi = jest.fn(async () => ({ status: 200, body: sessionBody() }))
  g.unwrapAuth = unwrapAuth
  g.setAuthCookies = jest.fn()
  g.createError = (input: unknown) => Object.assign(new Error('createError'), input)
})

describe('BFF POST /api/auth/login with a two-factor challenge', () => {
  test('AC-1: returns the challenge fields and sets no cookie', async () => {
    g.forwardToApi = jest.fn(async () => ({ status: 200, body: challengeBody }))
    const { default: handler } = await import(loginRoutePath) as { default: Handler }

    const result = await handler(makeEvent())

    expect(result).toEqual({
      twoFactorRequired: true,
      enrollmentRequired: false,
      challengeToken: 'ch-1',
      expiresAt: '2026-12-01T00:05:00.000Z',
    })
    expect(g.setAuthCookies as jest.Mock).not.toHaveBeenCalled()
    expect((g.forwardToApi as jest.Mock).mock.calls[0]?.[1]).toBe('/auth/login')
  })

  test('AC-1 boundary: an enrollment challenge keeps enrollmentRequired true', async () => {
    g.forwardToApi = jest.fn(async () => ({
      status: 200,
      body: { ret: 0, data: { ...challengeBody.data, enrollmentRequired: true } },
    }))
    const { default: handler } = await import(loginRoutePath) as { default: Handler }

    expect(await handler(makeEvent())).toMatchObject({ twoFactorRequired: true, enrollmentRequired: true })
    expect(g.setAuthCookies as jest.Mock).not.toHaveBeenCalled()
  })

  test('AC-2: a session answer sets the cookies and returns only the user', async () => {
    const event = makeEvent()
    const { default: handler } = await import(loginRoutePath) as { default: Handler }

    const result = await handler(event)

    expect(g.setAuthCookies as jest.Mock).toHaveBeenCalledTimes(1)
    expect((g.setAuthCookies as jest.Mock).mock.calls[0]).toEqual([event, { accessToken: 'at-1', refreshToken: 'rt-1' }])
    expect(result).toEqual({ user: { id: 'u1', email: 'a@b.test' } })
  })
})

describe('BFF POST /api/auth/login/2fa', () => {
  const codeBody = { challengeToken: 'ch-1', '2fa': '123456' }

  test('AC-3: forwards the read body to /auth/login/2fa with POST', async () => {
    g.readBody = async () => codeBody
    g.forwardToApi = jest.fn(async () => ({ status: 200, body: sessionBody() }))
    const { default: handler } = await import(verifyRoutePath) as { default: Handler }

    await handler(makeEvent())

    const forward = g.forwardToApi as jest.Mock
    expect(forward.mock.calls[0]?.[1]).toBe('/auth/login/2fa')
    expect(forward.mock.calls[0]?.[2]).toEqual({ method: 'POST', body: codeBody })
  })

  test('AC-4: a 200 with tokens sets the cookies and returns the user', async () => {
    g.readBody = async () => codeBody
    const event = makeEvent()
    const { default: handler } = await import(verifyRoutePath) as { default: Handler }

    const result = await handler(event)

    expect((g.setAuthCookies as jest.Mock).mock.calls[0]).toEqual([event, { accessToken: 'at-1', refreshToken: 'rt-1' }])
    expect(result).toEqual({ user: { id: 'u1', email: 'a@b.test' } })
  })

  test('AC-5: a 401 from the API throws a 401 and sets no cookie', async () => {
    g.readBody = async () => codeBody
    g.forwardToApi = jest.fn(async () => ({ status: 401, body: { ret: 40000, message: 'Your sign-in step has expired; sign in again' } }))
    const { default: handler } = await import(verifyRoutePath) as { default: Handler }

    await expect(handler(makeEvent())).rejects.toMatchObject({ statusCode: 401 })

    expect(g.setAuthCookies as jest.Mock).not.toHaveBeenCalled()
  })

  test('AC-5 boundary: a 403 (wrong code) keeps its status, message and sets no cookie', async () => {
    g.readBody = async () => codeBody
    g.forwardToApi = jest.fn(async () => ({ status: 403, body: { ret: 40006, message: 'The two-factor code is incorrect' } }))
    const { default: handler } = await import(verifyRoutePath) as { default: Handler }

    await expect(handler(makeEvent())).rejects.toMatchObject({
      statusCode: 403,
      statusMessage: 'The two-factor code is incorrect',
    })
    expect(g.setAuthCookies as jest.Mock).not.toHaveBeenCalled()
  })

  test('a recovery code travels in its own field', async () => {
    const recoveryBody = { challengeToken: 'ch-1', recoveryCode: 'ABCDE-FGHIJ' }
    g.readBody = async () => recoveryBody
    const { default: handler } = await import(verifyRoutePath) as { default: Handler }

    await handler(makeEvent())

    expect((g.forwardToApi as jest.Mock).mock.calls[0]?.[2]).toEqual({ method: 'POST', body: recoveryBody })
  })
})
