import { afterAll, describe, expect, test, jest } from '@jest/globals'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import * as ts from 'typescript'
import * as Vue from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode } from '../helpers/mount-sfc'
import { enI18n, i18nStub, uiStubs } from '../helpers/fleet-harness'
import { adminNavFlags, globalPermissionsStub } from '../helpers/permission-nav'
import { projectNavGroup, projectNavParent } from '~/lib/nav-groups'
import * as apiModule from '../../composables/useApi'

const layoutPath = webFile('layouts', 'default.vue')
const layoutSource = readFileSync(layoutPath, 'utf-8')
const layoutTemplate = layoutSource.match(/<template>([\s\S]*)<\/template>/)?.[1] ?? ''
const en = require('../../i18n/locales/en.json') as Record<string, unknown>
function at(path: string): unknown {
  return path.split('.').reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], en)
}

// ─────────────────────────────────────────────────────────────────────────────
// AC-13 — breadcrumbItems resolves the mission paths. The computed lives in the layout's
// <script setup>, so the real SFC script is compiled and its setup run with stubbed Nuxt globals
// (same approach as tests/layouts/flows-nav.spec.ts).
// ─────────────────────────────────────────────────────────────────────────────

interface Crumb { label: string; to?: string }

function breadcrumbItemsFor(path: string, params: Record<string, string>): Crumb[] {
  const script = compileScript(parse(layoutSource, { filename: layoutPath }).descriptor, { id: 'missions-test' }).content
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
    (id: string) => (id === 'lucide-vue-next' ? {} : require(id)), mod, mod.exports, auto,
  )
  const component = mod.exports.default as { setup: (props: unknown, ctx: unknown) => Record<string, unknown> }
  const bindings = component.setup({}, { expose: () => undefined, attrs: {}, slots: {}, emit: () => undefined })
  return (bindings.breadcrumbItems as { value: Crumb[] }).value
}

// ─────────────────────────────────────────────────────────────────────────────
// AC-12 — the project sidebar link. Behavioural SSR of the real layout template.
// ─────────────────────────────────────────────────────────────────────────────

const VueFull = require('vue/dist/vue.cjs.js')
const { renderToString } = require('vue/server-renderer')
const icon = { render() { return VueFull.h('span', { class: 'icon' }) } }
const stub = (tag: string) => ({ name: `Stub${tag}`, render() { return VueFull.h('div', {}, this.$slots.default?.()) } })
function iconNames(): string[] {
  const match = layoutSource.match(/import\s*\{([^}]*)\}\s*from\s*'lucide-vue-next'/)
  if (!match) throw new Error('no lucide-vue-next import in the layout')
  return (match[1] ?? '').split(',').map((name) => name.trim()).filter(Boolean)
}
function renderProjectLayout(projectSlug: string | undefined): Promise<string> {
  const app = VueFull.createSSRApp({
    template: layoutTemplate,
    setup: () => ({
      t: (key: string) => key,
      auth: { user: { value: { email: 'a@k.t' } }, logout: () => undefined, token: { value: 't' } },
      route: { path: projectSlug ? `/${projectSlug}/missions` : '/', params: projectSlug ? { project: projectSlug } : {} },
      sidebarOpen: { value: true },
      projectSlug,
      breadcrumbItems: [],
      backTo: projectSlug ? `/${projectSlug}` : '/',
      navLinkClass: 'nav-link',
      activeClass: 'active',
      ...adminNavFlags([]),
      activeParent: undefined, navGroupOpen: { workspace: true, admin: true },
      onNavGroupToggle: () => undefined, groupSummaryClass: '',
    }),
    components: {
      NuxtLink: {
        name: 'NuxtLink',
        props: { to: [String, Object] },
        render(this: { $props: { to: string }; $slots: { default?: () => unknown } }) {
          return VueFull.h('a', { href: String(this.$props.to) }, this.$slots.default?.())
        },
      },
      Button: stub('Button'), BackButton: stub('BackButton'), AppBreadcrumb: stub('AppBreadcrumb'),
      LanguageSwitcher: stub('LanguageSwitcher'), ThemeSwitcher: stub('ThemeSwitcher'),
      NotificationBell: stub('NotificationBell'), FleetApprovalBadge: stub('FleetApprovalBadge'),
      CommandPalette: stub('CommandPalette'),
      ...Object.fromEntries(iconNames().map((name) => [name, icon])),
    },
    directives: { show: {} },
  })
  return renderToString(app)
}

// ─────────────────────────────────────────────────────────────────────────────
// AC-15 — the command palette destination. The palette's search box uses `v-model`, which the fake
// renderer cannot host, so this spec mounts a copy whose only change is `v-model="query"` becoming
// `:value="query"` (same harness as tests/components/command-palette-my-threads.spec.ts).
// ─────────────────────────────────────────────────────────────────────────────

const realPalette = webFile('components', 'CommandPalette.vue')
const scratch = mkdtempSync(join(tmpdir(), 'palette-missions-'))
const paletteCopy = join(scratch, 'CommandPalette.vue')
writeFileSync(paletteCopy, readFileSync(realPalette, 'utf-8').replace('v-model="query"', ':value="query"'))

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true })
})

/** A Dialog that renders its slot only while open, as the real one does. */
const dialogStub = {
  name: 'StubDialog',
  props: ['open'],
  setup(props: { open?: boolean }, { slots }: { slots: Record<string, (() => unknown) | undefined> }) {
    return () => (props.open ? Vue.h('x-stub-stub', { 'data-stub': 'dialog' }, slots.default?.() as never) : Vue.h('x-stub-stub', {}))
  },
}
const slotStub = (tag: string) => ({
  name: `Slot${tag}`,
  setup(_props: unknown, { slots, attrs }: { slots: Record<string, (() => unknown) | undefined>; attrs: Record<string, unknown> }) {
    return () => Vue.h('x-stub-stub', { ...attrs, 'data-stub': tag }, slots.default?.() as never)
  },
})
const hiddenStub = (tag: string) => ({
  name: `Hidden${tag}`,
  setup: () => () => Vue.h('x-stub-stub', { 'data-stub': tag }),
})

function mountPalette(projectSlug: string | undefined) {
  const navigated: string[] = []
  const app = mountSfc(paletteCopy, {
    props: { open: true, projectSlug },
    components: {
      ...uiStubs,
      Dialog: dialogStub,
      DialogContent: slotStub('dialog-content'),
      DialogTitle: hiddenStub('dialog-title'),
      DialogDescription: hiddenStub('dialog-description'),
    },
    alias: { '~/composables/useApi': apiModule },
    globals: {
      ref: Vue.ref, computed: Vue.computed, watch: Vue.watch, nextTick: Vue.nextTick,
      useI18n: () => enI18n(),
      useApi: () => ({ $api: { get: jest.fn(async () => []) } }),
      useColorMode: () => ({ value: 'light', preference: 'light' }),
      navigateTo: (to: string) => { navigated.push(to) },
      useAuth: () => ({ user: Vue.ref({ email: 'a@k.t', role: 'MEMBER' }) }),
      useGlobalPermissions: () => globalPermissionsStub(),
    },
  })
  const options = (): FakeNode[] => app.find('[role="option"]')
  const option = (id: string): FakeNode | undefined => options().find((li) => li.props.id === `palette-${id}`)
  const activate = (id: string): void => {
    const node = option(id)
    if (!node) throw new Error(`no palette entry ${id} in: ${app.text()}`)
    ;(node.props.onClick as () => void)()
  }
  return { app, option, activate, navigated, unmount: () => app.unmount() }
}

describe('US-005 missions navigation', () => {
  test('AC-12: the project sidebar links /web/missions with the nav.missions label, after the flows link', async () => {
    const html = await renderProjectLayout('web')
    const link = html.match(/<a href="\/web\/missions"[^>]*>[\s\S]*?<\/a>/)?.[0]
    expect(link).toBeDefined()
    expect(link).toContain('nav.missions')
    expect(html.indexOf('href="/web/flows"')).toBeGreaterThan(-1)
    expect(html.indexOf('href="/web/missions"')).toBeGreaterThan(html.indexOf('href="/web/flows"'))
  })

  test('AC-12 (control): without project context no project missions link renders', async () => {
    expect(await renderProjectLayout(undefined)).not.toContain('href="/web/missions"')
  })

  test('nav.missions is translated in both locales', () => {
    expect(typeof at('nav.missions')).toBe('string')
    expect(String(at('nav.missions')).trim()).not.toBe('')
    const zh = require('../../i18n/locales/zh.json') as Record<string, unknown>
    const zhNav = (zh.nav ?? {}) as Record<string, unknown>
    expect(typeof zhNav.missions).toBe('string')
    expect(String(zhNav.missions).trim()).not.toBe('')
  })

  test('AC-13: the breadcrumbs of /web/missions/m1 are Koda, web, nav.missions and the mission title', () => {
    expect(breadcrumbItemsFor('/web/missions/m1', { project: 'web', id: 'm1' })).toEqual([
      { label: 'Koda', to: '/' },
      { label: 'web', to: '/web' },
      { label: 'nav.missions', to: '/web/missions' },
      { label: 'fleet.missions.detail.title' },
    ])
  })

  test('AC-13: the missions list breadcrumbs are Koda, web and nav.missions', () => {
    expect(breadcrumbItemsFor('/web/missions', { project: 'web' })).toEqual([
      { label: 'Koda', to: '/' }, { label: 'web', to: '/web' }, { label: 'nav.missions' },
    ])
  })

  test('AC-13 (control): the flows breadcrumbs are unchanged', () => {
    expect(breadcrumbItemsFor('/web/flows', { project: 'web' })).toEqual([
      { label: 'Koda', to: '/' }, { label: 'web', to: '/web' }, { label: 'nav.flows' },
    ])
  })

  test('missions-web US-005 AC-15: the new-mission breadcrumbs end with the start title, the mission page ones still with the detail title', () => {
    const start = breadcrumbItemsFor('/web/missions/new', { project: 'web' })
    expect(start).toEqual([
      { label: 'Koda', to: '/' },
      { label: 'web', to: '/web' },
      { label: 'nav.missions', to: '/web/missions' },
      { label: 'fleet.missions.start.title' },
    ])
    expect(breadcrumbItemsFor('/web/missions/m1', { project: 'web', id: 'm1' }).at(-1)).toEqual({ label: 'fleet.missions.detail.title' })
  })

  test('AC-14: missions belong to the fleet nav group and the missions parent link', () => {
    expect(projectNavGroup('/web/missions/m1')).toBe('fleet')
    expect(projectNavParent('/web/missions/m1')).toBe('missions')
    expect(projectNavGroup('/web/missions')).toBe('fleet')
    expect(projectNavParent('/web/missions')).toBe('missions')
  })

  test('AC-14 (control): the flows answers are unchanged', () => {
    expect(projectNavGroup('/web/flows')).toBe('fleet')
    expect(projectNavParent('/web/flows')).toBe('flows')
  })

  test('AC-15: the command palette of a project offers nav.missions and opens /web/missions', () => {
    const palette = mountPalette('web')
    const node = palette.option('missions')
    if (!node) throw new Error('the palette has no missions destination')
    expect(palette.app.textOf(node)).toContain(String(at('nav.missions')))
    palette.activate('missions')
    expect(palette.navigated).toEqual(['/web/missions'])
    palette.unmount()
  })

  test('AC-15 (control): without a project the palette offers no missions destination', () => {
    const palette = mountPalette(undefined)
    expect(palette.option('missions')).toBeUndefined()
    palette.unmount()
  })
})
