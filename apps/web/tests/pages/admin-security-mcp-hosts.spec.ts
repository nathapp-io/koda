/** US-018: independent instance MCP private-host allowlist controls on Admin -> Security. */
import { beforeEach, describe, expect, jest, test } from '@jest/globals'
import { computed, h, ref } from 'vue'
import { mountSfc, webFile, type Mounted } from '../helpers/mount-sfc'
import { uiStubs } from '../helpers/fleet-harness'
import { globalPermissionsStub } from '../helpers/permission-nav'

const pagePath = webFile('pages', 'admin', 'security.vue')
const get = jest.fn<(path: string) => Promise<unknown>>()
const patch = jest.fn<(path: string, body: Record<string, unknown>) => Promise<unknown>>()
const toast = { success: jest.fn<(message: string) => void>(), error: jest.fn<(message: string) => void>() }
const pendingAnswer = {
  id: 'apr-1', permissionKey: 'instance.security.update', status: 'pending',
}
const switchStub = {
  name: 'SwitchStub', props: ['checked', 'disabled'],
  setup(props: { checked?: boolean; disabled?: boolean }, { attrs }: { attrs: Record<string, unknown> }) {
    return () => h('x-switch', { ...attrs, 'data-checked': String(props.checked === true), 'data-disabled': String(props.disabled === true) })
  },
}
const components = {
  ...uiStubs,
  PageHeader: { template: '<header><slot name="actions" /></header>' },
  Button: { template: '<button v-bind="$attrs" @click="$attrs.onClick"><slot /></button>' },
  LoadingState: { template: '<div data-testid="loading" />' }, Switch: switchStub,
}
function mountSecurity(keys: readonly string[] = ['instance.security.read', 'instance.security.update']): Mounted {
  return mountSfc(pagePath, {
    globals: {
      computed, ref, useI18n: () => ({ t: (key: string) => key }), useAppToast: () => toast,
      useApi: () => ({ $api: { get, patch } }), useGlobalPermissions: () => globalPermissionsStub(keys),
    }, components,
  })
}
const settle = async (): Promise<void> => { for (let i = 0; i < 8; i++) await new Promise(resolve => setTimeout(resolve, 0)) }
function fire(node: ReturnType<Mounted['one']>, name = 'onClick', value?: unknown): void {
  const handler = node?.props[name] as ((event?: unknown) => void) | undefined
  if (!handler) throw new Error(`missing ${name} handler`)
  handler(value)
}
function fillHost(mounted: Mounted, value: string): void {
  const input = mounted.one('[data-testid="mcp-host-input"]')
  if (!input) throw new Error('missing MCP host input')
  input.value = value
  fire(input, 'onInput', { target: { value } })
}
beforeEach(() => {
  get.mockReset().mockImplementation(async path => path === '/admin/security' ? { requireTwoFactor: true } : { hosts: ['mcp.lan'] })
  patch.mockReset().mockResolvedValue({ hosts: ['mcp.lan'] })
  toast.success.mockClear(); toast.error.mockClear()
})

describe('US-018 AC-1: render configured private hosts', () => {
  test('AC-1: requests the independent MCP host route and lists its canonical host', async () => {
    const mounted = mountSecurity(); await settle()
    expect(get).toHaveBeenCalledWith('/admin/security/mcp-hosts')
    expect(mounted.text()).toContain('mcp.lan')
    mounted.unmount()
  })
})
describe('US-018 AC-2: add and replace the complete host list', () => {
  test('AC-2: adding mcp.lan:8080 and saving patches existing plus new host', async () => {
    const mounted = mountSecurity(); await settle()
    fillHost(mounted, 'mcp.lan:8080')
    fire(mounted.one('[data-testid="mcp-host-add"]'))
    fire(mounted.one('[data-testid="mcp-host-save"]'))
    await settle()
    expect(patch).toHaveBeenCalledWith('/admin/security/mcp-hosts', { hosts: ['mcp.lan', 'mcp.lan:8080'] })
    mounted.unmount()
  })
})
describe('US-018 AC-3: remove and replace the complete host list', () => {
  test('AC-3: removing a host saves hosts without it', async () => {
    const mounted = mountSecurity(); await settle()
    fire(mounted.one('[data-testid="mcp-host-remove-0"]'))
    fire(mounted.one('[data-testid="mcp-host-save"]'))
    await settle()
    expect(patch).toHaveBeenCalledWith('/admin/security/mcp-hosts', { hosts: [] })
    mounted.unmount()
  })
})
describe('US-018 AC-4: update permission gates editing controls', () => {
  test('AC-4: a read-only caller sees no add, remove or save controls', async () => {
    const mounted = mountSecurity(['instance.security.read']); await settle()
    expect(mounted.one('[data-testid="mcp-private-hosts"]')).toBeDefined()
    expect(mounted.one('[data-testid="mcp-host-add"]')).toBeUndefined()
    expect(mounted.one('[data-testid="mcp-host-remove-0"]')).toBeUndefined()
    expect(mounted.one('[data-testid="mcp-host-save"]')).toBeUndefined()
    mounted.unmount()
  })
})
describe('US-018 AC-5: pending update approval is shown', () => {
  test('AC-5: a pending approval response displays the approval notice', async () => {
    patch.mockResolvedValue(pendingAnswer)
    const mounted = mountSecurity(); await settle()
    fire(mounted.one('[data-testid="mcp-host-save"]')); await settle()
    expect(mounted.text()).toContain('admin.security.mcpHosts.pending')
    mounted.unmount()
  })
})
describe('US-018 AC-6: rejected host list retains edits', () => {
  test('AC-6: a 400 message is rendered and the edited host remains visible', async () => {
    patch.mockRejectedValue(new Error('private host rejected'))
    const mounted = mountSecurity(); await settle()
    fillHost(mounted, 'mcp.lan:8080'); fire(mounted.one('[data-testid="mcp-host-add"]'))
    fire(mounted.one('[data-testid="mcp-host-save"]')); await settle()
    expect(mounted.text()).toContain('private host rejected')
    expect(mounted.text()).toContain('mcp.lan:8080')
    mounted.unmount()
  })
})
describe('US-018 MCP save concurrency', () => {
  test('editing controls are unavailable and mutations are ignored while a save is pending', async () => {
    let resolvePatch: ((answer: unknown) => void) | undefined
    patch.mockReturnValue(new Promise(resolve => { resolvePatch = resolve }))
    const mounted = mountSecurity(); await settle()

    fire(mounted.one('[data-testid="mcp-host-save"]'))
    await settle()
    expect(mounted.one('[data-testid="mcp-host-remove-0"]')?.props.disabled).toBe(true)
    expect(mounted.one('[data-testid="mcp-host-add"]')?.props.disabled).toBe(true)
    expect(mounted.one('[data-testid="mcp-host-input"]')?.props.disabled).toBe(true)

    fillHost(mounted, 'other.lan')
    fire(mounted.one('[data-testid="mcp-host-add"]'))
    fire(mounted.one('[data-testid="mcp-host-remove-0"]'))
    expect(mounted.text()).toContain('mcp.lan')
    expect(mounted.text()).not.toContain('other.lan')
    expect(patch).toHaveBeenCalledWith('/admin/security/mcp-hosts', { hosts: ['mcp.lan'] })

    resolvePatch?.({ hosts: ['mcp.lan'] })
    await settle()
    expect(mounted.text()).toContain('mcp.lan')
    expect(mounted.text()).not.toContain('other.lan')
    mounted.unmount()
  })
})

describe('US-018 AC-7: MCP writes preserve the independent two-factor setting', () => {
  test('AC-7: add, remove and save leave requireTwoFactor at the GET value', async () => {
    const mounted = mountSecurity(); await settle()
    expect(mounted.one('x-switch')?.props['data-checked']).toBe('true')
    fillHost(mounted, 'mcp.lan:8080'); fire(mounted.one('[data-testid="mcp-host-add"]')); await settle()
    expect(mounted.one('x-switch')?.props['data-checked']).toBe('true')
    fire(mounted.one('[data-testid="mcp-host-remove-0"]')); await settle()
    expect(mounted.one('x-switch')?.props['data-checked']).toBe('true')
    fire(mounted.one('[data-testid="mcp-host-save"]')); await settle()
    expect(mounted.one('x-switch')?.props['data-checked']).toBe('true')
    expect(get).toHaveBeenCalledWith('/admin/security')
    mounted.unmount()
  })
})
