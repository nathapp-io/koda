/** The add and rotate form of a secret: what it collects, and that the value never lingers. */
import { describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { Mounted } from '../helpers/mount-sfc'
import { i18nStub } from '../helpers/fleet-harness'
import { byId, check, click, secretUiStubs, select, submit, type, valueOf, settle, textOfId } from '../helpers/secrets-harness'

const SENTINEL = 'sentinel-secret-value'
const onSubmit = jest.fn()
const onClose = jest.fn()

async function mountForm(props: Record<string, unknown> = {}, alias: Record<string, unknown> = {}): Promise<Mounted> {
  onSubmit.mockClear()
  onClose.mockClear()
  const app = mountSfc(webFile('components', 'secrets', 'SecretFormDialog.vue'), {
    props: { mode: 'add', repos: [], error: null, locked: false, resetKey: 0, onSubmit, onClose, ...props },
    components: secretUiStubs(),
    alias,
    globals: { useI18n: () => i18nStub() },
  })
  await settle()
  return app
}

async function fill(app: Mounted, name = 'NPM_TOKEN'): Promise<void> {
  await type(app, 'secret-form-name', name)
  await type(app, 'secret-form-value', SENTINEL)
}

describe('SecretFormDialog', () => {
  test('the value field is a password field that is not autofilled', async () => {
    const app = await mountForm()
    expect(byId(app, 'secret-form-value')?.props.type).toBe('password')
    expect(byId(app, 'secret-form-value')?.props.autocomplete).toBe('new-password')
    app.unmount()
  })

  test('offers only the Low and Standard levels', async () => {
    const app = await mountForm()
    expect(byId(app, 'secret-form-level-LOW')).toBeDefined()
    expect(byId(app, 'secret-form-level-STANDARD')).toBeDefined()
    expect(byId(app, 'secret-form-level-HIGH')).toBeUndefined()
    app.unmount()
  })

  test('Low shows its warning and the job variable checkbox with its note', async () => {
    const app = await mountForm()
    await click(app, 'secret-form-level-LOW')
    expect(app.text()).toContain('secrets.lowHint')
    expect(byId(app, 'secret-form-deliver')).toBeDefined()
    expect(app.text()).toContain('secrets.deliverHint')
    app.unmount()
  })

  test('submits a Low secret delivered to jobs', async () => {
    const app = await mountForm()
    await fill(app)
    await check(app, 'secret-form-deliver', true)
    await submit(app)
    expect(onSubmit).toHaveBeenCalledWith({ name: 'NPM_TOKEN', level: 'LOW', value: SENTINEL, deliveries: ['JOB_VARIABLE'] })
    app.unmount()
  })

  test('Standard hides the delivery checkbox and submits no deliveries, even after it was checked', async () => {
    const app = await mountForm()
    await fill(app)
    await check(app, 'secret-form-deliver', true)
    await click(app, 'secret-form-level-STANDARD')
    expect(byId(app, 'secret-form-deliver')).toBeUndefined()
    expect(app.text()).not.toContain('secrets.lowHint')
    await submit(app)
    expect(onSubmit).toHaveBeenCalledWith({ name: 'NPM_TOKEN', level: 'STANDARD', value: SENTINEL, deliveries: [] })
    app.unmount()
  })

  test('a chosen repo is submitted; the project choice sends no repoId', async () => {
    const app = await mountForm({ repos: [{ id: 'r1', label: 'acme/app' }] })
    await fill(app)
    await select(app, 'secret-form-repo', 'r1')
    await submit(app)
    expect(onSubmit).toHaveBeenLastCalledWith({ name: 'NPM_TOKEN', level: 'LOW', value: SENTINEL, deliveries: [], repoId: 'r1' })
    await select(app, 'secret-form-repo', 'project')
    await submit(app)
    expect(onSubmit).toHaveBeenLastCalledWith({ name: 'NPM_TOKEN', level: 'LOW', value: SENTINEL, deliveries: [] })
    app.unmount()
  })

  test('has no repo choice without repos', async () => {
    const app = await mountForm()
    expect(byId(app, 'secret-form-repo')).toBeUndefined()
    app.unmount()
  })

  test.each([
    ['  ', 'secrets.errors.nameRequired'],
    ['x'.repeat(129), 'secrets.errors.nameTooLong'],
  ])('a bad name %j is refused beside the field and nothing is submitted', async (name, message) => {
    const app = await mountForm()
    await fill(app, name)
    await submit(app)
    expect(textOfId(app, 'secret-form-name-error')).toBe(message)
    expect(onSubmit).not.toHaveBeenCalled()
    app.unmount()
  })

  test('rotate shows the name read-only and submits only the value', async () => {
    const app = await mountForm({ mode: 'rotate', name: 'NPM_TOKEN' })
    expect(app.text()).toContain('NPM_TOKEN')
    for (const id of ['secret-form-name', 'secret-form-level-LOW', 'secret-form-deliver']) expect(byId(app, id)).toBeUndefined()
    await type(app, 'secret-form-value', SENTINEL)
    await submit(app)
    expect(onSubmit).toHaveBeenCalledWith({ value: SENTINEL })
    app.unmount()
  })

  test.each(['name', 'value', 'level', 'deliveries', 'repoId'])('an error on %s shows beside that field', async (field) => {
    const app = await mountForm({ repos: [{ id: 'r1', label: 'acme/app' }], error: { field, message: 'bad thing' } })
    expect(textOfId(app, `secret-form-${field}-error`)).toBe('bad thing')
    expect(byId(app, 'secret-form-error')).toBeUndefined()
    app.unmount()
  })

  test('an error on a field that is not on screen shows at the top', async () => {
    const app = await mountForm({ mode: 'rotate', name: 'A', error: { field: 'name', message: 'bad thing' } })
    expect(textOfId(app, 'secret-form-error')).toBe('bad thing')
    app.unmount()
  })

  test('cancel empties the value and asks to close', async () => {
    const app = await mountForm()
    await fill(app)
    await click(app, 'secret-form-cancel')
    expect(valueOf(app, 'secret-form-value')).toBe('')
    expect(onClose).toHaveBeenCalledTimes(1)
    app.unmount()
  })

  test('a new reset key empties the value and keeps the name', async () => {
    const app = await mountForm()
    await fill(app)
    app.setProps({ resetKey: 1 })
    await settle()
    expect(valueOf(app, 'secret-form-value')).toBe('')
    expect(valueOf(app, 'secret-form-name')).toBe('NPM_TOKEN')
    app.unmount()
  })

  test('an empty value is refused beside the field when adding', async () => {
    const app = await mountForm()
    await type(app, 'secret-form-name', 'NPM_TOKEN')
    await submit(app)
    expect(textOfId(app, 'secret-form-value-error')).toBe('secrets.errors.valueRequired')
    expect(onSubmit).not.toHaveBeenCalled()
    await type(app, 'secret-form-value', ' ')
    expect(byId(app, 'secret-form-value-error')).toBeUndefined()
    await submit(app)
    expect(onSubmit).toHaveBeenCalledWith({ name: 'NPM_TOKEN', level: 'LOW', value: ' ', deliveries: [] })
    app.unmount()
  })

  test('an empty value is refused beside the field when rotating', async () => {
    const app = await mountForm({ mode: 'rotate', name: 'NPM_TOKEN' })
    await submit(app)
    expect(textOfId(app, 'secret-form-value-error')).toBe('secrets.errors.valueRequired')
    expect(onSubmit).not.toHaveBeenCalled()
    app.unmount()
  })

  test('a locked form can neither be submitted nor closed', async () => {
    const app = await mountForm({ locked: true })
    await fill(app)
    await submit(app)
    await click(app, 'secret-form-cancel')
    ;(app.one('[data-stub="dialog"]')?.props['onUpdate:open'] as (open: boolean) => void)(false)
    expect(onSubmit).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(valueOf(app, 'secret-form-value')).toBe(SENTINEL)
    app.unmount()
  })

  test('unmounting empties the value', async () => {
    // Nothing renders after an unmount, so the refs the form created are watched directly.
    const created: Array<{ value: unknown }> = []
    const ref = (initial: unknown) => {
      const made = Vue.ref(initial)
      created.push(made)
      return made
    }
    const app = await mountForm({}, { vue: { ...Vue, ref } })
    await fill(app)
    const holdsValue = () => created.some(made => made.value === SENTINEL)
    expect(holdsValue()).toBe(true)
    app.unmount()
    expect(holdsValue()).toBe(false)
  })

  test('the value leaves the form only in the submit event', async () => {
    const app = await mountForm()
    await fill(app)
    await submit(app)
    await click(app, 'secret-form-cancel')
    const others = app.emitted().length - app.emitted('submit').length
    expect(others).toBeGreaterThan(0)
    expect(JSON.stringify(app.emitted('close'))).not.toContain(SENTINEL)
    app.unmount()
  })
})
