import { beforeAll, describe, expect, test, jest } from '@jest/globals'
import { dirname } from 'node:path'
import enLocale from '../../i18n/locales/en.json'
import zhLocale from '../../i18n/locales/zh.json'
import type { FleetAvailableRepos, FleetRepo } from '../../lib/fleet-types'

/**
 * US-003: the reachable-repo picker in the add-repo dialog. Every acceptance criterion here is a
 * user-submission path — a search box is typed into, an option is clicked, a form is submitted — so
 * the dialog is mounted with Vue's runtime renderer inside jsdom, exactly like
 * `add-repo-dialog-gitlab.spec.ts`. The fake-renderer harness hands its FormField stub an inert
 * `componentField`, which cannot drive a real vee-validate schema, and the picker's own states are
 * only reachable through the real form.
 *
 * Vue's runtime-dom captures `document` when it is first imported, so the jsdom globals below have
 * to exist before Vue (and with it the mount helper) is loaded — the helper is imported lazily in
 * `beforeAll` instead of at the top of the file.
 */
const idpEntry = require.resolve('isomorphic-dompurify')
const jsdomEntry = require.resolve('jsdom', { paths: [dirname(idpEntry)] })
// Jest replaces `Module.createRequire`, so a require built that way loads jsdom through Jest's own
// module registry — which cannot parse jsdom's ESM-only dependencies. Node's real loader is used
// instead, so jsdom and its dependencies stay outside the registry.
const nodeLoader = require('module').Module as unknown as { _load: (id: string, parent: unknown, isMain: boolean) => unknown }
const { JSDOM } = nodeLoader._load(jsdomEntry, null, false) as {
  JSDOM: new (html: string, options?: { url?: string }) => { window: Window & typeof globalThis }
}
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
for (const key of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'SVGElement', 'Event', 'MouseEvent', 'navigator']) {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: (dom.window as unknown as Record<string, unknown>)[key] })
}

type MountHelpers = typeof import('../helpers/mount-sfc')
let helpers!: MountHelpers
let Vue!: typeof import('vue')

beforeAll(async () => {
  helpers = await import('../helpers/mount-sfc')
  Vue = await import('vue')
})

type PickerCopy = { picker: Record<string, string> }
const pickerOf = (locale: unknown): Record<string, string> =>
  ((locale as { fleet: { repos: PickerCopy } }).fleet.repos.picker)

/** The English copy of one picker key, with its `{placeholders}` filled in. */
const enText = (key: string, named: Record<string, string> = {}): string =>
  (pickerOf(enLocale)[key] ?? key).replace(/\{(\w+)\}/g, (match, name: string) => named[name] ?? match)

interface Api {
  get: jest.Mock
  post: jest.Mock
  delete: jest.Mock
}

const INSTALL_URL = 'https://github.com/apps/koda-nax/installations/new'

const availableRepo = (owner: string, name: string, over: Record<string, unknown> = {}) => ({
  owner, name, private: false, defaultBranch: 'main', registered: null, ...over,
})

/** The listing US-002 answers: two installations, one repo each. */
const listing = (over: Partial<FleetAvailableRepos> = {}): FleetAvailableRepos => ({
  provider: 'github',
  installUrl: INSTALL_URL,
  truncated: false,
  fetchedAt: '2026-11-01T00:00:00Z',
  accounts: [
    {
      installationId: '7',
      account: 'acme',
      accountType: 'Organization',
      error: null,
      repos: [availableRepo('acme', 'app') as FleetAvailableRepos['accounts'][number]['repos'][number]],
    },
    {
      installationId: '8',
      account: 'beta',
      accountType: 'User',
      error: null,
      repos: [availableRepo('beta', 'tools', { private: true }) as FleetAvailableRepos['accounts'][number]['repos'][number]],
    },
  ],
  ...over,
})

/** An org-sized listing: one installation granting dozens of repos, as `per_page=100` can answer. */
const bigListing = (count = 60): FleetAvailableRepos => listing({
  accounts: [{
    installationId: '7',
    account: 'acme',
    accountType: 'Organization',
    error: null,
    repos: Array.from({ length: count }, (_, index) =>
      availableRepo('acme', `repo-${String(index).padStart(2, '0')}`) as FleetAvailableRepos['accounts'][number]['repos'][number]),
  }],
})

const createdRepo = (over: Partial<FleetRepo> = {}): FleetRepo => ({
  id: 'r9', projectId: 'p1', provider: 'github', owner: 'acme', name: 'app', host: 'https://github.com',
  defaultBranch: 'main', githubInstallationId: '7', autoReview: false, autoReviewProfiles: [], autoReviewMaxCostUsd: '0.0000',
  autoReviewEnabledById: null, autoReviewEnabledByType: null, autoReviewEnabledAt: null,
  fixTrustDetectedChecks: false, fixAllowUnprotected: false, ruleOverride: null, gitlab: null, createdAt: '', ...over,
})

type NewFleetRepoInput = { projectSlug: string; provider: 'github' | 'gitlab'; owner: string; name: string }

interface FocusSpy { focusFirstInvalid: jest.Mock; focusById: jest.Mock }

/** The focus helpers, replaced so an invalid submit's focus move is observable. */
const focusSpy = (): FocusSpy => ({ focusFirstInvalid: jest.fn(() => false), focusById: jest.fn(() => false) })

function mount(api: Api, props: Record<string, unknown> = {}) {
  const toasts = { successes: [] as string[], errors: [] as string[], success: (m: string) => toasts.successes.push(m), error: (m: string) => toasts.errors.push(m) }
  const focus = focusSpy()
  const closes: unknown[][] = []
  const component = helpers.loadSfc(helpers.webFile('components', 'fleet', 'AddRepoDialog.vue'), {
    useI18n: () => {
      const lookup = (key: string): unknown => key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], enLocale)
      const t = (key: string, named: Record<string, unknown> = {}): string => {
        const value = lookup(key)
        if (typeof value !== 'string') return key
        return value.replace(/\{(\w+)\}/g, (match, name: string) => (name in named ? String(named[name]) : match))
      }
      return { t, te: (key: string) => lookup(key) !== undefined }
    },
    useAppToast: () => toasts,
    useApi: () => ({ $api: api }),
    useFleetRepos: () => ({ create: async (input: NewFleetRepoInput) => await api.post('/fleet/repos', input) as FleetRepo }),
  }, { '~/composables/useFleetRepos': { useFleetRepos: () => ({}) }, '~/lib/focus-target': focus })
  const h = Vue.h
  const app = Vue.createApp(component, {
    open: true,
    projects: [{ id: 'p1', slug: 'koda', name: 'Koda' }],
    'onUpdate:open': (value: boolean) => closes.push([value]),
    ...props,
  })
  // The real form components, so vee-validate's FormField binds the inputs it wraps. FormItem,
  // FormControl and FormLabel are template-only SFCs the harness cannot compile; inline equivalents
  // render the same tree.
  app.component('FormField', helpers.loadSfc(helpers.webFile('components', 'ui', 'form', 'FormField.vue'), {}, {}) as never)
  app.component('FormMessage', helpers.loadSfc(helpers.webFile('components', 'ui', 'form', 'FormMessage.vue'), {}, {}) as never)
  app.component('FormItem', { inheritAttrs: false, setup(_p: unknown, { slots, attrs }: { slots: Record<string, (() => unknown) | undefined>; attrs: Record<string, unknown> }) { return () => h('div', attrs, slots.default?.()) } })
  app.component('FormControl', { inheritAttrs: false, setup(_p: unknown, { slots, attrs }: { slots: Record<string, (() => unknown) | undefined>; attrs: Record<string, unknown> }) { return () => h('div', attrs, slots.default?.()) } })
  app.component('FormLabel', { inheritAttrs: false, setup(_p: unknown, { slots, attrs }: { slots: Record<string, (() => unknown) | undefined>; attrs: Record<string, unknown> }) { return () => h('label', attrs, slots.default?.()) } })
  app.component('FleetNativeSelect', helpers.loadSfc(helpers.webFile('components', 'fleet', 'NativeSelect.vue'), {}, {}) as never)
  app.component('Input', { inheritAttrs: false, props: ['modelValue'], emits: ['update:modelValue'], setup(props: { modelValue: string }, { attrs, emit }) { return () => h('input', { ...attrs, value: props.modelValue, onInput: (event: Event) => emit('update:modelValue', (event.target as HTMLInputElement).value) }) } })
  app.component('Button', { inheritAttrs: false, props: ['disabled'], setup(props: { disabled?: boolean }, { attrs, slots }) { return () => h('button', { disabled: props.disabled, type: 'button', ...attrs }, slots.default?.()) } })
  app.component('Dialog', { inheritAttrs: false, props: ['open'], emits: ['update:open'], setup(_props: unknown, { slots, attrs }) { return () => h('div', { ...attrs, 'data-stub': 'dialog' }, slots.default?.()) } })
  for (const name of ['DialogContent', 'DialogHeader', 'DialogTitle']) app.component(name, { inheritAttrs: false, setup(_p: unknown, { slots, attrs }: { slots: Record<string, (() => unknown) | undefined>; attrs: Record<string, unknown> }) { return () => h('div', attrs, slots.default?.()) } })
  const container = dom.window.document.createElement('div')
  dom.window.document.body.appendChild(container)
  app.mount(container)
  /** Drives the `open` prop the way a parent's `v-model:open` would (close and reopen). */
  const setOpen = (open: boolean): void => {
    const instance = (app as unknown as { _instance?: { props?: Record<string, unknown> } })._instance
    if (instance?.props) instance.props.open = open
  }
  return { app, container, toasts, closes, setOpen, focus }
}

/** Lets the schema validation, the listing request and the re-render that follows them settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
    await Vue.nextTick()
  }
}

/** A GET that always answers the given listing, whatever the query. */
function listingApi(over: Partial<FleetAvailableRepos> = {}): Api {
  return { get: jest.fn(async () => listing(over)), post: jest.fn(async () => createdRepo()), delete: jest.fn() }
}

function el(container: HTMLElement, testid: string): HTMLElement | null {
  return container.querySelector<HTMLElement>(`[data-testid="${testid}"]`)
}

function must(container: HTMLElement, testid: string): HTMLElement {
  const found = el(container, testid)
  if (!found) throw new Error(`no element with data-testid="${testid}"`)
  return found
}

/** Typos a value into a control through the browser's own input event. */
function type(container: HTMLElement, testid: string, value: string): void {
  const input = must(container, testid) as HTMLInputElement
  input.value = value
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
}

function chooseProvider(container: HTMLElement, value: 'github' | 'gitlab'): void {
  const select = container.querySelector('select[data-testid="fleet-repo-provider"]') as HTMLSelectElement | null
  if (!select) throw new Error('no provider select')
  select.value = value
  select.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
}

function chooseProject(container: HTMLElement, value = 'koda'): void {
  const select = container.querySelector('select[data-testid="fleet-repo-project"]') as HTMLSelectElement | null
  if (!select) throw new Error('no project select')
  select.value = value
  select.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
}

function option(container: HTMLElement, label: string): HTMLElement | undefined {
  return [...container.querySelectorAll<HTMLElement>('[data-testid="fleet-repo-picker-option"]')]
    .find((node) => node.dataset.repo === label)
}

function optionLabels(container: HTMLElement): string[] {
  return [...container.querySelectorAll<HTMLElement>('[data-testid="fleet-repo-picker-option"]')]
    .map((node) => node.dataset.repo ?? '')
}

function submit(container: HTMLElement): void {
  const form = container.querySelector('form')
  if (!form) throw new Error('no form rendered')
  form.requestSubmit()
}

function pickerButton(container: HTMLElement, label: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)
}

describe('US-003 AC-1: the listing request', () => {
  test('AC-1: mounting open with provider github asks for the listing once', async () => {
    const api = listingApi()
    const { container, app } = mount(api)
    await settle()

    expect(api.get.mock.calls).toEqual([['/fleet/repos/available', { query: { provider: 'github' } }]])
    app.unmount()
    container.remove()
  })

  test('the loading line shows while the listing is in flight, and no owner or name input yet', async () => {
    let answer: (value: FleetAvailableRepos) => void = () => undefined
    const api: Api = { get: jest.fn(() => new Promise<FleetAvailableRepos>((resolve) => { answer = resolve })), post: jest.fn(async () => createdRepo()), delete: jest.fn() }
    const { container, app } = mount(api)
    await Vue.nextTick()

    expect(container.textContent ?? '').toContain(enText('loading'))
    expect(el(container, 'fleet-repo-picker')).toBeNull()
    expect(el(container, 'fleet-repo-owner')).toBeNull()
    expect(el(container, 'fleet-repo-name')).toBeNull()

    answer(listing())
    await settle()
    expect(el(container, 'fleet-repo-picker')).not.toBeNull()
    app.unmount()
    container.remove()
  })
})

describe('US-003 AC-2..AC-4: the picker replaces the typed fields', () => {
  test('AC-2: two accounts render as two groups, and no owner or name input is rendered', async () => {
    const { container, app } = mount(listingApi())
    await settle()

    expect(el(container, 'fleet-repo-picker')).not.toBeNull()
    const groups = [...container.querySelectorAll('[data-testid="fleet-repo-picker-group"]')]
    expect(groups.map((node) => node.textContent?.trim())).toEqual(['acme', 'beta'])
    expect(el(container, 'fleet-repo-owner')).toBeNull()
    expect(el(container, 'fleet-repo-name')).toBeNull()
    app.unmount()
    container.remove()
  })

  test('AC-3: typing ap keeps acme/app and hides beta/tools', async () => {
    const { container, app } = mount(listingApi())
    await settle()
    expect(optionLabels(container)).toEqual(['acme/app', 'beta/tools'])

    type(container, 'fleet-repo-picker-search', 'ap')
    await settle()

    expect(optionLabels(container)).toEqual(['acme/app'])
    expect(option(container, 'beta/tools')).toBeUndefined()
    app.unmount()
    container.remove()
  })

  test('AC-4: a registered repo is disabled and names the project that holds it', async () => {
    const api = listingApi({
      accounts: [
        {
          installationId: '7',
          account: 'acme',
          accountType: 'Organization',
          error: null,
          repos: [
            availableRepo('acme', 'app', { registered: { repoId: 'r1', projectSlug: 'koda', projectName: 'Koda', projectDeleted: false } }) as FleetAvailableRepos['accounts'][number]['repos'][number],
            availableRepo('acme', 'free') as FleetAvailableRepos['accounts'][number]['repos'][number],
          ],
        },
      ],
    })
    const { container, app } = mount(api)
    await settle()

    const taken = option(container, 'acme/app')
    expect(taken).toBeDefined()
    expect((taken as HTMLButtonElement).disabled).toBe(true)
    expect(taken?.textContent ?? '').toContain(enText('registeredIn', { project: 'Koda' }))
    expect((option(container, 'acme/free') as HTMLButtonElement).disabled).toBe(false)
    app.unmount()
    container.remove()
  })

  test('AC-4: a repo whose owning project is deleted reads the same registered line', async () => {
    const api = listingApi({
      accounts: [
        {
          installationId: '7',
          account: 'acme',
          accountType: 'Organization',
          error: null,
          repos: [availableRepo('acme', 'app', { registered: { repoId: 'r1', projectSlug: 'koda', projectName: 'Koda', projectDeleted: true } }) as FleetAvailableRepos['accounts'][number]['repos'][number]],
        },
      ],
    })
    const { container, app } = mount(api)
    await settle()

    expect(option(container, 'acme/app')?.textContent ?? '').toContain(enText('registeredIn', { project: 'Koda' }))
    app.unmount()
    container.remove()
  })

  test('a private repo carries the private tag; a public one does not', async () => {
    const { container, app } = mount(listingApi())
    await settle()

    expect(option(container, 'beta/tools')?.textContent ?? '').toContain(enText('private'))
    expect(option(container, 'acme/app')?.textContent ?? '').not.toContain(enText('private'))
    app.unmount()
    container.remove()
  })
})

describe('US-003 AC-5, AC-6: choosing a repo and submitting', () => {
  test('AC-5: choosing acme/app and project koda posts the four fields exactly', async () => {
    const api = listingApi()
    const { container, app } = mount(api)
    await settle()

    chooseProject(container, 'koda')
    option(container, 'acme/app')?.click()
    await settle()

    // The chosen repo reads as selected, so the admin can see what the submit will use.
    expect(option(container, 'acme/app')?.dataset.selected).toBe('true')

    submit(container)
    await settle()

    expect(api.post).toHaveBeenCalledTimes(1)
    expect(api.post.mock.calls[0]?.[0]).toBe('/fleet/repos')
    const body = api.post.mock.calls[0]?.[1] as Record<string, unknown>
    expect(body).toEqual({ projectSlug: 'koda', provider: 'github', owner: 'acme', name: 'app' })
    expect(Object.keys(body).sort()).toEqual(['name', 'owner', 'projectSlug', 'provider'])
    app.unmount()
    container.remove()
  })

  test('AC-6: submitting with no repo chosen posts nothing and says a repo is required', async () => {
    const api = listingApi()
    const { container, app } = mount(api)
    await settle()

    chooseProject(container, 'koda')
    submit(container)
    await settle()

    expect(api.post).not.toHaveBeenCalled()
    expect(container.textContent ?? '').toContain(enText('required'))
    app.unmount()
    container.remove()
  })

  test('a chosen repo can be replaced by another one before submitting', async () => {
    const api = listingApi()
    const { container, app } = mount(api)
    await settle()

    chooseProject(container, 'koda')
    option(container, 'beta/tools')?.click()
    await settle()
    option(container, 'acme/app')?.click()
    await settle()
    submit(container)
    await settle()

    expect(api.post.mock.calls[0]?.[1]).toEqual({ projectSlug: 'koda', provider: 'github', owner: 'acme', name: 'app' })
    app.unmount()
    container.remove()
  })
})

describe('US-003 AC-7..AC-9: the empty, truncated and refresh states', () => {
  test('US-011 AC-1: an installation failure is noted independently of its empty repo group', async () => {
    const api = listingApi({ accounts: [{ installationId: '7', account: 'acme', accountType: 'Organization', error: 'app_not_installed', repos: [] }] })
    const { container, app } = mount(api)
    await settle()

    expect(container.textContent ?? '').toContain(enText('installationUnavailable', { account: 'acme' }))
    expect(el(container, 'fleet-repo-picker-group')).toBeNull()
    app.unmount()
    container.remove()
  })

  test.each([['null error', null], ['missing error', undefined]])('US-011 AC-2/3: %s renders no installation failure note', async (_label, error) => {
    const account = { installationId: '7', account: 'acme', accountType: 'Organization' as const, repos: [] }
    const accounts = [{ ...account, ...(error === undefined ? {} : { error }) }]
    const { container, app } = mount(listingApi({ accounts } as unknown as Partial<FleetAvailableRepos>))
    await settle()

    expect(container.textContent ?? '').not.toContain(enText('installationUnavailable', { account: 'acme' }))
    app.unmount()
    container.remove()
  })

  test('US-011 AC-4: null installUrl renders no link for an empty listing', async () => {
    const { container, app } = mount(listingApi({ accounts: [], installUrl: null } as unknown as Partial<FleetAvailableRepos>))
    await settle()

    expect(el(container, 'fleet-repo-picker-install')).toBeNull()
    app.unmount()
    container.remove()
  })

  test('US-011 AC-5: installUrl renders a link for an empty listing', async () => {
    const { container, app } = mount(listingApi({ accounts: [], installUrl: INSTALL_URL }))
    await settle()

    expect(el(container, 'fleet-repo-picker-install')?.getAttribute('href')).toBe(INSTALL_URL)
    app.unmount()
    container.remove()
  })

  test('AC-7: an empty listing says so and links to the installation page', async () => {
    const api = listingApi({ accounts: [] })
    const { container, app } = mount(api)
    await settle()

    expect(container.textContent ?? '').toContain(enText('empty'))
    const install = el(container, 'fleet-repo-picker-install')
    expect(install).not.toBeNull()
    expect(install?.getAttribute('href')).toBe(INSTALL_URL)
    expect(install?.getAttribute('target')).toBe('_blank')
    expect(install?.getAttribute('rel')).toBe('noopener noreferrer')
    app.unmount()
    container.remove()
  })

  test('AC-7: an account with no repos at all is the same empty state', async () => {
    const api = listingApi({ accounts: [{ installationId: '7', account: 'acme', accountType: 'Organization', error: null, repos: [] }] })
    const { container, app } = mount(api)
    await settle()

    expect(container.textContent ?? '').toContain(enText('empty'))
    expect(el(container, 'fleet-repo-picker-install')?.getAttribute('href')).toBe(INSTALL_URL)
    app.unmount()
    container.remove()
  })

  test('AC-8: a truncated listing says the list is incomplete', async () => {
    const { container, app } = mount(listingApi({ truncated: true }))
    await settle()

    expect(container.textContent ?? '').toContain(enText('truncated'))
    app.unmount()
    container.remove()
  })

  test('AC-8: a complete listing says nothing about truncation', async () => {
    const { container, app } = mount(listingApi())
    await settle()

    expect(container.textContent ?? '').not.toContain(enText('truncated'))
    app.unmount()
    container.remove()
  })

  test('a listing that lands after the dialog closed is not shown when it reopens', async () => {
    const resolvers: ((value: FleetAvailableRepos) => void)[] = []
    const api: Api = { get: jest.fn(() => new Promise<FleetAvailableRepos>((resolve) => { resolvers.push(resolve) })), post: jest.fn(async () => createdRepo()), delete: jest.fn() }
    const { container, app, setOpen } = mount(api)
    await Vue.nextTick()

    // Close before the first answer, then reopen: the reopen starts its own request, and the stale
    // listing the close abandoned must never be what the picker shows.
    setOpen(false)
    await settle()
    setOpen(true)
    await settle()

    resolvers[0]?.(listing({ fetchedAt: '2026-11-01T00:00:00Z' }))
    await settle()

    expect(container.textContent ?? '').toContain(enText('loading'))
    expect(el(container, 'fleet-repo-picker')).toBeNull()

    resolvers[1]?.(listing({ fetchedAt: '2026-11-01T00:05:00Z' }))
    await settle()
    expect(el(container, 'fleet-repo-picker')).not.toBeNull()
    expect(optionLabels(container)).toEqual(['acme/app', 'beta/tools'])
    app.unmount()
    container.remove()
  })

  test('AC-9: Refresh re-reads the listing past the cache', async () => {
    const api = listingApi()
    const { container, app } = mount(api)
    await settle()

    must(container, 'fleet-repo-picker-refresh').click()
    await settle()

    expect(api.get).toHaveBeenCalledTimes(2)
    expect(api.get.mock.calls[1]).toEqual(['/fleet/repos/available', { query: { provider: 'github', refresh: 'true' } }])
    app.unmount()
    container.remove()
  })
})

describe('US-003 AC-10, AC-14: the typed fallback', () => {
  test('AC-10: a rejected listing falls back to owner and name, and the submit still works', async () => {
    const api: Api = { get: jest.fn(async () => { throw new Error('listing unavailable') }), post: jest.fn(async () => createdRepo()), delete: jest.fn() }
    const { container, app } = mount(api)
    await settle()

    expect(container.textContent ?? '').toContain(enText('unavailable'))
    expect(el(container, 'fleet-repo-owner')).not.toBeNull()
    expect(el(container, 'fleet-repo-name')).not.toBeNull()
    // The picker's search box would be the first text input; it must not be there in this state.
    expect(el(container, 'fleet-repo-picker')).toBeNull()

    chooseProject(container, 'koda')
    type(container, 'fleet-repo-owner', 'acme')
    type(container, 'fleet-repo-name', 'app')
    await settle()

    submit(container)
    await settle()

    expect(api.post).toHaveBeenCalledTimes(1)
    expect(api.post.mock.calls[0]?.[1]).toEqual({ projectSlug: 'koda', provider: 'github', owner: 'acme', name: 'app' })
    app.unmount()
    container.remove()
  })

  test('AC-10: the typed fallback keeps the invalid-owner rule', async () => {
    const api: Api = { get: jest.fn(async () => { throw new Error('listing unavailable') }), post: jest.fn(async () => createdRepo()), delete: jest.fn() }
    const { container, app } = mount(api)
    await settle()

    chooseProject(container, 'koda')
    type(container, 'fleet-repo-owner', 'ac me')
    type(container, 'fleet-repo-name', 'app')
    await settle()
    submit(container)
    await settle()

    expect(api.post).not.toHaveBeenCalled()
    expect(container.textContent ?? '').toContain(((enLocale as unknown as { fleet: { validation: { ownerInvalid: string } } }).fleet.validation.ownerInvalid))
    app.unmount()
    container.remove()
  })

  test('AC-14: a GET answering undefined is the unavailable listing', async () => {
    const api: Api = { get: jest.fn(), post: jest.fn(async () => createdRepo()), delete: jest.fn() }
    const { container, app } = mount(api)
    await settle()

    expect(container.textContent ?? '').toContain(enText('unavailable'))
    expect(el(container, 'fleet-repo-owner')).not.toBeNull()
    expect(el(container, 'fleet-repo-name')).not.toBeNull()
    expect(el(container, 'fleet-repo-picker')).toBeNull()
    app.unmount()
    container.remove()
  })

  test('a listing without an accounts array is the unavailable listing', async () => {
    const api: Api = { get: jest.fn(async () => ({ provider: 'github' })), post: jest.fn(async () => createdRepo()), delete: jest.fn() }
    const { container, app } = mount(api)
    await settle()

    expect(container.textContent ?? '').toContain(enText('unavailable'))
    expect(el(container, 'fleet-repo-picker')).toBeNull()
    app.unmount()
    container.remove()
  })
})

describe('US-001 AC-13: an invalid submit moves focus to the first correction', () => {
  test('AC-13: submitting with nothing chosen posts nothing and focuses the form element', async () => {
    const api = listingApi()
    const { container, app, focus } = mount(api)
    await settle()

    submit(container)
    await settle()

    expect(api.post).not.toHaveBeenCalled()
    expect(focus.focusFirstInvalid).toHaveBeenCalledTimes(1)
    expect(focus.focusFirstInvalid.mock.calls[0]?.[0]).toBe(container.querySelector('form'))
    app.unmount()
    container.remove()
  })
})

describe('US-003 AC-11..AC-13: manual entry, GitLab and a fixed project', () => {
  test('AC-11: the manual link hides the picker and shows owner and name', async () => {
    const { container, app } = mount(listingApi())
    await settle()
    expect(el(container, 'fleet-repo-picker')).not.toBeNull()

    const manual = pickerButton(container, enText('manual'))
    expect(manual).toBeDefined()
    manual?.click()
    await settle()

    expect(el(container, 'fleet-repo-picker')).toBeNull()
    expect(el(container, 'fleet-repo-owner')).not.toBeNull()
    expect(el(container, 'fleet-repo-name')).not.toBeNull()
    // A deliberate switch to typing is not the "listing is unavailable" note.
    expect(container.textContent ?? '').not.toContain(enText('unavailable'))
    app.unmount()
    container.remove()
  })

  test('AC-12: switching to gitlab hides the picker and shows the four typed fields', async () => {
    const { container, app } = mount(listingApi())
    await settle()
    expect(el(container, 'fleet-repo-picker')).not.toBeNull()

    chooseProvider(container, 'gitlab')
    await settle()

    expect(el(container, 'fleet-repo-picker')).toBeNull()
    expect(el(container, 'fleet-repo-owner')).not.toBeNull()
    expect(el(container, 'fleet-repo-name')).not.toBeNull()
    expect(container.querySelector('input[data-testid="fleet-repo-host"]')).not.toBeNull()
    expect(container.querySelectorAll('input[type="password"]')).toHaveLength(2)
    app.unmount()
    container.remove()
  })

  test('AC-12: gitlab shows its typed form at once, even while the listing is in flight', async () => {
    const api: Api = { get: jest.fn(() => new Promise<never>(() => undefined)), post: jest.fn(async () => createdRepo()), delete: jest.fn() }
    const { container, app } = mount(api)
    await Vue.nextTick()

    chooseProvider(container, 'gitlab')
    await settle()

    expect(el(container, 'fleet-repo-owner')).not.toBeNull()
    expect(container.querySelector('input[data-testid="fleet-repo-host"]')).not.toBeNull()
    app.unmount()
    container.remove()
  })

  test('AC-13: with projectSlug set no project select renders and the submit carries the prop', async () => {
    const api = listingApi()
    const { container, app } = mount(api, { projectSlug: 'koda', projects: [] })
    await settle()

    expect(container.querySelector('select[data-testid="fleet-repo-project"]')).toBeNull()

    option(container, 'acme/app')?.click()
    await settle()
    submit(container)
    await settle()

    expect(api.post).toHaveBeenCalledTimes(1)
    expect(api.post.mock.calls[0]?.[1]).toEqual({ projectSlug: 'koda', provider: 'github', owner: 'acme', name: 'app' })
    app.unmount()
    container.remove()
  })
})

describe('US-003: an organization-sized listing stays inside the viewport', () => {
  /**
   * jsdom lays nothing out (every box is 0×0), so a measured `scrollHeight > clientHeight` assertion
   * would pass on a dialog that swallowed the page. The regression that broke registration is pinned
   * by the classes that do the constraining instead: the dialog is bounded to the viewport and
   * scrolls, the repo list has its own bounded scroll region, and the controls a person needs before
   * and after the list sit outside that region.
   */
  test('dozens of repos scroll inside a bounded list, with the search and the submit still outside it', async () => {
    const api = listingApi(bigListing())
    const { container, app } = mount(api)
    await settle()

    // The dialog never grows past the viewport.
    const dialog = must(container, 'fleet-repo-dialog')
    expect(dialog.classList.contains('max-h-[90vh]')).toBe(true)
    expect(dialog.classList.contains('overflow-y-auto')).toBe(true)

    // Every repo of the listing is offered …
    expect(optionLabels(container)).toHaveLength(60)

    // … inside one bounded, scrolling region …
    const list = must(container, 'fleet-repo-picker-list')
    expect(list.classList.contains('overflow-y-auto')).toBe(true)
    expect([...list.classList].some((name) => name.startsWith('max-h-'))).toBe(true)
    const choices = [...container.querySelectorAll<HTMLElement>('[data-testid="fleet-repo-picker-option"]')]
    expect(choices.filter((choice) => list.contains(choice))).toHaveLength(60)

    // … while the search, Refresh, the manual-entry link and the submit button stay reachable.
    for (const testid of ['fleet-repo-picker-search', 'fleet-repo-picker-refresh', 'fleet-repo-picker-manual']) {
      expect(list.contains(must(container, testid))).toBe(false)
    }
    const submitButton = container.querySelector<HTMLButtonElement>('button[type="submit"]')
    expect(submitButton).not.toBeNull()
    expect(list.contains(submitButton as HTMLElement)).toBe(false)

    // And a repo from that listing still registers.
    chooseProject(container, 'koda')
    option(container, 'acme/repo-59')?.click()
    await settle()
    submit(container)
    await settle()

    expect(api.post).toHaveBeenCalledTimes(1)
    expect(api.post.mock.calls[0]?.[1]).toEqual({ projectSlug: 'koda', provider: 'github', owner: 'acme', name: 'repo-59' })
    app.unmount()
    container.remove()
  })
})

describe('US-003: the picker copy', () => {
  test('US-011 AC-11: installation failure copy resolves in English and Chinese', () => {
    const keys = ['loading', 'search', 'refresh', 'private', 'registeredIn', 'required', 'empty', 'install', 'truncated', 'unavailable', 'manual', 'installationUnavailable']
    for (const locale of [enLocale, zhLocale]) {
      const copy = pickerOf(locale)
      for (const key of keys) expect(String(copy[key] ?? '').trim()).not.toBe('')
      // registeredIn interpolates the project name, so both locales must keep the placeholder.
      expect(String(copy.registeredIn)).toContain('{project}')
      expect(String(copy.installationUnavailable)).toContain('{account}')
    }
  })
})
