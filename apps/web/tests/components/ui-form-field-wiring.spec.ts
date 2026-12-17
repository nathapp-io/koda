/**
 * US-001: the shared form primitives (`components/ui/form/`) pair a label, its control and its
 * message, and mark the control invalid while an error is present.
 *
 * The probe fixture renders the four real primitives so each case is a real render, not a source
 * grep. The create-user cases mount `CreateUserDialog.vue` with the same real primitives, which is
 * the transitive seam a consumer gets for free.
 */
import { describe, expect, jest, test } from '@jest/globals'
import { defineComponent, h } from 'vue'
import { mountSfc, webFile, loadSfc } from '../helpers/mount-sfc'
import { uiStubs, enI18n } from '../helpers/fleet-harness'
import { byId, settle } from '../helpers/roles-dom'
import { useAdminUsers } from '../../composables/useAdminUsers'
import * as apiModule from '../../composables/useApi'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'

const probePath = webFile('tests', 'fixtures', 'form-field-probe.vue')
const createUserPath = webFile('components', 'CreateUserDialog.vue')

/** `FormItem.vue` is template-only (no script block), which the harness cannot compile — same tree. */
const FormItemStub = defineComponent({
  name: 'FormItem',
  setup(_props, { slots }) {
    return () => h('div', { class: 'space-y-2' }, slots.default?.())
  },
})

/** The real primitives — the subject of every case here. */
const realPrimitives = (): Record<string, unknown> => ({
  FormField: loadSfc(webFile('components', 'ui', 'form', 'FormField.vue')),
  FormItem: FormItemStub,
  FormLabel: loadSfc(webFile('components', 'ui', 'form', 'FormLabel.vue')),
  FormControl: loadSfc(webFile('components', 'ui', 'form', 'FormControl.vue')),
  FormMessage: loadSfc(webFile('components', 'ui', 'form', 'FormMessage.vue')),
})

/** `ui/input/Input.vue` forwards every attr to its `<input>`, so a stand-in must too. */
const InputStub = defineComponent({
  name: 'Input',
  props: { modelValue: { type: String, default: undefined } },
  emits: ['update:modelValue'],
  setup(props, { attrs, emit }) {
    return () => h('input', {
      ...attrs,
      value: props.modelValue,
      onInput: (event: Event) => emit('update:modelValue', (event.target as HTMLInputElement).value),
    })
  },
})

/**
 * radix-vue's SelectRoot renders a fragment, so attributes passed to it apply nowhere and Vue warns
 * about extraneous non-props attributes — which is why FormControl leaves it alone. This stand-in
 * has the same shape (a fragment root, attributes captured in `attrs`).
 */
interface SelectFake {
  Select: unknown
  attrs: () => Record<string, unknown>
}

function fakeSelectRoot(): SelectFake {
  let seen: Record<string, unknown> = {}
  const Select = defineComponent({
    name: 'Select',
    props: { modelValue: { type: String, default: undefined } },
    emits: ['update:modelValue', 'blur'],
    setup(_props, { attrs }) {
      seen = attrs as Record<string, unknown>
      return () => [h('div', { 'data-stub': 'select-trigger' }), h('div', { 'data-stub': 'select-content' })]
    },
  })
  return { Select, attrs: () => seen }
}

interface ProbeOptions {
  legacyError?: string
  childId?: string
}

function mountProbe(kind: string, over: ProbeOptions = {}) {
  const select = fakeSelectRoot()
  const app = mountSfc(probePath, {
    props: { kind, ...over },
    components: { ...uiStubs, ...realPrimitives(), Input: InputStub, Select: select.Select },
    globals: { useI18n: () => enI18n() },
  })
  return { app, select }
}

const inputs = (app: Mounted): FakeNode[] => app.find('input', byId(app, 'probe-form'))
const labels = (app: Mounted): FakeNode[] => app.find('label')
const messages = (app: Mounted): FakeNode[] => app.find('p')

describe('US-001 AC-1: a label names the control its FormField wired', () => {
  test('AC-1: in CreateUserDialog the email label for equals the email input id', async () => {
    const { app } = mountCreateUser(emptyApi())
    await settle()

    const form = byId(app, 'create-user-form')
    const email = app.find('input', form)[0] as FakeNode
    const emailLabel = app.find('label')[0] as FakeNode

    expect(typeof email.props.id).toBe('string')
    expect(email.props.id).not.toBe('')
    expect(emailLabel.props.for).toBe(email.props.id)
    // Every field gets its own id, so two labels never point at one control.
    const ids = app.find('input', form).map((input) => input.props.id)
    expect(new Set(ids).size).toBe(ids.length)
    app.unmount()
  })

  test('AC-1: the probe pairs its label with its control the same way', async () => {
    const { app } = mountProbe('explicit-id')
    await settle()

    expect(labels(app)[0]?.props.for).toBe(inputs(app)[0]?.props.id)
    app.unmount()
  })
})

describe('US-001 AC-2: FormField takes an explicit id', () => {
  test('AC-2: FormField given id="user-email" renders its control and label with that id', async () => {
    const { app } = mountProbe('explicit-id')
    await settle()

    expect(inputs(app)[0]?.props.id).toBe('user-email')
    expect(labels(app)[0]?.props.for).toBe('user-email')
    app.unmount()
  })
})

describe('US-001 AC-3, AC-4: the control follows the error state', () => {
  test('AC-3: with an error the control is aria-invalid and described by the message element', async () => {
    const { app } = mountCreateUser(emptyApi())
    await settle()

    const form = byId(app, 'create-user-form')
    await submitForm(form)
    await settle()

    const email = app.find('input', form)[0] as FakeNode
    const message = messages(app).find((node) => node.props.id === `${String(email.props.id)}-message`)

    expect(email.props['aria-invalid']).toBe('true')
    expect(message).toBeDefined()
    expect(email.props['aria-describedby']).toBe(message?.props.id)
    app.unmount()
  })

  test('AC-4: with no error the control carries neither aria-invalid nor aria-describedby', async () => {
    const { app } = mountCreateUser(emptyApi())
    await settle()

    const email = app.find('input', byId(app, 'create-user-form'))[0] as FakeNode
    expect(email.props['aria-invalid']).toBeUndefined()
    expect(email.props['aria-describedby']).toBeUndefined()
    // The id the label points at is still there: only the error attributes are conditional.
    expect(typeof email.props.id).toBe('string')
    app.unmount()
  })
})

describe('US-001 AC-5: the message identifies itself', () => {
  test('AC-5: FormMessage renders role="alert" and the field id followed by -message', async () => {
    const { app } = mountCreateUser(emptyApi())
    await settle()

    const form = byId(app, 'create-user-form')
    await submitForm(form)
    await settle()

    const fields = app.find('input', form)
    const wired = fields.map((field) => {
      const id = `${String(field.props.id)}-message`
      return messages(app).find((node) => node.props.id === id)
    })

    for (const [index, message] of wired.entries()) {
      expect(message).toBeDefined()
      expect(message?.props.role).toBe('alert')
      expect(message?.props.id).toBe(`${String(fields[index]?.props.id)}-message`)
    }
    expect(wired).toHaveLength(3)
    app.unmount()
  })
})

describe('US-001 AC-6: outside a FormField nothing changes', () => {
  test('AC-6: the three primitives render without for, id or aria attributes', async () => {
    const { app } = mountProbe('bare', { legacyError: 'Loose error' })
    await settle()

    expect(labels(app)[0]?.props.for).toBeUndefined()
    const loose = inputs(app)[0] as FakeNode
    expect(loose.props.id).toBeUndefined()
    expect(loose.props['aria-invalid']).toBeUndefined()
    expect(loose.props['aria-describedby']).toBeUndefined()

    // The message still shows the string `errorMessage` it was given, as it always did, unnamed.
    const message = messages(app)[0] as FakeNode
    expect(app.textOf(message)).toBe('Loose error')
    expect(message.props.id).toBeUndefined()
    expect(message.props.role).toBeUndefined()
    app.unmount()
  })

  test('AC-6: a bare FormMessage with no error renders nothing and does not throw', async () => {
    const { app } = mountProbe('bare')
    await settle()

    expect(messages(app)).toHaveLength(0)
    app.unmount()
  })
})

describe('US-001 AC-7: a consumer attribute always wins', () => {
  test('AC-7: an own id, aria-describedby and label for survive an error in the field', async () => {
    const { app } = mountProbe('own-attributes')
    await settle()

    const control = inputs(app)[0] as FakeNode
    // The probe's schema fails on mount, so the field really does carry an error.
    expect(messages(app)).toHaveLength(1)
    expect(control.props.id).toBe('x')
    expect(control.props['aria-describedby']).toBe('y')
    expect(labels(app)[0]?.props.for).toBe('x')
    app.unmount()
  })
})

describe('US-001 AC-15: FormControl leaves the Select root and an unwired slot alone', () => {
  test('AC-15: a Select child gets no id or aria attributes and Vue does not warn', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { app, select } = mountProbe('select')
    await settle()

    expect(messages(app)).toHaveLength(1)
    expect(select.attrs()).toEqual({})
    expect(warn.mock.calls.flat().join(' ')).not.toContain('Extraneous non-props attributes')
    warn.mockRestore()
    app.unmount()
  })

  test('AC-15 (control): the same Select does warn when the consumer passes an attribute', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { app, select } = mountProbe('select', { childId: 'own-id' })
    await settle()

    expect(select.attrs().id).toBe('own-id')
    expect(warn.mock.calls.flat().join(' ')).toContain('Extraneous non-props attributes')
    warn.mockRestore()
    app.unmount()
  })

  test('AC-15: :wire="false" renders the child without added id or aria attributes', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { app } = mountProbe('unwired')
    await settle()

    const control = inputs(app)[0] as FakeNode
    expect(messages(app)).toHaveLength(1)
    expect(control.props.id).toBeUndefined()
    expect(control.props['aria-invalid']).toBeUndefined()
    expect(control.props['aria-describedby']).toBeUndefined()
    expect(warn.mock.calls.flat().join(' ')).not.toContain('Extraneous non-props attributes')
    warn.mockRestore()
    app.unmount()
  })
})

interface FakeApi {
  get: jest.Mock
  post: jest.Mock
  patch: jest.Mock
  delete: jest.Mock
}

function emptyApi(): FakeApi {
  return {
    get: jest.fn(async () => ({ records: [] })),
    post: jest.fn(async () => ({ id: 'u1', email: 'a@b.c', name: 'A', role: 'MEMBER' })),
    patch: jest.fn(),
    delete: jest.fn(),
  }
}

/** CreateUserDialog with the real primitives and a focus helper spy. */
function mountCreateUser(api: FakeApi) {
  const focus = { focusFirstInvalid: jest.fn(() => false), focusById: jest.fn(() => false) }
  const toast = { success: jest.fn(), error: jest.fn() }
  ;(globalThis as Record<string, unknown>).useApi = () => ({ $api: api })
  const app = mountSfc(createUserPath, {
    props: { open: true },
    components: { ...uiStubs, ...realPrimitives(), Input: InputStub },
    alias: { '~/composables/useApi': apiModule, '~/lib/focus-target': focus },
    globals: { useI18n: () => enI18n(), useAppToast: () => toast, useAdminUsers: useAdminUsers as unknown },
  })
  return { app, api, focus }
}

function submitForm(form: FakeNode): Promise<void> {
  return (form.props.onSubmit as (event: { preventDefault: () => undefined }) => Promise<void>)({ preventDefault: () => undefined })
}

describe('US-001 AC-11, AC-12: a blank create-user submission marks every field and moves focus', () => {
  test('AC-11: blank submit sends no request and focuses the first invalid control', async () => {
    const { app, api, focus } = mountCreateUser(emptyApi())
    await settle()

    const form = byId(app, 'create-user-form')
    await submitForm(form)
    await settle()

    expect(api.post).not.toHaveBeenCalled()
    expect(focus.focusFirstInvalid).toHaveBeenCalledTimes(1)
    // The fake renderer's records are not stable across a re-render, so the form is named by its
    // tag and test id rather than by identity.
    const target = focus.focusFirstInvalid.mock.calls[0]?.[0] as FakeNode | undefined
    expect(target?.tag).toBe('form')
    expect(target?.props['data-testid']).toBe('create-user-form')
    app.unmount()
  })

  test('AC-12: blank submit renders aria-invalid="true" on the email, name and password inputs', async () => {
    const { app } = mountCreateUser(emptyApi())
    await settle()

    const form = byId(app, 'create-user-form')
    await submitForm(form)
    await settle()

    const fields = app.find('input', form)
    expect(fields).toHaveLength(3)
    for (const field of fields) {
      expect(field.props['aria-invalid']).toBe('true')
      expect(typeof field.props['aria-describedby']).toBe('string')
    }
    app.unmount()
  })
})
