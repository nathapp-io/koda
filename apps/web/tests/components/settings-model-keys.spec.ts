/**
 * US-008: the project settings "Keys & tokens" card, Model keys section.
 *
 * The card reads the project's credentials through `useProviderCredentials` and the providers a
 * project can reach through `useModelProviders`. The Model keys section holds the credentials whose
 * provider is not a tool provider, its own vault-off warning, and the labelled provider-list add
 * form; tool-provider rows render below it in a plain list until US-009 gives them their own section.
 */
import { describe, test, expect, jest, afterEach } from '@jest/globals'
import { nextTick } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { uiStubs, i18nStub, toastRecorder } from '../helpers/fleet-harness'
import { veeFormStubs, submitForm } from '../helpers/vee-form-harness'
import * as apiModule from '../../composables/useApi'
import { projectPermissionsStub } from '../helpers/permission-nav'
import enLocale from '../../i18n/locales/en.json'
import zhLocale from '../../i18n/locales/zh.json'

const cardFile = webFile('components', 'SettingsProviderKeysCard.vue')
const MODEL_PROVIDERS = '/projects/acme/fleet/model-providers'
const CREDENTIALS = '/projects/acme/provider-credentials'

const row = (overrides: Record<string, unknown> = {}) => ({
  id: 'c1', scope: 'PROJECT', projectId: 'p1', repoId: null, providerId: 'openai', name: 'Main',
  last4: '1234', fingerprint: 'abcdef012345', disabled: false, createdBy: 'u1',
  updatedAt: '2026-10-01T00:00:00.000Z', ...overrides,
})

const modelProvidersAnswer = (providers: string[], vaultRunners: number) => ({
  providers: providers.map(providerId => ({ providerId, runnerLogin: false, kodaKey: false })),
  vaultRunners,
  modelAvailable: true,
})

interface Options {
  rows?: unknown[]
  providers?: string[]
  vaultRunners?: number
  /** The model-providers read rejects when true; the card must stay silent about it. */
  providersUnavailable?: boolean
  hasNext?: boolean
  keys?: readonly string[]
}

interface MountedCard {
  app: Mounted
  get: jest.Mock
  post: jest.Mock
  patch: jest.Mock
  errors: string[]
}

function mountCard(options: Options = {}): MountedCard {
  const get = jest.fn(async (path: string): Promise<unknown> => {
    if (path === MODEL_PROVIDERS) {
      if (options.providersUnavailable) throw new apiModule.ApiError(500, 'model providers unavailable')
      return modelProvidersAnswer(options.providers ?? [], options.vaultRunners ?? 1)
    }
    if (path.endsWith('/fleet/repos')) return { records: [{ id: 'r1', owner: 'acme', name: 'app' }] }
    if (path === CREDENTIALS) return { records: options.rows ?? [], hasNext: options.hasNext ?? false }
    throw new Error(`unexpected GET ${path}`)
  })
  const post = jest.fn(async (_path: string, _body?: unknown): Promise<unknown> => row({ id: 'c2' }))
  const patch = jest.fn(async (_path: string, _body?: unknown): Promise<unknown> => row())
  const toast = toastRecorder()
  const app = mountSfc(cardFile, {
    props: { slug: 'acme' },
    components: { ...uiStubs, ...veeFormStubs() },
    alias: { '~/composables/useApi': apiModule },
    globals: {
      useApi: () => ({ $api: { get, post, patch, delete: jest.fn() } }),
      useI18n: () => i18nStub(),
      useAppToast: () => toast,
      useProjectPermissions: () => projectPermissionsStub(options.keys ?? ['project.credential.read', 'project.credential.create']),
      useConfirm: () => ({ confirm: jest.fn(async () => false) }),
    },
  })
  return { app, get, post, patch, errors: toast.errors }
}

const node = (app: Mounted, id: string): FakeNode | undefined => app.find(`[data-testid="${id}"]`)[0]

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await nextTick()
  await new Promise(resolve => setTimeout(resolve, 0))
  await nextTick()
}

/** Types into (or selects from) one control: the stubs forward `modelValue` / `onUpdate:modelValue`. */
function setValue(app: Mounted, testId: string, value: string): void {
  const control = node(app, testId)
  if (!control) throw new Error(`no "${testId}" in: ${app.text()}`)
  ;(control.props['onUpdate:modelValue'] as (next: string) => void)(value)
}

/** The nearest `data-stub="form-item"` ancestor of a control, or a failure naming the control. */
function formItemOf(control: FakeNode, testId: string): FakeNode {
  let current: FakeNode | null = control.parent
  while (current !== null) {
    if (current.props['data-stub'] === 'form-item') return current
    current = current.parent
  }
  throw new Error(`"${testId}" is not wrapped in a FormItem`)
}

/** Fills the model-keys add form: provider, name, key (and the typed id when the provider is Other). */
async function fillAddForm(app: Mounted, options: { provider: string; otherId?: string; name?: string; key?: string }): Promise<void> {
  setValue(app, 'model-key-provider', options.provider)
  if (options.otherId !== undefined) {
    // The typed id field exists only once the picker reports Other.
    await flush()
    setValue(app, 'model-key-provider-other', options.otherId)
  }
  setValue(app, 'provider-key-name', options.name ?? 'Team key')
  setValue(app, 'provider-key-secret', options.key ?? 'sk-live-0123456789abcdef')
}

afterEach(() => { jest.clearAllMocks() })

describe('US-008 Model keys section rendering (AC-1, AC-2)', () => {
  test('AC-1: a PROJECT model row renders inside the model keys section', async () => {
    const { app } = mountCard({ rows: [row({ id: 'c1', providerId: 'openai', name: 'Main' }), row({ id: 'c2', providerId: 'mcp-github', name: 'Tools' })] })
    await flush()

    const section = node(app, 'model-keys-section')
    expect(section).toBeDefined()
    expect(app.textOf(section as FakeNode)).toContain('openai · Main')
    app.unmount()
  })

  test('AC-2: a tool-provider row renders outside the model keys section', async () => {
    const { app } = mountCard({ rows: [row({ id: 'c1', providerId: 'openai', name: 'Main' }), row({ id: 'c2', providerId: 'mcp-github', name: 'Tools' })] })
    await flush()

    const section = node(app, 'model-keys-section')
    expect(section).toBeDefined()
    expect(app.textOf(section as FakeNode)).not.toContain('mcp-github · Tools')
    expect(app.text()).toContain('mcp-github · Tools')
    app.unmount()
  })
})

describe('US-008 provider discovery and the vault-off warning (AC-3, AC-6, AC-7)', () => {
  test('AC-3: a rejected model-providers read renders no vault-off warning and toasts nothing', async () => {
    const { app, get, errors } = mountCard({ providersUnavailable: true })
    await flush()

    // The read was attempted and failed: silence, not a refusal to try.
    expect(get).toHaveBeenCalledWith(MODEL_PROVIDERS)
    expect(node(app, 'model-keys-vault-off')).toBeUndefined()
    expect(errors).toEqual([])
    app.unmount()
  })

  test.each(['create', 'rotate', 'paginate'] as const)('a failed discovery reload after %s clears stale choices and warning silently', async (action) => {
    const options: Options = {
      providers: ['openai'], vaultRunners: 0, rows: [row()], hasNext: true,
      keys: ['project.credential.read', 'project.credential.create', 'project.credential.update'],
    }
    const { app, get, post, patch, errors } = mountCard(options)
    const choices = () => app.find('SelectItem', node(app, 'model-key-provider') as FakeNode).map(item => item.props.value)
    try {
      await flush()
      expect(choices()).toEqual(['openai', '__other__'])
      expect(node(app, 'model-keys-vault-off')).toBeDefined()
      options.providersUnavailable = true

      if (action === 'create') {
        await fillAddForm(app, { provider: 'openai' })
        await flush()
        await submitForm(app)
        await flush()
        expect(post).toHaveBeenCalledWith(CREDENTIALS, { providerId: 'openai', name: 'Team key', key: 'sk-live-0123456789abcdef' })
      } else if (action === 'rotate') {
        const key = 'sk-rotated-0123456789abcdef'
        ;(node(app, 'provider-key-rotate-input-c1')?.props.onInput as (event: unknown) => void)({ target: { value: key } })
        await (node(app, 'provider-key-rotate-c1')?.props.onClick as () => Promise<void>)()
        expect(patch).toHaveBeenCalledWith(`${CREDENTIALS}/c1`, { key })
      } else {
        await (node(app, 'provider-keys-next')?.props.onClick as () => Promise<void>)()
        expect(get).toHaveBeenCalledWith(CREDENTIALS, { query: { size: '100', current: '2' } })
      }
      await flush()

      expect(get.mock.calls.filter(([path]) => path === MODEL_PROVIDERS)).toHaveLength(2)
      expect(choices()).toEqual(['__other__'])
      expect(node(app, 'model-keys-vault-off')).toBeUndefined()
      expect(errors).toEqual([])
      expect(app.text()).toContain('openai · Main')

      // A later successful discovery can restore both choices and the vault warning.
      options.providersUnavailable = false
      await (node(app, 'provider-keys-next')?.props.onClick as () => Promise<void>)()
      await flush()
      expect(choices()).toEqual(['openai', '__other__'])
      expect(node(app, 'model-keys-vault-off')).toBeDefined()
      expect(errors).toEqual([])
    } finally { app.unmount() }
  })

  test('AC-6: vaultRunners 0 renders the vault-off warning', async () => {
    const { app } = mountCard({ vaultRunners: 0 })
    await flush()

    const warning = node(app, 'model-keys-vault-off')
    expect(warning).toBeDefined()
    expect(app.textOf(warning as FakeNode)).toBe('fleet.providerKeys.modelKeys.vaultOff')
    app.unmount()
  })

  test('AC-7: vaultRunners 1 renders no vault-off warning', async () => {
    const { app, get } = mountCard({ vaultRunners: 1 })
    await flush()

    // The section is there and the count was read; only the zero-runner warning is missing.
    expect(node(app, 'model-keys-section')).toBeDefined()
    expect(get).toHaveBeenCalledWith(MODEL_PROVIDERS)
    expect(node(app, 'model-keys-vault-off')).toBeUndefined()
    app.unmount()
  })
})

describe('US-008 the provider picker (AC-4, AC-5)', () => {
  const providerItems = (app: Mounted) => {
    const select = node(app, 'model-key-provider')
    expect(select).toBeDefined()
    return app.find('SelectItem', select as FakeNode)
  }

  test('AC-4: the provider select lists the API providers then Other, in that order', async () => {
    const { app } = mountCard({ providers: ['anthropic', 'openai'] })
    await flush()

    const items = providerItems(app)
    expect(items.map(item => item.props.value)).toEqual(['anthropic', 'openai', '__other__'])
    expect(items.map(item => app.textOf(item))).toEqual(['anthropic', 'openai', 'fleet.providerKeys.modelKeys.other'])
    app.unmount()
  })

  test('AC-5: with the model-providers read rejected the provider select lists only Other', async () => {
    const { app } = mountCard({ providersUnavailable: true })
    await flush()

    expect(providerItems(app).map(item => item.props.value)).toEqual(['__other__'])
    app.unmount()
  })
})

describe('US-008 the add form (AC-8, AC-9, AC-10, AC-11, AC-12, AC-13)', () => {
  test('AC-8: choosing a listed provider and submitting posts exactly the provider, name and key', async () => {
    const { app, post } = mountCard({ providers: ['anthropic', 'openai'] })
    await flush()

    await fillAddForm(app, { provider: 'openai', name: 'Team key', key: 'sk-live-0123456789abcdef' })
    await flush()
    await submitForm(app)
    await flush()

    expect(post).toHaveBeenCalledWith(CREDENTIALS, { providerId: 'openai', name: 'Team key', key: 'sk-live-0123456789abcdef' })
    app.unmount()
  })

  test('AC-9: choosing Other renders the typed provider id field', async () => {
    const { app } = mountCard({ providers: ['openai'] })
    await flush()

    expect(node(app, 'model-key-provider-other')).toBeUndefined()
    setValue(app, 'model-key-provider', '__other__')
    await flush()

    expect(node(app, 'model-key-provider-other')).toBeDefined()
    app.unmount()
  })

  test('AC-10: a typed provider id that is not lowercase is refused and sends no create', async () => {
    const { app, post } = mountCard()
    await flush()

    await fillAddForm(app, { provider: '__other__', otherId: 'My-Provider' })
    await flush()
    await submitForm(app)
    await flush()

    expect(post).not.toHaveBeenCalled()
    app.unmount()
  })

  test('AC-11: a typed tool provider shows the tool-token message on the provider id field', async () => {
    const { app, post } = mountCard()
    await flush()

    await fillAddForm(app, { provider: '__other__', otherId: 'mcp-github' })
    await flush()
    await submitForm(app)
    await flush()

    const field = node(app, 'model-key-provider-other')
    expect(field).toBeDefined()
    const messages = app.find('[data-stub="form-message"]', formItemOf(field as FakeNode, 'model-key-provider-other'))
    expect(messages.map(message => app.textOf(message))).toEqual(['fleet.providerKeys.validation.toolProvider'])
    expect(post).not.toHaveBeenCalled()
    app.unmount()
  })

  /**
   * B1: a conditional field unmounts when its condition stops holding, and vee-validate drops an
   * unmounted field's value. The schema must not then refuse the submit over a field nobody can see.
   */
  test('AC-8b: switching Repository back to Project still submits the model key', async () => {
    const { app, post } = mountCard({ providers: ['openai'] })
    await flush()

    await (node(app, 'provider-key-scope-repo')?.props.onClick as () => void)()
    await flush()
    setValue(app, 'model-key-repo', 'r1')
    await flush()
    await (node(app, 'provider-key-scope-project')?.props.onClick as () => void)()
    await flush()
    // The repository field is gone, so whatever it held must not keep the form from submitting.
    expect(node(app, 'model-key-repo')).toBeUndefined()

    await fillAddForm(app, { provider: 'openai', name: 'Team key', key: 'sk-live-0123456789abcdef' })
    await flush()
    await submitForm(app)
    await flush()

    expect(post).toHaveBeenCalledWith(CREDENTIALS, { providerId: 'openai', name: 'Team key', key: 'sk-live-0123456789abcdef' })
    app.unmount()
  })

  test('AC-8c: switching Other back to a listed provider still submits the model key', async () => {
    const { app, post } = mountCard({ providers: ['openai'] })
    await flush()

    setValue(app, 'model-key-provider', '__other__')
    await flush()
    // Deliberately not a provider id: left over from Other, it must not be validated at all once it is hidden.
    setValue(app, 'model-key-provider-other', 'My-Provider')
    await flush()
    setValue(app, 'model-key-provider', 'openai')
    await flush()
    expect(node(app, 'model-key-provider-other')).toBeUndefined()

    setValue(app, 'provider-key-name', 'Team key')
    setValue(app, 'provider-key-secret', 'sk-live-0123456789abcdef')
    await flush()
    await submitForm(app)
    await flush()

    expect(post).toHaveBeenCalledWith(CREDENTIALS, { providerId: 'openai', name: 'Team key', key: 'sk-live-0123456789abcdef' })
    app.unmount()
  })

  test('AC-12: every add-form field is wrapped in a FormItem with a FormLabel', async () => {
    const { app } = mountCard({ providers: ['openai'] })
    await flush()
    // Repository and the typed provider id only exist for the REPO scope and the Other provider.
    await (node(app, 'provider-key-scope-repo')?.props.onClick as () => void)()
    setValue(app, 'model-key-provider', '__other__')
    await flush()

    for (const testId of ['provider-key-scope-project', 'model-key-repo', 'model-key-provider', 'model-key-provider-other', 'provider-key-name', 'provider-key-secret']) {
      const control = node(app, testId)
      expect(control).toBeDefined()
      const item = formItemOf(control as FakeNode, testId)
      expect(app.find('[data-stub="form-label"]', item).length).toBeGreaterThan(0)
    }
    app.unmount()
  })

  test('AC-13: without project.credential.create the model keys add form is not rendered', async () => {
    const denied = mountCard({ keys: ['project.credential.read'] })
    await flush()

    expect(node(denied.app, 'model-key-add-form')).toBeUndefined()
    expect(node(denied.app, 'model-key-provider')).toBeUndefined()
    denied.app.unmount()

    // With the key the same mount renders the form: the gate is the only difference.
    const allowed = mountCard()
    await flush()
    expect(node(allowed.app, 'model-key-add-form')).toBeDefined()
    allowed.app.unmount()
  })
})

describe('US-008 locale and permission gating (AC-14, AC-15)', () => {
  test('AC-14: the project tab reads Keys & tokens in English and 密钥与令牌 in Chinese', () => {
    expect((enLocale as { projects: { settings: { tabs: Record<string, string> } } }).projects.settings.tabs.providerKeys).toBe('Keys & tokens')
    expect((zhLocale as { projects: { settings: { tabs: Record<string, string> } } }).projects.settings.tabs.providerKeys).toBe('密钥与令牌')
  })

  test('AC-15: without project.credential.read the card never reads the model-providers route', async () => {
    const denied = mountCard({ keys: [] })
    await flush()

    expect(denied.get.mock.calls.map(([path]) => path)).not.toContain(MODEL_PROVIDERS)
    denied.app.unmount()

    // The same mount that holds the key does read it: the permission, not the route, keeps the denied one silent.
    const allowed = mountCard({ keys: ['project.credential.read'] })
    await flush()
    expect(allowed.get).toHaveBeenCalledWith(MODEL_PROVIDERS)
    allowed.app.unmount()
  })
})
