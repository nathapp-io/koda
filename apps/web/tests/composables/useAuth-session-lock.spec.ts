import { test, expect, jest } from '@jest/globals'
import { ref, computed } from 'vue'
import { useAuth } from '../../composables/useAuth'

const credentials = { name: 'B', email: 'x@y.z', password: 'p' }
const attempts = {
  login: (auth: ReturnType<typeof useAuth>) => auth.login(credentials),
  register: (auth: ReturnType<typeof useAuth>) => auth.register(credentials),
  invite: (auth: ReturnType<typeof useAuth>) => auth.acceptInvite('token', credentials),
  passkey: (auth: ReturnType<typeof useAuth>) => auth.signInWithPasskey({ challengeId: 'a', credential: {} }),
}

test.each([
  ['passkey', 'login'], ['passkey', 'register'], ['passkey', 'invite'],
  ['register', 'passkey'], ['invite', 'passkey'],
] as const)('across instances, pending %s prevents %s from replacing the session', async (first, second) => {
  const states = new Map<string, { value: unknown }>()
  const g = globalThis as Record<string, unknown>
  g.useState = (key: string, init: () => unknown) => {
    if (!states.has(key)) states.set(key, ref(init()))
    return states.get(key)
  }
  g.computed = computed
  g.useNuxtApp = () => ({ $i18n: { t: (key: string) => `translated:${key}` } })
  let release!: (v: unknown) => void
  const fetchMock = jest.fn().mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
  g.$fetch = fetchMock
  const pending = attempts[first](useAuth())
  const remounted = useAuth()
  await expect(attempts[second](remounted)).rejects.toThrow('translated:auth.sessionInProgress')
  expect(fetchMock).toHaveBeenCalledTimes(1)
  const user = { id: first, email: 'a@b.com' }
  release({ user })
  await pending
  expect(remounted.user.value).toEqual(user)
  expect(remounted.sessionIssuing.value).toBe(false)
})
