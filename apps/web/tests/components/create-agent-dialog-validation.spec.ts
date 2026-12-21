/**
 * agent-accounts US-005: the Name step keeps the two rules the legacy single form had — a name is
 * required and the slug is lowercase-alphanumeric-hyphen — and the dialog no longer validates a
 * capabilities array or a concurrency limit. The refusal itself is driven for real in
 * create-agent-dialog-steps.spec.ts (AC-2).
 */
import { describe, test, expect } from '@jest/globals'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'

const webDir = join(__dirname, '../..')
const componentPath = join(webDir, 'components', 'CreateAgentDialog.vue')

// ──────────────────────────────────────────────────────────────────────────────
// AC1 — CreateAgentDialog.vue uses vee-validate with toTypedSchema(z.object)
// ──────────────────────────────────────────────────────────────────────────────

describe('US-002-1 AC1: CreateAgentDialog.vue uses vee-validate with toTypedSchema(z.object) for form validation', () => {
  test('CreateAgentDialog.vue exists in components directory', () => {
    expect(existsSync(componentPath)).toBe(true)
  })

  test('source imports useForm from vee-validate', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toContain("import { useForm } from 'vee-validate'")
  })

  test('source imports toTypedSchema from ~/lib/zod-vee-adapter', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toContain("import { toTypedSchema } from '~/lib/zod-vee-adapter'")
  })

  test('source imports zod as * z', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toContain("import * as z from 'zod'")
  })

  test('source uses toTypedSchema(z.object(...)) for validation schema', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toMatch(/toTypedSchema\s*\(\s*z\.object\s*\(/)
  })

  test('source passes validationSchema to useForm', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toMatch(/useForm\s*\(\s*\{[^}]*validationSchema\s*:/)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC2 — name field is required
// ──────────────────────────────────────────────────────────────────────────────

describe('US-002-1 AC2: name field is required', () => {
  test('source contains FormField with name="name"', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toMatch(/FormField\s+name="name"/)
  })

  test('source defines name field in z.object schema with min(1) and the i18n message', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toMatch(/name:\s*z\.string\(\)\.min\(1,\s*t\('agents\.form\.validation\.nameRequired'\)\)/)
  })

  test('source includes FormMessage for name field error display', () => {
    const source = readFileSync(componentPath, 'utf-8')
    const nameFieldMatch = source.match(/FormField\s+name="name"[\s\S]*?<\/FormField>/)
    expect(nameFieldMatch).not.toBeNull()
    expect(nameFieldMatch?.[0] ?? '').toContain('FormMessage')
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC3 — slug field validates against pattern /^[a-z0-9-]+$/
// ──────────────────────────────────────────────────────────────────────────────

describe('US-002-1 AC3: slug field validates against pattern /^[a-z0-9-]+$/', () => {
  test('source contains FormField with name="slug"', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toMatch(/FormField\s+name="slug"/)
  })

  test('source defines slug field with regex pattern validation', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toContain("regex(/^[a-z0-9-]+$/")
  })

  test('source includes FormMessage for slug field error display', () => {
    const source = readFileSync(componentPath, 'utf-8')
    const slugFieldMatch = source.match(/FormField\s+name="slug"[\s\S]*?<\/FormField>/)
    expect(slugFieldMatch).not.toBeNull()
    expect(slugFieldMatch?.[0] ?? '').toContain('FormMessage')
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// US-012 — the create form has no roles field
// ──────────────────────────────────────────────────────────────────────────────

describe('US-012: the create form has no roles field', () => {
  test('source contains no FormField with name="roles"', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).not.toMatch(/FormField\s+name="roles"/)
  })

  test('source defines no roles field with min(1) validation', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).not.toContain('z.array(z.string()).min(1')
    expect(source).not.toMatch(/roles:\s*z\.array/)
  })

  test('dialog no longer uses the shared AGENT_ROLES constant', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).not.toContain('AGENT_ROLES')
    expect(source).not.toContain('availableRoles')
  })

  test('legacy agent role helper has been removed', () => {
    expect(existsSync(join(webDir, 'lib', 'agent-roles.ts'))).toBe(false)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// agent-accounts US-005 — capabilities and the concurrency limit are gone
// ──────────────────────────────────────────────────────────────────────────────

describe('agent-accounts US-005: the dialog validates no capabilities and no concurrency limit', () => {
  test('source contains no FormField with name="capabilities"', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).not.toMatch(/FormField\s+name="capabilities"/)
  })

  test('the schema defines no capabilities array', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).not.toMatch(/capabilities:\s*z\./)
  })

  test('source contains no FormField with name="maxConcurrentTickets"', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).not.toMatch(/FormField\s+name="maxConcurrentTickets"/)
  })

  test('the schema defines no maxConcurrentTickets number', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).not.toMatch(/maxConcurrentTickets:\s*z\./)
    expect(source).not.toContain('.int()')
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC7 — Validation errors are shown inline for the fields the step renders
// ──────────────────────────────────────────────────────────────────────────────

describe('US-002-1 AC7: validation errors are shown inline on submission attempt', () => {
  test('each Name-step FormField contains a FormMessage for inline error display', () => {
    const source = readFileSync(componentPath, 'utf-8')
    const formMessageMatches = source.match(/<FormMessage\s*\/?>/g)
    // The Name step has two fields; the Projects step renders no FormField at all.
    expect(formMessageMatches).not.toBeNull()
    expect(formMessageMatches?.length ?? 0).toBeGreaterThanOrEqual(2)
    expect(source.match(/<FormField\s+name=/g)).toHaveLength(2)
  })

  test('form uses handleSubmit for submission', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toMatch(/handleSubmit/)
  })

  test('the Next and Create controls are the same submit button', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toMatch(/<Button[^>]*type="submit"/)
    expect(source).toContain("step.value === 'name'")
  })
})
