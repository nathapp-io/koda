/**
 * The add and rotate form in a real DOM: a pasted multi-line value must reach `submit` unchanged.
 * A single-line input drops line breaks as its value is set, which only a real element does.
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'
import type { Component } from 'vue'

const requireFromSanitizer = createRequire(createRequire(import.meta.url).resolve('isomorphic-dompurify'))
const { JSDOM } = requireFromSanitizer('jsdom') as {
  JSDOM: new (html: string, options?: { url?: string }) => { window: Window & typeof globalThis }
}
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/' })
for (const key of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'SVGElement', 'Event', 'MouseEvent', 'navigator']) {
  Object.defineProperty(globalThis, key, { configurable: true, value: (dom.window as unknown as Record<string, unknown>)[key] })
}

const Vue = await import('vue')
const { parse, compileScript } = await import('vue/compiler-sfc')
const secrets = await import(new URL('../../lib/secrets.ts', import.meta.url).href)

/** Compiles one SFC, handing its imports over from `modules`. */
async function load(path: string, modules: Record<string, unknown>): Promise<Component> {
  const source = await readFile(new URL(`../../components/${path}`, import.meta.url), 'utf8')
  const compiled = compileScript(parse(source, { filename: path }).descriptor, { id: 'secret-form-dom', inlineTemplate: true }).content
  const js = ts.transpileModule(compiled, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  const exported: { default?: Component } = {}
  const need = (id: string): unknown => {
    if (!(id in modules)) throw new Error(`unexpected import ${id} in ${path}`)
    return modules[id]
  }
  new Function('require', 'exports', 'useI18n', 'useAttrs', js)(need, exported, () => ({ t: (key: string) => key }), Vue.useAttrs)
  return exported.default as Component
}

const valueField = await load('secrets/SecretValueField.vue', { vue: Vue })
const hostsField = await load('secrets/SecretHostsField.vue', { vue: Vue })
const variableNames = await import(new URL('../../lib/job-variable-names.ts', import.meta.url).href)
const form = await load('secrets/SecretFormDialog.vue', { vue: Vue, '~/lib/secrets': secrets, '~/lib/job-variable-names': variableNames, '~/components/secrets/SecretHostsField.vue': { default: hostsField }, '~/components/secrets/SecretValueField.vue': { default: valueField } })
const realInput = await load('ui/input/Input.vue', { vue: Vue, '~/lib/utils': { cn: (...names: unknown[]) => names.filter(Boolean).join(' ') } })

const passThrough = Vue.defineComponent({ setup: (_props, { slots }) => () => Vue.h('div', slots.default?.()) })
const PEM = '-----BEGIN-----\nabc\ndef\n-----END-----\n'

for (const mode of ['add', 'rotate'] as const) {
  const submitted: Array<{ value: string }> = []
  const root = dom.window.document.querySelector('#app')
  if (!root) throw new Error('DOM mount root missing')
  const app = Vue.createApp(form, {
    mode, name: 'SSH_KEY', repos: [], error: null, locked: false, resetKey: 0,
    onSubmit: (input: { value: string }) => submitted.push(input),
  })
  for (const name of ['Dialog', 'DialogContent', 'DialogHeader', 'DialogTitle', 'DialogDescription', 'DialogFooter', 'Label', 'Button', 'Select', 'SelectTrigger', 'SelectValue', 'SelectContent', 'SelectItem']) {
    app.component(name, passThrough)
  }
  app.component('Input', realInput)
  app.mount(root)

  const set = async (testId: string, value: string): Promise<void> => {
    const field = root.querySelector(`[data-testid="${testId}"]`) as HTMLTextAreaElement | null
    if (!field) throw new Error(`no ${testId}`)
    field.value = value
    field.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    await Vue.nextTick()
  }
  if (mode === 'add') await set('secret-form-name', 'SSH_KEY')
  await set('secret-form-value', PEM)
  root.querySelector('form')?.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }))
  await Vue.nextTick()
  assert.equal(submitted.length, 1, `${mode}: the form did not submit`)
  assert.equal(submitted[0]?.value, PEM, `${mode}: the value changed on its way out`)
  app.unmount()
}
console.log('PASS SecretFormDialog DOM: a multi-line value is submitted unchanged when adding and rotating')
