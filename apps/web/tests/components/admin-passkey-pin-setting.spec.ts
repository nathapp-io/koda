/** The Admin -> Security switch that decides whether a passkey sign-in needs a PIN or biometrics. */
import { beforeEach, describe, expect, jest, test } from '@jest/globals'
import { computed, h, onMounted, ref } from 'vue'
import { mountSfc, webFile, type Mounted } from '../helpers/mount-sfc'
import { globalPermissionsStub } from '../helpers/permission-nav'

const PATH = '/admin/security/passkeys'
const get = jest.fn<(path: string) => Promise<unknown>>()
const patch = jest.fn<(path: string, body: Record<string, unknown>) => Promise<unknown>>()
const toast = { success: jest.fn(), error: jest.fn() }

const Switch = {
  props: ['checked', 'disabled'],
  setup(props: { checked?: boolean; disabled?: boolean }, { attrs }: { attrs: Record<string, unknown> }) {
    return () => h('x-switch', { ...attrs, 'data-checked': String(props.checked === true), 'data-disabled': String(props.disabled === true) })
  },
}

/** Stands in for the proof dialog, which has its own spec. */
const Dialog = {
  props: ['saving', 'error'],
  setup(props: { error?: string }, { attrs }: { attrs: Record<string, unknown> }) {
    return () => h('x-dialog', { ...attrs, 'data-error': props.error })
  },
}
const dialog = (mounted: Mounted) => mounted.one('x-dialog')
async function prove(mounted: Mounted, proof: Record<string, unknown> = { password: 'pw' }): Promise<void> {
  (dialog(mounted)?.props.onConfirm as (value: object) => void)(proof)
  await settle()
}

async function mountSetting(keys: readonly string[] = ['instance.security.read', 'instance.security.update']): Promise<Mounted> {
  const mounted = mountSfc(webFile('components', 'AdminPasskeyPinSetting.vue'), {
    globals: {
      computed, ref, onMounted,
      useI18n: () => ({ t: (key: string) => key }),
      useAppToast: () => toast,
      useApi: () => ({ $api: { get, patch } }),
      useGlobalPermissions: () => globalPermissionsStub(keys),
    },
    components: { Switch, IdentityProofDialog: Dialog, Button: { template: '<button><slot /></button>' }, LoadingState: { template: '<div />' } },
  })
  await settle()
  return mounted
}
const settle = async (): Promise<void> => { for (let i = 0; i < 6; i++) await new Promise(resolve => setTimeout(resolve, 0)) }
const attr = (mounted: Mounted, name: string) => mounted.one('x-switch')?.props[name]
async function flip(mounted: Mounted, next: boolean): Promise<void> {
  (mounted.one('x-switch')?.props['onUpdate:checked'] as (value: boolean) => void)(next)
  await settle()
}

beforeEach(() => {
  get.mockReset().mockResolvedValue({ requirePasskeyVerification: true })
  patch.mockReset().mockImplementation(async (_path, body) => body)
  toast.success.mockClear()
  toast.error.mockClear()
})

describe('the passkey PIN switch', () => {
  test.each([true, false])('shows the stored value (%s)', async (stored) => {
    get.mockResolvedValue({ requirePasskeyVerification: stored })
    const mounted = await mountSetting()
    expect(get).toHaveBeenCalledWith(PATH)
    expect(attr(mounted, 'data-checked')).toBe(String(stored))
  })

  test('turning it off asks for a proof first, then sends it with the change', async () => {
    const mounted = await mountSetting()
    await flip(mounted, false)
    expect(patch).not.toHaveBeenCalled()
    expect(attr(mounted, 'data-checked')).toBe('true')
    await prove(mounted, { password: 'pw' })
    expect(patch).toHaveBeenCalledWith(PATH, { requirePasskeyVerification: false, password: 'pw' })
    expect(attr(mounted, 'data-checked')).toBe('false')
    expect(dialog(mounted)).toBeFalsy()
    expect(toast.success).toHaveBeenCalledWith('admin.security.saved')
  })

  test('turning it on saves at once, without a proof', async () => {
    get.mockResolvedValue({ requirePasskeyVerification: false })
    const mounted = await mountSetting()
    await flip(mounted, true)
    expect(dialog(mounted)).toBeFalsy()
    expect(patch).toHaveBeenCalledWith(PATH, { requirePasskeyVerification: true })
    expect(attr(mounted, 'data-checked')).toBe('true')
  })

  test('closing the dialog changes nothing', async () => {
    const mounted = await mountSetting()
    await flip(mounted, false)
    ;(dialog(mounted)?.props.onClose as () => void)()
    await settle()
    expect(dialog(mounted)).toBeFalsy()
    expect(patch).not.toHaveBeenCalled()
    expect(attr(mounted, 'data-checked')).toBe('true')
  })

  test('a change waiting for approval leaves the switch where it was', async () => {
    patch.mockResolvedValue({ id: 'apr-1', permissionKey: 'instance.security.update', status: 'pending' })
    const mounted = await mountSetting()
    await flip(mounted, false)
    await prove(mounted)
    expect(attr(mounted, 'data-checked')).toBe('true')
    expect(mounted.text()).toContain('admin.security.pending')
    expect(toast.success).not.toHaveBeenCalled()
  })

  test('a refused proof keeps the dialog open with the reason, and the next one can succeed', async () => {
    patch.mockRejectedValueOnce(new Error('refused'))
    const mounted = await mountSetting()
    await flip(mounted, false)
    await prove(mounted)
    expect(attr(mounted, 'data-checked')).toBe('true')
    expect(dialog(mounted)?.props['data-error']).toBe('refused')
    await prove(mounted)
    expect(attr(mounted, 'data-checked')).toBe('false')
  })

  test('a refused change to on is reported', async () => {
    get.mockResolvedValue({ requirePasskeyVerification: false })
    patch.mockRejectedValue(new Error('refused'))
    const mounted = await mountSetting()
    await flip(mounted, true)
    expect(attr(mounted, 'data-checked')).toBe('false')
    expect(toast.error).toHaveBeenCalledWith('refused')
  })

  test('a failed read shows the error and no switch', async () => {
    get.mockRejectedValue(new Error('down'))
    const mounted = await mountSetting()
    expect(mounted.one('x-switch')).toBeFalsy()
    expect(mounted.text()).toContain('down')
  })

  test('without the update permission the switch is disabled and writes nothing', async () => {
    const mounted = await mountSetting(['instance.security.read'])
    expect(attr(mounted, 'data-disabled')).toBe('true')
    await flip(mounted, false)
    expect(dialog(mounted)).toBeFalsy()
    expect(patch).not.toHaveBeenCalled()
  })
})
