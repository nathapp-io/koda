/**
 * Where the keyboard focus lands on the secrets card, with the real table, row menu and dialog primitives in a
 * real DOM: their focus traps and their own focus returns decide it, and neither exists in the component specs'
 * renderer.
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'
import type { Component } from 'vue'

const requireFromSanitizer = createRequire(createRequire(import.meta.url).resolve('isomorphic-dompurify'))
const { JSDOM } = requireFromSanitizer('jsdom') as {
  JSDOM: new (html: string, options?: { url?: string; pretendToBeVisual?: boolean }) => { window: Window & typeof globalThis }
}
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
const page = dom.window.document
for (const key of [
  'window', 'document', 'navigator', 'Node', 'NodeFilter', 'Element', 'HTMLElement', 'HTMLInputElement', 'SVGElement',
  'DocumentFragment', 'ShadowRoot', 'MutationObserver', 'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'FocusEvent',
  'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame',
]) {
  const value = (dom.window as unknown as Record<string, unknown>)[key]
  const bound = typeof value === 'function' && /^[a-z]/.test(key) ? value.bind(dom.window) : value
  Object.defineProperty(globalThis, key, { configurable: true, value: bound })
}
/** The menu is positioned by measuring its button; nothing here has a size. */
class NoResize {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
Object.defineProperty(globalThis, 'ResizeObserver', { configurable: true, value: NoResize })

const Vue = await import('vue')
const radix = await import('radix-vue')
const { parse, compileScript } = await import('vue/compiler-sfc')
const lib = async (name: string): Promise<Record<string, unknown>> => import(new URL(`../../lib/${name}.ts`, import.meta.url).href)

const t = (key: string): string => key
const autoImports: Record<string, unknown> = {
  useI18n: () => ({ t }),
  useAttrs: Vue.useAttrs,
  useApi: () => ({ $api: { get: async () => ({ enabled: false }) } }),
  useAppToast: () => ({ success: () => undefined, error: () => undefined }),
  useConfirm: () => ({ confirm: async () => true }),
  useProjectPermissions: () => ({ permissions: Vue.ref({ has: () => true }), pending: Vue.ref(false) }),
}

/** Compiles one SFC, handing its imports over from `modules`. */
async function load(path: string, modules: Record<string, unknown>): Promise<Component> {
  const source = await readFile(new URL(`../../components/${path}`, import.meta.url), 'utf8')
  const compiled = compileScript(parse(source, { filename: path }).descriptor, { id: 'secret-focus-dom', inlineTemplate: true }).content
  const js = ts.transpileModule(compiled, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  const exported: { default?: Component } = {}
  const need = (id: string): unknown => {
    if (!(id in modules)) throw new Error(`unexpected import ${id} in ${path}`)
    return modules[id]
  }
  new Function('require', 'exports', ...Object.keys(autoImports), js)(need, exported, ...Object.values(autoImports))
  return exported.default as Component
}

const shared = {
  vue: Vue,
  'radix-vue': radix,
  '~/lib/utils': { cn: (...names: unknown[]) => names.filter(Boolean).join(' ') },
  '~/lib/menu-dialog-focus': await lib('menu-dialog-focus'),
}
const ui: Record<string, Component> = { Input: await load('ui/input/Input.vue', shared), Button: await load('ui/button/Button.vue', { ...shared, 'class-variance-authority': await import('class-variance-authority') }) }
for (const name of ['Dialog', 'DialogContent', 'DialogHeader', 'DialogTitle', 'DialogDescription', 'DialogFooter']) {
  ui[name] = await load(`ui/dialog/${name}.vue`, shared)
}

for (const name of ['DropdownMenu', 'DropdownMenuTrigger', 'DropdownMenuContent', 'DropdownMenuItem', 'DropdownMenuLabel', 'DropdownMenuSeparator']) {
  ui[name] = await load(`ui/dropdown-menu/${name}.vue`, shared)
}
const icon = Vue.defineComponent({ setup: () => () => Vue.h('i') })
const icons = { MoreHorizontal: icon, Check: icon }
const menuPart = async (name: string): Promise<{ default: Component }> => ({
  default: await load(`ui/dropdown-menu/${name}.vue`, { ...shared, 'lucide-vue-next': icons }),
})

const row = (id: string, name: string) => ({
  id, name, level: 'LOW', repoId: null, deliveries: [] as string[], disabled: false, version: 1, updatedAt: '2026-01-01T00:00:00Z',
})
const secrets = Vue.ref([row('s1', 'NPM_TOKEN'), row('s2', 'DEPLOY_KEY')])
const nothing = async (): Promise<void> => undefined
/** How long the next reads of the list take: a removed row can outlast its proof dialog, or go before it. */
let readDelay = 0
const read = async (): Promise<void> => { await new Promise(resolve => setTimeout(resolve, readDelay)) }
let removed: string | null = null
const readAfterRemove = async (): Promise<void> => {
  await read()
  if (removed) secrets.value = secrets.value.filter(secret => secret.id !== removed)
}

const ciTargets = await lib('ci-targets')
const menu = await load('secrets/SecretRowMenu.vue', {
  ...shared,
  'lucide-vue-next': icons,
  '~/lib/ci-targets': ciTargets,
  '~/lib/secrets': await lib('secrets'),
  '~/components/ui/dropdown-menu/DropdownMenuRadioGroup.vue': await menuPart('DropdownMenuRadioGroup'),
  '~/components/ui/dropdown-menu/DropdownMenuRadioItem.vue': await menuPart('DropdownMenuRadioItem'),
})
const table = await load('secrets/SecretTable.vue', {
  ...shared,
  '~/components/secrets/SecretRowMenu.vue': { default: menu },
  '~/lib/ci-targets': ciTargets,
  '~/lib/secrets': await lib('secrets'),
})

/** One synced target, which a removal turns into one being removed: its Remove button goes. */
const targetState = Vue.ref('synced')
const targets = Vue.ref<unknown[] | null>(null)
const removalDialog = await load('secrets/CiRemovalDialog.vue', shared)
const targetsApi = {
  targets,
  load: async (): Promise<void> => {
    targets.value = [{
      id: 't1', repoId: 'r1', repo: 'acme/app', kind: 'GITHUB_REPO', environment: '', name: 'CI_TOKEN', protected: false,
      replaceExisting: false, state: targetState.value, version: 1, syncedAt: null, failure: null, changedOutside: null,
    }]
  },
  add: nothing,
  remove: async (): Promise<void> => { targetState.value = 'removing' },
  sync: nothing,
}
const targetsDialog = await load('secrets/SecretTargetsDialog.vue', {
  ...shared,
  '~/components/secrets/CiRemovalDialog.vue': { default: removalDialog },
  '~/components/secrets/SecretTargetForm.vue': { default: Vue.defineComponent({ setup: () => () => Vue.h('form') }) },
  '~/components/secrets/CiSyncToken.vue': { default: Vue.defineComponent({ setup: () => () => null }) },
  '~/components/secrets/CiSyncTokenAction.vue': { default: Vue.defineComponent({ setup: () => () => null }) },
  '~/lib/ci-sync-token': await lib('ci-sync-token'),
  '~/composables/usePermissions': { useProjectPermissionsOf: () => () => ({ has: () => false }) },
  '~/components/secrets/SecretTargetList.vue': { default: await load('secrets/SecretTargetList.vue', { ...shared, '~/lib/ci-targets': ciTargets }) },
  '~/composables/useApi': { apiErrorText: () => 'error', extractErrorStatus: () => undefined },
  '~/composables/useSecretTargets': { useSecretTargets: () => targetsApi },
  '~/composables/useTargetPolling': { useTargetPolling: () => ({ restart: () => undefined, stop: () => undefined }) },
  '~/lib/ci-targets': ciTargets,
  '~/lib/focus-target': await lib('focus-target'),
  '~/lib/secrets': await lib('secrets'),
  '~/lib/secret-errors': { ciTargetFormError: () => null, isProofRefusal: () => false, limitReason: () => null, syncErrorText: () => 'error' },
})

const card = await load('SettingsSecretsCard.vue', {
  ...shared,
  '~/components/secrets/SecretTable.vue': { default: table },
  '~/components/secrets/CiRemovalDialog.vue': { default: removalDialog },
  '~/components/secrets/SecretTargetsDialog.vue': { default: targetsDialog },
  '~/composables/useProjectRepoChoices': { useRepoChoices: () => ({ choices: Vue.ref([]), load: nothing }) },
  '~/composables/useSecretTargets': { useSecretTargets: () => targetsApi },
  '~/lib/ci-targets': ciTargets,
  '~/components/secrets/SecretFormDialog.vue': {
    default: await load('secrets/SecretFormDialog.vue', {
      ...shared,
      '~/lib/secrets': await lib('secrets'),
      '~/lib/job-variable-names': await lib('job-variable-names'),
      '~/components/secrets/SecretHostsField.vue': { default: await load('secrets/SecretHostsField.vue', shared) },
      '~/components/secrets/SecretValueField.vue': { default: await load('secrets/SecretValueField.vue', shared) },
    }),
  },
  '~/composables/useApi': { apiErrorText: () => 'error', extractErrorStatus: () => undefined },
  '~/composables/useSecrets': {
    useSecrets: () => ({
      secrets, pending: Vue.ref(false), current: Vue.ref(1), total: Vue.ref(1),
      hasNext: Vue.ref(false), hasPrev: Vue.ref(false),
      load: readAfterRemove, create: nothing, rotate: nothing, setDisabled: nothing, setDeliveries: nothing, moveToRepo: nothing,
      remove: async (id: string) => { removed = id },
    }),
  },
  '~/lib/focus-target': await lib('focus-target'),
  '~/lib/secret-errors': { isProofRefusal: () => false, limitReason: () => null, secretFormError: () => null },
  '~/lib/secrets': await lib('secrets'),
})
const proofDialog = await load('IdentityProofDialog.vue', {
  ...shared,
  '~/composables/useApi': { extractApiError: () => 'error' },
  '~/lib/passkey-browser': { passkeysSupported: () => false, cancelPasskeyPrompt: () => undefined },
})

const passThrough = Vue.defineComponent({ setup: (_props, { slots }) => () => Vue.h('div', slots.default?.()) })
const app = Vue.createApp(card, { scope: { kind: 'project', slug: 'web' }, repos: [{ id: 'r1', label: 'acme/app' }] })
for (const [name, component] of Object.entries(ui)) app.component(name, component)
app.component('IdentityProofDialog', proofDialog)
for (const name of [
  'Label', 'LoadingState', 'ErrorState', 'Select', 'SelectTrigger', 'SelectValue', 'SelectContent', 'SelectItem',
  'Table', 'TableHeader', 'TableBody', 'TableRow', 'TableHead', 'TableCell', 'Badge', 'FleetAge',
]) {
  app.component(name, passThrough)
}
app.mount('#app')

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise(resolve => setTimeout(resolve, 0))
  await Vue.nextTick()
}
function element<T extends HTMLElement = HTMLElement>(testId: string): T {
  const found = page.querySelector(`[data-testid="${testId}"]`) ?? page.getElementById(testId)
  if (!found) throw new Error(`no ${testId}`)
  return found as T
}
/** A press as a keyboard makes it: the control holds the focus when it is clicked. */
async function press(testId: string): Promise<void> {
  element(testId).focus()
  element(testId).click()
  await settle()
}
async function type(testId: string, value: string): Promise<void> {
  const field = element<HTMLTextAreaElement>(testId)
  field.focus()
  field.value = value
  field.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  await settle()
}
async function escape(): Promise<void> {
  page.activeElement?.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await settle()
}
function assertOnValue(when: string): void {
  const field = element<HTMLTextAreaElement>('secret-form-value')
  assert.equal(page.activeElement, field, `${when}: the focus is on ${page.activeElement?.outerHTML.slice(0, 80)}`)
  assert.equal(field.selectionStart, field.value.length, `${when}: the caret is not at the end`)
}

await settle()
await press('secrets-add')
await type('secret-form-name', 'NPM_TOKEN')
await type('secret-form-value', 'abc\n\n')
await press('secret-value-remove-break')
assert.equal(element<HTMLTextAreaElement>('secret-form-value').value, 'abc')
assertOnValue('after removing the line breaks')

for (const [how, cancel] of [['the Cancel button', () => press('identity-proof-cancel')], ['Escape', escape]] as const) {
  await type('secret-form-value', 'abc')
  await press('secret-form-submit')
  element('identity-proof-dialog')
  await cancel()
  assert.equal(page.querySelector('[data-testid="identity-proof-dialog"]'), null, `${how}: the proof dialog stayed open`)
  assert.equal(element<HTMLTextAreaElement>('secret-form-value').value, '', `${how}: the value was kept`)
  assertOnValue(`after cancelling the proof with ${how}`)
}

await press('secret-form-cancel')

const maybe = (testId: string): Element | null => page.querySelector(`[data-testid="${testId}"]`)
const focusedNow = (): string => page.activeElement?.outerHTML.slice(0, 80) ?? 'nothing'
function assertFocusOn(testId: string, when: string): void {
  assert.equal(page.activeElement, element(testId), `${when}: the focus is on ${focusedNow()}`)
}
async function keyOn(testId: string, key: string): Promise<void> {
  element(testId).focus()
  element(testId).dispatchEvent(new dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  await settle()
}

const trigger = 'secret-actions-s1'
for (const key of ['Enter', ' ']) {
  await keyOn(trigger, key)
  element('secret-rotate-s1')
  const content = page.querySelector('[role="menu"]')
  assert.equal(content?.getAttribute('aria-labelledby'), trigger, 'the menu is not labelled by its button')
  await escape()
  assert.equal(maybe('secret-rotate-s1'), null, 'Escape left the menu open')
  assertFocusOn(trigger, 'after closing the menu with Escape')
}

/** Opens the first row's menu from the keyboard and chooses an item of it. */
async function choose(testId: string): Promise<void> {
  await keyOn(trigger, 'Enter')
  element(testId).click()
  await settle()
}
for (const item of ['secret-toggle-s1', 'secret-delivery-s1', 'secret-move-s1-r1', 'secret-delete-s1']) {
  await choose(item)
  element('identity-proof-dialog')
  await press('identity-proof-cancel')
  assert.equal(maybe('identity-proof-dialog'), null, `${item}: the proof dialog stayed open`)
  assertFocusOn(trigger, `after cancelling the proof of ${item}`)
}

// A form opened from the menu has no focus return of its own: it goes back to what was focused when it opened.
await choose('secret-rotate-s1')
element('secret-form')
await press('secret-form-cancel')
assert.equal(maybe('secret-form'), null, 'the rotate form stayed open')
assertFocusOn(trigger, 'after closing the rotate form')

// With the button refusing the focus once, the proof dialog opens with nothing to go back to by itself.
await keyOn(trigger, 'Enter')
const button = element(trigger)
button.focus = () => { Reflect.deleteProperty(button, 'focus') }
element('secret-toggle-s1').click()
await settle()
assert.notEqual(page.activeElement, button)
await press('identity-proof-cancel')
assertFocusOn(trigger, 'after cancelling a proof opened with the focus elsewhere')

await choose('secret-move-s1-project')
assert.equal(maybe('identity-proof-dialog'), null, 'choosing the current place asked for a proof')
assertFocusOn(trigger, 'after choosing the current place')

// The targets dialog gives the focus back to the row's button, and keeps it inside itself around each write.
secrets.value = [...secrets.value, { ...row('c1', 'CI_TOKEN'), level: 'STANDARD', deliveries: ['CI_SECRET'] }]
await settle()
const ciTrigger = 'secret-actions-c1'
await keyOn(ciTrigger, 'Enter')
element('secret-targets-c1').click()
await settle()
element('secret-targets-dialog')
await press('ci-target-remove-t1')
await press('ci-removal-cancel')
assertFocusOn('ci-target-remove-t1', 'after cancelling a removal')
await press('ci-target-remove-t1')
await press('ci-removal-confirm')
await press('identity-proof-cancel')
assertFocusOn('ci-target-remove-t1', 'after cancelling the proof of a removal')
await press('ci-target-remove-t1')
await press('ci-removal-confirm')
await type('identity-proof-value', 'pw')
await press('identity-proof-confirm')
assert.equal(maybe('ci-target-remove-t1'), null, 'the target is not shown as being removed')
assertFocusOn('ci-targets-list', 'after a removal took the button away')
await press('ci-targets-close')
assert.equal(maybe('secret-targets-dialog'), null, 'the targets dialog stayed open')
assertFocusOn(ciTrigger, 'after closing the targets dialog')

// Turning CI off with a live target opens the targets first; closing them returns to the same row.
secrets.value = secrets.value.map(secret => (secret.id === 'c1' ? { ...secret, ciTargets: { synced: 1, pending: 0, failed: 0, off: 0, removing: 0 } } : secret))
await settle()
await keyOn(ciTrigger, 'Enter')
element('secret-delivery-c1').click()
await settle()
element('secret-targets-dialog')
assert.equal(maybe('identity-proof-dialog'), null, 'a proof was asked for')
await press('ci-targets-close')
assertFocusOn(ciTrigger, 'after closing the targets opened from "Stop delivering to CI"')

/** Deletes a row, then lets the list be read again. */
async function deleteRow(id: string, delay: number): Promise<void> {
  readDelay = delay
  await keyOn(`secret-actions-${id}`, 'Enter')
  element(`secret-delete-${id}`).click()
  // The row is read again before anything is asked.
  await new Promise(resolve => setTimeout(resolve, delay + 20))
  await settle()
  await type('identity-proof-value', 'pw')
  await press('identity-proof-confirm')
  await new Promise(resolve => setTimeout(resolve, delay + 20))
  await settle()
  assert.equal(maybe(`secret-actions-${id}`), null, 'the deleted row is still there')
  assertFocusOn('secrets-add', `after deleting a row whose list took ${delay} ms to read`)
}
await deleteRow('s1', 30)
await deleteRow('s2', 0)
app.unmount()
console.log('PASS SettingsSecretsCard DOM: focus returns to the value field, the row menu button or the Add button')
