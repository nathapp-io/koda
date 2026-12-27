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
  test('the value field is a masked textarea that nothing autofills or corrects', async () => {
    const app = await mountForm()
    const field = byId(app, 'secret-form-value')
    expect(field?.tag).toBe('textarea')
    expect(field?.props.style).toEqual({ '-webkit-text-security': 'disc', 'text-security': 'disc' })
    expect(field?.props).toMatchObject({
      rows: '3', autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false',
      'data-1p-ignore': '', 'data-lpignore': 'true',
    })
    expect(String(field?.props.class)).toContain('resize-y')
    expect(String(field?.props.class)).toContain('font-mono')
    expect(app.text()).toContain('secrets.valueHint')
    app.unmount()
  })

  /** Writes to the element itself and fires its own input handler, as a paste would. */
  async function paste(app: Mounted, value: string): Promise<void> {
    const field = byId(app, 'secret-form-value')
    if (!field) throw new Error('no value field')
    field.value = value
    ;(field.props.onInput as (event: unknown) => void)({ target: field })
    await settle()
  }
  const PEM = '-----BEGIN-----\nabc\ndef\n-----END-----\n'

  test('a multi-line value is submitted exactly as it is when adding', async () => {
    const app = await mountForm()
    await type(app, 'secret-form-name', 'SSH_KEY')
    await paste(app, PEM)
    await submit(app)
    expect(onSubmit).toHaveBeenCalledWith({ name: 'SSH_KEY', level: 'LOW', value: PEM, deliveries: [] })
    app.unmount()
  })

  test('a multi-line value is submitted exactly as it is when rotating', async () => {
    const app = await mountForm({ mode: 'rotate', name: 'SSH_KEY' })
    await paste(app, PEM)
    await submit(app)
    expect(onSubmit).toHaveBeenCalledWith({ value: PEM })
    app.unmount()
  })

  const BREAK = 'secret-value-trailing-break'
  const describedByValue = (app: Mounted) => String(byId(app, 'secret-form-value')?.props['aria-describedby']).split(' ')

  test.each([
    ['abc', false],
    ['a\nb', false],
    ['abc\n', true],
    ['abc\r\n', true],
    ['abc\r', true],
    ['a\nb\n', true],
  ])('the value %j warns of a trailing line break: %s', async (value, warned) => {
    const app = await mountForm()
    await paste(app, value)
    expect(byId(app, BREAK) !== undefined).toBe(warned)
    expect(byId(app, 'secret-value-remove-break') !== undefined).toBe(warned)
    expect(describedByValue(app).includes('secret-value-trailing-break')).toBe(warned)
    app.unmount()
  })

  test('the warning is a status that is there before it has anything to say', async () => {
    const app = await mountForm()
    const region = () => app.one('[id="secret-value-trailing-break"]')
    expect(region()?.props.role).toBe('status')
    await paste(app, `${SENTINEL}\n`)
    expect(region()?.props.role).toBe('status')
    expect(textOfId(app, BREAK)).toBe('secrets.trailingBreak')
    expect(textOfId(app, 'secret-value-remove-break')).toBe('secrets.removeBreak')
    expect(byId(app, 'secret-value-remove-break')?.props.type).toBe('button')
    app.unmount()
  })

  test.each([
    ['abc\n\n', 'abc'],
    ['a\nb\r\n', 'a\nb'],
    [' abc \n', ' abc '],
  ])('removing the trailing line breaks of %j leaves %j', async (value, left) => {
    const app = await mountForm()
    await paste(app, value)
    await click(app, 'secret-value-remove-break')
    expect(valueOf(app, 'secret-form-value')).toBe(left)
    expect(byId(app, BREAK)).toBeUndefined()
    expect(describedByValue(app)).not.toContain('secret-value-trailing-break')
    expect(onSubmit).not.toHaveBeenCalled()
    app.unmount()
  })

  test('removing the trailing line breaks moves focus to the value, caret at the end', async () => {
    const app = await mountForm()
    await paste(app, ' abc \n\n')
    const field = byId(app, 'secret-form-value')
    if (!field) throw new Error('no value field')
    const focus = jest.fn()
    const setSelectionRange = jest.fn()
    Object.assign(field, { focus, setSelectionRange })
    await click(app, 'secret-value-remove-break')
    expect(focus).toHaveBeenCalledTimes(1)
    expect(setSelectionRange).toHaveBeenCalledWith(5, 5)
    app.unmount()
  })

  test.each([
    ['add', { name: 'NPM_TOKEN', level: 'LOW', value: 'abc\n', deliveries: [] }],
    ['rotate', { value: 'abc\n' }],
  ])('when %s, the warning does not block submit and the value is sent unchanged', async (mode, sent) => {
    const app = await mountForm({ mode, name: 'NPM_TOKEN' })
    if (mode === 'add') await type(app, 'secret-form-name', 'NPM_TOKEN')
    await paste(app, 'abc\n')
    expect(byId(app, BREAK)).toBeDefined()
    await submit(app)
    expect(onSubmit).toHaveBeenCalledWith(sent)
    app.unmount()
  })

  test('says the name rules under the name and which names cannot be delivered', async () => {
    const app = await mountForm()
    expect(app.text()).toContain('secrets.nameHint')
    expect(app.text()).toContain('secrets.deliverHint')
    app.unmount()
  })

  test.each([
    ['a refused delivery with the box ticked', 'deliveries', true, true],
    ['a refused delivery with the box not ticked', 'deliveries', false, false],
    ['a refused name', 'name', true, false],
  ])('%s: the reserved-name advice', async (_case, field, ticked, shown) => {
    const app = await mountForm()
    await check(app, 'secret-form-deliver', ticked)
    app.setProps({ error: { field, message: 'bad thing' } })
    await settle()
    expect(byId(app, 'secret-form-delivery-reserved') !== undefined).toBe(shown)
    if (shown) {
      expect(textOfId(app, 'secret-form-delivery-reserved')).toBe('secrets.deliveryReserved')
      expect(textOfId(app, 'secret-form-deliveries-error')).toBe('bad thing')
    }
    app.unmount()
  })

  test.each([
    ['LOW', true],
    ['STANDARD', false],
  ])('rotating a %s secret shows the low warning: %s', async (rotatingLevel, shown) => {
    const app = await mountForm({ mode: 'rotate', name: 'NPM_TOKEN', rotatingLevel })
    expect(app.text().includes('secrets.lowHint')).toBe(shown)
    expect(String(byId(app, 'secret-form-value')?.props['aria-describedby']).split(' ').includes('secret-level-hint')).toBe(shown)
    app.unmount()
  })

  test('every hint is tied to its field, and nothing is marked invalid without an error', async () => {
    const app = await mountForm({ repos: [{ id: 'r1', label: 'acme/app' }] })
    const described = (id: string) => byId(app, id)?.props['aria-describedby']
    expect(described('secret-form-name')).toBe('secret-name-hint')
    expect(described('secret-form-value')).toBe('secret-value-hint')
    expect(described('secret-form-level')).toBe('secret-level-hint')
    expect(described('secret-form-deliver')).toBe('secret-deliver-hint')
    for (const id of ['secret-form-name', 'secret-form-value', 'secret-form-level', 'secret-form-deliver']) {
      expect([id, byId(app, id)?.props['aria-invalid']]).toEqual([id, undefined])
    }
    for (const id of ['secret-name-hint', 'secret-value-hint', 'secret-level-hint', 'secret-deliver-hint']) {
      expect([id, app.one(`[id="${id}"]`) !== undefined]).toEqual([id, true])
    }
    app.unmount()
  })

  test.each([
    ['name', 'secret-form-name', 'secret-name-hint secret-name-error'],
    ['value', 'secret-form-value', 'secret-value-hint secret-value-error'],
    ['level', 'secret-form-level', 'secret-level-hint secret-level-error'],
    ['deliveries', 'secret-form-deliver', 'secret-deliver-hint secret-deliveries-error'],
    ['repoId', 'secret-form-repo-trigger', 'secret-repo-error'],
  ])('an error on %s is tied to its field', async (field, id, described) => {
    const app = await mountForm({ repos: [{ id: 'r1', label: 'acme/app' }], error: { field, message: 'bad thing' } })
    expect(byId(app, id)?.props['aria-invalid']).toBe('true')
    expect(byId(app, id)?.props['aria-describedby']).toBe(described)
    const errors = app.find(`[id="${described.split(' ').pop()}"]`)
    expect(errors.map((node) => app.textOf(node))).toEqual(['bad thing'])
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

  test('Standard offers the CI delivery instead, unticked even after the job variable was checked', async () => {
    const app = await mountForm()
    await fill(app)
    await check(app, 'secret-form-deliver', true)
    await click(app, 'secret-form-level-STANDARD')
    expect(byId(app, 'secret-form-deliver')?.props.checked).toBe(false)
    expect(app.text()).toContain('secrets.ci.delivery.check')
    expect(app.text()).not.toContain('secrets.deliverHint')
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

describe('SecretFormDialog masked delivery', () => {
  const standard = async (app: Mounted) => {
    await fill(app)
    await click(app, 'secret-form-level-STANDARD')
  }

  test('only a Standard secret offers masking, with its hosts and limit once ticked', async () => {
    const app = await mountForm()
    expect(byId(app, 'secret-form-mask')).toBeUndefined()
    await standard(app)
    expect(byId(app, 'secret-form-hosts')).toBeUndefined()
    await check(app, 'secret-form-mask', true)
    expect(app.text()).toContain('secrets.masked.check')
    expect(textOfId(app, 'secret-form-mask-limit')).toBe('secrets.masked.limit')
    expect(byId(app, 'secret-form-mask')?.props['aria-describedby']).toBe('secret-mask-hint secret-mask-limit')
    expect(byId(app, 'secret-form-hosts')?.props['aria-describedby']).toBe('secret-hosts-hint')
    expect(app.one('[for="secret-hosts"]')).toBeDefined()
    app.unmount()
  })

  test('requires a host, then sends the hosts as a list beside the CI delivery', async () => {
    const app = await mountForm()
    await standard(app)
    await check(app, 'secret-form-mask', true)
    await check(app, 'secret-form-deliver', true)
    await type(app, 'secret-form-hosts', ' \n ')
    await submit(app)
    expect(onSubmit).not.toHaveBeenCalled()
    expect(textOfId(app, 'secret-hosts-error')).toBe('secrets.masked.hostsRequired')
    expect(byId(app, 'secret-form-hosts')?.props['aria-describedby']).toBe('secret-hosts-hint secret-hosts-error')
    await type(app, 'secret-form-hosts', ' API.example.com\n\nfiles.example.com \n')
    await submit(app)
    expect(onSubmit).toHaveBeenCalledWith({
      name: 'NPM_TOKEN', level: 'STANDARD', value: SENTINEL,
      deliveries: ['MASKED_VARIABLE', 'CI_SECRET'], maskHosts: ['api.example.com', 'files.example.com'],
    })
    app.unmount()
  })

  test('sends no hosts when masking is not ticked', async () => {
    const app = await mountForm()
    await standard(app)
    await submit(app)
    expect(onSubmit).toHaveBeenCalledWith({ name: 'NPM_TOKEN', level: 'STANDARD', value: SENTINEL, deliveries: [] })
    app.unmount()
  })

  test.each([
    ['https://api.example.com', 'secrets.masked.hostNotPlain'],
    ['a.example.com\nA.Example.com', 'secrets.masked.hostRepeated'],
    [Array.from({ length: 11 }, (_, index) => `h${index}.example.com`).join('\n'), 'secrets.masked.hostsTooMany'],
  ])('refuses %j before the proof, keeping what was typed', async (hosts, message) => {
    const app = await mountForm()
    await standard(app)
    await check(app, 'secret-form-mask', true)
    await type(app, 'secret-form-hosts', hosts)
    await submit(app)
    expect(onSubmit).not.toHaveBeenCalled()
    expect(textOfId(app, 'secret-hosts-error')).toBe(message)
    expect(valueOf(app, 'secret-form-value')).toBe(SENTINEL)
    app.unmount()
  })

  test('shows what the API refused about the hosts on their field', async () => {
    const app = await mountForm()
    await standard(app)
    await check(app, 'secret-form-mask', true)
    app.setProps({ error: { field: 'maskHosts', message: 'maskHosts is not valid for a secret' } })
    await settle()
    expect(textOfId(app, 'secret-hosts-error')).toBe('secrets.masked.hostRefused')
    expect(byId(app, 'secret-form-hosts')?.props['aria-invalid']).toBe('true')
    expect(byId(app, 'secret-form-error')).toBeUndefined()
    app.unmount()
  })

  test('ties the reserved-name advice to the mask checkbox when masking caused it', async () => {
    const app = await mountForm()
    await standard(app)
    await check(app, 'secret-form-mask', true)
    await check(app, 'secret-form-deliver', true)
    app.setProps({ error: { field: 'deliveries', message: 'bad thing' } })
    await settle()
    const described = (id: string) => String(byId(app, id)?.props['aria-describedby']).split(' ')
    expect(described('secret-form-mask')).toContain('secret-delivery-reserved')
    expect(described('secret-form-deliver')).not.toContain('secret-delivery-reserved')
    app.unmount()
  })

  test.each([
    ['turning masking on for a reserved name', 'GITHUB_TOKEN', false, 'bad thing', true],
    ['turning masking on for a name that is fine', 'API_KEY', false, 'secrets.masked.valueNotMaskable', false],
    ['editing the hosts of a masked secret', 'API_KEY', true, 'bad thing', false],
  ])('a refused delivery while %s', async (_case, name, masked, message, advised) => {
    const app = await mountForm({ mode: 'hosts', name, masked, hosts: ['api.example.com'] })
    app.setProps({ error: { field: 'deliveries', message: 'bad thing' } })
    await settle()
    expect(textOfId(app, 'secret-form-error')).toBe(message)
    expect(byId(app, 'secret-form-delivery-reserved') !== undefined).toBe(advised)
    if (advised) {
      // Its own words: the hosts form has no delivery to untick.
      expect(textOfId(app, 'secret-form-delivery-reserved')).toBe('secrets.masked.reservedName')
      expect(byId(app, 'secret-form-delivery-reserved')?.props.role).toBe('alert')
    }
    app.unmount()
  })

  test('the hosts form holds the hosts the secret has and sends only them', async () => {
    const app = await mountForm({ mode: 'hosts', name: 'API_KEY', masked: true, hosts: ['api.example.com', 'b.example.com'] })
    expect(byId(app, 'secret-form-value')).toBeUndefined()
    expect(valueOf(app, 'secret-form-hosts')).toBe('api.example.com\nb.example.com')
    expect(byId(app, 'secret-form-hosts')?.props['aria-describedby']).toBe('secret-hosts-hint secret-mask-limit')
    expect(app.text()).toContain('secrets.masked.limit')
    await type(app, 'secret-form-hosts', 'c.example.com')
    await submit(app)
    expect(onSubmit).toHaveBeenCalledWith({ maskHosts: ['c.example.com'] })
    app.unmount()
  })
})
