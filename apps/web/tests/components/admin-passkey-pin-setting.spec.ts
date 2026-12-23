/** The Admin -> Security switch that decides whether a passkey sign-in needs a PIN or biometrics. */
import { beforeEach, describe, expect, jest, test } from '@jest/globals'
import { computed, h, onMounted, ref } from 'vue'
import { mountSfc, webFile, type Mounted } from '../helpers/mount-sfc'
import { globalPermissionsStub } from '../helpers/permission-nav'

const PATH = '/admin/security/passkeys'
const get = jest.fn<(path: string) => Promise<unknown>>()
const patch = jest.fn<(path: string, body: Record<string, unknown>) => Promise<unknown>>()
const confirm = jest.fn<(options: Record<string, unknown>) => Promise<boolean>>()
const toast = { success: jest.fn(), error: jest.fn() }

const Switch = {
  props: ['checked', 'disabled'],
  setup(props: { checked?: boolean; disabled?: boolean }, { attrs }: { attrs: Record<string, unknown> }) {
    return () => h('x-switch', { ...attrs, 'data-checked': String(props.checked === true), 'data-disabled': String(props.disabled === true) })
  },
}

async function mountSetting(keys: readonly string[] = ['instance.security.read', 'instance.security.update']): Promise<Mounted> {
  const mounted = mountSfc(webFile('components', 'AdminPasskeyPinSetting.vue'), {
    globals: {
      computed, ref, onMounted,
      useI18n: () => ({ t: (key: string) => key }),
      useAppToast: () => toast,
      useApi: () => ({ $api: { get, patch } }),
      useGlobalPermissions: () => globalPermissionsStub(keys),
      useConfirm: () => ({ confirm }),
    },
    components: { Switch, Button: { template: '<button><slot /></button>' }, LoadingState: { template: '<div />' } },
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
  confirm.mockReset().mockResolvedValue(true)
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

  test('turning it off warns, then saves', async () => {
    const mounted = await mountSetting()
    await flip(mounted, false)
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ body: 'admin.security.passkeyPin.confirmOff', destructive: true }))
    expect(patch).toHaveBeenCalledWith(PATH, { requirePasskeyVerification: false })
    expect(attr(mounted, 'data-checked')).toBe('false')
    expect(toast.success).toHaveBeenCalledWith('admin.security.saved')
  })

  test('turning it on saves without a warning', async () => {
    get.mockResolvedValue({ requirePasskeyVerification: false })
    const mounted = await mountSetting()
    await flip(mounted, true)
    expect(confirm).not.toHaveBeenCalled()
    expect(patch).toHaveBeenCalledWith(PATH, { requirePasskeyVerification: true })
    expect(attr(mounted, 'data-checked')).toBe('true')
  })

  test('declining the warning changes nothing', async () => {
    confirm.mockResolvedValue(false)
    const mounted = await mountSetting()
    await flip(mounted, false)
    expect(patch).not.toHaveBeenCalled()
    expect(attr(mounted, 'data-checked')).toBe('true')
  })

  test('a change waiting for approval leaves the switch where it was', async () => {
    patch.mockResolvedValue({ id: 'apr-1', permissionKey: 'instance.security.update', status: 'pending' })
    const mounted = await mountSetting()
    await flip(mounted, false)
    expect(attr(mounted, 'data-checked')).toBe('true')
    expect(mounted.text()).toContain('admin.security.pending')
    expect(toast.success).not.toHaveBeenCalled()
  })

  test('a refused change restores the switch and reports it', async () => {
    patch.mockRejectedValue(new Error('refused'))
    const mounted = await mountSetting()
    await flip(mounted, false)
    expect(attr(mounted, 'data-checked')).toBe('true')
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
    expect(patch).not.toHaveBeenCalled()
  })
})
