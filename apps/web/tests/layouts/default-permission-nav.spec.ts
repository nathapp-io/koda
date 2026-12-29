import { describe, expect, test } from '@jest/globals'
import { readFileSync } from 'fs'
import * as Vue from 'vue'
import * as ts from 'typescript'
import { compileScript, parse } from 'vue/compiler-sfc'
import { webFile } from '../helpers/mount-sfc'
import { i18nStub } from '../helpers/fleet-harness'
import { permissionSet } from '~/lib/permissions'

/**
 * US-006 AC-7/AC-8/AC-9/AC-12: the admin navigation is gated on permission keys, not on the role
 * name.
 *
 * The layout is rendered for real: its own `<script setup>` is compiled and executed (with the Nuxt
 * globals stubbed, including `useGlobalPermissions`), and the real template is server-rendered with
 * those bindings. So these assertions are on the markup the layout produces for a given global
 * permission set — a layout that still read `auth.user.role` would fail them.
 */
const layoutPath = webFile('layouts', 'default.vue')
const layoutSource = readFileSync(layoutPath, 'utf-8')
const layoutTemplate = layoutSource.match(/<template>([\s\S]*)<\/template>/)?.[1] ?? ''

/** Every admin link the gate table lists, with the global key it needs. */
const ADMIN_LINKS: ReadonlyArray<readonly [href: string, key: string]> = [
  ['/admin/users', 'user.read'],
  // account-2fa US-015: the instance security page follows the key `GET /admin/security` needs.
  ['/admin/security', 'instance.security.read'],
  ['/admin/roles', 'role.read'],
  // P3b US-006: the approval engine's global policy page.
  ['/admin/approval-policies', 'approval.policy.manage'],
  ['/admin/audit', 'audit.read'],
  ['/admin/outbox', 'outbox.read'],
  ['/admin/fleet', 'fleet.dashboard.read'],
  // US-006: the Operator page, a global-admin destination after the fleet overview.
  ['/admin/operator', 'fleet.operator.read'],
  ['/admin/fleet/runners', 'fleet.runner.read'],
  ['/admin/fleet/repos', 'fleet.repo.read'],
  ['/admin/fleet/budgets', 'fleet.budget.read'],
  ['/admin/fleet/analytics', 'fleet.analytics.read'],
  ['/admin/fleet/secrets', 'fleet.secret.read'],
  ['/admin/skills', 'skill.source.read'],
]

const ALL_ADMIN_KEYS = ADMIN_LINKS.map(([, key]) => key)

interface SetupOptions {
  keys?: readonly string[]
  locale?: 'en' | 'zh'
  role?: string
  /** True while the /me/permissions fetch is outstanding (the set is then the empty one). */
  pending?: boolean
}

/** Runs layouts/default.vue's real setup for one route and returns its template bindings. */
function layoutBindings(options: SetupOptions = {}): Record<string, unknown> {
  const descriptor = parse(layoutSource, { filename: layoutPath }).descriptor
  const script = compileScript(descriptor, { id: 'test' }).content
  const js = ts.transpileModule(
    script.replace(/\bimport\.meta\.server\b/g, 'false').replace(/\bimport\.meta\.client\b/g, 'true'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } },
  ).outputText

  const held = permissionSet(options.keys ?? [])
  const auto = {
    ref: Vue.ref,
    computed: Vue.computed,
    watch: (): undefined => undefined,
    onMounted: (): undefined => undefined,
    onBeforeUnmount: (): undefined => undefined,
    nextTick: (fn?: () => unknown): void => { if (fn) fn() },
    useI18n: () => ({ t: (key: string) => options.locale === 'zh' && key === 'nav.allAgents' ? '所有代理账号' : i18nStub().t(key) }),
    useAuth: () => ({
      user: { value: { email: 'a@k.t', role: options.role ?? 'MEMBER' } },
      logout: (): undefined => undefined,
    }),
    useRoute: () => ({ path: '/', params: {} }),
    // The real composable reads /me/permissions through useAsyncData; the layout only consumes its
    // `permissions` ref, so a stub whose set is fixed at mount is the honest double here.
    useGlobalPermissions: () => ({
      permissions: Vue.computed(() => (options.pending === true ? permissionSet([]) : held)),
      pending: Vue.ref(options.pending === true),
      error: Vue.ref(null),
      refresh: async (): Promise<void> => undefined,
    }),
  }
  const mod: { exports: Record<string, unknown> } = { exports: {} }
  new Function(
    'require', 'module', 'exports', '__auto',
    'const { ref, computed, watch, onMounted, onBeforeUnmount, nextTick, useI18n, useAuth, useRoute, useGlobalPermissions } = __auto;\n' + js,
  )(
    (id: string) => (id === 'lucide-vue-next' ? {} : require(id)),
    mod,
    mod.exports,
    auto,
  ) as unknown
  const Component = mod.exports.default as { setup: (props: unknown, ctx: unknown) => Record<string, unknown> }
  return Component.setup.call(null, {}, { expose: () => undefined, attrs: {}, slots: {}, emit: () => undefined })
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const VueFull = require('vue/dist/vue.cjs.js')
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { renderToString } = require('vue/server-renderer')

const icon = { render() { return VueFull.h('span', { class: 'icon' }) } }
const stub = (tag: string) => ({ name: `Stub${tag}`, render(this: { $slots: { default?: () => unknown } }) { return VueFull.h('div', { 'data-stub': tag }, this.$slots.default?.()) } })

/** Every icon the layout imports from lucide-vue-next, taken from the layout source itself. */
function layoutIconNames(source: string): string[] {
  const m = source.match(/import\s*\{([^}]*)\}\s*from\s*'lucide-vue-next'/)
  if (!m) throw new Error('no lucide-vue-next import in the layout')
  return (m[1] ?? '').split(',').map((name) => name.trim()).filter((name) => name !== '')
}

/** SSR-renders the real layout template with the real script bindings for one global key set. */
export function renderLayout(options: SetupOptions = {}): Promise<string> {
  const app = VueFull.createSSRApp({
    template: layoutTemplate,
    // Spread into a fresh object: `<script setup>`'s return value is marked `__isScriptSetup`, which
    // tells the render proxy to skip setup lookups, and a runtime-compiled template needs them.
    setup: () => ({ ...layoutBindings(options) }),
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
      ...Object.fromEntries(layoutIconNames(layoutSource).map((name) => [name, icon])),
    },
  })
  return renderToString(app)
}

/** The primary nav markup (the sidebar's own `<nav>`), where every link must live. */
export function primaryNav(html: string): string {
  const nav = /<nav[^>]*id="primary-nav"[^>]*>([\s\S]*?)<\/nav>/.exec(html)
  if (!nav) throw new Error(`no primary nav in the rendered layout: ${html.slice(0, 400)}`)
  return nav[0]
}

const hasLink = (html: string, href: string): boolean => html.includes(`href="${href}"`)

// ─────────────────────────────────────────────────────────────────────────────
// US-006 AC-7 — one key shows one link
// ─────────────────────────────────────────────────────────────────────────────

describe('US-006 AC-7: only the link whose key is held renders', () => {
  test('AC-7: user.read renders /admin/users and no fleet or skills link', async () => {
    const nav = primaryNav(await renderLayout({ keys: ['user.read'] }))

    expect(hasLink(nav, '/admin/users')).toBe(true)
    expect(hasLink(nav, '/admin/fleet')).toBe(false)
    expect(hasLink(nav, '/admin/fleet/runners')).toBe(false)
    expect(hasLink(nav, '/admin/fleet/repos')).toBe(false)
    expect(hasLink(nav, '/admin/fleet/budgets')).toBe(false)
    expect(hasLink(nav, '/admin/fleet/approvals')).toBe(false)
    expect(hasLink(nav, '/admin/fleet/analytics')).toBe(false)
    expect(hasLink(nav, '/admin/skills')).toBe(false)
  })

  test('AC-7 (control): the Admin section label still renders for that one link', async () => {
    const nav = primaryNav(await renderLayout({ keys: ['user.read'] }))

    expect(nav).toContain('nav.sectionAdmin')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// US-006 AC-8 — the role name no longer gates anything
// ─────────────────────────────────────────────────────────────────────────────

describe('US-006 AC-8: an ADMIN role with no keys renders no admin navigation', () => {
  test('AC-8: none of the gate table links render', async () => {
    const nav = primaryNav(await renderLayout({ role: 'ADMIN', keys: [] }))

    for (const [href] of ADMIN_LINKS) expect(hasLink(nav, href)).toBe(false)
  })

  test('AC-8: the Admin section label does not render either', async () => {
    const nav = primaryNav(await renderLayout({ role: 'ADMIN', keys: [] }))

    expect(nav).not.toContain('nav.sectionAdmin')
  })

  test('R5: admin.slo.read alone exposes the SLO dashboard under Admin', async () => {
    const nav = primaryNav(await renderLayout({ role: 'USER', keys: ['admin.slo.read'] }))
    expect(nav).toContain('nav.sectionAdmin')
    expect(hasLink(nav, '/admin/slos')).toBe(true)
  })

  test('AC-8 (control): the rest of the sidebar still renders for that user', async () => {
    const nav = primaryNav(await renderLayout({ role: 'ADMIN', keys: [] }))

    expect(hasLink(nav, '/admin/slos')).toBe(false)
    for (const href of ['/', '/agents', '/threads']) expect(hasLink(nav, href)).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// US-006 AC-9 — every fleet key brings back its own link
// ─────────────────────────────────────────────────────────────────────────────

describe('US-006 AC-9: the fleet and skills keys each render their link', () => {
  const fleetKeys = ALL_ADMIN_KEYS.filter((key) => key !== 'user.read' && key !== 'role.read')

  test('AC-9: all six fleet/skills links render without user.read', async () => {
    const nav = primaryNav(await renderLayout({ keys: fleetKeys }))

    expect(hasLink(nav, '/admin/fleet')).toBe(true)
    expect(hasLink(nav, '/admin/fleet/runners')).toBe(true)
    expect(hasLink(nav, '/admin/fleet/repos')).toBe(true)
    expect(hasLink(nav, '/admin/fleet/budgets')).toBe(true)
    expect(hasLink(nav, '/admin/fleet/analytics')).toBe(true)
    expect(hasLink(nav, '/admin/skills')).toBe(true)
    expect(hasLink(nav, '/admin/users')).toBe(false)
    expect(hasLink(nav, '/admin/roles')).toBe(false)
  })

  test('AC-9 (edge): a single fleet key renders only its own link', async () => {
    const nav = primaryNav(await renderLayout({ keys: ['fleet.repo.read'] }))

    expect(hasLink(nav, '/admin/fleet/repos')).toBe(true)
    expect(hasLink(nav, '/admin/fleet')).toBe(false)
    expect(hasLink(nav, '/admin/fleet/runners')).toBe(false)
    expect(hasLink(nav, '/admin/skills')).toBe(false)
  })

  test('AC-9: the redesign source order survives — overview before runners, skills last', async () => {
    const nav = primaryNav(await renderLayout({ keys: ALL_ADMIN_KEYS }))

    expect(nav.indexOf('href="/admin/users"')).toBeLessThan(nav.indexOf('href="/admin/fleet"'))
    expect(nav.indexOf('href="/admin/fleet"')).toBeLessThan(nav.indexOf('href="/admin/fleet/runners"'))
    expect(nav.indexOf('href="/admin/fleet/analytics"')).toBeLessThan(nav.indexOf('href="/admin/skills"'))
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// US-006 AC-12 — a pending fetch leaves every control hidden
// ─────────────────────────────────────────────────────────────────────────────

describe('US-006 AC-12: a pending global fetch renders no admin navigation', () => {
  test('AC-12: while the fetch is outstanding the links and the label stay hidden', async () => {
    const nav = primaryNav(await renderLayout({ keys: ALL_ADMIN_KEYS, pending: true }))

    for (const [href] of ADMIN_LINKS) expect(hasLink(nav, href)).toBe(false)
    expect(nav).not.toContain('nav.sectionAdmin')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// US-010 AC-12 — role.read alone shows the Roles link
// ─────────────────────────────────────────────────────────────────────────────

describe('US-010 AC-12: /admin/roles follows the global role.read key', () => {
  test('AC-12: role.read alone renders /admin/roles and the Admin section label, and no other admin link', async () => {
    const nav = primaryNav(await renderLayout({ keys: ['role.read'] }))

    expect(hasLink(nav, '/admin/roles')).toBe(true)
    expect(nav).toContain('nav.sectionAdmin')
    for (const [href] of ADMIN_LINKS) if (href !== '/admin/roles') expect(hasLink(nav, href)).toBe(false)
  })

  test('AC-12: without role.read there is no /admin/roles link, whatever else is held', async () => {
    const nav = primaryNav(await renderLayout({ keys: ALL_ADMIN_KEYS.filter((key) => key !== 'role.read') }))

    expect(hasLink(nav, '/admin/roles')).toBe(false)
    expect(hasLink(nav, '/admin/users')).toBe(true)
  })

  test('AC-12: the Roles link sits after Users and before the fleet links', async () => {
    const nav = primaryNav(await renderLayout({ keys: ALL_ADMIN_KEYS }))

    expect(nav.indexOf('href="/admin/users"')).toBeLessThan(nav.indexOf('href="/admin/roles"'))
    expect(nav.indexOf('href="/admin/roles"')).toBeLessThan(nav.indexOf('href="/admin/fleet"'))
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// US-007 AC-8/AC-9 — the audit log link follows the global audit.read key
// ─────────────────────────────────────────────────────────────────────────────

describe('US-007 AC-8/AC-9: /admin/audit follows the global audit.read key', () => {
  test('AC-8: audit.read alone renders /admin/audit and the Admin section label', async () => {
    const nav = primaryNav(await renderLayout({ keys: ['audit.read'] }))

    expect(hasLink(nav, '/admin/audit')).toBe(true)
    expect(nav).toContain('nav.sectionAdmin')
    for (const [href] of ADMIN_LINKS) if (href !== '/admin/audit') expect(hasLink(nav, href)).toBe(false)
  })

  test('AC-8: the link is labelled with the nav.audit key', async () => {
    const nav = primaryNav(await renderLayout({ keys: ['audit.read'] }))

    const link = /<a href="\/admin\/audit"[^>]*>([\s\S]*?)<\/a>/.exec(nav)?.[0]
    expect(link).toBeDefined()
    expect(link).toContain('nav.audit')
  })

  test('AC-9: role.read without audit.read renders no /admin/audit link', async () => {
    const nav = primaryNav(await renderLayout({ keys: ['role.read'] }))

    expect(hasLink(nav, '/admin/roles')).toBe(true)
    expect(hasLink(nav, '/admin/audit')).toBe(false)
  })

  test('a pending permission fetch hides the link like every other admin link', async () => {
    const nav = primaryNav(await renderLayout({ keys: ['audit.read'], pending: true }))

    expect(hasLink(nav, '/admin/audit')).toBe(false)
  })

  test('the Audit link stays inline in the Admin block, after Roles and before the fleet links', async () => {
    const nav = primaryNav(await renderLayout({ keys: ALL_ADMIN_KEYS }))

    expect(nav.indexOf('href="/admin/roles"')).toBeLessThan(nav.indexOf('href="/admin/audit"'))
    expect(nav.indexOf('href="/admin/audit"')).toBeLessThan(nav.indexOf('href="/admin/fleet"'))
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// US-006 (P3b) — the approval engine's two global destinations
// ─────────────────────────────────────────────────────────────────────────────

describe('P3b US-006: /admin/approval-policies follows the global approval.policy.manage', () => {
  test('that key alone renders the link and no other admin link', async () => {
    const nav = primaryNav(await renderLayout({ keys: ['approval.policy.manage'] }))

    expect(hasLink(nav, '/admin/approval-policies')).toBe(true)
    expect(nav).toContain('nav.sectionAdmin')
    for (const [href] of ADMIN_LINKS) if (href !== '/admin/approval-policies') expect(hasLink(nav, href)).toBe(false)
  })

  test('the link is labelled with the nav.globalApprovalPolicies key', async () => {
    const nav = primaryNav(await renderLayout({ keys: ['approval.policy.manage'] }))

    const link = /<a href="\/admin\/approval-policies"[^>]*>([\s\S]*?)<\/a>/.exec(nav)?.[0]
    expect(link).toBeDefined()
    expect(link).toContain('nav.globalApprovalPolicies')
  })

  test('the source order survives: Roles, then the policy page, then Audit and the fleet links', async () => {
    const nav = primaryNav(await renderLayout({ keys: ALL_ADMIN_KEYS }))

    expect(nav.indexOf('href="/admin/roles"')).toBeLessThan(nav.indexOf('href="/admin/approval-policies"'))
    expect(nav.indexOf('href="/admin/approval-policies"')).toBeLessThan(nav.indexOf('href="/admin/audit"'))
    expect(nav.indexOf('href="/admin/approval-policies"')).toBeLessThan(nav.indexOf('href="/admin/fleet"'))
  })

  test('without the key the link is absent however many other keys are held', async () => {
    const nav = primaryNav(await renderLayout({ keys: ALL_ADMIN_KEYS.filter((key) => key !== 'approval.policy.manage') }))

    expect(hasLink(nav, '/admin/approval-policies')).toBe(false)
    expect(hasLink(nav, '/admin/roles')).toBe(true)
  })

  test('the inline /approvals link stays in the workspace block, after My threads', async () => {
    const nav = primaryNav(await renderLayout({ keys: [...ALL_ADMIN_KEYS, 'approval.decide'] }))

    expect(nav.indexOf('href="/threads"')).toBeLessThan(nav.indexOf('href="/approvals"'))
    expect(nav.indexOf('href="/approvals"')).toBeLessThan(nav.indexOf('nav.sectionAdmin'))
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// US-006 — the Outbox destination follows the global outbox.read key
// ─────────────────────────────────────────────────────────────────────────────

describe('US-006: /admin/outbox follows the global outbox.read key', () => {
  test('AC-1: outbox.read renders /admin/outbox labelled nav.outbox', async () => {
    const nav = primaryNav(await renderLayout({ keys: ['outbox.read'] }))
    const link = /<a href="\/admin\/outbox"[^>]*>([\s\S]*?)<\/a>/.exec(nav)?.[0]

    expect(link).toBeDefined()
    expect(link).toContain('nav.outbox')
  })

  test('AC-2: without outbox.read, /admin/outbox is absent', async () => {
    const nav = primaryNav(await renderLayout({ keys: ['audit.read'] }))

    expect(hasLink(nav, '/admin/outbox')).toBe(false)
  })

  test('AC-3: outbox.read alone shows the Admin section', async () => {
    const nav = primaryNav(await renderLayout({ keys: ['outbox.read'] }))

    expect(nav).toContain('nav.sectionAdmin')
  })

  test('AC-4: Outbox is after Audit and before Fleet', async () => {
    const nav = primaryNav(await renderLayout({ keys: ['audit.read', 'outbox.read', 'fleet.dashboard.read'] }))

    expect(nav.indexOf('href="/admin/audit"')).toBeLessThan(nav.indexOf('href="/admin/outbox"'))
    expect(nav.indexOf('href="/admin/outbox"')).toBeLessThan(nav.indexOf('href="/admin/fleet"'))
  })

  test('AC-5: user.read continues to render Users without outbox.read', async () => {
    const nav = primaryNav(await renderLayout({ keys: ['user.read'] }))

    expect(hasLink(nav, '/admin/users')).toBe(true)
    expect(hasLink(nav, '/admin/outbox')).toBe(false)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// US-015 AC-6/AC-7 — the instance security page follows its two global keys
// ─────────────────────────────────────────────────────────────────────────────

describe('account-2fa US-015: /admin/security follows the global instance.security.read key', () => {
  test('AC-6: instance.security.read alone renders the admin group with a link to /admin/security', async () => {
    const nav = primaryNav(await renderLayout({ keys: ['instance.security.read'] }))

    expect(nav).toContain('nav.sectionAdmin')
    expect(hasLink(nav, '/admin/security')).toBe(true)
  })

  test('AC-6: the link is labelled with the nav.security key', async () => {
    const nav = primaryNav(await renderLayout({ keys: ['instance.security.read'] }))

    const link = /<a href="\/admin\/security"[^>]*>([\s\S]*?)<\/a>/.exec(nav)?.[0]
    expect(link).toBeDefined()
    expect(link).toContain('nav.security')
  })

  test('AC-7: without instance.security.read the link is absent, whatever else is held', async () => {
    const withKey = primaryNav(await renderLayout({ keys: ['instance.security.read'] }))
    expect(hasLink(withKey, '/admin/security')).toBe(true)

    const nav = primaryNav(await renderLayout({ keys: ALL_ADMIN_KEYS.filter((key) => key !== 'instance.security.read') }))

    expect(hasLink(nav, '/admin/security')).toBe(false)
    expect(hasLink(nav, '/admin/users')).toBe(true)
  })

  test('AC-7: the update key alone gates the page for nobody — the read key is what shows the link', async () => {
    const nav = primaryNav(await renderLayout({ keys: ['instance.security.update'] }))

    expect(hasLink(nav, '/admin/security')).toBe(false)
  })

  test('the Security link sits immediately after Users', async () => {
    const nav = primaryNav(await renderLayout({ keys: ALL_ADMIN_KEYS }))

    expect(nav.indexOf('href="/admin/users"')).toBeLessThan(nav.indexOf('href="/admin/security"'))
    expect(nav.indexOf('href="/admin/security"')).toBeLessThan(nav.indexOf('href="/admin/roles"'))
    // Immediately after: the next admin link in the markup is Roles, with nothing in between.
    const between = nav.slice(nav.indexOf('href="/admin/security"'), nav.indexOf('href="/admin/roles"'))
    for (const [href] of ADMIN_LINKS) {
      if (href === '/admin/security' || href === '/admin/roles') continue
      expect(between).not.toContain(`href="${href}"`)
    }
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// US-006 — the Operator page follows the global fleet.operator.read key
// ─────────────────────────────────────────────────────────────────────────────

describe('US-006 AC-12: /admin/operator follows the global fleet.operator.read key', () => {
  test('AC-12: fleet.operator.read alone renders /admin/operator labelled nav.operator', async () => {
    const nav = primaryNav(await renderLayout({ keys: ['fleet.operator.read'] }))

    const link = /<a href="\/admin\/operator"[^>]*>([\s\S]*?)<\/a>/.exec(nav)?.[0]
    expect(link).toBeDefined()
    expect(link).toContain('nav.operator')
    for (const [href] of ADMIN_LINKS) if (href !== '/admin/operator') expect(hasLink(nav, href)).toBe(false)
  })

  test('AC-12: without fleet.operator.read the link is absent, whatever else is held', async () => {
    const nav = primaryNav(await renderLayout({ keys: ALL_ADMIN_KEYS.filter((key) => key !== 'fleet.operator.read') }))

    expect(hasLink(nav, '/admin/operator')).toBe(false)
    expect(hasLink(nav, '/admin/fleet')).toBe(true)
  })

  test('the Operator link sits after the fleet overview', async () => {
    const nav = primaryNav(await renderLayout({ keys: ALL_ADMIN_KEYS }))

    expect(nav.indexOf('href="/admin/fleet"')).toBeLessThan(nav.indexOf('href="/admin/operator"'))
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// US-010 — the retired fleet inbox is no longer an admin destination
// ─────────────────────────────────────────────────────────────────────────────

describe('US-010: the /admin/fleet/approvals link is gone from the sidebar', () => {
  test('fleet.approval.read alone renders no admin navigation at all', async () => {
    const nav = primaryNav(await renderLayout({ keys: ['fleet.approval.read'] }))

    // The engine inbox at /approvals replaced it (P3b US-006), so the old key gates nothing now.
    expect(hasLink(nav, '/admin/fleet/approvals')).toBe(false)
    expect(nav).not.toContain('nav.sectionAdmin')
  })

  test('holding every other admin key as well still renders no /admin/fleet/approvals link', async () => {
    const nav = primaryNav(await renderLayout({ keys: [...ALL_ADMIN_KEYS, 'fleet.approval.read'] }))

    expect(hasLink(nav, '/admin/fleet/approvals')).toBe(false)
    expect(hasLink(nav, '/admin/fleet/analytics')).toBe(true)
    // The retired label goes with the link.
    expect(nav).not.toContain('nav.fleetApprovals')
  })
})
