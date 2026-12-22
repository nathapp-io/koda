import { afterEach, test, expect, jest } from '@jest/globals'
import { computed } from 'vue'
import { nuxtUseState } from '../helpers/nuxt-use-state'
import { useAuth } from '../../composables/useAuth'

const credentials = { name: 'B', email: 'x@y.z', password: 'p' }
const attempts = {
  login: (auth: ReturnType<typeof useAuth>) => auth.login(credentials),
  register: (auth: ReturnType<typeof useAuth>) => auth.register(credentials),
  invite: (auth: ReturnType<typeof useAuth>) => auth.acceptInvite('token', credentials),
  passkey: (auth: ReturnType<typeof useAuth>) => auth.signInWithPasskey({ challengeId: 'a', credential: {} }),
}

const originals = Object.getOwnPropertyDescriptors(globalThis)
afterEach(() => {
  for (const key of ['computed', '$fetch', 'useState', 'useNuxtApp']) {
    if (originals[key]) Object.defineProperty(globalThis, key, originals[key])
    else Reflect.deleteProperty(globalThis, key)
  }
})

test.each([
  ['passkey', 'login'], ['passkey', 'register'], ['passkey', 'invite'],
  ['register', 'passkey'], ['invite', 'passkey'],
] as const)('across instances, pending %s prevents %s from replacing the session', async (first, second) => {
  let release!: (v: unknown) => void
  const fetchMock = jest.fn().mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
  Object.assign(globalThis, {
    computed, $fetch: fetchMock, useState: nuxtUseState(),
    useNuxtApp: () => ({ $i18n: { t: (key: string) => `translated:${key}` } }),
  })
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
