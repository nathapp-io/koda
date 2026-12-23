/**
 * account-2fa US-015 (AC-10..AC-14): the 2FA column and the Reset 2FA action on Admin -> Users.
 *
 * The page is mounted for real over the real `useAdminUsers` composable and a fake `$api`, so the
 * Reset button's request is the one the composable actually issues (`apiPath` escapes the id) and
 * the 2FA cell reads the DTO's `twoFactorEnabled`.
 */
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals'
import { ref } from 'vue'
import { mountSfc, webFile, type FakeNode, type Mounted } from '../helpers/mount-sfc'
import { uiStubs } from '../helpers/fleet-harness'
import { globalPermissionsStub } from '../helpers/permission-nav'
import { useAdminUsers } from '../../composables/useAdminUsers'

const pagePath = webFile('pages', 'admin', 'users.vue')

interface Row {
  id: string
  email: string
  name: string
  disabled: boolean
  twoFactorEnabled: boolean
  /** account-passkeys US-013: the DTO carries it; these rows hold no passkeys. */
  passkeyCount: number
  createdAt: string
}

const row = (id: string, over: Partial<Row> = {}): Row => ({
  id, email: `${id}@koda.test`, name: id.toUpperCase(), disabled: false,
  twoFactorEnabled: false, passkeyCount: 0, createdAt: '2026-10-01T00:00:00Z', ...over,
})

/** `me` is the signed-in admin: the page never offers to reset its own second factor. */
const ME = row('me', { twoFactorEnabled: true })
const OTHER_ON = row('u-on', { twoFactorEnabled: true })
const OTHER_OFF = row('u-off', { twoFactorEnabled: false })

const pageOf = (records: Row[]) => ({ records: [...records], total: records.length, current: 1, size: 20, hasNext: false, hasPrev: false })

const get = jest.fn<(path: string, options?: unknown) => Promise<unknown>>()
const post = jest.fn<(path: string, body?: unknown) => Promise<unknown>>()
const toast = { success: jest.fn<(message: string) => void>(), error: jest.fn<(message: string) => void>() }
const confirm = jest.fn<(options: { title: string; destructive?: boolean }) => Promise<boolean>>()

const USERS = [ME, OTHER_ON, OTHER_OFF]

interface MountedPage {
  app: Mounted
}

function mountUsers(keys: readonly string[] = ['user.read', 'user.update']): MountedPage {
  const host = globalThis as Record<string, unknown>
  host.useApi = () => ({ $api: { get, post, patch: jest.fn(), delete: jest.fn() } })
  const app = mountSfc(pagePath, {
    globals: {
      useI18n: () => ({ t: (key: string) => key, te: () => true }),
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
  return { app }
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

const rows = (page: MountedPage): FakeNode[] => page.app.find('[data-testid="user-row"]')

function rowFor(page: MountedPage, id: string): FakeNode {
  const found = rows(page).find((node) => node.props['data-user'] === id)
  if (!found) throw new Error(`no row for ${id}`)
  return found
}

const resetButtons = (page: MountedPage): FakeNode[] => page.app.find('[data-testid="user-reset-2fa"]')

const resetButtonIn = (page: MountedPage, id: string): FakeNode | undefined =>
  page.app.one('[data-testid="user-reset-2fa"]', rowFor(page, id))

const twoFactorCell = (page: MountedPage, id: string): FakeNode => {
  const cell = page.app.one('[data-testid="user-two-factor"]', rowFor(page, id))
  if (!cell) throw new Error(`no 2FA cell for ${id}`)
  return cell
}

function click(node: FakeNode | undefined): void {
  if (!node) throw new Error('missing node to click')
  const handler = node.props.onClick as (() => void) | undefined
  if (!handler) throw new Error('node has no click handler')
  handler()
}

beforeEach(() => {
  get.mockReset().mockImplementation(async () => pageOf(USERS))
  post.mockReset().mockResolvedValue({ ...OTHER_ON, twoFactorEnabled: false })
  toast.success.mockClear()
  toast.error.mockClear()
  confirm.mockReset().mockResolvedValue(true)
})

afterEach(() => {
  const host = globalThis as Record<string, unknown>
  delete host.useApi
})

describe('US-015 AC-10: the 2FA column reads twoFactorEnabled', () => {
  test('AC-10: an enabled row reads admin.users.twoFactorOn and a disabled one admin.users.twoFactorOff', async () => {
    const page = mountUsers()
    await settle()

    expect(page.app.textOf(twoFactorCell(page, OTHER_ON.id))).toBe('admin.users.twoFactorOn')
    expect(page.app.textOf(twoFactorCell(page, OTHER_OFF.id))).toBe('admin.users.twoFactorOff')
    page.app.unmount()
  })
})

describe('US-015 AC-11: Reset 2FA is for another user with 2FA on, and needs user.update', () => {
  test('AC-11: the other enabled user gets one button; the caller and the disabled-2FA row get none', async () => {
    const page = mountUsers()
    await settle()

    expect(resetButtons(page)).toHaveLength(1)
    expect(resetButtonIn(page, OTHER_ON.id)).toBeDefined()
    expect(resetButtonIn(page, ME.id)).toBeUndefined()
    expect(resetButtonIn(page, OTHER_OFF.id)).toBeUndefined()
    page.app.unmount()
  })

  test('AC-11: without user.update no row renders a Reset 2FA button', async () => {
    const allowed = mountUsers(['user.read', 'user.update'])
    await settle()
    expect(resetButtons(allowed)).toHaveLength(1)
    allowed.app.unmount()

    const page = mountUsers(['user.read'])
    await settle()

    expect(rows(page)).toHaveLength(3)
    expect(resetButtons(page)).toHaveLength(0)
    page.app.unmount()
  })

  test('AC-11: user.update alone is enough — the row needs no role key', async () => {
    const page = mountUsers(['user.update'])
    await settle()

    expect(resetButtonIn(page, OTHER_ON.id)).toBeDefined()
    page.app.unmount()
  })
})

describe('US-015 AC-12: the reset asks first', () => {
  test('AC-12: clicking Reset 2FA confirms destructively with admin.users.resetTwoFactorTitle', async () => {
    const page = mountUsers()
    await settle()

    click(resetButtonIn(page, OTHER_ON.id))
    await settle()

    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
      title: 'admin.users.resetTwoFactorTitle',
      destructive: true,
    }))
    page.app.unmount()
  })

  test('AC-12: a declined confirmation posts nothing', async () => {
    confirm.mockResolvedValue(false)
    const page = mountUsers()
    await settle()

    click(resetButtonIn(page, OTHER_ON.id))
    await settle()

    expect(post).not.toHaveBeenCalled()
    page.app.unmount()
  })
})

describe('US-015 AC-13: a confirmed reset posts and is toasted', () => {
  test('AC-13: the confirm posts /admin/users/<id>/2fa/reset and then toasts admin.users.toast.twoFactorReset', async () => {
    const page = mountUsers()
    await settle()

    click(resetButtonIn(page, OTHER_ON.id))
    await settle()

    expect(post).toHaveBeenCalledWith('/admin/users/u-on/2fa/reset')
    expect(toast.success).toHaveBeenCalledWith('admin.users.toast.twoFactorReset')
    page.app.unmount()
  })
})

describe('Fix round 1 (F1): a queued reset is not reported as a completed one', () => {
  /** The unwrapped 202 body `$api.post` resolves with: the approval request, not the user. */
  const pendingAnswer = {
    id: 'apr-2',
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

  test('F1: an approval-pending answer shows the pending notice and no success toast', async () => {
    post.mockResolvedValue(pendingAnswer)
    const page = mountUsers()
    await settle()

    click(resetButtonIn(page, OTHER_ON.id))
    await settle()

    const notice = page.app.one('[data-testid="user-reset-2fa-pending"]')
    expect(notice).toBeDefined()
    expect(page.app.textOf(notice as FakeNode)).toBe('admin.users.twoFactorResetPending')
    expect(toast.success).not.toHaveBeenCalled()
    page.app.unmount()
  })

  test('F1: a queued reset leaves the row\'s 2FA state untouched', async () => {
    post.mockResolvedValue(pendingAnswer)
    const page = mountUsers()
    await settle()

    click(resetButtonIn(page, OTHER_ON.id))
    await settle()

    expect(page.app.textOf(twoFactorCell(page, OTHER_ON.id))).toBe('admin.users.twoFactorOn')
    expect(resetButtonIn(page, OTHER_ON.id)).toBeDefined()
    page.app.unmount()
  })

  test('F1: a later completed reset clears the pending notice and toasts the success', async () => {
    post.mockResolvedValueOnce(pendingAnswer).mockResolvedValueOnce({ ...OTHER_ON, twoFactorEnabled: false })
    const page = mountUsers()
    await settle()

    click(resetButtonIn(page, OTHER_ON.id))
    await settle()
    expect(page.app.one('[data-testid="user-reset-2fa-pending"]')).toBeDefined()

    click(resetButtonIn(page, OTHER_ON.id))
    await settle()

    expect(page.app.one('[data-testid="user-reset-2fa-pending"]')).toBeUndefined()
    expect(toast.success).toHaveBeenCalledWith('admin.users.toast.twoFactorReset')
    page.app.unmount()
  })
})

describe('US-015 AC-14: a refused reset is reported', () => {
  test('AC-14: a rejection toasts the extractApiError text', async () => {
    post.mockRejectedValue(new Error('two-factor authentication is not enabled'))
    const page = mountUsers()
    await settle()

    click(resetButtonIn(page, OTHER_ON.id))
    await settle()

    expect(toast.error).toHaveBeenCalledWith('two-factor authentication is not enabled')
    expect(toast.success).not.toHaveBeenCalled()
    page.app.unmount()
  })

  test('AC-14: a refused reset keeps the row\'s 2FA state', async () => {
    post.mockRejectedValue(new Error('nope'))
    const page = mountUsers()
    await settle()

    click(resetButtonIn(page, OTHER_ON.id))
    await settle()

    expect(page.app.textOf(twoFactorCell(page, OTHER_ON.id))).toBe('admin.users.twoFactorOn')
    expect(resetButtonIn(page, OTHER_ON.id)).toBeDefined()
    page.app.unmount()
  })
})
