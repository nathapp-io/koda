/**
 * Where the keyboard focus lands on the secrets card, with the real dialog primitives in a real DOM: their
 * focus trap and their own focus return decide it, and neither exists in the component specs' renderer.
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

const row = { id: 's1', name: 'NPM_TOKEN', level: 'LOW', repoId: null, deliveries: [], disabled: false }
/** The table has its own specs; one row action stands for the rest. */
const table = Vue.defineComponent({
  emits: ['toggle'],
  setup: (_props, { emit }) => () => Vue.h('button', { id: 'secret-toggle-s1', type: 'button', onClick: () => emit('toggle', row) }),
})
const nothing = async (): Promise<void> => undefined

const card = await load('SettingsSecretsCard.vue', {
  ...shared,
  '~/components/secrets/SecretTable.vue': { default: table },
  '~/components/secrets/SecretFormDialog.vue': { default: await load('secrets/SecretFormDialog.vue', { ...shared, '~/lib/secrets': await lib('secrets') }) },
  '~/composables/useApi': { apiErrorText: () => 'error', extractErrorStatus: () => undefined },
  '~/composables/useSecrets': {
    useSecrets: () => ({
      secrets: Vue.ref([row]), pending: Vue.ref(false), current: Vue.ref(1), total: Vue.ref(1),
      hasNext: Vue.ref(false), hasPrev: Vue.ref(false),
      load: nothing, create: nothing, rotate: nothing, setDisabled: nothing, setDeliveries: nothing, moveToRepo: nothing, remove: nothing,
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
const app = Vue.createApp(card, { scope: { kind: 'project', slug: 'web' } })
for (const [name, component] of Object.entries(ui)) app.component(name, component)
app.component('IdentityProofDialog', proofDialog)
for (const name of ['Label', 'LoadingState', 'ErrorState', 'Select', 'SelectTrigger', 'SelectValue', 'SelectContent', 'SelectItem']) {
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
// Clicked without taking the focus first, as some browsers do with a button.
element('secret-toggle-s1').click()
await settle()
await press('identity-proof-cancel')
assert.equal(page.activeElement, element('secret-toggle-s1'), 'a cancelled row action did not return to its button')
app.unmount()
console.log('PASS SettingsSecretsCard DOM: focus returns to the value field or the row button')
