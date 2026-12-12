import { afterAll, describe, expect, test } from '@jest/globals'
import { readFileSync } from 'fs'
import * as Vue from 'vue'
import * as ts from 'typescript'
import { compileScript, parse } from 'vue/compiler-sfc'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n } from '../helpers/fleet-harness'
import { globalPermissionsStub } from '../helpers/permission-nav'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ref, computed, watch, nextTick } from 'vue'
import * as apiModule from '../../composables/useApi'

const layoutPath = webFile('layouts', 'default.vue')
const layoutSource = readFileSync(layoutPath, 'utf-8')
const template = layoutSource.match(/<template>([\s\S]*)<\/template>/)?.[1] ?? ''
function layoutBindings(keys: string[], path = '/admin/fleet/model-access') {
  const script = compileScript(parse(layoutSource, { filename: layoutPath }).descriptor, { id: 'model-access-nav' }).content
  const js = ts.transpileModule(script.replace(/\bimport\.meta\.server\b/g, 'false').replace(/\bimport\.meta\.client\b/g, 'true'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
  const auto = { ref: Vue.ref, computed: Vue.computed, watch: () => undefined, onMounted: () => undefined, onBeforeUnmount: () => undefined, nextTick: (fn?: () => unknown) => { if (fn) fn() }, useI18n: () => ({ t: (key: string) => key }), useAuth: () => ({ user: { value: { email: 'a@b.c', role: 'MEMBER' } }, logout: () => undefined }), useRoute: () => ({ path, params: {} }), useGlobalPermissions: () => ({ permissions: Vue.computed(() => globalPermissionsStub(keys).permissions.value), pending: Vue.ref(false), error: Vue.ref(null), refresh: async () => undefined }) }
  const mod: { exports: Record<string, unknown> } = { exports: {} }
  new Function('require', 'module', 'exports', '__auto', 'const { ref, computed, watch, onMounted, onBeforeUnmount, nextTick, useI18n, useAuth, useRoute, useGlobalPermissions } = __auto;\n' + js)((id: string) => id === 'lucide-vue-next' ? {} : require(id), mod, mod.exports, auto)
  const Component = mod.exports.default as { setup: (p: unknown, c: unknown) => Record<string, unknown> }
  return Component.setup.call(null, {}, { expose: () => undefined, attrs: {}, slots: {}, emit: () => undefined })
}
// Render the real template and setup as SSR, mirroring default-permission-nav's harness.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const VueFull = require('vue/dist/vue.cjs.js')
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { renderToString } = require('vue/server-renderer')
const stub = (name: string) => ({ render(this: { $slots: { default?: () => unknown } }) { return VueFull.h('div', { 'data-stub': name }, this.$slots.default?.()) } })
function renderLayout(keys: string[], path?: string): Promise<string> {
  const app = VueFull.createSSRApp({ template, setup: () => ({ ...layoutBindings(keys, path) }), components: { NuxtLink: { props: { to: [String, Object] }, render(this: { $props: { to: string }; $slots: { default?: () => unknown } }) { return VueFull.h('a', { href: String(this.$props.to) }, this.$slots.default?.()) } }, Button: stub('Button'), BackButton: stub('BackButton'), AppBreadcrumb: stub('AppBreadcrumb'), LanguageSwitcher: stub('LanguageSwitcher'), ThemeSwitcher: stub('ThemeSwitcher'), NotificationBell: stub('NotificationBell'), FleetApprovalBadge: stub('FleetApprovalBadge'), CommandPalette: stub('CommandPalette'), ...Object.fromEntries([...layoutSource.matchAll(/import\s*\{([^}]*)\}\s*from\s*'lucide-vue-next'/g)].flatMap(m => (m[1] ?? '').split(',').map(s => s.trim()).filter(Boolean).map(n => [n, stub(n)]))) } })
  return renderToString(app)
}

const scratch = mkdtempSync(join(tmpdir(), 'model-access-palette-'))
const paletteCopy = join(scratch, 'CommandPalette.vue')
writeFileSync(paletteCopy, readFileSync(webFile('components', 'CommandPalette.vue'), 'utf-8').replace('v-model="query"', ':value="query"'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

function mountPalette() {
  const destinations: string[] = []
  const app = mountSfc(paletteCopy, { props: { open: true }, globals: { ref, computed, watch, nextTick, useI18n: () => enI18n(), useApi: () => ({ $api: { get: async () => [] } }), useColorMode: () => ({ value: 'light', preference: 'light' }), navigateTo: (to: string) => { destinations.push(to) }, useAuth: () => ({ user: ref({ email: 'a@b.c', role: 'ADMIN' }) }), useGlobalPermissions: () => globalPermissionsStub(['fleet.credential.read']) }, alias: { '~/composables/useApi': apiModule }, components: { Dialog: { props: ['open'], setup(p: { open: boolean }, c: { slots: { default?: () => unknown } }) { return () => p.open ? Vue.h('div', c.slots.default?.() as never) : null } }, DialogContent: { setup: (_: unknown, c: { slots: { default?: () => unknown } }) => () => Vue.h('div', c.slots.default?.() as never) } } })
  const ids = () => app.find('[role="option"]').map(n => String(n.props.id).replace(/^palette-/, ''))
  const activate = (id: string) => app.find('[role="option"]').find(n => n.props.id === `palette-${id}`)?.props.onClick?.()
  return { app, ids, destinations, activate }
}

describe('US-006 model access navigation', () => {
  test('AC-3: permitted admin group renders one Model access link', async () => {
    const html = await renderLayout(['fleet.credential.read'])
    expect(html).toContain('href="/admin/fleet/model-access"')
    expect(html).toContain('nav.fleetModelAccess')
  })
  test('AC-4: layout has no legacy credentials link', async () => expect(await renderLayout(['fleet.credential.read'])).not.toContain('href="/admin/fleet/credentials"'))
  test('AC-5: layout has no legacy provider keys link', async () => expect(await renderLayout(['fleet.credential.read'])).not.toContain('href="/admin/fleet/provider-keys"'))
  test('AC-6: credential permission gates the unified link', async () => expect(await renderLayout([])).not.toContain('href="/admin/fleet/model-access"'))
  test('AC-7: breadcrumb leaf resolves to Model access translation key', () => {
    const bindings = layoutBindings([], '/admin/fleet/model-access') as { breadcrumbItems: { value: Array<{ label: string }> } }
    expect(bindings.breadcrumbItems.value.at(-1)?.label).toBe('nav.fleetModelAccess')
  })
  test('AC-8: palette entry navigates to the unified destination', () => {
    const p = mountPalette()
    expect(p.ids()).toContain('fleet-model-access')
    p.activate('fleet-model-access')
    expect(p.destinations).toEqual(['/admin/fleet/model-access'])
    p.app.unmount()
  })
  test('AC-9: palette has no old credentials command', () => {
    const p = mountPalette()
    expect(p.ids()).not.toContain('fleet-credentials')
    p.app.unmount()
  })
  test('AC-12: English model access label', () => {
    const locale = JSON.parse(readFileSync(webFile('i18n', 'locales', 'en.json'), 'utf8')) as { nav: { fleetModelAccess: string } }
    expect(locale.nav.fleetModelAccess).toBe('Model access')
  })
  test('AC-13: Chinese model access label', () => {
    const locale = JSON.parse(readFileSync(webFile('i18n', 'locales', 'zh.json'), 'utf8')) as { nav: { fleetModelAccess: string } }
    expect(locale.nav.fleetModelAccess).toBe('模型访问')
  })
})
