/**
 * account-2fa US-015 (AC-1..AC-5, AC-15): the Admin -> Security page.
 *
 * The switch reads `GET /admin/security` and writes `PATCH /admin/security`. The write is
 * approval-gated on the API, and `$api.patch` returns the *unwrapped* envelope data — either the
 * updated setting or an `ApprovalRequestSummary` (a 202). The two are told apart by the summary's
 * `permissionKey` marker, so this spec answers with the real summary payload rather than a fabricated
 * `{ status, body }` wrapper that `$api` never produces.
 *
 * The page is mounted for real: only the shadcn primitives and the Nuxt auto-imports are doubled.
 */
import { beforeEach, describe, expect, jest, test } from '@jest/globals'
import { computed, h, ref } from 'vue'
import { mountSfc, webFile, type Mounted } from '../helpers/mount-sfc'
import { uiStubs } from '../helpers/fleet-harness'
import { globalPermissionsStub } from '../helpers/permission-nav'

const pagePath = webFile('pages', 'admin', 'security.vue')

const get = jest.fn<(path: string) => Promise<unknown>>()
const patch = jest.fn<(path: string, body: Record<string, unknown>) => Promise<unknown>>()
const toast = { success: jest.fn<(message: string) => void>(), error: jest.fn<(message: string) => void>() }
const confirm = jest.fn<(...args: unknown[]) => Promise<boolean>>(async () => true)

/** The unwrapped 202 body `$api.patch` resolves with: an `ApprovalRequestSummaryDto`. */
const pendingAnswer = {
  id: 'apr-1',
  permissionKey: 'instance.security.update',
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

/** `Switch` keeps its own props and forwards the update handler, so a test can read state and fire it. */
const switchStub = {
  name: 'SwitchStub',
  props: ['checked', 'disabled'],
  setup(props: { checked?: boolean; disabled?: boolean }, { attrs }: { attrs: Record<string, unknown> }) {
    return () => h('x-switch', {
      ...attrs,
      'data-checked': String(props.checked === true),
      'data-disabled': String(props.disabled === true),
    })
  },
}

const components = {
  ...uiStubs,
  PageHeader: { template: '<header><slot name="actions" /></header>' },
  Button: { template: '<button><slot /></button>' },
  LoadingState: { template: '<div data-testid="loading" />' },
  Switch: switchStub,
}

function mountSecurity(keys: readonly string[] = ['instance.security.read', 'instance.security.update']): Mounted {
  return mountSfc(pagePath, {
    globals: {
      computed,
      ref,
      useI18n: () => ({ t: (key: string) => key, te: () => true }),
      useAppToast: () => toast,
      useApi: () => ({ $api: { get, patch } }),
      useGlobalPermissions: () => globalPermissionsStub(keys),
      useConfirm: () => ({ confirm }),
    },
    components,
  })
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

function switchNode(mounted: Mounted) {
  const node = mounted.one('x-switch')
  if (!node) throw new Error(`the page renders no switch: ${mounted.text()}`)
  return node
}

function switchChecked(mounted: Mounted): boolean {
  return switchNode(mounted).props['data-checked'] === 'true'
}

function switchDisabled(mounted: Mounted): boolean {
  return switchNode(mounted).props['data-disabled'] === 'true'
}

function fireSwitch(mounted: Mounted, next: boolean): void {
  const update = switchNode(mounted).props['onUpdate:checked'] as ((value: boolean) => void) | undefined
  if (!update) throw new Error('the switch has no update:checked handler')
  update(next)
}

beforeEach(() => {
  get.mockReset().mockImplementation(async path => path === '/admin/security' ? { requireTwoFactor: false } : { hosts: [] })
  patch.mockReset().mockResolvedValue({ requireTwoFactor: true })
  toast.success.mockClear()
  toast.error.mockClear()
  confirm.mockReset().mockResolvedValue(true)
})

describe('US-015 AC-1: the switch reads GET /admin/security', () => {
  test('AC-1: mounting asks for /admin/security and shows the switch on when requireTwoFactor is true', async () => {
    get.mockResolvedValue({ requireTwoFactor: true })
    const mounted = mountSecurity()
    await settle()

    expect(get).toHaveBeenCalledWith('/admin/security')
    expect(switchChecked(mounted)).toBe(true)
    mounted.unmount()
  })

  test('AC-1: a false setting renders the switch off', async () => {
    get.mockResolvedValue({ requireTwoFactor: false })
    const mounted = mountSecurity()
    await settle()

    expect(switchChecked(mounted)).toBe(false)
    mounted.unmount()
  })
})

describe('US-015 AC-2: changing the switch patches the setting it was moved to', () => {
  test('AC-2: turning the switch on patches { requireTwoFactor: true }', async () => {
    const mounted = mountSecurity()
    await settle()

    fireSwitch(mounted, true)
    await settle()

    expect(patch).toHaveBeenCalledWith('/admin/security', { requireTwoFactor: true })
    mounted.unmount()
  })
})

describe('US-015 AC-3: a saved setting is toasted', () => {
  test('AC-3: after the patch resolves 200 the page toasts admin.security.saved', async () => {
    patch.mockResolvedValue({ requireTwoFactor: true })
    const mounted = mountSecurity()
    await settle()

    fireSwitch(mounted, true)
    await settle()

    expect(toast.success).toHaveBeenCalledWith('admin.security.saved')
    expect(switchChecked(mounted)).toBe(true)
    mounted.unmount()
  })
})

describe('US-015 AC-4: an approval-pending answer changes nothing', () => {
  test('AC-4: the 202 summary shows admin.security.pending and leaves the switch off', async () => {
    patch.mockResolvedValue(pendingAnswer)
    const mounted = mountSecurity()
    await settle()

    fireSwitch(mounted, true)
    await settle()

    expect(mounted.text()).toContain('admin.security.pending')
    expect(switchChecked(mounted)).toBe(false)
    expect(toast.success).not.toHaveBeenCalled()
    mounted.unmount()
  })
})

describe('US-015 AC-5: a refused patch restores the old value and reports it', () => {
  test('AC-5: a rejection toasts the extractApiError text and leaves the switch off', async () => {
    patch.mockRejectedValue(new Error('the setting is refused'))
    const mounted = mountSecurity()
    await settle()

    fireSwitch(mounted, true)
    await settle()

    expect(toast.error).toHaveBeenCalledWith('the setting is refused')
    expect(switchChecked(mounted)).toBe(false)
    mounted.unmount()
  })

  test('AC-5: a rejected patch that would turn the setting off restores it to on', async () => {
    get.mockResolvedValue({ requireTwoFactor: true })
    patch.mockRejectedValue(new Error('nope'))
    const mounted = mountSecurity()
    await settle()

    fireSwitch(mounted, false)
    await settle()

    expect(toast.error).toHaveBeenCalledWith('nope')
    expect(switchChecked(mounted)).toBe(true)
    mounted.unmount()
  })
})

describe('US-015 AC-15: the switch needs instance.security.update', () => {
  test('AC-15: a caller holding only instance.security.read gets a disabled switch', async () => {
    const mounted = mountSecurity(['instance.security.read'])
    await settle()

    expect(switchDisabled(mounted)).toBe(true)
    mounted.unmount()
  })

  test('AC-15: a caller holding instance.security.update gets an enabled switch', async () => {
    const mounted = mountSecurity(['instance.security.read', 'instance.security.update'])
    await settle()

    expect(switchDisabled(mounted)).toBe(false)
    mounted.unmount()
  })

  test('AC-15: a read-only caller cannot write through the switch', async () => {
    const mounted = mountSecurity(['instance.security.read'])
    await settle()

    fireSwitch(mounted, true)
    await settle()

    expect(patch).not.toHaveBeenCalled()
    mounted.unmount()
  })
})
