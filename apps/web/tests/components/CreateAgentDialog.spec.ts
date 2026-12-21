/**
 * agent-accounts US-005: the create dialog is a three-step form — Name, Projects, then the key — so
 * the pins here describe the Name step's fields and the dialog's contract (props, emits, the
 * useCreateAgent write path). The steps themselves are driven for real in
 * create-agent-dialog-steps.spec.ts.
 */
import { describe, test, expect } from '@jest/globals'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'

const webDir = join(__dirname, '../..')
const componentPath = join(webDir, 'components', 'CreateAgentDialog.vue')

function getSource(): string {
  return readFileSync(componentPath, 'utf-8')
}

describe('CreateAgentDialog.vue exists', () => {
  test('file is present at components/CreateAgentDialog.vue', () => {
    expect(existsSync(componentPath)).toBe(true)
  })
})

describe('CreateAgentDialog: required props', () => {
  test('source defines an open prop', () => {
    const source = getSource()
    expect(source).toContain('open')
    expect(source).toMatch(/defineProps/)
  })

  test('open prop is typed as boolean', () => {
    const source = getSource()
    expect(source).toMatch(/open\s*:\s*boolean/)
  })
})

describe('CreateAgentDialog: emits', () => {
  test("source defines update:open emit", () => {
    const source = getSource()
    expect(source).toContain('defineEmits')
    expect(source).toContain('update:open')
  })

  test("source defines created emit", () => {
    const source = getSource()
    expect(source).toContain("'created'")
  })
})

describe('CreateAgentDialog: form validation with vee-validate', () => {
  test('source imports useForm from vee-validate', () => {
    const source = getSource()
    expect(source).toContain("import { useForm } from 'vee-validate'")
  })

  test('source imports toTypedSchema from ~/lib/zod-vee-adapter', () => {
    const source = getSource()
    expect(source).toContain("import { toTypedSchema } from '~/lib/zod-vee-adapter'")
  })

  test('source imports zod', () => {
    const source = getSource()
    expect(source).toContain("from 'zod'")
  })

  test('source uses toTypedSchema with z.object', () => {
    const source = getSource()
    expect(source).toMatch(/toTypedSchema\s*\(\s*z\.object\s*\(/)
  })

  test('keepValuesOnUnmount is set so a step change does not drop the other step values', () => {
    const source = getSource()
    expect(source).toContain('keepValuesOnUnmount: true')
  })
})

describe('CreateAgentDialog: the three steps', () => {
  test('source declares the name, projects and key steps', () => {
    const source = getSource()
    expect(source).toMatch(/type Step = 'name' \| 'projects' \| 'key'/)
    expect(source).toMatch(/const step = ref<Step>\('name'\)/)
  })

  test('source renders the two Name-step fields', () => {
    const source = getSource()
    expect(source).toMatch(/FormField\s+name="name"/)
    expect(source).toMatch(/FormField\s+name="slug"/)
  })

  test('source has no capabilities field (the tag input moved out of this dialog)', () => {
    const source = getSource()
    expect(source).not.toMatch(/FormField\s+name="capabilities"/)
    expect(source).not.toMatch(/capabilities:\s*z\.array/)
    expect(source).not.toContain('capabilitiesTags')
    expect(source).not.toContain('normalizeCapabilities')
  })

  test('source has no Max Concurrent Tickets field', () => {
    const source = getSource()
    expect(source).not.toMatch(/FormField\s+name="maxConcurrentTickets"/)
    expect(source).not.toMatch(/maxConcurrentTickets:\s*z\.number/)
  })

  test('source holds the switched-on projects as a grants array field', () => {
    const source = getSource()
    expect(source).toMatch(/grants:\s*z\.array\s*\(\s*z\.object\s*\(\s*\{\s*projectId:\s*z\.string\(\),\s*roleKey:\s*z\.string\(\)\.min\(1\)\s*\}/)
    expect(source).toMatch(/setFieldValue\('grants'/)
  })

  test('the Projects step is gated on both role keys', () => {
    const source = getSource()
    expect(source).toContain("permissions.value.has('role.read')")
    expect(source).toContain("permissions.value.has('role.binding.global')")
  })

  test('the Projects step lists GET /projects with a Switch and a Select per switched-on project', () => {
    const source = getSource()
    expect(source).toContain("$api.get<ProjectChoice[]>('/projects')")
    expect(source).toMatch(/<Switch\b/)
    expect(source).toMatch(/<Select\b/)
    expect(source).toContain("role.scope === 'PROJECT'")
  })
})

describe('CreateAgentDialog: slug auto-derivation', () => {
  test('source derives slug from name via a deriveSlug function', () => {
    const source = getSource()
    expect(source).toContain('deriveSlug')
  })

  test('deriveSlug converts to lowercase', () => {
    const source = getSource()
    expect(source).toContain('toLowerCase()')
  })

  test('deriveSlug replaces spaces with hyphens', () => {
    const source = getSource()
    expect(source).toMatch(/replace\s*\(\s*\/\\s\+\/g\s*,\s*['"]-['"]\s*\)/)
  })

  test('deriveSlug strips non-alphanumeric characters', () => {
    const source = getSource()
    expect(source).toContain('[^a-z0-9-]')
  })

  test('source watches name to auto-derive slug', () => {
    const source = getSource()
    expect(source).toContain('watch(')
    expect(source).toContain('values.name')
  })

  test('source respects manual slug edits via isSlugManuallyEdited flag', () => {
    const source = getSource()
    expect(source).toContain('isSlugManuallyEdited')
  })
})

describe('CreateAgentDialog: the legacy role list is gone (Permissions P1 US-012)', () => {
  test('source does not import AGENT_ROLES from lib/agent-roles', () => {
    const source = getSource()
    expect(source).not.toContain('~/lib/agent-roles')
    expect(source).not.toContain('AGENT_ROLES')
  })

  test('source has no availableRoles list to render', () => {
    const source = getSource()
    expect(source).not.toContain('availableRoles')
  })
})

describe('CreateAgentDialog: the writes go through useCreateAgent', () => {
  test('source calls the create composable', () => {
    const source = getSource()
    expect(source).toContain("import { DEFAULT_AGENT_PROJECT_ROLE, useCreateAgent } from '~/composables/useCreateAgent'")
    expect(source).toMatch(/const \{ create \} = createAgent/)
  })

  test('source does not post /agents itself (no bypass around the composable)', () => {
    const source = getSource()
    expect(source).not.toMatch(/\$api\.post\s*\(\s*['"]\/agents['"]/)
    expect(source).not.toMatch(/\$api\.post\s*\(\s*['"]\/role-bindings['"]/)
  })

  test('source shows success toast after creation', () => {
    const source = getSource()
    expect(source).toContain('toast.success(')
    expect(source).toContain('agents.toast.created')
  })

  test('source shows the extracted API error on failure', () => {
    const source = getSource()
    expect(source).toMatch(/toast\.error\(extractApiError\(err\)\)/)
    expect(source).toContain("import { extractApiError } from '~/composables/useApi'")
  })

  test('source wraps the create call in try-catch', () => {
    const source = getSource()
    expect(source).toContain('try {')
    expect(source).toContain('catch')
  })

  test('the pending outcome renders its own message and no key', () => {
    const source = getSource()
    expect(source).toContain("t('agents.create.pending')")
    expect(source).toMatch(/outcome\.kind === 'pending'/)
  })
})

describe('CreateAgentDialog: API key reveal', () => {
  test('source stores returned apiKey in a ref', () => {
    const source = getSource()
    expect(source).toContain('apiKey')
    expect(source).toContain('ref(')
  })

  test('source shows a read-only key-reveal view on the key step', () => {
    const source = getSource()
    expect(source).toMatch(/v-if="step === 'key' && apiKey"/)
    expect(source).toContain('readonly')
  })

  test('source has a copyToClipboard function', () => {
    const source = getSource()
    expect(source).toContain('copyToClipboard')
    expect(source).toContain('clipboard')
  })

  test('source has a handleDone function that resets state and emits created', () => {
    const source = getSource()
    expect(source).toContain('handleDone')
    expect(source).toContain("emit('created')")
  })
})

describe('CreateAgentDialog: no console.log', () => {
  test('source does not contain console.log', () => {
    const source = getSource()
    expect(source).not.toContain('console.log')
  })
})
