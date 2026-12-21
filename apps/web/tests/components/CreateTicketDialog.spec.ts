import { describe, test, expect, jest } from '@jest/globals'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { nextTick, reactive, ref } from 'vue'
import { requestFingerprint, useHeldRequests } from '~/composables/useHeldRequests'
import { inboxHref } from '~/lib/approval-requests'
import type { ApprovalRequestSummary } from '~/lib/approval-requests'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'

const webDir = join(__dirname, '../..')
const dialogPath = join(webDir, 'components', 'CreateTicketDialog.vue')

// ──────────────────────────────────────────────────────────────────────────────
// File existence
// ──────────────────────────────────────────────────────────────────────────────

describe('US-004-3: CreateTicketDialog.vue exists', () => {
  test('file is present at components/CreateTicketDialog.vue', () => {
    expect(existsSync(dialogPath)).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC1 — Dialog component with open prop / v-model:open for visibility control
// ──────────────────────────────────────────────────────────────────────────────

describe('US-004-3 AC1: CreateTicketDialog uses Dialog component with open prop', () => {
  test('source imports or uses Dialog', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    expect(source).toContain('Dialog')
  })

  test('source uses DialogContent', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    expect(source).toContain('DialogContent')
  })

  test('source uses DialogHeader and DialogTitle', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    expect(source).toContain('DialogHeader')
    expect(source).toContain('DialogTitle')
  })

  test('source accepts an open prop to control visibility', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    const hasOpenProp =
      source.includes(':open="open"') ||
      source.includes(':open="modelValue"') ||
      source.includes("open: Boolean") ||
      source.includes('open: {') ||
      (source.includes('defineProps') && source.includes('open'))
    expect(hasOpenProp).toBe(true)
  })

  test('source supports v-model:open or update:open emission', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    const hasUpdateOpen =
      source.includes("update:open") ||
      source.includes("update:modelValue") ||
      source.includes("'open'")
    expect(hasUpdateOpen).toBe(true)
  })
})

describe('US-004-3 AC1: CreateTicketDialog accepts projectSlug prop', () => {
  test('source defines a projectSlug prop', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    expect(source).toContain('projectSlug')
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC2 — VeeValidate + Zod form validation
// ──────────────────────────────────────────────────────────────────────────────

describe('US-004-3 AC2: Form uses VeeValidate with toTypedSchema wrapping a Zod schema', () => {
  test('source imports useForm from vee-validate', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    expect(source).toContain('useForm')
    expect(source).toContain('vee-validate')
  })

  test('source imports toTypedSchema from ~/lib/zod-vee-adapter', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    expect(source).toContain('toTypedSchema')
    expect(source).toContain('~/lib/zod-vee-adapter')
  })

  test('source uses toTypedSchema wrapping a z.object', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    expect(source).toContain('toTypedSchema(')
    expect(source).toContain('z.object(')
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC3 — title field validates as z.string().min(3)
// ──────────────────────────────────────────────────────────────────────────────

describe('US-004-3 AC3: title field validates as z.string().min(3)', () => {
  test('source has title field in Zod schema', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    expect(source).toMatch(/title\s*:\s*z\.string\(\)/)
  })

  test('source applies .min(3) validation on title', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    expect(source).toMatch(/title\s*:\s*z\.string\(\)\.min\s*\(\s*3/)
  })

  test('source renders a title input field', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    const hasTitleInput =
      source.includes('name="title"') ||
      source.includes("name='title'")
    expect(hasTitleInput).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC4 — type field is a Select with BUG and ENHANCEMENT options
// ──────────────────────────────────────────────────────────────────────────────

describe('US-004-3 AC4: type field is a Select with BUG and ENHANCEMENT options', () => {
  test('source has type field in Zod schema', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    const hasTypeField =
      source.includes("type: z.enum") ||
      source.includes("type: z.string()")
    expect(hasTypeField).toBe(true)
  })

  test('source includes BUG as a selectable option', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    expect(source).toContain('BUG')
  })

  test('source includes ENHANCEMENT as a selectable option', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    expect(source).toContain('ENHANCEMENT')
  })

  test('source uses the dialog-safe FleetNativeSelect for the type field (D137)', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    expect(source).toContain('FleetNativeSelect')
    expect(source).toContain('typeOptions')
  })

  test('source renders type Select field with FormField wrapper', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    const hasTypeFormField =
      source.includes('name="type"') ||
      source.includes("name='type'")
    expect(hasTypeFormField).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC5 — priority field is a Select defaulting to MEDIUM
// ──────────────────────────────────────────────────────────────────────────────

describe('US-004-3 AC5: priority field is a Select defaulting to MEDIUM', () => {
  test('source has priority field in Zod schema', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    const hasPriorityField =
      source.includes("priority: z.enum") ||
      source.includes("priority: z.string()")
    expect(hasPriorityField).toBe(true)
  })

  test('source sets MEDIUM as the default priority', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    const hasMediumDefault =
      source.includes(".default('MEDIUM')") ||
      source.includes('.default("MEDIUM")') ||
      (source.includes('MEDIUM') && source.includes('default'))
    expect(hasMediumDefault).toBe(true)
  })

  test('source renders priority Select field with FormField wrapper', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    const hasPriorityFormField =
      source.includes('name="priority"') ||
      source.includes("name='priority'")
    expect(hasPriorityFormField).toBe(true)
  })

  test('source includes LOW, MEDIUM, HIGH, CRITICAL priority options', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    expect(source).toContain('LOW')
    expect(source).toContain('MEDIUM')
    expect(source).toContain('HIGH')
    expect(source).toContain('CRITICAL')
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC6 — description field is an optional MarkdownEditor
// ──────────────────────────────────────────────────────────────────────────────

describe('US-004-3 AC6: description field is an optional MarkdownEditor', () => {
  test('source has an optional description field in Zod schema', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    const hasOptionalDescription =
      source.includes('description: z.string().optional()') ||
      source.includes('description: z.string().min(0)') ||
      source.match(/description\s*:\s*z\.string\(\)\.optional\(\)/) !== null ||
      (source.includes('description') && source.includes('optional()'))
    expect(hasOptionalDescription).toBe(true)
  })

  test('source uses MarkdownEditor component for description field', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    expect(source).toContain('MarkdownEditor')
  })

  test('source renders description field with FormField wrapper', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    const hasDescriptionFormField =
      source.includes('name="description"') ||
      source.includes("name='description'")
    expect(hasDescriptionFormField).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC7 — Successful POST emits 'created' and shows success toast
// ──────────────────────────────────────────────────────────────────────────────

describe("US-004-3 AC7: successful POST emits 'created' and shows success toast", () => {
  test('source accesses toast from useAppToast helper', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    expect(source).toContain('useAppToast(')
  })

  test('source calls toast.success on successful create', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    expect(source).toContain('toast.success(')
  })

  test("source emits 'created' event on success", () => {
    const source = readFileSync(dialogPath, 'utf-8')
    const hasEmitCreated =
      source.includes("emit('created'") ||
      source.includes('emit("created"')
    expect(hasEmitCreated).toBe(true)
  })

  test("source defines 'created' in defineEmits", () => {
    const source = readFileSync(dialogPath, 'utf-8')
    expect(source).toContain('defineEmits')
    const hasCreatedEvent =
      source.includes("'created'") ||
      source.includes('"created"')
    expect(hasCreatedEvent).toBe(true)
  })

  test('source POSTs to /projects/${slug}/tickets via useApi', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    expect(source).toContain('useApi')
    const hasTicketPost =
      source.includes('$api.post') &&
      (source.includes('/tickets') || source.includes('projectSlug') || source.includes('slug'))
    expect(hasTicketPost).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC8 — API error shows error toast
// ──────────────────────────────────────────────────────────────────────────────

describe('US-004-3 AC8: API error shows error toast', () => {
  test('source calls toast.error on failed create', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    expect(source).toContain('toast.error(')
  })

  test('source has try/catch error handling around API call', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    const hasTryCatch = source.includes('try {') || source.includes('try{')
    const hasCatchCallback = source.includes('.catch(')
    expect(hasTryCatch || hasCatchCallback).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// Quality — no console.log
// ──────────────────────────────────────────────────────────────────────────────

describe('US-004-3: CreateTicketDialog.vue has no console.log statements', () => {
  test('source does not contain console.log', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    expect(source).not.toContain('console.log')
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// US-003: Form reset after successful submission
// ──────────────────────────────────────────────────────────────────────────────

describe('US-003 AC1: resetForm() is called on successful submit for title field', () => {
  test('source destructures resetForm from useForm()', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    const hasResetFormDestructured = source.includes('resetForm')
    expect(hasResetFormDestructured).toBe(true)
  })

  test('source calls resetForm() after successful API call', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    // Check that resetForm is called after the API post succeeds
    const hasResetFormCall = source.includes('resetForm()')
    expect(hasResetFormCall).toBe(true)
  })
})

describe('US-003 AC2: resetForm() is called on successful submit for type field', () => {
  test('source calls resetForm() which resets type field', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    const hasResetFormCall = source.includes('resetForm()')
    expect(hasResetFormCall).toBe(true)
  })
})

describe('US-003 AC3: resetForm() is called on successful submit for priority field', () => {
  test('source calls resetForm() which resets priority to MEDIUM', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    const hasResetFormCall = source.includes('resetForm()')
    expect(hasResetFormCall).toBe(true)
  })
})

describe('US-003 AC4: resetForm() is called on successful submit for description field', () => {
  test('source calls resetForm() which resets description field', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    const hasResetFormCall = source.includes('resetForm()')
    expect(hasResetFormCall).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// US-001 AC1 — type Select has BUG, ENHANCEMENT, TASK, QUESTION options
// ──────────────────────────────────────────────────────────────────────────────

describe('US-001 AC1: type Select has BUG, ENHANCEMENT, TASK, QUESTION options', () => {
  test('source includes TASK as a selectable option', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    expect(source).toContain('TASK')
  })

  test('source includes QUESTION as a selectable option', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    expect(source).toContain('QUESTION')
  })

  test('type native select offers the 4 ticket types', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    const typeOptionCount = (source.match(/value: '(?:BUG|ENHANCEMENT|TASK|QUESTION)'/g) || []).length
    expect(typeOptionCount).toBe(4)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// US-001 AC2 — type field uses z.enum with all 4 types
// ──────────────────────────────────────────────────────────────────────────────

describe('US-001 AC2: type field uses z.enum with all 4 allowed types', () => {
  test('type field uses z.enum (not z.string with refine)', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    const hasEnumNotRefine = source.includes('type: z.enum(')
    expect(hasEnumNotRefine).toBe(true)
  })

  test('type z.enum includes BUG', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    expect(source).toMatch(/type:\s*z\.enum\(\s*\[\s*['"]BUG['"]/)
  })

  test('type z.enum includes ENHANCEMENT', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    expect(source).toMatch(/z\.enum\(\s*\[\s*['"]BUG['"]\s*,\s*['"]ENHANCEMENT['"]/)
  })

  test('type z.enum includes TASK', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    expect(source).toMatch(/z\.enum\(\s*\[\s*['"]BUG['"]\s*,\s*['"]ENHANCEMENT['"]\s*,\s*['"]TASK['"]/)
  })

  test('type z.enum includes QUESTION', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    expect(source).toMatch(/z\.enum\(\s*\[\s*['"]BUG['"]\s*,\s*['"]ENHANCEMENT['"]\s*,\s*['"]TASK['"]\s*,\s*['"]QUESTION['"]/)
  })

  test('type validation does NOT use .refine() pattern', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    const hasRefinePattern = source.includes('.refine(') && source.includes('[\'BUG\', \'ENHANCEMENT\']')
    expect(hasRefinePattern).toBe(false)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// US-001 AC4 — invalid type is blocked by validation
// ──────────────────────────────────────────────────────────────────────────────

describe('US-001 AC4: invalid type value is blocked by z.enum validation', () => {
  test('type z.enum rejects empty string (not in enum)', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    const hasEnumWithEmptyRejection = source.includes('z.enum(')
    expect(hasEnumWithEmptyRejection).toBe(true)
  })

  test('type field has required validation', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    expect(source).toMatch(/type:\s*z\.enum\(/)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// US-001 AC5 — i18n keys exist for TASK and QUESTION ticket types
// ──────────────────────────────────────────────────────────────────────────────

describe('US-001 AC5: i18n keys exist for TASK and QUESTION ticket types', () => {
  const enPath = join(webDir, 'i18n', 'locales', 'en.json')
  const zhPath = join(webDir, 'i18n', 'locales', 'zh.json')

  test('en.json has tickets.type.TASK key', () => {
    const en = JSON.parse(readFileSync(enPath, 'utf-8'))
    expect(en.tickets?.type?.TASK).toBeDefined()
    expect(typeof en.tickets.type.TASK).toBe('string')
    expect(en.tickets.type.TASK.length).toBeGreaterThan(0)
  })

  test('en.json has tickets.type.QUESTION key', () => {
    const en = JSON.parse(readFileSync(enPath, 'utf-8'))
    expect(en.tickets?.type?.QUESTION).toBeDefined()
    expect(typeof en.tickets.type.QUESTION).toBe('string')
    expect(en.tickets.type.QUESTION.length).toBeGreaterThan(0)
  })

  test('zh.json has tickets.type.TASK key', () => {
    const zh = JSON.parse(readFileSync(zhPath, 'utf-8'))
    expect(zh.tickets?.type?.TASK).toBeDefined()
    expect(typeof zh.tickets.type.TASK).toBe('string')
    expect(zh.tickets.type.TASK.length).toBeGreaterThan(0)
  })

  test('zh.json has tickets.type.QUESTION key', () => {
    const zh = JSON.parse(readFileSync(zhPath, 'utf-8'))
    expect(zh.tickets?.type?.QUESTION).toBeDefined()
    expect(typeof zh.tickets.type.QUESTION).toBe('string')
    expect(zh.tickets.type.QUESTION.length).toBeGreaterThan(0)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// US-004 AC2 — onSubmit catch uses extractApiError, not instanceof Error
// ──────────────────────────────────────────────────────────────────────────────

describe('US-004 AC2: CreateTicketDialog onSubmit catch uses extractApiError', () => {
  test('source imports extractApiError from ~/composables/useApi', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    const hasImport =
      source.includes('extractApiError') &&
      (source.includes('useApi') || source.includes('composables/useApi'))
    expect(hasImport).toBe(true)
  })

  test('source calls extractApiError(error) in onSubmit catch block', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    expect(source).toContain('extractApiError(')
  })

  test('source does not use inferior instanceof Error pattern in catch block', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    // The old pattern: error instanceof Error ? error.message : fallback
    const hasInferiorPattern = source.includes('instanceof Error ? error.message')
    expect(hasInferiorPattern).toBe(false)
  })

  test('toast.error is called with extractApiError result on submit failure', () => {
    const source = readFileSync(dialogPath, 'utf-8')
    const hasExtractBeforeToast =
      source.includes('extractApiError(') &&
      source.includes('toast.error(')
    expect(hasExtractBeforeToast).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// US-001 — the create route is approval-gated: a 202 answer is not a created ticket
// ──────────────────────────────────────────────────────────────────────────────

/**
 * The body `ApprovalPendingFilter` answers an approval-gated create with (HTTP 202), already unwrapped by
 * `useApi`: the real `ApprovalRequestSummaryDto` shape, not a marker made up for the test.
 */
const pendingCreate = (id = 'approval-ticket.create'): ApprovalRequestSummary => ({
  id,
  permissionKey: 'ticket.create',
  projectId: 'p1',
  actorType: 'USER',
  actorId: 'u1',
  onBehalfOfType: null,
  onBehalfOfId: null,
  origin: 'rest',
  redeem: false,
  requiredMode: 'human',
  status: 'pending',
  satisfiedBy: null,
  approverType: null,
  approverId: null,
  expiresAt: '2026-11-25T00:10:00.000Z',
  decidedAt: null,
  settledAt: null,
  createdAt: '2026-11-25T00:00:00.000Z',
})

/** The created ticket the same route answers once policy lets the write through (HTTP 201). */
const createdTicket = { id: 'ticket-1', ref: 'REVIEW-1', title: 'Proof ticket', type: 'BUG', priority: 'MEDIUM', status: 'CREATED' }

/**
 * Mounts the real dialog with valid form values (`useForm` is the only double, because the harness cannot
 * drive vee-validate's field state) and returns a submit that runs the component's own handler.
 */
function mountDialog(answer: () => Promise<unknown>) {
  useHeldRequests().release('ticket.create:review')
  const values = reactive({ title: 'Proof ticket', type: 'BUG', priority: 'MEDIUM', description: '' })
  const toasts = toastRecorder()
  const post = jest.fn(answer)
  const resetForm = jest.fn()
  const app = mountSfc(webFile('components', 'CreateTicketDialog.vue'), {
    props: { open: true, projectSlug: 'review' },
    components: uiStubs,
    globals: {
      useApi: () => ({ $api: { post } }),
      useI18n: () => enI18n(),
      useAppToast: () => toasts,
    },
    alias: {
      '~/components/MarkdownEditor.vue': { __esModule: true, default: { name: 'MarkdownEditorStub', template: '<div data-stub="markdown-editor" />' } },
      '~/composables/useHeldRequests': { useHeldRequests, requestFingerprint },
      'vee-validate': {
        useForm: () => ({
          handleSubmit: (run: (formValues: unknown) => Promise<void>) => () => run(values),
          values,
          isSubmitting: ref(false),
          resetForm,
        }),
      },
    },
  })
  const submit = async (): Promise<void> => {
    const form = app.one('form')
    if (form === undefined) throw new Error('the dialog rendered no form')
    await (form.props.onSubmit as () => Promise<void>)()
    await Promise.resolve()
  }
  return { app, post, toasts, resetForm, values, submit }
}

describe('US-001 AC-1, AC-4, AC-5, AC-6: a create that waits for approval', () => {
  test('AC-1: the pending feedback names the returned request id', async () => {
    const m = mountDialog(async () => pendingCreate())
    await m.submit()

    expect(m.post).toHaveBeenCalledTimes(1)
    expect(m.toasts.successes).toHaveLength(1)
    expect(m.toasts.successes[0]).toContain('approval-ticket.create')
    expect(m.toasts.errors).toEqual([])
    m.app.unmount()
  })

  test('AC-4: the dialog stays open with its populated form', async () => {
    const m = mountDialog(async () => pendingCreate())
    await m.submit()

    // No close request and no form reset: the ticket was not created, so the input is not thrown away.
    expect(m.app.emitted('update:open')).toEqual([])
    expect(m.resetForm).not.toHaveBeenCalled()
    m.app.unmount()
  })

  test('AC-5: no created event is emitted', async () => {
    const m = mountDialog(async () => pendingCreate())
    await m.submit()

    expect(m.app.emitted('created')).toEqual([])
    m.app.unmount()
  })

  test('AC-6: the created-ticket success toast is not among the toasts', async () => {
    const m = mountDialog(async () => pendingCreate())
    await m.submit()

    expect(m.toasts.successes).not.toContain('Ticket created successfully')
    m.app.unmount()
  })
})

describe('US-002: held create behavior', () => {
  test('AC-1/2/4: unchanged pending values disable and block another submit, with inbox link', async () => {
    const m = mountDialog(async () => pendingCreate('request-create'))
    await m.submit()
    const button = m.app.find('x-stub-stub').find(node => node.props['data-stub'] === 'button' && node.props.type === 'submit')
    expect(button?.props.disabled).toBe(true)
    expect(m.app.find('x-stub-stub').find(node => node.props['data-stub'] === 'nuxt-link')?.props.to).toBe(inboxHref('review', 'request-create'))
    await m.submit() // same handler used by Enter submission
    expect(m.post).toHaveBeenCalledTimes(1)
    m.app.unmount()
  })

  test('AC-3: changing title enables create again', async () => {
    const m = mountDialog(async () => pendingCreate('request-create-edit'))
    await m.submit()
    m.values.title = 'Changed ticket'
    await nextTick()
    const button = m.app.find('x-stub-stub').find(node => node.props['data-stub'] === 'button' && node.props.type === 'submit')
    expect(button?.props.disabled).toBe(false)
    m.app.unmount()
  })

  test('AC-12/13: rejected create shows extracted error and leaves no hold', async () => {
    const m = mountDialog(async () => { throw new Error('create rejected') })
    await m.submit()
    expect(m.toasts.errors).toContain('create rejected')
    expect(useHeldRequests().held('ticket.create:review')).toBeNull()
    m.app.unmount()
  })
})

describe('US-001 AC-11: the executed create answer still creates the ticket', () => {
  test('AC-11: an executed 201 response emits created and closes the dialog', async () => {
    const m = mountDialog(async () => createdTicket)
    await m.submit()

    expect(m.app.emitted('created')).toEqual([[]])
    expect(m.app.emitted('update:open')).toEqual([[false]])
    expect(m.toasts.successes).toEqual(['Ticket created successfully'])
    expect(m.toasts.errors).toEqual([])
    expect(m.resetForm).toHaveBeenCalledTimes(1)
    m.app.unmount()
  })
})
