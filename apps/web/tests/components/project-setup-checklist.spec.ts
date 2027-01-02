import { describe, test, expect } from '@jest/globals'
import { computed, ref, nextTick, watch } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n } from '../helpers/fleet-harness'
import zhLocale from '../../i18n/locales/zh.json'

const file = webFile('components', 'ProjectSetupChecklist.vue')
const rows = [
  { key: 'repos', done: false }, { key: 'agents', done: false },
  { key: 'runner', done: true }, { key: 'knowledge', done: false },
]
const statusModule = (items = ref(rows), load = jest.fn(async () => undefined)) => ({ useProjectSetupStatus: () => ({ items, pending: ref(false), load }) })
/**
 * `NuxtLink` renders its target as `href`, so a test reads where a link goes. The Continue setup link
 * passes a route object (the api-path guard refuses a hand-built API path), which is flattened here.
 */
const nuxtLinkStub = {
  name: 'StubNuxtLink',
  props: ['to'],
  template: '<a :href="href"><slot /></a>',
  computed: {
    href(this: { to: string | { path: string; query?: Record<string, string> } }): string {
      if (typeof this.to === 'string') return this.to
      const query = Object.entries(this.to.query ?? {}).map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&')
      return query ? `${this.to.path}?${query}` : this.to.path
    },
  },
}
function mount(items = ref(rows), options: { storage?: Storage; permissions?: ReturnType<typeof ref>; pending?: ReturnType<typeof ref>; load?: jest.Mock; slug?: string } = {}) {
  const storage = options.storage ?? { getItem: () => null, setItem: jest.fn() } as unknown as Storage
  const permissions = options.permissions ?? ref({ has: () => true })
  const permissionPending = options.pending ?? ref(false)
  const load = options.load ?? jest.fn(async () => undefined)
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })
  return { app: mountSfc(file, {
    props: { slug: options.slug ?? 'pulse' }, components: { NuxtLink: nuxtLinkStub },
    globals: { useI18n: () => enI18n(), watch, computed,
      useProjectPermissionsFor: () => ({ permissions, pending: permissionPending }) },
    alias: { '~/composables/usePermissions': { useProjectPermissionsFor: () => ({ permissions, pending: permissionPending }) },
      '~/composables/useProjectSetupStatus': statusModule(items, load) },
  }), storage, load }
}

describe('ProjectSetupChecklist', () => {
  test('AC-11: Chinese model setup label is translated', () => {
    expect(zhLocale.projects.setup.items.model).toBe('模型访问')
  })
  test('AC-1: renders one row per setup item', () => {
    const { app } = mount(); expect(app.one('[data-testid="project-setup-checklist"]')).toBeDefined()
    expect(app.find('[data-testid="project-setup-item-repos"]')).toHaveLength(1)
    expect(app.find('[data-testid="project-setup-item-agents"]')).toHaveLength(1)
    expect(app.find('[data-testid="project-setup-item-runner"]')).toHaveLength(1)
    expect(app.find('[data-testid="project-setup-item-knowledge"]')).toHaveLength(1); app.unmount()
  })
  test.each([['repos','/pulse/repos'],['agents','/pulse/settings?tab=members'],['knowledge','/pulse/settings?tab=knowledge']])('AC link: %s links to %s', (key, href) => {
    const { app } = mount(); expect(app.find('a').some(a => a.props.href === href)).toBe(true); app.unmount()
  })
  test('the unfinished row action is a translated label, not a raw key', () => {
    const { app } = mount()
    const link = app.find('a').find(a => a.props.href === '/pulse/repos')
    expect(link).toBeDefined()
    if (!link) throw new Error('Expected the repos row action')
    expect(app.textOf(link)).toBe('Set up')
    app.unmount()
  })
  test('AC-8: undone model links to project provider keys', () => {
    const { app } = mount(ref([{ key: 'model', done: false }]), { slug: 'acme' })
    expect(app.find('a').some(a => a.props.href === '/acme/settings?tab=provider-keys')).toBe(true)
    app.unmount()
  })
  test('AC-9: undone model displays the model access hint', () => {
    const { app } = mount(ref([{ key: 'model', done: false }]), { slug: 'acme' })
    expect(app.text()).toContain('A runner needs a working model login, or a koda key and the vault enabled.')
    app.unmount()
  })
  test('AC-12: adding model preserves the repositories destination', () => {
    const { app } = mount(ref([{ key: 'repos', done: false }, { key: 'model', done: false }]), { slug: 'acme' })
    expect(app.find('a').some(a => a.props.href === '/acme/repos')).toBe(true)
    app.unmount()
  })
  test('AC-5: unfinished runner shows hint without a link', () => {
    const { app } = mount(ref([{ key: 'runner', done: false }])); expect(app.text()).toContain('An enabled runner is needed to run work.'); expect(app.find('a')).toHaveLength(1); app.unmount()
  })
  test('AC-6: done row shows done copy when another row remains', () => { const { app } = mount(ref([{ key: 'runner', done: true }, { key: 'repos', done: false }])); expect(app.text()).toContain('Done'); app.unmount() })
  test('AC-7: continue setup link has wizard route', () => { const { app } = mount(); expect(app.find('a').some(a => a.props.href === '/projects/new?project=pulse&step=repos')).toBe(true); app.unmount() })
  test('AC-8: hides when all items done', () => { const { app } = mount(ref(rows.map(item => ({ ...item, done: true })))); expect(app.one('[data-testid="project-setup-checklist"]')).toBeUndefined(); app.unmount() })
  test('AC-9: hides with no items', () => { const { app } = mount(ref([])); expect(app.one('[data-testid="project-setup-checklist"]')).toBeUndefined(); app.unmount() })
  test('AC-10: honors stored dismissal', () => { const { app } = mount(ref(rows), { storage: { getItem: key => key === 'koda.projectSetup.dismissed.pulse' ? '1' : null, setItem: jest.fn() } as unknown as Storage }); expect(app.one('[data-testid="project-setup-checklist"]')).toBeUndefined(); app.unmount() })
  test('AC-11: dismiss stores the scoped key', () => { const storage = { getItem: () => null, setItem: jest.fn() } as unknown as Storage; const { app } = mount(ref(rows), { storage }); app.find('button').find(b => app.textOf(b) === 'Dismiss')?.props.onClick?.(); expect(storage.setItem).toHaveBeenCalledWith('koda.projectSetup.dismissed.pulse', '1'); app.unmount() })
  test('AC-12: hides if storage write throws', async () => { const { app } = mount(ref(rows), { storage: { getItem: () => null, setItem: () => { throw Error('blocked') } } as unknown as Storage }); app.find('button').find(b => app.textOf(b) === 'Dismiss')?.props.onClick?.(); await nextTick(); expect(app.one('[data-testid="project-setup-checklist"]')).toBeUndefined(); app.unmount() })
  test('AC-13: storage read failure treats checklist as not dismissed', () => { const { app } = mount(ref(rows), { storage: { getItem: () => { throw Error('blocked') }, setItem: jest.fn() } as unknown as Storage }); expect(app.one('[data-testid="project-setup-checklist"]')).toBeDefined(); app.unmount() })
  test('AC-14: waits for permissions before loading', async () => { const permissions = ref({ has: () => true }); const pending = ref(true); const { app, load } = mount(ref(rows), { permissions, pending }); expect(load).not.toHaveBeenCalled(); pending.value = false; await nextTick(); expect(load).toHaveBeenCalledTimes(1); app.unmount() })
  test('AC-15: board mounts checklist with current route slug', () => {
    const receivedSlug = ref('')
    const page = mountSfc(webFile('pages', '[project]', 'index.vue'), {
      globals: {
        useRoute: () => ({ params: { project: 'pulse' } }), useRouter: () => ({ push: jest.fn() }), useI18n: () => enI18n(),
        useApi: () => ({ $api: { get: async () => ({ records: [], page: { hasNext: false } }) } }),
        useAppToast: () => ({ error: jest.fn() }),
        useAsyncData: () => ({ data: ref({ records: [], page: { hasNext: false } }), pending: ref(false), error: ref(null), refresh: jest.fn() }),
        useTicketBoardPages: () => ({ tickets: ref([]), hasNext: ref(false), loadingMore: ref(false), loadMoreTickets: jest.fn(), reloadLoaded: jest.fn() }),
        useProjectEvents: jest.fn(), createDebouncer: () => ({ trigger: jest.fn(), cancel: jest.fn() }), definePageMeta: jest.fn(),
      },
      alias: {
        '~/composables/useVisiblePolling': { useVisiblePolling: () => ({ start: () => undefined, stop: () => undefined }) },
        '~/components/ProjectSetupChecklist.vue': { props: ['slug'], template: '<div data-testid="checklist-stub" />', setup(props: { slug: string }) { receivedSlug.value = props.slug } },
        '~/composables/useProjectRef': { useProjectRef: () => ({ name: ref(null), load: jest.fn(async () => undefined) }) },
        '~/composables/useTicketBoardPages': { useTicketBoardPages: () => ({ tickets: ref([]), hasNext: ref(false), loadingMore: ref(false), loadMoreTickets: jest.fn(), reloadLoaded: jest.fn() }) },
        '~/composables/useApi': { extractApiError: String }, '~/lib/api-path': { apiPath: (strings: TemplateStringsArray) => strings[0] },
        '~/lib/debounce': { createDebouncer: () => ({ trigger: jest.fn(), cancel: jest.fn() }) },
      },
    })
    expect(receivedSlug.value).toBe('pulse')
    page.unmount()
  })
  test('dismissal in one slug does not hide the next slug', async () => {
    const { app } = mount(ref(rows))
    ;(app.find('button').find(b => app.textOf(b) === 'Dismiss')?.props.onClick as () => void)()
    await nextTick()
    app.setProps({ slug: 'other' })
    await nextTick()
    expect(app.one('[data-testid="project-setup-checklist"]')).toBeDefined()
    app.unmount()
  })
})
