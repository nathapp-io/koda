/**
 * US-007 — useProjectInvites composable.
 *
 * The composable reads `useApi()` as a Nuxt auto-import, so the test injects a
 * recording `useApi` on globalThis (same pattern as tests/composables/useProjectMembers.spec.ts)
 * and imports the real module.
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals'
import { existsSync } from 'fs'
import { join } from 'path'

const composablePath = join(__dirname, '..', '..', 'composables', 'useProjectInvites.ts')
const ORIGIN = 'http://localhost:3101'

function withApi(api: Record<string, jest.Mock>): void {
  (globalThis as Record<string, unknown>).useApi = () => ({ $api: api })
}

describe('useProjectInvites (US-007)', () => {
  beforeEach(() => {
    // RED guard: the composable must exist before behaviour can be exercised.
    expect(existsSync(composablePath)).toBe(true)
    ;(globalThis as Record<string, unknown>).useApi = undefined
    ;(globalThis as Record<string, unknown>).window = { location: { origin: ORIGIN } }
  })

  test('AC7: create posts exactly { email, roleKey } to /projects/<slug>/invites', async () => {
    expect(existsSync(composablePath)).toBe(true)
    const post = jest.fn(async () => ({ outcome: 'ADDED' }))
    withApi({ post })
    const { useProjectInvites } = await import(composablePath)

    await useProjectInvites('my-project').create('a@b.io', 'triager')

    expect(post).toHaveBeenCalledTimes(1)
    expect(post.mock.calls[0]).toEqual(['/projects/my-project/invites', { email: 'a@b.io', roleKey: 'triager' }])
  })

  test('AC7 boundary: a rejected post rejects create instead of swallowing the error', async () => {
    const post = jest.fn(async () => { throw new Error('forbidden') })
    withApi({ post })
    const { useProjectInvites } = await import(composablePath)

    await expect(useProjectInvites('my-project').create('a@b.io', 'reviewer')).rejects.toThrow('forbidden')
  })

  test('load GETs the pending invites for the project and stores them', async () => {
    const invites = [{
      id: 'i1',
      email: 'pending@x.io',
      roleKey: 'developer',
      roleName: 'Developer',
      status: 'PENDING',
      inviterName: null,
      expiresAt: '2026-12-01T00:00:00Z',
      createdAt: '2026-11-01T00:00:00Z',
    }]
    const get = jest.fn(async () => invites)
    withApi({ get })
    const { useProjectInvites } = await import(composablePath)
    const store = useProjectInvites('my-project')

    await store.load()

    expect(get.mock.calls[0]?.[0]).toBe('/projects/my-project/invites')
    expect(store.invites.value).toEqual(invites)
    // The role fields are part of the contract, and `roleName` is what the panel renders.
    expect(store.invites.value[0]?.roleName).toBe('Developer')
  })

  test('B3: a slower earlier load does not replace the list a later load already answered', async () => {
    const pending: Array<(value: unknown) => void> = []
    const get = jest.fn(() => new Promise((resolve) => { pending.push(resolve) }))
    withApi({ get })
    const { useProjectInvites } = await import(composablePath)
    const store = useProjectInvites('my-project')
    const cancelled = {
      id: 'i1',
      email: 'old@x.io',
      roleKey: 'developer',
      roleName: 'Developer',
      status: 'PENDING',
      inviterName: null,
      expiresAt: '2026-12-01T00:00:00Z',
      createdAt: '2026-11-01T00:00:00Z',
    }

    const resendRead = store.load()
    const cancelRead = store.load()
    expect(pending).toHaveLength(2)

    // The cancellation refresh answers first: the cancelled row is gone.
    pending[1]?.([])
    await cancelRead
    expect(store.invites.value).toEqual([])

    // The earlier resend refresh lands afterwards and must not put the row back.
    pending[0]?.([cancelled])
    await resendRead
    expect(store.invites.value).toEqual([])
  })

  test('inviteLink joins window.location.origin with the invite path', async () => {
    const { inviteLink } = await import(composablePath)

    expect(inviteLink('/invite/tok123')).toBe(`${ORIGIN}/invite/tok123`)
  })
})
