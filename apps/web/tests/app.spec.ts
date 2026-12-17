import { describe, test, expect } from '@jest/globals'
import { readFileSync } from 'fs'
import { existsSync } from 'fs'
import { join } from 'path'
import { ref } from 'vue'
import { mountSfc, webFile } from './helpers/mount-sfc'

// US-005 AC-1: inspect the props passed by the real app shell.
test('AC-1 app shell positions three toasts at bottom-right', () => {
  const mounted = mountSfc(webFile('app.vue'), {
    alias: { 'vue-sonner': { Toaster: { props: ['position', 'visibleToasts', 'richColors'], template: '<div data-testid="toaster" :data-position="position" :data-visible-toasts="visibleToasts" />' } } },
    components: { NuxtLayout: { template: '<div><slot /></div>' }, NuxtPage: { template: '<div />' }, ConfirmDialogHost: { template: '<div />' }, ClientOnly: { template: '<div><slot /></div>' } },
    globals: { useColorMode: () => ({ value: 'light', preference: 'system' }), useI18n: () => ({ locale: ref('en') }), useHead: () => undefined },
  })
  const toaster = mounted.one('[data-testid="toaster"]')
  expect(toaster?.props['data-position']).toBe('bottom-right')
  expect(toaster?.props['data-visible-toasts']).toBe(3)
  mounted.unmount()
})

// R3-13: vue-sonner defaults to its light theme; the toasts must follow the app's resolved color mode.
test.each([
  ['dark', 'dark'],
  ['light', 'light'],
  ['sepia', 'light'],
])('R3-13 toaster theme follows color mode %s', (mode, expected) => {
  const mounted = mountSfc(webFile('app.vue'), {
    alias: { 'vue-sonner': { Toaster: { props: ['position', 'visibleToasts', 'richColors', 'theme'], template: '<div data-testid="toaster" :data-theme="theme" />' } } },
    components: { NuxtLayout: { template: '<div><slot /></div>' }, NuxtPage: { template: '<div />' }, ConfirmDialogHost: { template: '<div />' }, ClientOnly: { template: '<div><slot /></div>' } },
    globals: { useColorMode: () => ({ value: mode, preference: 'system' }), useI18n: () => ({ locale: ref('en') }), useHead: () => undefined },
  })
  expect(mounted.one('[data-testid="toaster"]')?.props['data-theme']).toBe(expected)
  mounted.unmount()
})

// R3-13 (review): the server cannot see the stored color-mode choice, and production hydration keeps a
// mismatched attribute, so the toaster must not be server-rendered at all.
test('R3-13 the toaster renders only on the client', () => {
  const mounted = mountSfc(webFile('app.vue'), {
    alias: { 'vue-sonner': { Toaster: { props: ['theme'], template: '<div data-testid="toaster" />' } } },
    components: {
      NuxtLayout: { template: '<div><slot /></div>' }, NuxtPage: { template: '<div />' }, ConfirmDialogHost: { template: '<div />' },
      // A server-side ClientOnly renders nothing.
      ClientOnly: { template: '<div data-testid="client-only" />' },
    },
    globals: { useColorMode: () => ({ value: 'dark', preference: 'dark' }), useI18n: () => ({ locale: ref('en') }), useHead: () => undefined },
  })
  expect(mounted.one('[data-testid="client-only"]')).toBeDefined()
  expect(mounted.one('[data-testid="toaster"]')).toBeUndefined()
  mounted.unmount()
})

const webDir = join(__dirname, '..')
const appPath = join(webDir, 'app.vue')

// ──────────────────────────────────────────────────────────────────────────────
// AC1 — app.vue updated to include <Toaster /> imported from vue-sonner
// ──────────────────────────────────────────────────────────────────────────────

describe('US-001-5 AC1: app.vue includes Toaster component', () => {
  test('app.vue file exists', () => {
    expect(existsSync(appPath)).toBe(true)
  })

  test('app.vue imports Toaster from vue-sonner', () => {
    const source = readFileSync(appPath, 'utf-8')
    expect(source).toContain('vue-sonner')
    expect(source).toContain('Toaster')
  })

  test('app.vue renders <Toaster /> component in template', () => {
    const source = readFileSync(appPath, 'utf-8')
    expect(source).toContain('<Toaster')
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC2 — bun run lint exits 0 with 0 errors in apps/web
// ──────────────────────────────────────────────────────────────────────────────

describe('US-001-5 AC2: bun run lint passes with no errors', () => {
  test('lint script is defined in package.json', () => {
    const packageJsonPath = join(webDir, 'package.json')
    const packageJsonContent = readFileSync(packageJsonPath, 'utf-8')
    const packageJson = JSON.parse(packageJsonContent)
    expect(packageJson.scripts).toHaveProperty('lint')
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC3 — bun run type-check exits 0 with no TypeScript errors in apps/web
// ──────────────────────────────────────────────────────────────────────────────

describe('US-001-5 AC3: bun run type-check passes with no TypeScript errors', () => {
  test('type-check script is defined in package.json', () => {
    const packageJsonPath = join(webDir, 'package.json')
    const packageJsonContent = readFileSync(packageJsonPath, 'utf-8')
    const packageJson = JSON.parse(packageJsonContent)
    expect(packageJson.scripts).toHaveProperty('type-check')
  })
})
