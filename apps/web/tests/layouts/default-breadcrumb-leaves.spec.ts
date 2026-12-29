import { beforeAll, describe, expect, test } from '@jest/globals'
import * as ts from 'typescript'
import { compileScript, parse } from 'vue/compiler-sfc'
import { readFileSync } from 'fs'
import { dirname, join } from 'node:path'
const i18nStub = () => ({ t: (key: string) => key })
const globalPermissionsStub = () => ({ permissions: { value: { has: () => false, mayDecide: () => false } } })

const idpEntry = require.resolve('isomorphic-dompurify')
const jsdomEntry = require.resolve('jsdom', { paths: [dirname(idpEntry)] })
const nodeLoader = require('module').Module as unknown as { _load: (id: string, parent: unknown, isMain: boolean) => unknown }
const { JSDOM } = nodeLoader._load(jsdomEntry, null, false) as { JSDOM: new (html: string, options?: { url?: string }) => { window: Window & typeof globalThis } }
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
for (const key of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'SVGElement', 'Event', 'MouseEvent', 'navigator']) {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: (dom.window as unknown as Record<string, unknown>)[key] })
}
let Vue: typeof import('vue')
let helpers: typeof import('../helpers/mount-sfc')
let mockCrumb: typeof import('~/lib/mock-crumb')['mockCrumb']
beforeAll(async () => {
  Vue = await import('vue')
  helpers = await import('../helpers/mount-sfc')
  mockCrumb = (await import('~/lib/mock-crumb')).mockCrumb
})

const layoutPath = join(__dirname, '..', '..', 'layouts', 'default.vue')
const layoutSource = readFileSync(layoutPath, 'utf-8')
interface Crumb { label: string; to?: string }

function breadcrumbItemsFor(path: string, params: Record<string, string>, projectName?: { slug: string; name: string }): Crumb[] {
  const script = compileScript(parse(layoutSource, { filename: layoutPath }).descriptor, { id: 'breadcrumb-leaves-test' }).content
  const js = ts.transpileModule(script.replace(/\bimport\.meta\.server\b/g, 'false').replace(/\bimport\.meta\.client\b/g, 'true'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText
  const auto = {
    ref: Vue.ref, computed: Vue.computed, watch: () => undefined, onMounted: () => undefined, onBeforeUnmount: () => undefined,
    nextTick: (fn?: () => unknown) => { if (fn) fn() }, useI18n: () => i18nStub(),
    useAuth: () => ({ user: { value: { email: 'a@k.t', role: 'MEMBER' } }, logout: () => undefined }),
    useRoute: () => ({ path, params }), useGlobalPermissions: () => globalPermissionsStub(),
  }
  const mod: { exports: Record<string, unknown> } = { exports: {} }
  new Function('require', 'module', 'exports', '__auto', 'const { ref, computed, watch, onMounted, onBeforeUnmount, nextTick, useI18n, useAuth, useRoute, useGlobalPermissions } = __auto;\n' + js)(
    (id: string) => id === 'lucide-vue-next' ? {} : require(id), mod, mod.exports, auto,
  )
  const component = mod.exports.default as { setup: (props: unknown, ctx: unknown) => Record<string, unknown> }
  const bindings = component.setup({}, { expose: () => undefined, attrs: {}, slots: {}, emit: () => undefined })
  if (projectName) (bindings.onCurrentProjectName as (payload: { slug: string; name: string }) => void)(projectName)
  return (bindings.breadcrumbItems as { value: Crumb[] }).value
}

describe('default layout project breadcrumb leaves', () => {
  test('US-009 AC-9: emitted project name renders as a breadcrumb link', async () => {
    const component = helpers.loadSfc(helpers.webFile('layouts', 'default.vue'), {
      useI18n: () => i18nStub(),
      useAuth: () => ({ user: { value: null }, logout: () => undefined }),
      useRoute: () => ({ path: '/pulse/timeline', params: { project: 'pulse' } }),
      useGlobalPermissions: () => globalPermissionsStub(),
      onMounted: () => undefined,
      onBeforeUnmount: () => undefined,
    })
    const container = dom.window.document.createElement('div')
    dom.window.document.body.appendChild(container)
    const app = Vue.createApp(component)
    app.component('ProjectSwitcher', { emits: ['current-name'], setup(_props: unknown, ctx: { emit: (name: string, payload: unknown) => void }) { Vue.onMounted(() => ctx.emit('current-name', { slug: 'pulse', name: 'Pulse' })); return () => null } })
    app.component('AppBreadcrumb', { props: ['items'], setup(props: { items: Crumb[] }) { return () => Vue.h('nav', { 'data-testid': 'breadcrumb-stub' }, props.items.map(item => Vue.h(item.to ? 'a' : 'span', item.to ? { href: item.to } : {}, item.label))) } })
    app.component('NuxtLink', { props: ['to'], setup(props: { to: string }, ctx: { slots: { default?: () => unknown } }) { return () => Vue.h('a', { href: props.to }, ctx.slots.default?.()) } })
    app.mount(container)
    await Vue.nextTick()
    const pulseLink = [...container.querySelectorAll('[data-testid="breadcrumb-stub"] a')].find(link => link.getAttribute('href') === '/pulse')
    expect(pulseLink?.textContent).toBe('Pulse')
    app.unmount()
    container.remove()
  })

  test('US-009 AC-8: uses the current project name on project breadcrumbs', () => {
    expect(breadcrumbItemsFor('/pulse/timeline', { project: 'pulse' }, { slug: 'pulse', name: 'Pulse' })).toEqual([
      { label: 'Koda', to: '/' }, { label: 'Pulse', to: '/pulse' }, { label: 'nav.timeline' },
    ])
  })

  test('US-009 AC-10: a name for another slug does not replace the route slug', () => {
    expect(breadcrumbItemsFor('/pulse', { project: 'pulse' }, { slug: 'ops', name: 'Ops' })).toEqual([
      { label: 'Koda', to: '/' }, { label: 'pulse' },
    ])
  })

  test('R4-5: the project agents crumb reads the project name and links to the board', () => {
    expect(breadcrumbItemsFor('/pulse/agents', { project: 'pulse' }, { slug: 'pulse', name: 'Pulse' })).toEqual([
      { label: 'Koda', to: '/' }, { label: 'Pulse', to: '/pulse' }, { label: 'nav.agents' },
    ])
  })

  test('US-009 AC-8 (fallback): a project subpage without its own leaf still uses the resolved name', () => {
    expect(breadcrumbItemsFor('/pulse/some-unlisted-page', { project: 'pulse' }, { slug: 'pulse', name: 'Pulse' })).toEqual([
      { label: 'Koda', to: '/' }, { label: 'Pulse' },
    ])
    expect(breadcrumbItemsFor('/pulse/some-unlisted-page', { project: 'pulse' })).toEqual([
      { label: 'Koda', to: '/' }, { label: 'pulse' },
    ])
  })
  test.each([
    ['/web/timeline', 'nav.timeline'], ['/web/memory', 'nav.memory'], ['/web/code-intel', 'nav.codeIntel'],
    ['/web/settings', 'nav.settings'], ['/web/approvals', 'nav.approvals'], ['/web/approval-policies', 'nav.approvalPolicies'],
  ])('adds the correct leaf for %s', (path, leaf) => {
    expect(breadcrumbItemsFor(path, { project: 'web' })).toEqual([
      { label: 'Koda', to: '/' }, { label: 'web', to: '/web' }, { label: leaf },
    ])
  })

  test.each(['toString', '__proto__', 'constructor', 'hasOwnProperty'])('does not treat inherited map keys as page leaves: %s', (page) => {
    expect(breadcrumbItemsFor(`/web/${page}`, { project: 'web' })).toEqual([
      { label: 'Koda', to: '/' }, { label: 'web' },
    ])
  })

  test('repository configuration links back to project repositories', () => {
    expect(breadcrumbItemsFor('/web/fleet/repos/repo-id/config', { project: 'web', id: 'repo-id' }).slice(-2)).toEqual([
      { label: 'nav.repositories', to: '/web/repos' }, { label: 'fleet.config.title' },
    ])
  })

  test('R3-31: a job page crumb names the job, and its logs page adds a Logs leaf under it', () => {
    const jobId = 'abcdef1234567890'
    const jobCrumb = { label: 'fleet.jobs.crumb', to: `/web/fleet/jobs/${jobId}` }
    const base = [{ label: 'Koda', to: '/' }, { label: 'web', to: '/web' }, { label: 'nav.fleetJobs', to: '/web/fleet' }]
    expect(breadcrumbItemsFor(`/web/fleet/jobs/${jobId}`, { project: 'web', id: jobId })).toEqual([...base, { label: 'fleet.jobs.crumb' }])
    expect(breadcrumbItemsFor(`/web/fleet/jobs/${jobId}/logs`, { project: 'web', id: jobId })).toEqual([...base, jobCrumb, { label: 'fleet.logs.title' }])
  })

  test('the mocks list and one mock under it have their own crumbs', () => {
    const base = [{ label: 'Koda', to: '/' }, { label: 'web', to: '/web' }]
    const mocks = { label: 'nav.mocks', to: '/web/mocks' }
    expect(breadcrumbItemsFor('/web/mocks', { project: 'web' })).toEqual([...base, { label: 'nav.mocks' }])
    expect(breadcrumbItemsFor('/web/mocks/m1', { project: 'web', id: 'm1' }))
      .toEqual([...base, mocks, { label: 'fleet.mocks.list.detailTitle' }])

    mockCrumb.value = { id: 'm1', title: 'Inbox row' }
    expect(breadcrumbItemsFor('/web/mocks/m1', { project: 'web', id: 'm1' }))
      .toEqual([...base, mocks, { label: 'Inbox row' }])
    // A title left over from another mock is never shown.
    expect(breadcrumbItemsFor('/web/mocks/m2', { project: 'web', id: 'm2' }))
      .toEqual([...base, mocks, { label: 'fleet.mocks.list.detailTitle' }])
    mockCrumb.value = null
  })

  test('a workspace thread mock reads through the threads section, never a project', () => {
    const base = [
      { label: 'Koda', to: '/' }, { label: 'nav.sectionWorkspace' },
      { label: 'nav.myThreads', to: '/threads' }, { label: 'fleet.threads.detail.title', to: '/threads/th1' },
    ]
    const at = () => breadcrumbItemsFor('/threads/th1/mocks/m1', { id: 'th1', mockId: 'm1' })
    expect(at()).toEqual([...base, { label: 'fleet.mocks.list.detailTitle' }])
    mockCrumb.value = { id: 'm1', title: 'Inbox row' }
    expect(at()).toEqual([...base, { label: 'Inbox row' }])
    // A title left over from another mock is never shown.
    mockCrumb.value = { id: 'm2', title: 'Other' }
    expect(at()).toEqual([...base, { label: 'fleet.mocks.list.detailTitle' }])
    mockCrumb.value = null
  })

  test('preserves flows and project root breadcrumbs', () => {
    expect(breadcrumbItemsFor('/web/flows', { project: 'web' })).toEqual([
      { label: 'Koda', to: '/' }, { label: 'web', to: '/web' }, { label: 'nav.flows' },
    ])
    expect(breadcrumbItemsFor('/web', { project: 'web' })).toEqual([{ label: 'Koda', to: '/' }, { label: 'web' }])
  })

  test.each([
    ['/', 'nav.dashboard', 'nav.sectionWorkspace'], ['/agents', 'nav.agents', 'nav.sectionWorkspace'],
    ['/projects', 'nav.projects', 'nav.sectionWorkspace'], ['/approvals', 'nav.approvals', 'nav.sectionWorkspace'],
    ['/threads', 'nav.myThreads', 'nav.sectionWorkspace'], ['/settings/account', 'nav.account', 'nav.sectionWorkspace'],
    ['/admin/users', 'nav.users', 'nav.sectionAdmin'], ['/admin/security', 'nav.security', 'nav.sectionAdmin'],
    ['/admin/audit', 'nav.audit', 'nav.sectionAdmin'], ['/admin/fleet', 'nav.fleetOverview', 'nav.sectionAdmin'],
    ['/admin/operator', 'nav.operator', 'nav.sectionAdmin'],
    ['/admin/fleet/analytics', 'nav.fleetAnalytics', 'nav.sectionAdmin'], ['/admin/fleet/model-access', 'nav.fleetModelAccess', 'nav.sectionAdmin'],
  ])('R3-12: %s shows a section crumb instead of no breadcrumb bar', (path, leaf, section) => {
    expect(breadcrumbItemsFor(path, {})).toEqual([{ label: 'Koda', to: '/' }, { label: section }, { label: leaf }])
  })

  test('US-015 AC-8: /admin/security reads Admin then Security', () => {
    expect(breadcrumbItemsFor('/admin/security', {})).toEqual([{ label: 'Koda', to: '/' }, { label: 'nav.sectionAdmin' }, { label: 'nav.security' }])
  })

  test('R3-12: a workspace thread page names the thread leaf under Workspace', () => {
    expect(breadcrumbItemsFor('/threads/th1', { id: 'th1' })).toEqual([{ label: 'Koda', to: '/' }, { label: 'nav.sectionWorkspace' }, { label: 'fleet.threads.detail.title' }])
  })

  test('R3-12: unknown non-project paths keep no breadcrumb bar', () => {
    expect(breadcrumbItemsFor('/no-such-page', {})).toEqual([])
    expect(breadcrumbItemsFor('/admin/no-such-page', {})).toEqual([])
  })
})
