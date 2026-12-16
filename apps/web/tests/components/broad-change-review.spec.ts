import { beforeEach, expect, jest, test } from '@jest/globals'
import { computed, h, nextTick, ref, watch } from 'vue'
import { mountSfc, webFile, type Mounted } from '../helpers/mount-sfc'
import { uiStubs } from '../helpers/fleet-harness'
import { globalPermissionsStub } from '../helpers/permission-nav'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

const securityGet = jest.fn<(path: string) => Promise<unknown>>()
const securityPatch = jest.fn<(path: string, body: Record<string, unknown>) => Promise<unknown>>()
const confirm = jest.fn<(...args: unknown[]) => Promise<boolean>>()
const switchStub = {
  props: ['checked', 'disabled'],
  setup(props: { checked?: boolean; disabled?: boolean }, { attrs }: { attrs: Record<string, unknown> }) {
    return () => h('x-switch', { ...attrs, 'data-checked': String(props.checked === true) })
  },
}
const securityComponents = {
  ...uiStubs,
  PageHeader: { template: '<header><slot /></header>' },
  Button: { template: '<button><slot /></button>' },
  LoadingState: { template: '<div />' },
  Switch: switchStub,
}
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setTimeout(resolve, 0)) }

function mountSecurity(): Mounted {
  return mountSfc(webFile('pages', 'admin', 'security.vue'), {
    globals: {
      computed, ref,
      useI18n: () => ({ t: (key: string) => key, te: () => true }),
      useAppToast: () => ({ success: jest.fn(), error: jest.fn() }),
      useApi: () => ({ $api: { get: securityGet, patch: securityPatch } }),
      useGlobalPermissions: () => globalPermissionsStub(['instance.security.read', 'instance.security.update']),
      useConfirm: () => ({ confirm }),
    },
    components: securityComponents,
  })
}

function switchNode(mounted: Mounted) {
  const node = mounted.one('x-switch')
  if (!node) throw new Error('security switch was not rendered')
  return node
}

const mcpGet = jest.fn<(...args: unknown[]) => Promise<unknown>>(async () => [])
const mcpPost = jest.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({}))

beforeEach(() => {
  securityGet.mockReset().mockResolvedValue({ requireTwoFactor: false })
  securityPatch.mockReset().mockResolvedValue({ requireTwoFactor: true })
  confirm.mockReset().mockResolvedValue(true)
  mcpGet.mockReset().mockResolvedValue([])
  mcpPost.mockReset().mockResolvedValue({})
})

function mountMcp() {
  return mountSfc(webFile('components', 'SettingsMcpCard.vue'), {
    props: { slug: 'web' },
    components: { NuxtLink: { props: ['to'], template: '<a><slot /></a>' } },
    globals: {
      ref, watch, computed,
      useApi: () => ({ $api: { get: mcpGet, post: mcpPost, patch: jest.fn(async () => ({})), delete: jest.fn(async () => ({})) } }),
      useI18n: () => ({ t: (key: string, params?: Record<string, unknown>) => key === 'projects.settings.mcp.effectiveNamed' ? `${key} ${params?.count}` : key }),
      useProjectPermissions: () => ({ permissions: { value: { has: () => true } } }),
      useConfirm: () => ({ confirm: async () => true }),
      useAppToast: () => ({ success: jest.fn(), error: jest.fn() }),
    },
  })
}

async function addTool(mounted: Mounted, name: string) {
  mounted.one('[data-testid="mcp-tool-add"]')?.props.onClick?.()
  await nextTick()
  const nodes = mounted.find('[data-testid="mcp-tool-name"]')
  const handler = nodes.at(-1)?.props.onInput as ((event: { target: { value: string } }) => void) | undefined
  handler?.({ target: { value: name } })
  await nextTick()
}
async function setAllTools(mounted: Mounted, checked: boolean) {
  const handler = mounted.one('[data-testid="mcp-all-tools"]')?.props.onChange as ((event: { target: { checked: boolean } }) => void) | undefined
  handler?.({ target: { checked } })
  await nextTick()
}

// AC-1
 test('AC-1: broad two-factor changes ask the specified confirmation', async () => {
  securityGet.mockResolvedValue({ requireTwoFactor: false })
  securityPatch.mockResolvedValue({ requireTwoFactor: true })
  confirm.mockResolvedValue(true)
  const mounted = mountSecurity()
  await settle()
  const handler = switchNode(mounted).props['onUpdate:checked'] as ((next: boolean) => void)
  handler(true)
  await settle()
  expect(confirm).toHaveBeenCalledWith({ title: 'admin.security.confirmTitle', body: 'admin.security.confirmBody' })
  mounted.unmount()
})

// AC-2
 test('AC-2: declining confirmation restores the old value and sends no PATCH', async () => {
  securityGet.mockResolvedValue({ requireTwoFactor: false })
  const decision = deferred<boolean>()
  confirm.mockReturnValue(decision.promise)
  const mounted = mountSecurity()
  await settle()
  ;(switchNode(mounted).props['onUpdate:checked'] as (next: boolean) => void)(true)
  decision.resolve(false)
  await settle()
  expect(securityPatch).not.toHaveBeenCalled()
  expect(switchNode(mounted).props['data-checked']).toBe('false')
  mounted.unmount()
})

// AC-3
 test('AC-3: approving confirmation sends one PATCH with the requested setting', async () => {
  securityGet.mockResolvedValue({ requireTwoFactor: false })
  const decision = deferred<boolean>()
  confirm.mockReturnValue(decision.promise)
  securityPatch.mockResolvedValue({ requireTwoFactor: true })
  const mounted = mountSecurity()
  await settle()
  ;(switchNode(mounted).props['onUpdate:checked'] as (next: boolean) => void)(true)
  decision.resolve(true)
  await settle()
  expect(securityPatch).toHaveBeenCalledTimes(1)
  expect(securityPatch).toHaveBeenCalledWith('/admin/security', { requireTwoFactor: true })
  mounted.unmount()
})

// AC-4
 test('AC-4: a new MCP server previews all advertised tools by default', () => {
  const mounted = mountMcp()
  expect(mounted.text()).toContain('projects.settings.mcp.effectiveAll')
  mounted.unmount()
})

// AC-5
 test('AC-5: MCP named-tools preview reflects the effective two-name selection before save', async () => {
  const mounted = mountMcp()
  await setAllTools(mounted, false)
  await addTool(mounted, 'search')
  await addTool(mounted, 'fetch')
  expect(mounted.text()).toContain('projects.settings.mcp.effectiveNamed 2')
  expect(mcpPost).not.toHaveBeenCalled()
  mounted.unmount()
})

// AC-6
 test('AC-6: clearing all-tools with no names previews none', async () => {
  const mounted = mountMcp()
  await setAllTools(mounted, false)
  expect(mounted.text()).toContain('projects.settings.mcp.effectiveNone')
  mounted.unmount()
})

// AC-7
 test('AC-7: root document language follows reactive active locale', async () => {
  const locale = ref('zh')
  const useHead = jest.fn()
  const mounted = mountSfc(webFile('app.vue'), {
    alias: { 'vue-sonner': { Toaster: { template: '<div />' } } },
    components: {
      NuxtLayout: { template: '<div><slot /></div>' }, NuxtPage: { template: '<div />' },
      ConfirmDialogHost: { template: '<div />' }, ClientOnly: { template: '<div />' },
    },
    globals: { useColorMode: () => ({ value: 'light' }), useI18n: () => ({ locale }), useHead },
  })
  const head = useHead.mock.calls[0]?.[0] as { htmlAttrs: { lang: { value: string } } } | undefined
  expect(head?.htmlAttrs.lang.value).toBe('zh')
  locale.value = 'en'
  await nextTick()
  expect(head?.htmlAttrs.lang.value).toBe('en')
  mounted.unmount()
})
