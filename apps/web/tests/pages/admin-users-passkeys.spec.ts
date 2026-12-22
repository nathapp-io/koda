/**
 * account-passkeys US-013 (AC-5..AC-11): the Passkeys column and the Remove passkeys action on
 * Admin -> Users.
 *
 * The page is mounted for real over the real `useAdminUsers` composable and a fake `$api`, so the
 * request the Remove button issues is the one the composable actually sends (`apiPath` escapes the
 * id), the row it leaves behind is the answer's row, and the queued-for-approval answer never
 * becomes a replaced row.
 */
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals'
import { ref } from 'vue'
import { mountSfc, webFile, type FakeNode, type Mounted } from '../helpers/mount-sfc'
import { uiStubs } from '../helpers/fleet-harness'
import { globalPermissionsStub } from '../helpers/permission-nav'
import { useAdminUsers } from '../../composables/useAdminUsers'
import en from '../../i18n/locales/en.json'

const pagePath = webFile('pages', 'admin', 'users.vue')

interface Row {
  id: string
  email: string
  name: string
  disabled: boolean
  twoFactorEnabled: boolean
  passkeyCount: number
  createdAt: string
}

const row = (id: string, over: Partial<Row> = {}): Row => ({
  id, email: `${id}@koda.test`, name: id.toUpperCase(), disabled: false,
  twoFactorEnabled: false, passkeyCount: 0, createdAt: '2026-10-01T00:00:00Z', ...over,
})

/** `me` is the signed-in admin: the page never offers to remove its own passkeys. */
const ME = row('me', { twoFactorEnabled: true, passkeyCount: 2 })
const OTHER_ONE = row('u-one', { passkeyCount: 1 })
const OTHER_ZERO = row('u-zero', { passkeyCount: 0 })

const pageOf = (records: Row[]) => ({ records: [...records], total: records.length, current: 1, size: 20, hasNext: false, hasPrev: false })

const get = jest.fn<(path: string, options?: unknown) => Promise<unknown>>()
const post = jest.fn<(path: string, body?: unknown) => Promise<unknown>>()
const toast = { success: jest.fn<(message: string) => void>(), error: jest.fn<(message: string) => void>() }
const confirm = jest.fn<(options: { title: string; body?: string; confirmLabel?: string; destructive?: boolean }) => Promise<boolean>>()

const USERS = [ME, OTHER_ONE, OTHER_ZERO]

/** The real English catalogue with `{param}` interpolation, so a count assertion reads as the page does. */
function translate(key: string, params?: Record<string, unknown>): string {
  const found = key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], en as unknown)
  if (typeof found !== 'string') return key
  return params ? found.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name])) : found
}

function mountUsers(keys: readonly string[] = ['user.read', 'user.update']): Mounted {
  const host = globalThis as Record<string, unknown>
  host.useApi = () => ({ $api: { get, post, patch: jest.fn(), delete: jest.fn() } })
  return mountSfc(pagePath, {
    globals: {
      useI18n: () => ({ t: translate, te: () => true }),
      useAppToast: () => toast,
      useAuth: () => ({ user: ref({ id: ME.id }) }),
      useGlobalPermissions: () => globalPermissionsStub(keys),
      useAdminUsers,
      useRoles: () => ({ roles: ref([]), load: jest.fn(async () => undefined) }),
      useRoleBindings: () => ({ bindings: ref([]), listGlobal: jest.fn(async () => undefined) }),
      useConfirm: () => ({ confirm }),
    },
    components: {
      ...uiStubs,
      PrincipalRolesDialog: { template: '<div />' },
      CreateUserDialog: { template: '<div />' },
    },
  })
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

const rowFor = (page: Mounted, id: string): FakeNode => {
  const found = page.find('[data-testid="user-row"]').find((node) => node.props['data-user'] === id)
  if (!found) throw new Error(`no row for ${id}`)
  return found
}

const passkeysCell = (page: Mounted, id: string): FakeNode => {
  const cell = page.one('[data-testid="user-passkeys"]', rowFor(page, id))
  if (!cell) throw new Error(`no passkeys cell for ${id}`)
  return cell
}

const removeButtons = (page: Mounted): FakeNode[] => page.find('[data-testid="user-remove-passkeys"]')

const removeButtonIn = (page: Mounted, id: string): FakeNode | undefined =>
  page.one('[data-testid="user-remove-passkeys"]', rowFor(page, id))

function click(node: FakeNode | undefined): void {
  if (!node) throw new Error('missing node to click')
  const handler = node.props.onClick as (() => void) | undefined
  if (!handler) throw new Error('node has no click handler')
  handler()
}

/** The unwrapped 202 body `$api.post` resolves with: the approval request, not the user. */
const pendingAnswer = {
  id: 'apr-9',
  permissionKey: 'user.update',
  projectId: null,
  actorType: 'AGENT',
  actorId: 'a1',
  onBehalfOfType: null,
  onBehalfOfId: null,
  origin: 'rest',
  redeem: false,
  requiredMode: 'human',
  status: 'pending',
  satisfiedBy: null,
  approverType: null,
  approverId: null,
  expiresAt: '2026-12-31T00:00:00.000Z',
  decidedAt: null,
  settledAt: null,
  createdAt: '2026-12-01T00:00:00.000Z',
}

beforeEach(() => {
  get.mockReset().mockImplementation(async () => pageOf(USERS))
  post.mockReset().mockResolvedValue({ ...OTHER_ONE, passkeyCount: 0 })
  toast.success.mockClear()
  toast.error.mockClear()
  confirm.mockReset().mockResolvedValue(true)
})

afterEach(() => {
  const host = globalThis as Record<string, unknown>
  delete host.useApi
})

describe('US-013 AC-5: the Passkeys column shows each user\'s passkeyCount', () => {
  test('AC-5: the column is headed Passkeys and each row shows its own count', async () => {
    const page = mountUsers()
    await settle()

    expect(page.text()).toContain('Passkeys')
    expect(passkeysCell(page, ME.id).props['data-passkey-count']).toBe(2)
    expect(passkeysCell(page, OTHER_ONE.id).props['data-passkey-count']).toBe(1)
    expect(passkeysCell(page, OTHER_ZERO.id).props['data-passkey-count']).toBe(0)
    expect(page.textOf(passkeysCell(page, ME.id))).toBe('2 passkey(s)')
    expect(page.textOf(passkeysCell(page, OTHER_ONE.id))).toBe('1 passkey(s)')
    expect(page.textOf(passkeysCell(page, OTHER_ZERO.id))).toBe('0 passkey(s)')
    page.unmount()
  })
})

describe('US-013 AC-6: Remove passkeys is offered for another user who has passkeys', () => {
  test('AC-6: a viewer with user.update sees Remove passkeys on the row with passkeyCount 1', async () => {
    const page = mountUsers(['user.read', 'user.update'])
    await settle()

    expect(removeButtons(page)).toHaveLength(1)
    expect(removeButtonIn(page, OTHER_ONE.id)).toBeDefined()
    expect(page.textOf(removeButtonIn(page, OTHER_ONE.id) as FakeNode)).toBe('Remove passkeys')
    page.unmount()
  })

  test('AC-6: without user.update no row renders Remove passkeys', async () => {
    const page = mountUsers(['user.read'])
    await settle()

    expect(page.find('[data-testid="user-row"]')).toHaveLength(3)
    expect(removeButtons(page)).toHaveLength(0)
    page.unmount()
  })
})

describe('US-013 AC-7: a user with no passkeys gets no Remove passkeys action', () => {
  test('AC-7: the passkeyCount 0 row renders no action', async () => {
    const page = mountUsers()
    await settle()

    expect(passkeysCell(page, OTHER_ZERO.id).props['data-passkey-count']).toBe(0)
    expect(removeButtonIn(page, OTHER_ZERO.id)).toBeUndefined()
    page.unmount()
  })
})

describe('US-013 AC-8: the viewer\'s own row has no Remove passkeys action', () => {
  test('AC-8: the signed-in admin row renders no action even though it has passkeys', async () => {
    const page = mountUsers()
    await settle()

    expect(passkeysCell(page, ME.id).props['data-passkey-count']).toBe(2)
    expect(removeButtonIn(page, ME.id)).toBeUndefined()
    page.unmount()
  })
})

describe('US-013 AC-9: confirming posts and replaces the row with the answered user', () => {
  test('AC-9: the confirmation names the action, and the confirm posts /admin/users/<id>/remove-passkeys', async () => {
    const page = mountUsers()
    await settle()

    click(removeButtonIn(page, OTHER_ONE.id))
    await settle()

    expect(confirm).toHaveBeenCalledWith({
      title: 'Remove this user\'s passkeys?',
      body: 'Every passkey on the account stops working, and they are signed out everywhere. They can add new passkeys after signing in with their password.',
      confirmLabel: 'Remove passkeys',
      destructive: true,
    })
    expect(post).toHaveBeenCalledWith('/admin/users/u-one/remove-passkeys')
    page.unmount()
  })

  test('AC-9: the answered row replaces the listed one, so the count becomes 0 and the action goes', async () => {
    const page = mountUsers()
    await settle()

    click(removeButtonIn(page, OTHER_ONE.id))
    await settle()

    expect(passkeysCell(page, OTHER_ONE.id).props['data-passkey-count']).toBe(0)
    expect(page.textOf(passkeysCell(page, OTHER_ONE.id))).toBe('0 passkey(s)')
    expect(removeButtonIn(page, OTHER_ONE.id)).toBeUndefined()
    expect(toast.success).toHaveBeenCalledWith('Passkeys removed')
    page.unmount()
  })
})

describe('US-013 AC-10: a removal queued for approval reports itself as queued', () => {
  test('AC-10: the queued notice shows and no success message does', async () => {
    post.mockResolvedValue(pendingAnswer)
    const page = mountUsers()
    await settle()

    click(removeButtonIn(page, OTHER_ONE.id))
    await settle()

    const notice = page.one('[data-testid="user-remove-passkeys-pending"]')
    expect(notice).toBeDefined()
    expect(page.textOf(notice as FakeNode)).toBe('Removing the passkeys of U-ONE is waiting for approval. Nothing has changed yet.')
    expect(toast.success).not.toHaveBeenCalled()
    page.unmount()
  })

  test('AC-10: the queued answer leaves the row as it was — nothing is removed yet', async () => {
    post.mockResolvedValue(pendingAnswer)
    const page = mountUsers()
    await settle()

    click(removeButtonIn(page, OTHER_ONE.id))
    await settle()

    expect(passkeysCell(page, OTHER_ONE.id).props['data-passkey-count']).toBe(1)
    expect(removeButtonIn(page, OTHER_ONE.id)).toBeDefined()
    page.unmount()
  })
})

describe('US-013 AC-11: declining the confirmation sends nothing', () => {
  test('AC-11: a declined confirmation posts nothing and reports nothing', async () => {
    confirm.mockResolvedValue(false)
    const page = mountUsers()
    await settle()

    click(removeButtonIn(page, OTHER_ONE.id))
    await settle()

    expect(confirm).toHaveBeenCalled()
    expect(post).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(page.one('[data-testid="user-remove-passkeys-pending"]')).toBeUndefined()
    expect(passkeysCell(page, OTHER_ONE.id).props['data-passkey-count']).toBe(1)
    page.unmount()
  })
})

describe('US-013 refused removal', () => {
  test('a rejected removal toasts the API message and keeps the row', async () => {
    post.mockRejectedValue(new Error('This user has no passkeys'))
    const page = mountUsers()
    await settle()

    click(removeButtonIn(page, OTHER_ONE.id))
    await settle()

    expect(toast.error).toHaveBeenCalledWith('This user has no passkeys')
    expect(toast.success).not.toHaveBeenCalled()
    expect(passkeysCell(page, OTHER_ONE.id).props['data-passkey-count']).toBe(1)
    expect(removeButtonIn(page, OTHER_ONE.id)).toBeDefined()
    page.unmount()
  })
})
