import { describe, test, expect, beforeEach, jest } from '@jest/globals'
import { join } from 'path'

const composablePath = join(__dirname, '../..', 'composables', 'useAdminUsers.ts')
const u = (id: string, over: Record<string, unknown> = {}) => ({ id, email: `${id}@k.t`, name: id, disabled: false, twoFactorEnabled: false, passkeyCount: 0, createdAt: '2026-09-26T00:00:00Z', ...over })

function withApi(api: Record<string, jest.Mock>) {
  (globalThis as Record<string, unknown>).useApi = () => ({ $api: api })
}

describe('useAdminUsers', () => {
  beforeEach(() => { (globalThis as Record<string, unknown>).useApi = undefined })

  test('buildUserQuery trims the email and sends current only past page 1', async () => {
    const { buildUserQuery } = await import(composablePath)
    expect(buildUserQuery({})).toEqual({})
    expect(buildUserQuery({ email: '  bob ', page: 1 })).toEqual({ email: 'bob' })
    expect(buildUserQuery({ page: 3 })).toEqual({ current: '3' })
  })

  test('load reads records, total, current and hasNext', async () => {
    const get = jest.fn(async () => ({ records: [u('a')], total: 21, current: 1, size: 20, hasNext: true, hasPrev: false }))
    withApi({ get })
    const { useAdminUsers } = await import(composablePath)
    const users = useAdminUsers()

    await users.load({ email: 'a' })

    expect(get).toHaveBeenCalledWith('/admin/users', { query: { email: 'a' } })
    expect(users.users.value).toHaveLength(1)
    expect(users.total.value).toBe(21)
    expect(users.hasNext.value).toBe(true)
  })

  test('returns no legacy setRole action', async () => {
    withApi({ get: jest.fn(async () => ({})) })
    const { useAdminUsers } = await import(composablePath)
    expect(useAdminUsers()).not.toHaveProperty('setRole')
  })

  test('setDisabled patches and replaces the row without mutating the old array', async () => {
    const get = jest.fn(async () => ({ records: [u('a'), u('b')], total: 2, current: 1, size: 20, hasNext: false, hasPrev: false }))
    const patch = jest.fn(async () => u('b', { disabled: true }))
    withApi({ get, patch })
    const { useAdminUsers } = await import(composablePath)
    const users = useAdminUsers()
    await users.load()
    const before = users.users.value

    await users.setDisabled('b', true)

    expect(patch).toHaveBeenCalledWith('/admin/users/b', { disabled: true })
    expect(users.users.value[1].disabled).toBe(true)
    expect(before[1].disabled).toBe(false)
  })

  // account-2fa US-015: the admin's Reset 2FA action posts through apiPath, so the id stays one
  // path segment, and the row it answers with replaces the listed one (the 2FA column flips).
  test('resetTwoFactor posts to the user 2fa reset route and replaces the row', async () => {
    const get = jest.fn(async () => ({
      records: [u('a', { twoFactorEnabled: true }), u('b', { twoFactorEnabled: true })],
      total: 2, current: 1, size: 20, hasNext: false, hasPrev: false,
    }))
    const post = jest.fn(async () => u('b', { twoFactorEnabled: false }))
    withApi({ get, post })
    const { useAdminUsers } = await import(composablePath)
    const users = useAdminUsers()
    await users.load()
    const before = users.users.value

    const outcome = await users.resetTwoFactor('b')

    expect(post).toHaveBeenCalledWith('/admin/users/b/2fa/reset')
    expect(outcome.kind).toBe('saved')
    expect(users.users.value[1].twoFactorEnabled).toBe(false)
    expect(before[1].twoFactorEnabled).toBe(true)
  })

  test('resetTwoFactor escapes the id and never turns an approval request into a row', async () => {
    const get = jest.fn(async () => ({
      records: [u('a', { twoFactorEnabled: true })], total: 1, current: 1, size: 20, hasNext: false, hasPrev: false,
    }))
    const approval = { id: 'apr-1', permissionKey: 'user.update', status: 'pending' }
    const post = jest.fn(async () => approval)
    withApi({ get, post })
    const { useAdminUsers } = await import(composablePath)
    const users = useAdminUsers()
    await users.load()

    const outcome = await users.resetTwoFactor('a/b')

    expect(post).toHaveBeenCalledWith('/admin/users/a%2Fb/2fa/reset')
    // The queued request is reported as such, and it is not a user: the listed row keeps its 2FA state.
    expect(outcome).toEqual({ kind: 'pending', request: approval })
    expect(users.users.value[0].twoFactorEnabled).toBe(true)
    expect(users.users.value[0].id).toBe('a')
  })

  // account-passkeys US-013: the same approval-gated write shape, on the passkey route, answering
  // the row whose passkeyCount is 0 — the Passkeys column and the action read that count.
  test('removePasskeys posts to the remove-passkeys route and replaces the row with the answered user', async () => {
    const get = jest.fn(async () => ({
      records: [u('a', { passkeyCount: 2 }), u('b', { passkeyCount: 1 })],
      total: 2, current: 1, size: 20, hasNext: false, hasPrev: false,
    }))
    const post = jest.fn(async () => u('b', { passkeyCount: 0 }))
    withApi({ get, post })
    const { useAdminUsers } = await import(composablePath)
    const users = useAdminUsers()
    await users.load()
    const before = users.users.value

    const outcome = await users.removePasskeys('b')

    expect(post).toHaveBeenCalledWith('/admin/users/b/remove-passkeys')
    expect(outcome.kind).toBe('saved')
    expect(users.users.value[1].passkeyCount).toBe(0)
    expect(before[1].passkeyCount).toBe(1)
  })

  test('removePasskeys escapes the id and answers a queued request without touching the row', async () => {
    const get = jest.fn(async () => ({
      records: [u('a', { passkeyCount: 3 })], total: 1, current: 1, size: 20, hasNext: false, hasPrev: false,
    }))
    const approval = { id: 'apr-2', permissionKey: 'user.update', status: 'pending' }
    const post = jest.fn(async () => approval)
    withApi({ get, post })
    const { useAdminUsers } = await import(composablePath)
    const users = useAdminUsers()
    await users.load()

    const outcome = await users.removePasskeys('a/b')

    expect(post).toHaveBeenCalledWith('/admin/users/a%2Fb/remove-passkeys')
    expect(outcome).toEqual({ kind: 'pending', request: approval })
    expect(users.users.value[0].passkeyCount).toBe(3)
    expect(users.users.value[0].id).toBe('a')
  })
})
