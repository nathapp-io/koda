import { test, expect, jest } from '@jest/globals'
import { ref, computed } from 'vue'
import { join } from 'path'

test('B1: a second sign-in is refused while the first is outstanding, across useAuth instances', async () => {
  const states = new Map<string, { value: unknown }>()
  const g = globalThis as Record<string, unknown>
  g.useState = (key: string, init?: () => unknown) => {
    if (!states.has(key)) states.set(key, ref(typeof init === 'function' ? init() : null))
    return states.get(key)
  }
  g.computed = computed
  g.navigateTo = jest.fn()
  let release: (v: unknown) => void = () => {}
  const fetchMock = jest.fn()
  fetchMock.mockImplementationOnce(() => new Promise((r) => { release = r }))
  g.$fetch = fetchMock
  const { useAuth } = await import(join(__dirname, '..', '..', 'composables', 'useAuth.ts')) as { useAuth: () => Record<string, (...a: unknown[]) => Promise<unknown>> }
  const first = useAuth()
  const pending = first.signInWithPasskey({ challengeId: 'a', credential: {} })
  const remounted = useAuth() // a remounted page builds a new instance
  await expect(remounted.login({ email: 'x@y.z', password: 'p' })).rejects.toBeTruthy()
  expect(fetchMock).toHaveBeenCalledTimes(1)
  release({ user: { id: '1', email: 'a@b.com' } })
  await pending
  expect(remounted.user.value).toEqual({ id: '1', email: 'a@b.com' })
  expect(remounted.sessionIssuing.value).toBe(false)
})
