/**
 * agent-accounts US-005: the dialog no longer posts `/agents` itself. Its Create control hands
 * `{ name, slug, grants }` to `useCreateAgent().create`, which owns the write (and the grants), and a
 * refusal is still shown as the API worded it. The request bodies are driven for real in
 * create-agent-dialog-steps.spec.ts and useCreateAgent.spec.ts; this file pins the wiring.
 */
import { describe, test, expect } from '@jest/globals'
import { readFileSync } from 'fs'
import { join } from 'path'

const webDir = join(__dirname, '../..')
const componentPath = join(webDir, 'components', 'CreateAgentDialog.vue')

function getSource(): string {
  return readFileSync(componentPath, 'utf-8')
}

// ──────────────────────────────────────────────────────────────────────────────
// AC1 — On a valid Create, the dialog calls useCreateAgent().create
// ──────────────────────────────────────────────────────────────────────────────

describe('agent-accounts US-005 AC-12: Create goes through useCreateAgent().create', () => {
  test('source imports and calls the create composable', () => {
    const source = getSource()
    expect(source).toContain("from '~/composables/useCreateAgent'")
    expect(source).toMatch(/const \{ create \} = createAgent/)
    expect(source).toMatch(/await create\(\{/)
  })

  test('source passes the name, the slug and the form grants', () => {
    const source = getSource()
    const call = source.match(/await create\(\{[\s\S]*?\}\)/)
    expect(call).not.toBeNull()
    const body = call?.[0] ?? ''
    expect(body).toContain('name,')
    expect(body).toContain('slug,')
    expect(body).toContain('grants:')
  })

  test('source keeps the same submit button state as before', () => {
    const source = getSource()
    expect(source).toContain('isSubmitting')
    expect(source).toMatch(/:disabled=["']isSubmitting["']/)
  })

  test('source uses handleSubmit from vee-validate', () => {
    const source = getSource()
    expect(source).toMatch(/handleSubmit\s*\(/)
  })

  test('source reads the created apiKey from the composable outcome', () => {
    const source = getSource()
    expect(source).toMatch(/apiKey\.value = outcome\.apiKey/)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC2 — On refusal, the dialog toasts the extracted API error and stays on Projects
// ──────────────────────────────────────────────────────────────────────────────

describe('agent-accounts US-005 AC-13/AC-14: a refused create toasts and stays on Projects', () => {
  test('source wraps the create call in try-catch', () => {
    const source = getSource()
    expect(source).toMatch(/try \{[\s\S]*?await create\(\{[\s\S]*?\n {2}\}\n {2}catch \(err: unknown\)/)
  })

  test('the catch toasts extractApiError of the rejection', () => {
    const source = getSource()
    expect(source).toMatch(/toast\.error\(extractApiError\(err\)\)/)
  })

  test('the catch does not move the step, so the dialog stays on Projects', () => {
    const catchBlock = getSource().match(/catch \(err: unknown\) \{([\s\S]*?)\n {2}\}/)
    expect(catchBlock).not.toBeNull()
    const body = catchBlock?.[1] ?? ''
    expect(body).not.toMatch(/step\.value\s*=/)
    expect(body).not.toMatch(/apiKey\.value\s*=/)
    expect(body).not.toMatch(/emit\('update:open'/)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC3 — On success, the dialog moves to the key step with the returned apiKey
// ──────────────────────────────────────────────────────────────────────────────

describe('agent-accounts US-005: a created answer reveals the key', () => {
  test('source shows a success toast', () => {
    const source = getSource()
    expect(source).toMatch(/toast\.success/)
  })

  test('the key-reveal view is conditioned on the key step and the key', () => {
    const source = getSource()
    expect(source).toContain(`v-if="step === 'key' && apiKey"`)
  })

  test('the form is not rendered on the key step', () => {
    const source = getSource()
    expect(source).toContain(`<form v-if="!pendingOutcome && step !== 'key'"`)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC4 — the pending outcome never reaches a key
// ──────────────────────────────────────────────────────────────────────────────

describe('agent-accounts US-005 AC-15: a pending answer shows no key', () => {
  test('the pending branch returns before the key is stored', () => {
    const source = getSource()
    const pendingBranch = source.match(/if \(outcome\.kind === 'pending'\) \{([\s\S]*?)\n {4}\}/)
    expect(pendingBranch).not.toBeNull()
    const body = pendingBranch?.[1] ?? ''
    expect(body).toContain('pendingOutcome.value = true')
    expect(body).not.toContain('apiKey.value =')
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// Quality: no console.log
// ──────────────────────────────────────────────────────────────────────────────

describe('CreateAgentDialog.vue has no console.log statements', () => {
  test('source does not contain console.log', () => {
    const source = getSource()
    expect(source).not.toContain('console.log')
  })
})
