import { afterEach, describe, expect, jest, test } from '@jest/globals'
import { nextTick, reactive as VueReactive, ref } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'

/** R3-10: the sidebar's project switcher: current project, recent first, search, All projects. */
const projects = [
  { id: 'p1', slug: 'alpha', name: 'Alpha', key: 'ALP' },
  { id: 'p2', slug: 'beta', name: 'Beta', key: 'BET' },
  { id: 'p3', slug: 'gamma', name: 'Gamma', key: 'GAM' },
]
const g = globalThis as Record<string, unknown>

function storage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial))
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value) },
    removeItem: (key: string) => { data.delete(key) },
    data,
  }
}

/** A document stand-in: records listeners so a test can fire an outside pointerdown. */
function fakeDocument() {
  const listeners = new Map<string, Array<(event: unknown) => void>>()
  return {
    addEventListener: (type: string, fn: (event: unknown) => void) => { listeners.set(type, [...(listeners.get(type) ?? []), fn]) },
    removeEventListener: (type: string, fn: (event: unknown) => void) => { listeners.set(type, (listeners.get(type) ?? []).filter((entry) => entry !== fn)) },
    fire: (type: string, event: unknown) => { for (const fn of listeners.get(type) ?? []) fn(event) },
    count: (type: string) => (listeners.get(type) ?? []).length,
  }
}

function mount(current: string | null, recent: string[] = []) {
  const store = storage({ 'koda.recentProjects': JSON.stringify(recent) })
  g.localStorage = store
  const doc = fakeDocument()
  g.document = doc
  const route = VueReactive({ path: current ? `/${current}` : '/' })
  let release: (rows: unknown) => void = () => undefined
  const get = jest.fn(() => new Promise((resolve) => { release = resolve }))
  const app = mountSfc(webFile('components', 'ProjectSwitcher.vue'), {
    props: { current },
    components: { ...uiStubs, NuxtLink: { props: ['to'], template: '<a :href="to"><slot/></a>' } },
    globals: { useApi: () => ({ $api: { get } }), useI18n: () => ({ ...enI18n(), locale: ref('en') }), useRoute: () => route },
  })
  return { app, get, store, doc, route, release: (rows: unknown = projects) => release(rows) }
}
const settle = async () => { for (let i = 0; i < 5; i += 1) { await nextTick(); await new Promise((r) => setImmediate(r)) } }
const open = async (app: ReturnType<typeof mountSfc>) => {
  void (app.one('[data-testid="project-switcher-toggle"]')?.props.onClick as () => Promise<void>)()
  await settle()
}
const listed = (app: ReturnType<typeof mountSfc>) =>
  app.find('a').map((node) => node.props.href).filter((href) => typeof href === 'string' && href !== '/projects')

afterEach(() => { delete g.localStorage; delete g.document })

describe('ProjectSwitcher (R3-10)', () => {
  test('names the current project once projects load, and says so when there is none', async () => {
    const inside = mount('beta')
    inside.release()
    await settle()
    expect(inside.app.textOf(inside.app.one('[data-testid="project-switcher-toggle"]') ?? inside.app.root)).toContain('Beta')
    inside.app.unmount()
    const outside = mount(null)
    await settle()
    expect(outside.app.text()).toContain('Select a project')
    // R3-10 review: the visible name is part of the toggle's accessible name (no aria-label override).
    expect(outside.app.one('[data-testid="project-switcher-toggle"]')?.props['aria-label']).toBeUndefined()
    outside.app.unmount()
  })

  test('lists recent projects first, then the rest by name, and links All projects', async () => {
    const { app, release } = mount(null, ['gamma'])
    await open(app)
    release()
    await settle()
    expect(listed(app)).toEqual(['/gamma', '/alpha', '/beta'])
    expect(app.find('a').some((node) => node.props.href === '/projects')).toBe(true)
    app.unmount()
  })

  test('search narrows the list by name or slug', async () => {
    const { app, release } = mount(null)
    await open(app)
    release()
    await settle()
    const input = app.one('[data-testid="project-switcher-search"]')
    ;(input?.props.onInput as (event: { target: { value: string } }) => void)({ target: { value: 'gam' } })
    await settle()
    expect(listed(app)).toEqual(['/gamma'])
    app.unmount()
  })

  test('visiting a project records it as the most recent, without duplicates', async () => {
    const { app, store } = mount('beta', ['alpha', 'beta'])
    await settle()
    expect(JSON.parse(store.data.get('koda.recentProjects') ?? '[]')).toEqual(['beta', 'alpha'])
    app.unmount()
  })

  test('Escape closes only the list: it stops there and does not reach the drawer', async () => {
    const { app } = mount(null)
    await open(app)
    expect(app.one('[data-testid="project-switcher-panel"]')).toBeDefined()
    const stopPropagation = jest.fn()
    ;(app.one('[data-testid="project-switcher-panel"]')?.props.onKeydown as (event: unknown) => void)({ key: 'Escape', stopPropagation })
    await settle()
    expect(app.one('[data-testid="project-switcher-panel"]')).toBeUndefined()
    expect(stopPropagation).toHaveBeenCalled()
    app.unmount()
  })

  test('aria-controls names the panel only while it exists', async () => {
    const { app } = mount(null)
    expect(app.one('[data-testid="project-switcher-toggle"]')?.props['aria-controls']).toBeUndefined()
    await open(app)
    expect(app.one('[data-testid="project-switcher-toggle"]')?.props['aria-controls']).toBe('project-switcher-panel')
    app.unmount()
  })

  test('a pointerdown outside the switcher, or a route change, closes the list', async () => {
    const outside = mount(null)
    await open(outside.app)
    outside.doc.fire('pointerdown', { target: { nodeType: 1 } })
    await settle()
    expect(outside.app.one('[data-testid="project-switcher-panel"]')).toBeUndefined()
    outside.app.unmount()
    expect(outside.doc.count('pointerdown')).toBe(0)

    const routed = mount(null)
    await open(routed.app)
    routed.route.path = '/alpha/kb'
    await settle()
    expect(routed.app.one('[data-testid="project-switcher-panel"]')).toBeUndefined()
    routed.app.unmount()
  })

  test('opening while the first load is in flight sends one request, and recent slugs are pruned to known projects', async () => {
    const { app, get, release, store } = mount('beta', ['ghost', 'alpha'])
    await open(app)
    release()
    await settle()
    expect(get).toHaveBeenCalledTimes(1)
    expect(JSON.parse(store.data.get('koda.recentProjects') ?? '[]')).toEqual(['beta', 'alpha'])
    app.unmount()
  })
})
