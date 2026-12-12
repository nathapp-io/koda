import { describe, test, expect, jest, beforeEach, afterEach } from '@jest/globals'
import * as Vue from 'vue'
import { computed, defineComponent, h, onMounted, ref, shallowRef, watch } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { extractApiError } from '../../composables/useApi'
import { useProjectAgents, type ProjectAgent } from '../../composables/useProjectAgents'
import { globalPermissionsStub } from '../helpers/permission-nav'

const page = webFile('pages', '[project]', 'agents.vue')

/**
 * Permissions P1 US-011: the roster response is `{ items }` — no `scoping` flag and no per-agent
 * `roles` (an agent's roles are its bindings, which this page never showed). A payload that still
 * carries them is a legacy shape the page must ignore, which AC-3 pins.
 */
interface RosterItem {
  name: string
  slug: string
  status: 'ACTIVE' | 'PAUSED' | 'OFFLINE'
  capabilities: string[]
  openTicketCount: number
  openTicketRefs: string[]
  addedAt?: string
  addedBy?: { id: string; name: string | null } | null
}

interface RosterResponse {
  items: RosterItem[]
}

const makeRoster = (over: Partial<RosterResponse> = {}): RosterResponse => ({
  items: [],
  ...over,
})

const item: ProjectAgent = {
  slug: 'builder',
  name: 'Build Agent',
  status: 'ACTIVE',
  capabilities: ['code.write'],
  openTicketCount: 0,
  openTicketRefs: [],
  addedAt: '2026-01-01T00:00:00.000Z',
  addedBy: null,
}

interface FetchCall { method: string; url: string; body?: unknown }
interface DialogStub { added: (slug: string) => void; close: () => void }

interface MountOptions {
  rosterResponse?: RosterResponse
  agentsResponse?: Array<{ slug: string; name: string; status: string }>
  role?: 'ADMIN' | 'MEMBER'
  globalAdmin?: boolean
  /** The project the page is mounted on — the route param the page reads its roster with. */
  slug?: string
  /** The global key set `useGlobalPermissions` answers; the status select needs `agent.update`. */
  globalKeys?: string[]
  rejectAdd?: Error
  rejectDelete?: Error
  rejectPatch?: Error
  rejectRoster?: Error
  confirm?: boolean
  dialogStub?: DialogStub
}

interface PageHandle {
  app: ReturnType<typeof mountSfc>
  settle: () => Promise<void>
  calls: FetchCall[]
  toast: { success: jest.Mock; error: jest.Mock }
  confirm: (msg: string) => boolean
  dialog: DialogStub
  byText: (text: string) => Vue.Element | undefined
  byTestId: (id: string) => Vue.Element | undefined
  rows: () => Vue.Element[]
  invokeDialogAdded: (slug: string) => Promise<void>
  invokeRemoveButton: (agent: ProjectAgent) => Promise<void>
  api: { get: jest.Mock; post: jest.Mock; delete: jest.Mock; patch: jest.Mock }
}

/**
 * Captures the dialog's prop callbacks. The page passes the dialog a `:roster`, `:slug`,
 * `:error`, and listens for `@update:open` and `@added`. Recording these lets the test
 * drive the dialog as if a user had selected an agent and confirmed, without a real
 * AddProjectAgentDialog in the tree.
 */
const dialogCaptures: { current: { readonly open: boolean; roster: ProjectAgent[]; error: string | null; addedHandler?: (slug: string) => void; openHandler?: (open: boolean) => void } | null } = { current: null }

const dialogStub = defineComponent({
  name: 'StubAddProjectAgentDialog',
  props: { open: { type: Boolean, default: false }, slug: { type: String, default: '' }, roster: { type: Array, default: () => [] }, error: { type: String as () => string | null, default: null } },
  emits: ['update:open', 'added'],
  setup(props, { emit }) {
    // The captured `open` is a ref that re-points at the prop every render, so the test reads
    // the current value through it instead of the stale closure from the first render.
    const openRef = ref(props.open)
    watch(() => props.open, (value) => { openRef.value = value })
    watch(() => props.error, (value) => {
      if (dialogCaptures.current) dialogCaptures.current.error = value as string | null
    })
    watch(() => props.roster, (value) => {
      if (dialogCaptures.current) dialogCaptures.current.roster = value as ProjectAgent[]
    })
    dialogCaptures.current = {
      get open() { return openRef.value },
      roster: props.roster as ProjectAgent[],
      error: props.error,
      addedHandler: (slug: string) => emit('added', slug),
      openHandler: (value: boolean) => emit('update:open', value),
    }
    return () => h('x-stub-stub', { 'data-stub': 'add-project-agent-dialog', open: props.open, error: props.error }, props.slug)
  },
})

const linkStub = defineComponent({
  name: 'StubNuxtLink',
  props: { to: { default: null } },
  setup(props, { slots, attrs }) {
    return () => h('x-stub-stub', { ...attrs, 'data-stub': 'nuxt-link', to: props.to }, [
      ...(slots.default?.() ?? []),
    ])
  },
})

function mountPage(options: MountOptions = {}): PageHandle {
  const calls: FetchCall[] = []
  const toast = { success: jest.fn(), error: jest.fn() }
  const confirm = jest.fn(() => options.confirm ?? true)
  ;(globalThis as { confirm?: unknown }).confirm = confirm
  const rosterResponse = options.rosterResponse ?? makeRoster()
  const agentsResponse = options.agentsResponse ?? []
  const slug = options.slug ?? 'acme'

  const api = {
    get: jest.fn(async (path: string) => {
      calls.push({ method: 'GET', url: path })
      if (path === '/agents') {
        return agentsResponse
      }
      if (path === `/projects/${slug}/members`) {
        return { canManage: options.role === 'ADMIN' || options.globalAdmin === true, viewerRole: options.role ?? null }
      }
      if (path === `/projects/${slug}/agents`) {
        if (options.rejectRoster) throw options.rejectRoster
        return rosterResponse
      }
      return null
    }),
    post: jest.fn(async (path: string, body: unknown) => {
      calls.push({ method: 'POST', url: path, body })
      if (options.rejectAdd) throw options.rejectAdd
      return {}
    }),
    delete: jest.fn(async (path: string) => {
      calls.push({ method: 'DELETE', url: path })
      if (options.rejectDelete) throw options.rejectDelete
      return {}
    }),
    patch: jest.fn(async (path: string, body: unknown) => {
      calls.push({ method: 'PATCH', url: path, body })
      if (options.rejectPatch) throw options.rejectPatch
      return {}
    }),
  }

  const app = mountSfc(page, {
    components: {
      ...uiStubs,
      AddProjectAgentDialog: dialogStub,
      NuxtLink: linkStub,
    },
    globals: {
      ref, computed, watch, shallowRef, onMounted,
      useI18n: () => enI18n(),
      useAppToast: () => toast,
      useApi: () => ({ $api: api }),
      extractApiError,
      // The page imports `useProjectAgents` itself, so this auto-import is only a fallback: the slug
      // both paths read is the route param below, and the stub forwards whatever it is handed.
      useProjectAgents: (pageSlug: string) => useProjectAgents(pageSlug),
      useProjectViewerRole: () => ({
        data: ref({ canManage: options.role === 'ADMIN' || options.globalAdmin === true, viewerRole: options.role ?? null }),
        pending: ref(false),
        error: ref(null),
        refresh: async () => undefined,
      }),
      useAsyncData: () => ({
        data: ref(null),
        pending: ref(false),
        error: ref(null),
        refresh: async () => undefined,
      }),
      // Permissions P1 US-007: the per-agent status menu is gated by the GLOBAL `agent.update` key.
      useGlobalPermissions: () => globalPermissionsStub(options.globalKeys ?? ['agent.update']),
      useRoute: () => ({ params: { project: slug }, path: `/${slug}/agents` }),
      definePageMeta: () => undefined,
    },
  })

  const settle = async (): Promise<void> => {
    for (let i = 0; i < 8; i += 1) {
      await new Promise((resolve) => { setImmediate(resolve) })
      await Vue.nextTick()
    }
  }

  const rows = (): Vue.Element[] => {
    const all = app.find('[data-stub="tr"]')
    return all.filter(row => row.parent?.props['data-stub'] === 'tbody') as unknown as Vue.Element[]
  }

  const byText = (text: string) => app.find('[data-stub="button"]').find(b => app.textOf(b) === text)[0]

  const dialog: DialogStub = {
    added: (slug) => dialogCaptures.current?.addedHandler?.(slug),
    close: () => dialogCaptures.current?.openHandler?.(false),
  }

  const invokeDialogAdded = async (slug: string): Promise<void> => {
    dialog.added(slug)
    await settle()
  }

  const invokeRemoveButton = async (agent: ProjectAgent): Promise<void> => {
    // The page renders a `<TableRow>` per item; the row contains a cell with the agent's slug.
    // Walk all rows under tbody and find the one whose text includes the slug.
    const bodyRows = app.find('[data-stub="tr"]').filter(row => row.parent?.props['data-stub'] === 'tbody')
    const target = bodyRows.find(row => app.textOf(row).includes(agent.slug))
    if (!target) throw new Error(`No row for ${agent.slug}; found: ${bodyRows.map(r => app.textOf(r)).join(' | ')}`)
    const buttons = app.find('[data-stub="button"]', target)
    const remove = buttons.find(b => /Remove/.test(app.textOf(b)))
    if (!remove) throw new Error(`No Remove button for ${agent.slug}; buttons: ${buttons.map(b => app.textOf(b)).join(' | ')}`)
    ;(remove.props.onClick as (e: Event) => void)({ preventDefault: jest.fn() } as unknown as Event)
    await settle()
  }

  return {
    app, settle, calls, toast, confirm: confirm as unknown as (msg: string) => boolean, dialog,
    byText: (text) => byText(text) as Vue.Element | undefined,
    byTestId: (id) => app.find(`[data-testid="${id}"]`)[0],
    rows: rows as () => Vue.Element[],
    invokeDialogAdded,
    invokeRemoveButton,
    api,
  }
}

beforeEach(() => {
  dialogCaptures.current = null
})

afterEach(() => {
  delete (globalThis as { confirm?: unknown }).confirm
  dialogCaptures.current = null
})

describe('US-006 project agent roster page', () => {
  test('AC1: GET /projects/:slug/agents populates one row per item with name, slug, capabilities, status, and open-ticket count', async () => {
    const richItem: ProjectAgent = {
      slug: 'builder', name: 'Build Agent', status: 'ACTIVE',
      capabilities: ['code.write', 'lint.run'],
      openTicketCount: 2, openTicketRefs: ['KODA-11', 'KODA-12'],
      addedAt: '2026-01-01T00:00:00.000Z', addedBy: null,
    }
    const m = mountPage({ rosterResponse: makeRoster({ items: [richItem] }) })
    await m.settle()

    expect(m.calls.some(c => c.method === 'GET' && c.url === '/projects/acme/agents')).toBe(true)
    const rows = m.rows()
    expect(rows).toHaveLength(1)
    const rowText = m.app.textOf(rows[0])
    expect(rowText).toContain('Build Agent')
    expect(rowText).toContain('builder')
    // R3-55: the status reads in words; the chip is translated, not the raw enum.
    expect(rowText).toContain('Active')
    expect(rowText).not.toContain('ACTIVE')
    expect(rowText).toContain('2')
  })

  /** The header cells the table renders without the retired Roles column (Permissions P1 US-011). */
  const headers = (m: PageHandle): string[] =>
    m.app.find('[data-stub="th"]').map(cell => m.app.textOf(cell))
  test('AC-3: the scoping-off note is not rendered', async () => {
    const m = mountPage({ rosterResponse: makeRoster({ items: [item] }) })
    await m.settle()

    expect(m.rows()).toHaveLength(1)
    expect(m.app.find('[data-testid="project-agents-scoping-off"]')).toHaveLength(0)
  })

  test('AC-3: a payload still carrying the retired scoping flag is ignored, not rendered', async () => {
    // `scoping` is gone from the contract; an API or proxy that still sends `false` must not bring
    // the note back, because nothing on this page reads that field any more.
    const legacy = { scoping: false, ...makeRoster({ items: [item] }) }
    const m = mountPage({ rosterResponse: legacy })
    await m.settle()

    expect(m.rows()).toHaveLength(1)
    expect(m.app.find('[data-testid="project-agents-scoping-off"]')).toHaveLength(0)
  })

  test('AC-1: read-only roster shows requested columns and never exposes controls', async () => {
    const rosterItem = { ...item, status: 'PAUSED' as const, lastUsedAt: null }
    const m = mountPage({ rosterResponse: makeRoster({ items: [rosterItem] }), globalKeys: ['agent.update'] })
    await m.settle()
    expect(headers(m)).toEqual(['Name', 'Slug', 'Status', 'Open tickets', 'Last used'])
    expect(m.app.find('select')).toHaveLength(0)
    expect(m.app.textOf(m.rows()[0])).toContain('Never')
    expect(m.app.textOf(m.rows()[0])).toContain('Paused')
    const accessLink = m.app.find('[data-stub="nuxt-link"]').find(link => link.props.to === '/acme/settings?tab=members')
    expect(accessLink).toBeDefined()
    if (accessLink) expect(m.app.textOf(accessLink)).toBe('Project access is managed in Settings → Members')
  })

  test('AC-2: agent.update does not enable any roster mutation controls', async () => {
    const m = mountPage({ rosterResponse: makeRoster({ items: [item] }), globalKeys: ['agent.update'] })
    await m.settle()
    expect(headers(m)).toEqual(['Name', 'Slug', 'Status', 'Open tickets', 'Last used'])
    expect(m.app.find('select')).toHaveLength(0)
  })

  test('AC-10: a rejected initial roster load renders ErrorState and retries the request', async () => {
    // Mounted on `web`, not the harness default: the route param must be what both reads target.
    const m = mountPage({ slug: 'web', rejectRoster: new Error('roster unavailable') })
    await m.settle()
    const errorState = m.app.find('[data-stub="error-state"]')[0]
    expect(errorState).toBeDefined()
    const rosterReads = (): FetchCall[] =>
      m.calls.filter(call => call.method === 'GET' && call.url === '/projects/web/agents')
    expect(rosterReads()).toHaveLength(1)
    const retry = errorState?.props.onRetry
    expect(retry).toBeDefined()
    if (typeof retry === 'function') (retry as () => void)()
    await m.settle()
    expect(rosterReads()).toHaveLength(2)
  })

  test('AC10: an empty roster renders the "No agents on this project yet." empty state', async () => {
    const m = mountPage({ rosterResponse: makeRoster({ items: [] }) })
    await m.settle()
    const emptyState = m.app.find('[data-stub="empty-state"]')
    expect(emptyState).toHaveLength(1)
    expect(emptyState[0].props.message).toBe('No agents on this project yet.')
  })

  test('AC3: admin roster has no add/remove controls or added-by/added-at columns', async () => {
    const m = mountPage({ role: 'ADMIN', globalAdmin: true, rosterResponse: makeRoster({ items: [item] }) })
    await m.settle()
    expect(m.rows()).toHaveLength(1)
    expect(m.app.textOf(m.app.root)).toContain('Build Agent')
    const pageText = m.app.textOf(m.app.root)
    expect(pageText).not.toMatch(/Add agent|Remove/)
    expect(pageText).not.toMatch(/Added by|Added at/)
    expect(m.app.find('[data-testid="project-agents-added-by"]')).toHaveLength(0)
    expect(m.app.find('[data-testid="project-agents-added-at"]')).toHaveLength(0)
  })


})
