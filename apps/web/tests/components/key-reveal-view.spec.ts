/**
 * agent-accounts US-005: the key reveal is unchanged by the three-step rewrite — it now follows a
 * created `useCreateAgent` answer instead of the dialog's own POST, and until US-006 adds the setup
 * snippets it is still a read-only key with Copy and Done. The reveal is driven for real in
 * create-agent-dialog-steps.spec.ts.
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
// AC1 — On a created answer, the dialog switches from the form to the key reveal
// ──────────────────────────────────────────────────────────────────────────────

describe('US-002-3 AC1: a created answer switches the dialog to the key-reveal view', () => {
  test('source stores the created answer in apiKey state', () => {
    const source = getSource()
    const hasApiKeyState = source.includes('apiKey') && source.includes('ref(')
    expect(hasApiKeyState).toBe(true)
  })

  test('source takes the key from the create composable outcome', () => {
    const source = getSource()
    expect(source).toMatch(/apiKey\.value = outcome\.apiKey/)
  })

  test('source conditionally renders the key-reveal view', () => {
    const source = getSource()
    const hasConditionalKeyReveal =
      source.includes('&& apiKey"') ||
      source.includes("v-if='apiKey") ||
      source.includes('v-show="apiKey')
    expect(hasConditionalKeyReveal).toBe(true)
  })

  test('form and key reveal are mutually exclusive', () => {
    const source = getSource()
    expect(source).toContain(`<form v-if="!pendingOutcome && step !== 'key'"`)
    expect(source).toContain(`v-if="step === 'key' && apiKey"`)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC2 — Read-only Input displays the returned apiKey value
// ──────────────────────────────────────────────────────────────────────────────

describe('US-002-3 AC2: the key shows in a read-only Input', () => {
  test('source has an Input in the key-reveal section', () => {
    const source = getSource()
    const hasInputNearApiKey = source.match(/v-if="step === 'key' && apiKey"[\s\S]{0,500}<Input/)
    expect(hasInputNearApiKey).not.toBeNull()
  })

  test('source binds the Input value to the apiKey', () => {
    const source = getSource()
    const hasApiKeyBinding =
      source.includes(':value="apiKey') ||
      source.includes('v-bind:value="apiKey') ||
      source.includes(':model-value="apiKey')
    expect(hasApiKeyBinding).toBe(true)
  })

  test('source marks the Input as readonly', () => {
    const source = getSource()
    const hasReadonlyNearApiKey = source.match(/apiKey[\s\S]{0,200}readonly/)
    expect(hasReadonlyNearApiKey).not.toBeNull()
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC3 — Copy button writes apiKey to clipboard
// ──────────────────────────────────────────────────────────────────────────────

describe('US-002-3 AC3: Copy writes the key through the clipboard API', () => {
  test('source has a Button with a click handler in the key-reveal view', () => {
    const source = getSource()
    const hasButtonWithClickNearApiKey = source.match(/v-if="step === 'key' && apiKey"[\s\S]{0,800}@click/)
    expect(hasButtonWithClickNearApiKey).not.toBeNull()
  })

  test('source uses navigator.clipboard.writeText to copy apiKey', () => {
    const source = getSource()
    expect(source).toMatch(/navigator\.clipboard\.writeText/)
  })

  test('source passes apiKey to clipboard.writeText', () => {
    const source = getSource()
    expect(source).toMatch(/writeText\s*\(\s*.*apiKey/)
  })

  test('the Copy button calls copyToClipboard, which is defined', () => {
    const source = getSource()
    const hasCopyHandler = source.includes('@click="copyToClipboard"')
    expect(hasCopyHandler).toBe(true)
    expect(source).toMatch(/function\s+copyToClipboard|const\s+copyToClipboard\s*=/)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC4 — Copy label switches to 'Copied!' for 2 seconds then reverts
// ──────────────────────────────────────────────────────────────────────────────

describe("US-002-3 AC4: the Copy label becomes 'Copied!' for two seconds", () => {
  test('source tracks the button label in state', () => {
    const source = getSource()
    const hasCopyButtonTextState =
      source.includes('copyButtonText') ||
      source.includes('buttonLabel') ||
      source.includes('isCopied')
    expect(hasCopyButtonTextState).toBe(true)
  })

  test('source uses the i18n key for the copied state', () => {
    const source = getSource()
    expect(source).toMatch(/t\s*\(\s*['"]agents\.rotateKey\.apiKeyReveal\.copied['"]/)
  })

  test('source uses setTimeout with a function callback', () => {
    const source = getSource()
    expect(source.match(/setTimeout\s*\(`[^`]*`\s*,/)).toBeNull()
    const hasProperFunctionCallback =
      source.match(/setTimeout\s*\(\s*\(\s*\)\s*=>/) ||
      source.match(/setTimeout\s*\(\s*function\s*\(\)/) ||
      source.match(/setTimeout\s*\(\s*\w+\s*,/)
    expect(hasProperFunctionCallback).not.toBeNull()
  })

  test('source reverts the label after 2000ms', () => {
    const source = getSource()
    const hasTwoSecondTimeout =
      source.match(/setTimeout\s*\([^)]*2000/) ||
      source.match(/setTimeout\s*\([^)]*2\s*\*\s*1000/)
    expect(hasTwoSecondTimeout).toBeTruthy()
  })

  test('source reverts to the copy key inside the callback', () => {
    const source = getSource()
    const setTimeoutCallback = source.match(/setTimeout\s*\([\s\S]{0,200}\)/)
    expect(setTimeoutCallback).not.toBeNull()
    const callbackText = setTimeoutCallback?.[0] ?? ''
    const revertsToCopy = callbackText.includes("t('agents.rotateKey.apiKeyReveal.copy')") || callbackText.includes('t("agents.rotateKey.apiKeyReveal.copy")')
    expect(revertsToCopy).toBe(true)
  })

  test('the Copy button shows the dynamic label', () => {
    const source = getSource()
    const hasDynamicButtonLabel =
      source.match(/\{\{\s*copyButtonText\s*\}\}/) ||
      source.match(/\{\{\s*buttonLabel\s*\}\}/)
    expect(hasDynamicButtonLabel).toBeTruthy()
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC5 — Warning message displayed
// ──────────────────────────────────────────────────────────────────────────────

describe('US-002-3 AC5: the key-reveal warning uses its i18n key', () => {
  test('source uses the apiKeyReveal.message key', () => {
    const source = getSource()
    expect(source).toMatch(/t\s*\(\s*['"]agents\.rotateKey\.apiKeyReveal\.message['"]/)
  })

  test('source shows the warning inside the key-reveal section', () => {
    const source = getSource()
    const keyRevealSection = source.match(/v-if="step === 'key' && apiKey"[\s\S]*?<\/template>/)
    expect(keyRevealSection).not.toBeNull()
    const hasWarningInSection = (keyRevealSection?.[0] ?? '').includes("t('agents.rotateKey.apiKeyReveal.message')")
    expect(hasWarningInSection).toBe(true)
  })

  test('the warning is in the same block as the key input', () => {
    const source = getSource()
    const warningPattern = /v-if="step === 'key' && apiKey"[\s\S]{0,1000}t\s*\(\s*['"]agents\.rotateKey\.apiKeyReveal\.message['"]/
    expect(source.match(warningPattern)).not.toBeNull()
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC6 — Done emits 'created' and closes the dialog
// ──────────────────────────────────────────────────────────────────────────────

describe("US-002-3 AC6: Done emits 'created' and closes the dialog", () => {
  test('the key-reveal section has a Done button', () => {
    const source = getSource()
    const doneButtonInKeyReveal = source.match(/v-if="step === 'key' && apiKey"[\s\S]{0,600}t\('common\.done'\)/)
    expect(doneButtonInKeyReveal).not.toBeNull()
  })

  test('Done emits created', () => {
    const source = getSource()
    const handleDoneFunction = source.match(/function\s+handleDone[\s\S]{0,500}/)
    expect(handleDoneFunction).not.toBeNull()
    expect(handleDoneFunction?.[0] ?? '').toContain("emit('created')")
  })

  test('Done closes the dialog by emitting update:open with false', () => {
    const source = getSource()
    const handleDoneFunction = source.match(/function\s+handleDone[\s\S]{0,500}/)
    expect(handleDoneFunction).not.toBeNull()
    expect(handleDoneFunction?.[0] ?? '').toContain("emit('update:open'")
  })

  test('Done resets the key state for the next open', () => {
    const source = getSource()
    const handleDoneFunction = source.match(/function\s+handleDone[\s\S]{0,500}/)
    expect(handleDoneFunction).not.toBeNull()
    expect(handleDoneFunction?.[0] ?? '').toContain('resetStep()')
  })

  test('resetting the step clears the key and returns to the Name step', () => {
    const source = getSource()
    const resetFunction = source.match(/function\s+resetStep\(\)[\s\S]{0,600}/)
    expect(resetFunction).not.toBeNull()
    expect(resetFunction?.[0] ?? '').toContain('apiKey.value = null')
    expect(resetFunction?.[0] ?? '').toContain("step.value = 'name'")
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// Quality: No console.log
// ──────────────────────────────────────────────────────────────────────────────

describe('US-002-3: CreateAgentDialog.vue has no console.log statements', () => {
  test('source does not contain console.log', () => {
    const source = getSource()
    expect(source).not.toContain('console.log')
  })
})
