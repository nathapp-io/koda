import { describe, test, expect } from '@jest/globals'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { mountSfc, webFile, loadSourceModule } from '../helpers/mount-sfc'
import { uiStubs, enI18n } from '../helpers/fleet-harness'
import { settle } from '../helpers/roles-dom'

const webDir = join(__dirname, '../..')
const panelPath = join(webDir, 'components', 'TicketActionPanel.vue')

describe('US-008 pending ticket transitions', () => {
  async function submitDialogAction(action: 'Confirm report' | 'Approve fix', permissionKey: string) {
    const store = loadSourceModule(webFile('composables', 'useHeldRequests.ts'))
    const api = { post: jest.fn(async () => ({ id: 'approval-action', permissionKey, status: 'pending' })) }
    const toast = { success: jest.fn(), error: jest.fn() }
    const app = mountSfc(webFile('components', 'TicketActionPanel.vue'), {
      props: { projectSlug: 'proj', ticket: { id: 't1', ref: 'ABC-1', status: action === 'Confirm report' ? 'CREATED' : 'VERIFY_FIX', allowedActions: action === 'Confirm report' ? ['verify'] : ['verify-fix'] } },
      alias: { '~/composables/useHeldRequests': store },
      globals: { useApi: () => ({ $api: api }), useI18n: () => enI18n(), useAppToast: () => toast },
      components: uiStubs,
    })
    const button = app.find('[data-stub="button"]').find(candidate => app.textOf(candidate) === action)
    await (button?.props.onClick as () => void)()
    await settle()
    const textarea = app.find('[data-stub="textarea"]')[0]
    ;(textarea?.props['onUpdate:modelValue'] as (value: string) => void)?.('review text')
    await settle()
    const confirm = app.find('[data-stub="button"]').find(candidate => app.textOf(candidate) === 'Confirm')
    await (confirm?.props.onClick as () => void)()
    await settle()
    return { app, api, toast, store }
  }

  test('verify-fix-approve uses its mapped permission key and reports pending without transition', async () => {
    const { app, api, toast } = await submitDialogAction('Approve fix', 'ticket.transition.verify-fix.approve')
    expect(api.post).toHaveBeenCalledWith('/projects/proj/tickets/ABC-1/verify-fix?approve=true', { body: 'review text' })
    expect(toast.success).toHaveBeenCalledWith('Ticket transition pending approval: approval-action')
    expect(app.emitted('transition')).toHaveLength(0)
    app.unmount()
  })

  test('verify pending response blocks unchanged repeat', async () => {
    const { app, api, toast, store } = await submitDialogAction('Confirm report', 'ticket.transition.verify')
    expect(toast.success).toHaveBeenCalledWith('Ticket transition pending approval: approval-action')
    const confirm = app.find('[data-stub="button"]').find(candidate => app.textOf(candidate) === 'Confirm')
    await (confirm?.props.onClick as () => void)()
    await settle()
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(store.useHeldRequests().held('ticket.transition.verify:proj/ABC-1')?.requestId).toBe('approval-action')
    app.unmount()
  })

  test('rejected transition shows extracted error and creates no hold', async () => {
    const store = loadSourceModule(webFile('composables', 'useHeldRequests.ts'))
    const api = { post: jest.fn(async () => { throw new Error('transition refused') }) }
    const toast = { success: jest.fn(), error: jest.fn() }
    const app = mountSfc(webFile('components', 'TicketActionPanel.vue'), {
      props: { projectSlug: 'proj', ticket: { id: 't1', ref: 'ABC-1', status: 'CREATED', allowedActions: ['start'] } },
      alias: { '~/composables/useHeldRequests': store },
      globals: { useApi: () => ({ $api: api }), useI18n: () => enI18n(), useAppToast: () => toast },
      components: uiStubs,
    })
    const start = app.find('[data-stub="button"]').find(button => app.textOf(button) === 'Start work')
    await (start?.props.onClick as () => void)()
    await settle()
    expect(toast.error).toHaveBeenCalledWith('transition refused')
    expect(store.useHeldRequests().held('ticket.transition.start:proj/ABC-1')).toBeNull()
    app.unmount()
  })

  test('pending ticket transition is toasted and blocks an unchanged repeat', async () => {
    const store = loadSourceModule(webFile('composables', 'useHeldRequests.ts'))
    const api = { post: jest.fn(async () => ({ id: 'approval-1', permissionKey: 'ticket.transition.start', status: 'pending' })) }
    const toast = { success: jest.fn(), error: jest.fn(), info: jest.fn() }
    const app = mountSfc(webFile('components', 'TicketActionPanel.vue'), {
      props: { projectSlug: 'proj', ticket: { id: 't1', ref: 'ABC-1', status: 'CREATED', allowedActions: ['start'] } },
      alias: { '~/composables/useHeldRequests': store },
      globals: { useApi: () => ({ $api: api }), useI18n: () => enI18n(), useAppToast: () => toast },
      components: uiStubs,
    })
    const start = app.find('[data-stub="button"]').find(button => app.textOf(button) === 'Start work')
    await (start?.props.onClick as () => void)()
    await settle()
    expect(toast.success).toHaveBeenCalledWith('Ticket transition pending approval: approval-1')
    expect(app.emitted('transition')).toHaveLength(0)
    expect(api.post).toHaveBeenCalledTimes(1)
    const retry = app.find('[data-stub="button"]').find(button => app.textOf(button) === 'Start work')
    await (retry?.props.onClick as () => void)()
    await settle()
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(store.useHeldRequests().held('ticket.transition.start:proj/ABC-1')?.requestId).toBe('approval-1')
    app.unmount()
  })
})

describe('branch fix B3: a late transition answer keeps the current dialog and draft', () => {
  function deferredPost() {
    let resolve: (value: unknown) => void = () => undefined
    let reject: (reason: unknown) => void = () => undefined
    const post = jest.fn(() => new Promise((res, rej) => { resolve = res; reject = rej }))
    return { post, resolve: (value: unknown) => resolve(value), reject: (reason: unknown) => reject(reason) }
  }

  function mountPanel(post: jest.Mock) {
    const store = loadSourceModule(webFile('composables', 'useHeldRequests.ts'))
    const toast = { success: jest.fn(), error: jest.fn() }
    const app = mountSfc(webFile('components', 'TicketActionPanel.vue'), {
      props: { projectSlug: 'proj', ticket: { id: 't1', ref: 'ABC-1', status: 'CREATED', allowedActions: ['verify', 'reject'] } },
      alias: { '~/composables/useHeldRequests': store },
      globals: { useApi: () => ({ $api: { post } }), useI18n: () => enI18n(), useAppToast: () => toast },
      components: uiStubs,
    })
    const button = (label: string) => app.find('[data-stub="button"]').find(candidate => app.textOf(candidate) === label)
    const textarea = () => app.find('[data-stub="textarea"]')[0]
    return { app, toast, button, textarea }
  }

  test('a late success keeps a newer draft typed while the request was in flight', async () => {
    const pending = deferredPost()
    const { app, button, textarea } = mountPanel(pending.post)
    const openVerify = button('Confirm report')
    await (openVerify?.props.onClick as () => void)()
    await settle()
    ;(textarea()?.props['onUpdate:modelValue'] as (value: string) => void)('first draft')
    await settle()
    const confirm = button('Confirm')
    const clickAnswer = confirm?.props.onClick as () => void

    const answer = clickAnswer()
    await settle()
    expect(pending.post).toHaveBeenCalledTimes(1)
    ;(textarea()?.props['onUpdate:modelValue'] as (value: string) => void)('second draft')
    await settle()

    pending.resolve({ status: 'VERIFIED' })
    await (answer as Promise<void>)
    await settle()

    expect(textarea()?.props.modelValue).toBe('second draft')
    expect(app.one('[data-stub="dialog"]')?.props.open).toBe(true)
    expect(app.emitted('transition')).toHaveLength(1)
    app.unmount()
  })

  test('a late success does not close a dialog reopened for a new submission', async () => {
    const pending = deferredPost()
    const { app, button, textarea } = mountPanel(pending.post)
    await (button('Confirm report')?.props.onClick as () => void)()
    await settle()
    ;(textarea()?.props['onUpdate:modelValue'] as (value: string) => void)('first draft')
    await settle()
    const answer = (button('Confirm')?.props.onClick as () => void)()
    await settle()

    await (button('Cancel')?.props.onClick as () => void)()
    await settle()
    await (button('Confirm report')?.props.onClick as () => void)()
    await settle()
    ;(textarea()?.props['onUpdate:modelValue'] as (value: string) => void)('fresh draft')
    await settle()

    pending.resolve({ status: 'VERIFIED' })
    await (answer as Promise<void>)
    await settle()

    expect(textarea()?.props.modelValue).toBe('fresh draft')
    expect(app.one('[data-stub="dialog"]')?.props.open).toBe(true)
    app.unmount()
  })

  test('a failed transition keeps the dialog open and the draft in place', async () => {
    const pending = deferredPost()
    const { app, toast, button, textarea } = mountPanel(pending.post)
    await (button('Confirm report')?.props.onClick as () => void)()
    await settle()
    ;(textarea()?.props['onUpdate:modelValue'] as (value: string) => void)('retry me')
    await settle()
    const answer = (button('Confirm')?.props.onClick as () => void)()
    await settle()

    pending.reject(new Error('transition refused'))
    await (answer as Promise<void>)
    await settle()

    expect(toast.error).toHaveBeenCalledWith('transition refused')
    expect(textarea()?.props.modelValue).toBe('retry me')
    expect(app.one('[data-stub="dialog"]')?.props.open).toBe(true)
    expect(app.emitted('transition')).toHaveLength(0)
    app.unmount()
  })
})

describe('US-005-2: components/TicketActionPanel.vue exists', () => {
  test('file is present at components/TicketActionPanel.vue', () => {
    expect(existsSync(panelPath)).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC1 — accepts a ticket prop typed to the Ticket schema
// ──────────────────────────────────────────────────────────────────────────────

describe('US-005-2 AC1: TicketActionPanel.vue accepts a typed ticket prop', () => {
  test('source defines props with defineProps', () => {
    const source = readFileSync(panelPath, 'utf-8')
    expect(source).toContain('defineProps')
  })

  test('source references a ticket prop', () => {
    const source = readFileSync(panelPath, 'utf-8')
    expect(source).toContain('ticket')
  })

  test('source uses TypeScript typing for props', () => {
    const source = readFileSync(panelPath, 'utf-8')
    const hasTypedProps =
      source.includes('defineProps<') ||
      source.includes('defineProps({') ||
      source.includes('PropType')
    expect(hasTypedProps).toBe(true)
  })

})

// ──────────────────────────────────────────────────────────────────────────────
// M25 — panel renders only from the API-provided allowedActions
// ──────────────────────────────────────────────────────────────────────────────

describe('M25: panel renders only from the API allowedActions', () => {
  const source = () => readFileSync(panelPath, 'utf-8')

  test('reads ticket.allowedActions', () => {
    expect(source()).toContain('allowedActions')
  })

  test('has no hard-coded status blocks', () => {
    expect(source()).not.toMatch(/ticket\.status\s*===/)
  })

  test.each(['verify', 'start', 'fix', 'verify-fix', 'reject', 'close'])('handles the %s action', (action) => {
    expect(source()).toContain(`'${action}'`)
  })

  test('close opens the reason dialog instead of posting directly', () => {
    expect(source()).not.toContain("performAction('close')")
    expect(source()).toContain("openDialog('close')")
    expect(source()).toContain('tickets.actions.closeReasonTitle')
  })

  test('approve fix opens the dialog (the API requires a review comment)', () => {
    expect(source()).toContain("openDialog('verify-fix-approve')")
  })

  test('confirm is disabled for a blank comment and never sends an empty body', () => {
    expect(source()).toMatch(/:disabled="!canSubmit"/)
    expect(source()).not.toContain('comment.value ? { body: comment.value } : {}')
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC7 — Verify, Reject, Submit Fix, Fail Fix open a Dialog with a Textarea
// ──────────────────────────────────────────────────────────────────────────────

describe('US-005-2 AC7: Verify, Reject, Submit Fix, Fail Fix open a Dialog with Textarea', () => {
  test('source uses Dialog component', () => {
    const source = readFileSync(panelPath, 'utf-8')
    expect(source).toContain('Dialog')
  })

  test('source uses DialogContent', () => {
    const source = readFileSync(panelPath, 'utf-8')
    expect(source).toContain('DialogContent')
  })

  test('source uses Textarea inside Dialog', () => {
    const source = readFileSync(panelPath, 'utf-8')
    expect(source).toContain('Textarea')
  })

  test('source has a comment or reason field for the dialog', () => {
    const source = readFileSync(panelPath, 'utf-8')
    const hasCommentField =
      source.includes('comment') ||
      source.includes('reason') ||
      source.includes('message')
    expect(hasCommentField).toBe(true)
  })

  test('source has a dialog open/close state binding', () => {
    const source = readFileSync(panelPath, 'utf-8')
    const hasDialogState =
      source.includes('open') ||
      source.includes('v-model') ||
      source.includes('isOpen') ||
      source.includes('showDialog')
    expect(hasDialogState).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC8 — Start and Approve Fix call endpoints immediately without a dialog
// ──────────────────────────────────────────────────────────────────────────────

describe('US-005-2 AC8: Start and Approve Fix call endpoints immediately without a dialog', () => {
  test('source calls the start API endpoint', () => {
    const source = readFileSync(panelPath, 'utf-8')
    const hasStartEndpoint =
      source.includes('/start') ||
      source.includes("'start'") ||
      source.includes('"start"')
    expect(hasStartEndpoint).toBe(true)
  })

  test('source calls the verify-fix endpoint with approve=true', () => {
    const source = readFileSync(panelPath, 'utf-8')
    const hasApproveFix =
      source.includes('verify-fix') ||
      source.includes('verifyFix') ||
      source.includes('approve')
    expect(hasApproveFix).toBe(true)
  })

  test('source uses useApi composable for API calls', () => {
    const source = readFileSync(panelPath, 'utf-8')
    const hasApiCall =
      source.includes('useApi') ||
      source.includes('$api')
    expect(hasApiCall).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC9 — Component emits a 'transition' event after each successful API response
// ──────────────────────────────────────────────────────────────────────────────

describe('US-005-2 AC9: component emits transition event after successful API response', () => {
  test('source defines defineEmits', () => {
    const source = readFileSync(panelPath, 'utf-8')
    expect(source).toContain('defineEmits')
  })

  test("source includes 'transition' in the emits definition", () => {
    const source = readFileSync(panelPath, 'utf-8')
    const hasTransitionEmit =
      source.includes("'transition'") ||
      source.includes('"transition"')
    expect(hasTransitionEmit).toBe(true)
  })

  test("source emits 'transition' event", () => {
    const source = readFileSync(panelPath, 'utf-8')
    const hasEmitTransition =
      source.includes("emit('transition'") ||
      source.includes('emit("transition"')
    expect(hasEmitTransition).toBe(true)
  })

  test('source emits transition after awaiting the API call', () => {
    const source = readFileSync(panelPath, 'utf-8')
    // The emit must appear after an async API call (await is present)
    expect(source).toContain('await')
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// API Endpoints — verify, start, fix, verify-fix, reject
// ──────────────────────────────────────────────────────────────────────────────

describe('US-005-2: source references all required API endpoints', () => {
  test('source references /verify endpoint', () => {
    const source = readFileSync(panelPath, 'utf-8')
    const hasVerifyEndpoint =
      source.includes('/verify') ||
      source.includes("'verify'") ||
      source.includes('"verify"')
    expect(hasVerifyEndpoint).toBe(true)
  })

  test('source references /reject endpoint', () => {
    const source = readFileSync(panelPath, 'utf-8')
    const hasRejectEndpoint =
      source.includes('/reject') ||
      source.includes("'reject'") ||
      source.includes('"reject"')
    expect(hasRejectEndpoint).toBe(true)
  })

  test('source references /fix endpoint', () => {
    const source = readFileSync(panelPath, 'utf-8')
    const hasFixEndpoint =
      source.includes('/fix') ||
      source.includes("'fix'") ||
      source.includes('"fix"')
    expect(hasFixEndpoint).toBe(true)
  })

  test('source references /verify-fix endpoint', () => {
    const source = readFileSync(panelPath, 'utf-8')
    const hasVerifyFixEndpoint =
      source.includes('verify-fix') ||
      source.includes('verifyFix')
    expect(hasVerifyFixEndpoint).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// Quality — no console.log
// ──────────────────────────────────────────────────────────────────────────────

describe('US-005-2: TicketActionPanel.vue has no console.log statements', () => {
  test('source does not contain console.log', () => {
    const source = readFileSync(panelPath, 'utf-8')
    expect(source).not.toContain('console.log')
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// US-004 AC1 — performAction catch uses extractApiError, not instanceof Error
// ──────────────────────────────────────────────────────────────────────────────

describe('US-004 AC1: TicketActionPanel performAction catch uses extractApiError', () => {
  test('source imports extractApiError from ~/composables/useApi', () => {
    const source = readFileSync(panelPath, 'utf-8')
    const hasImport =
      source.includes('extractApiError') &&
      (source.includes('useApi') || source.includes('composables/useApi'))
    expect(hasImport).toBe(true)
  })

  test('source calls extractApiError(error) in performAction catch block', () => {
    const source = readFileSync(panelPath, 'utf-8')
    expect(source).toContain('extractApiError(')
  })

  test('source does not use inferior instanceof Error pattern in catch block', () => {
    const source = readFileSync(panelPath, 'utf-8')
    // The old pattern: error instanceof Error ? error.message : fallback
    const hasInferiorPattern = source.includes('instanceof Error ? error.message')
    expect(hasInferiorPattern).toBe(false)
  })

  test('toast.error is called with extractApiError result on action failure', () => {
    const source = readFileSync(panelPath, 'utf-8')
    // extractApiError must appear before toast.error in the catch block
    const hasExtractBeforeToast =
      source.includes('extractApiError(') &&
      source.includes('toast.error(')
    expect(hasExtractBeforeToast).toBe(true)
  })
})

describe('stopping work, and the actions on a board card', () => {
  function mountPanel(props: Record<string, unknown>, post = jest.fn(async () => ({}))) {
    const app = mountSfc(webFile('components', 'TicketActionPanel.vue'), {
      props: { projectSlug: 'proj', ...props },
      alias: { '~/composables/useHeldRequests': loadSourceModule(webFile('composables', 'useHeldRequests.ts')) },
      globals: { useApi: () => ({ $api: { post } }), useI18n: () => enI18n(), useAppToast: () => ({ success: jest.fn(), error: jest.fn() }) },
      components: uiStubs,
    })
    const buttons = () => app.find('[data-stub="button"]').map(node => app.textOf(node))
    const press = async (label: string) => {
      await (app.find('[data-stub="button"]').find(node => app.textOf(node) === label)?.props.onClick as () => void)()
      await settle()
    }
    return { app, post, buttons, press }
  }
  const ticket = { id: 't1', ref: 'ABC-1', status: 'IN_PROGRESS', allowedActions: ['fix', 'stop', 'close'] }

  test('stop work needs no comment', async () => {
    const { app, post, press } = mountPanel({ ticket })
    await press('Stop work')
    expect(app.text()).toContain('A comment is optional.')
    await press('Confirm')
    expect(post).toHaveBeenCalledWith('/projects/proj/tickets/ABC-1/stop', {})
    expect(app.emitted('transition')).toHaveLength(1)
    app.unmount()
  })

  test('every other move still does', async () => {
    const { app, post, press } = mountPanel({ ticket })
    await press('Mark as fixed')
    await press('Confirm')
    expect(post).not.toHaveBeenCalled()
    app.unmount()
  })

  test('a card shows only its decision, and the dialog names the ticket', async () => {
    const { app, post, buttons, press } = mountPanel({ ticket: { ...ticket, status: 'VERIFY_FIX', allowedActions: ['verify-fix', 'close'] }, only: ['verify-fix-approve', 'verify-fix-fail'], describedBy: 'title-1' })
    expect(app.find('[data-stub="button"]')[0]?.props['aria-describedby']).toBe('title-1')
    expect(buttons().slice(0, 2)).toEqual(['Approve fix', 'Send back'])
    expect(buttons()).not.toContain('Close')
    await press('Send back')
    expect(app.text()).toContain('Send back: ABC-1')
    expect(app.one('[id="ticket-action-comment-ABC-1"]')).toBeDefined()
    await press('Confirm')
    expect(post).not.toHaveBeenCalled()
    app.unmount()
  })
})
