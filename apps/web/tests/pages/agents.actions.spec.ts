import { describe, test, expect } from '@jest/globals'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'

const webDir = join(__dirname, '../..')
const pagePath = join(webDir, 'pages', 'agents.vue')

// ──────────────────────────────────────────────────────────────────────────────
// File existence
// ──────────────────────────────────────────────────────────────────────────────

describe('US-003-3: pages/agents.vue exists', () => {
  test('file is present at pages/agents.vue', () => {
    expect(existsSync(pagePath)).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC1 — When pages/agents.vue receives 'updated' from either edit dialog,
//        it calls refresh()
// ──────────────────────────────────────────────────────────────────────────────

describe('US-012 AC1: refresh() and the binding reload follow the edit dialogs', () => {
  test('source imports PrincipalRolesDialog component', () => {
    const source = readFileSync(pagePath, 'utf-8')
    expect(source).toContain('PrincipalRolesDialog')
  })

  test('the capabilities dialog is gone from the page (agent-accounts US-003)', () => {
    const source = readFileSync(pagePath, 'utf-8')
    expect(source).not.toContain('EditAgentCapabilitiesDialog')
  })

  test('the roles dialog answers `changed`, which reloads both listings and the account rows', () => {
    const source = readFileSync(pagePath, 'utf-8')
    expect(source).toMatch(/<PrincipalRolesDialog[\s\S]{0,600}@changed="handleRolesChanged"/)
    // A role change can grant or withdraw a PROJECT-scope binding that applies in every project, so
    // the Projects cell is stale unless the account listing is re-read too.
    expect(source).toMatch(/function\s+handleRolesChanged[\s\S]{0,200}reloadRoleData[\s\S]{0,120}refresh/)
  })

  test('the create dialog answers `created`, which refreshes and reloads the listings', () => {
    const source = readFileSync(pagePath, 'utf-8')
    expect(source).toMatch(/function\s+handleAgentCreated[\s\S]{0,300}reloadRoleData/)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC2 — When the actions dropdown is opened for an agent row,
//        it contains 'Edit Roles' and no 'Edit Capabilities' item
// ──────────────────────────────────────────────────────────────────────────────

describe('US-003-3 AC2: dropdown contains Edit Roles and no Edit Capabilities item', () => {
  test('source uses DropdownMenuItem for Edit Roles', () => {
    const source = readFileSync(pagePath, 'utf-8')
    expect(source).toContain('Edit Roles')
  })

  test('source offers no Edit Capabilities item (agent-accounts US-003)', () => {
    const source = readFileSync(pagePath, 'utf-8')
    expect(source).not.toContain('Edit Capabilities')
    expect(source).not.toContain('agent-edit-capabilities')
  })

  test('source opens PrincipalRolesDialog via the dropdown menu item', () => {
    const source = readFileSync(pagePath, 'utf-8')
    expect(source).toMatch(/openRolesDialog/)
    expect(source).toContain('PrincipalRolesDialog')
  })

  test('source has ref to track which agent is being edited for roles', () => {
    const source = readFileSync(pagePath, 'utf-8')
    expect(source).toMatch(/rolesDialogAgent|isRolesDialogOpen|selectedAgent/)
  })

  test('source has no capabilities dialog state left behind', () => {
    const source = readFileSync(pagePath, 'utf-8')
    expect(source).not.toMatch(/capabilitiesDialogAgent|isCapabilitiesDialogOpen/)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// Quality — no console.log
// ──────────────────────────────────────────────────────────────────────────────

describe('US-003-3: pages/agents.vue has no console.log statements', () => {
  test('source does not contain console.log', () => {
    const source = readFileSync(pagePath, 'utf-8')
    expect(source).not.toContain('console.log')
  })
})