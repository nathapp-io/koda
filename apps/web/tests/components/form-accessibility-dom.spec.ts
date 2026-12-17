import { afterEach, beforeAll, describe, expect, jest, test } from '@jest/globals'
import { dirname } from 'node:path'

// Install the DOM before importing Vue: runtime-dom captures document at module load.
// Use Node's loader for jsdom's ESM dependencies, as in the other DOM component specs.
const jsdomEntry = require.resolve('jsdom', { paths: [dirname(require.resolve('isomorphic-dompurify'))] })
const nodeLoader = require('module').Module as unknown as { _load: (id: string, parent: unknown, isMain: boolean) => unknown }
const { JSDOM } = nodeLoader._load(jsdomEntry, null, false) as { JSDOM: new (html: string, options?: { url?: string }) => { window: Window & typeof globalThis } }
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
for (const key of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'SVGElement', 'Event', 'MouseEvent', 'navigator', 'DocumentFragment']) {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: (dom.window as unknown as Record<string, unknown>)[key] })
}

let helpers: typeof import('../helpers/mount-sfc')
let harness: typeof import('../helpers/fleet-harness')
let Vue: typeof import('vue')
beforeAll(async () => {
  helpers = await import('../helpers/mount-sfc')
  harness = await import('../helpers/fleet-harness')
  Vue = await import('vue')
})
const cleanups: Array<() => void> = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })
const focusById = jest.fn((_id: string) => true)

function mount(file: string, options: import('../helpers/mount-sfc').MountOptions = {}) {
  const permissions = { permissions: Vue.ref({ has: () => true }), pending: Vue.ref(false), error: Vue.ref(null), refresh: async () => undefined }
  const component = helpers.loadSfc(helpers.webFile(file), {
    useI18n: () => harness.enI18n(),
    useAppToast: () => ({ error: jest.fn(), success: jest.fn() }),
    useProjectPermissions: () => permissions,
    useProjectPermissionsFor: () => permissions,
    ...options.globals,
  }, options.alias)
  const app = Vue.createApp(component, options.props)
  const components = { ...harness.uiStubs }
  // Real controls and field wrappers: attribute forwarding is part of these regressions.
  for (const name of ['FormField', 'FormControl', 'FormLabel', 'FormMessage']) {
    components[name] = helpers.loadSfc(helpers.webFile(`components/ui/form/${name}.vue`))
  }
  components.FormItem = Vue.defineComponent({ setup(_props, { slots }) { return () => Vue.h('div', slots.default?.()) } })
  components.Input = helpers.loadSfc(helpers.webFile('components/ui/input/Input.vue'))
  components.Textarea = helpers.loadSfc(helpers.webFile('components/ui/textarea/Textarea.vue'))
  components.Button = Vue.defineComponent({ setup(_props, { attrs, slots }) { return () => Vue.h('button', attrs, slots.default?.()) } })
  for (const [name, stub] of Object.entries({ ...components, ...options.components })) app.component(name, stub as never)
  const container = dom.window.document.createElement('div')
  dom.window.document.body.appendChild(container)
  app.mount(container)
  cleanups.push(() => { app.unmount(); container.remove() })
  return container
}

function control<T extends Element = HTMLElement>(container: HTMLElement, selector: string): T {
  const found = container.querySelector<T>(selector)
  if (!found) throw new Error(`Missing rendered control: ${selector}`)
  return found
}
async function settle() {
  for (let i = 0; i < 6; i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
    await Vue.nextTick()
  }
}
function clickText(container: HTMLElement, text: string) {
  const button = [...container.querySelectorAll('button')].find(button => button.textContent?.trim() === text)
  if (!button) throw new Error(`Missing button: ${text}`)
  button.click()
}

describe('rendered field names and focus paths', () => {
  test('US-002 AC-11: activating Next validates Name and Slug without creating an agent', async () => {
    const create = jest.fn(async () => ({}))
    focusById.mockClear()
    const container = mount('components/CreateAgentDialog.vue', {
      props: { open: true },
      globals: {
        useApi: () => ({ $api: { get: async () => [], post: jest.fn() } }),
        useGlobalPermissions: () => ({ permissions: Vue.computed(() => ({ has: () => false })) }),
        useRoles: () => ({ roles: Vue.computed(() => []), load: async () => [] }),
      },
      alias: {
        '~/composables/useCreateAgent': { DEFAULT_AGENT_PROJECT_ROLE: 'agent', useCreateAgent: () => ({ create }) },
        '~/composables/useFirstSignIn': { useFirstSignIn: () => ({ state: Vue.computed(() => 'stopped'), restart: jest.fn(), stop: jest.fn() }) },
        '~/lib/focus-target': { focusById },
      },
    })
    await settle()
    const next = control<HTMLButtonElement>(container, '[data-testid="create-agent-submit"]')
    expect(next.textContent?.trim()).toBe(harness.enI18n().t('agents.create.next'))
    expect(next.type).toBe('submit')
    expect(next.disabled).toBe(false)
    const form = control<HTMLFormElement>(container, '[data-testid="create-agent-form"]')
    const submitted = jest.fn()
    form.addEventListener('submit', submitted)
    next.click() // Native button activation, not a call to the form's vnode handler.
    await settle()
    expect(submitted).toHaveBeenCalledTimes(1)
    expect(control(container, '#create-agent-name').getAttribute('aria-invalid')).toBe('true')
    expect(control(container, '#create-agent-slug').getAttribute('aria-invalid')).toBe('true')
    expect(create).not.toHaveBeenCalled()
    expect(focusById).toHaveBeenCalledWith('create-agent-name')
    expect(form.getAttribute('data-step')).toBe('name')
  })

  test('US-003 AC-2: the mounted knowledge textarea has its visible label and syntax guidance', async () => {
    const container = mount('components/SettingsKnowledgeCard.vue', {
      props: { slug: 'demo' },
      globals: { useApi: () => ({ $api: { get: async () => ({ enabled: true, repos: [], patterns: ['docs/*.md'], customPatterns: false, defaultPatterns: [] }) } }) },
    })
    await settle()
    const textarea = control<HTMLTextAreaElement>(container, 'textarea[data-testid="knowledge-patterns"]')
    expect(textarea.id).toBe('knowledge-patterns-input')
    const label = control<HTMLLabelElement>(container, `label[for="${textarea.id}"]`)
    expect(label.control).toBe(textarea)
    expect(label.textContent).toBe(harness.enI18n().t('knowledge.patterns.title'))
    const describedBy = textarea.getAttribute('aria-describedby')
    expect(describedBy).toBe('knowledge-patterns-guidance')
    expect(control(container, `[id="${describedBy}"]`).textContent).toContain(harness.enI18n().t('knowledge.patterns.hint'))
  })

  test('US-003 AC-3: the mounted provider combobox is named by the visible provider label', async () => {
    const vault = { credentials: Vue.ref([]), load: async () => undefined, hasPrev: Vue.ref(false), hasNext: Vue.ref(false) }
    const components: Record<string, unknown> = {}
    for (const name of ['Select', 'SelectTrigger', 'SelectValue', 'SelectContent', 'SelectItem']) {
      components[name] = helpers.loadSfc(helpers.webFile(`components/ui/select/${name}.vue`))
    }
    const container = mount('components/SettingsProviderKeysCard.vue', {
      props: { slug: 'demo' }, components,
      globals: { useApi: () => ({ $api: { get: async () => ({ records: [] }) } }) },
      alias: {
        '~/composables/useProviderCredentials': { useProviderCredentials: () => vault },
        '~/composables/useModelProviders': { useModelProviders: () => ({ data: Vue.ref({ vaultRunners: 1, providers: [{ providerId: 'anthropic' }] }), load: async () => undefined }) },
        '~/composables/useToolTokenProviders': { useToolTokenProviders: () => ({ providers: Vue.ref([]), load: async () => undefined }) },
        './SettingsToolTokenForm.vue': { render: () => null },
      },
    })
    await settle()
    const form = control(container, '[data-testid="model-key-add-form"]')
    const trigger = control(form, 'button[role="combobox"]')
    expect(trigger.getAttribute('aria-labelledby')).toBe('model-key-provider-label')
    expect(control(form, '#model-key-provider-label').textContent).toBe(harness.enI18n().t('fleet.providerKeys.modelKeys.provider'))
  })

  test.each(['Save', 'Cancel'])('US-003 AC-5: rename %s restores focus to the matching Edit button', async action => {
    focusById.mockClear()
    const patch = jest.fn(async () => ({}))
    const refresh = jest.fn(async () => undefined)
    const container = mount('pages/[project]/labels.vue', {
      globals: {
        useRoute: () => ({ params: { project: 'demo' } }),
        useApi: () => ({ $api: { patch } }),
        useProjectPermissions: () => ({ permissions: Vue.ref({ has: (key: string) => key === 'label.update' }) }),
        useAsyncData: () => ({ data: Vue.ref([{ id: 'l1', name: 'Bug', color: '#6366F1' }, { id: 'l2', name: 'Other', color: '#6366F1' }]), pending: Vue.ref(false), error: Vue.ref(null), refresh }),
      },
      alias: { '~/lib/focus-target': { focusById } },
      components: { ColorPicker: { render: () => null }, LabelChip: { render: () => null } },
    })
    control<HTMLButtonElement>(container, '#label-edit-l1').click()
    await Vue.nextTick()
    expect(container.querySelector('#label-edit-l1')).toBeNull()
    const input = control<HTMLInputElement>(container, 'input[aria-label="Rename Bug"]')
    input.value = 'Renamed'
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    await Vue.nextTick()
    clickText(container, action)
    await settle()
    expect(control<HTMLButtonElement>(container, '#label-edit-l1').textContent?.trim()).toBe('Edit')
    expect(container.querySelector('input[aria-label="Rename Bug"]')).toBeNull()
    expect(focusById).toHaveBeenCalledTimes(1)
    expect(focusById).toHaveBeenCalledWith('label-edit-l1')
    if (action === 'Save') {
      expect(patch).toHaveBeenCalledWith('/projects/demo/labels/l1', { name: 'Renamed' })
      expect(refresh).toHaveBeenCalledTimes(1)
    } else {
      expect(patch).not.toHaveBeenCalled()
      expect(refresh).not.toHaveBeenCalled()
    }
  })
})
