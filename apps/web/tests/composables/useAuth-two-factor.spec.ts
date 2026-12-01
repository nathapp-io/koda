/**
 * account-2fa US-011 — `useAuth().login` answers a LoginOutcome, and the code step is a second call.
 *
 * A sign-in that needs a second factor must not hydrate the user: the browser holds a challenge, not
 * a session, and the httpOnly cookies only exist once the code step succeeds.
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals'
import { ref, computed } from 'vue'
import { join } from 'path'

const composablePath = join(__dirname, '..', '..', 'composables', 'useAuth.ts')

interface Env {
  userRef: { value: unknown }
  unavailableRef: { value: boolean }
  fetchMock: jest.Mock<(url: string, options?: Record<string, unknown>) => Promise<unknown>>
}

function makeEnv(): Env {
  const userRef = ref<unknown>(null)
  const unavailableRef = ref(false)
  const fetchMock = jest.fn(async () => ({ user: { id: '1', email: 'a@b.com' } })) as unknown as Env['fetchMock']
  const fakeState = (key: string, init?: () => unknown) => {
    if (key === 'koda_user') return userRef
    if (key === 'koda_session_unavailable') return unavailableRef
    return ref(typeof init === 'function' ? init() : null)
  }
  const g = globalThis as Record<string, unknown>
  g.useState = fakeState
  g.computed = computed
  g.$fetch = fetchMock
  g.navigateTo = jest.fn()
  return { userRef, unavailableRef, fetchMock }
}

async function loadAuth() {
  const mod = await import(composablePath) as { useAuth: () => {
    login: (credentials: { email: string; password: string }) => Promise<unknown>
    verifyTwoFactor: (challengeToken: string, proof: { code: string } | { recoveryCode: string }) => Promise<void>
    user: { value: unknown }
  } }
  return mod.useAuth()
}

let env: Env

beforeEach(() => {
  env = makeEnv()
})

describe('useAuth().login answers a LoginOutcome (US-011)', () => {
  test('AC-6: a challenge resolves twoFactor, keeps user null and stores nothing', async () => {
    env.fetchMock.mockResolvedValueOnce({
      twoFactorRequired: true,
      enrollmentRequired: false,
      challengeToken: 'ch-1',
      expiresAt: '2026-12-01T00:05:00.000Z',
    })
    const auth = await loadAuth()

    const outcome = await auth.login({ email: 'a@b.com', password: 'pw' })

    expect(outcome).toEqual({ status: 'twoFactor', challengeToken: 'ch-1', enrollmentRequired: false })
    expect(env.userRef.value).toBeNull()
  })

  test('AC-6 boundary: a challenge that also demands enrollment reports it', async () => {
    env.fetchMock.mockResolvedValueOnce({
      twoFactorRequired: true,
      enrollmentRequired: true,
      challengeToken: 'ch-2',
      expiresAt: '2026-12-01T00:05:00.000Z',
    })
    const auth = await loadAuth()

    expect(await auth.login({ email: 'a@b.com', password: 'pw' }))
      .toEqual({ status: 'twoFactor', challengeToken: 'ch-2', enrollmentRequired: true })
    expect(env.userRef.value).toBeNull()
  })

  test('AC-15: an ordinary answer resolves signedIn, hydrates the user and clears sessionUnavailable', async () => {
    env.unavailableRef.value = true
    env.fetchMock.mockResolvedValueOnce({ user: { id: '42', email: 'k@koda.dev' } })
    const auth = await loadAuth()

    const outcome = await auth.login({ email: 'k@koda.dev', password: 'secret' })

    expect(outcome).toEqual({ status: 'signedIn' })
    expect(env.userRef.value).toMatchObject({ id: '42', email: 'k@koda.dev' })
    expect(env.unavailableRef.value).toBe(false)
  })
})

describe('useAuth().verifyTwoFactor posts the second step to the BFF (US-011)', () => {
  test('AC-7: a code travels as the API\'s 2fa field and the answer hydrates the user', async () => {
    env.fetchMock.mockResolvedValueOnce({ user: { id: '42', email: 'k@koda.dev' } })
    const auth = await loadAuth()

    await auth.verifyTwoFactor('ch-1', { code: '123456' })

    expect(env.fetchMock).toHaveBeenCalledTimes(1)
    const [url, options] = env.fetchMock.mock.calls[0] ?? []
    expect(url).toBe('/api/auth/login/2fa')
    expect(options).toMatchObject({ method: 'POST' })
    expect(options?.body).toEqual({ challengeToken: 'ch-1', '2fa': '123456' })
    expect(env.userRef.value).toMatchObject({ id: '42', email: 'k@koda.dev' })
  })

  test('AC-8: a recovery code keeps its own body field', async () => {
    const auth = await loadAuth()

    await auth.verifyTwoFactor('ch-1', { recoveryCode: 'ABCDE-FGHIJ' })

    const [url, options] = env.fetchMock.mock.calls[0] ?? []
    expect(url).toBe('/api/auth/login/2fa')
    expect(options?.body).toEqual({ challengeToken: 'ch-1', recoveryCode: 'ABCDE-FGHIJ' })
  })

  test('a refused step surfaces the error and leaves the user null', async () => {
    env.fetchMock.mockRejectedValueOnce(Object.assign(new Error('Your sign-in step has expired'), { statusCode: 401 }))
    const auth = await loadAuth()

    await expect(auth.verifyTwoFactor('ch-1', { code: '123456' })).rejects.toMatchObject({ statusCode: 401 })
    expect(env.userRef.value).toBeNull()
  })
})
