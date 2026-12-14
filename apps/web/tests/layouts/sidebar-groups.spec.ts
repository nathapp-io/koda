import { describe, expect, test } from '@jest/globals'
import { readFileSync } from 'fs'
import { join } from 'path'
import enLocale from '../../i18n/locales/en.json'
import zhLocale from '../../i18n/locales/zh.json'
import { defaultNavGroupOpen } from '../../lib/nav-groups'

/** R3-9 / R3-10 / R3-11 (rulings 2026-11-30): scoped sidebar groups, a project switcher, missing entries. */
const webDir = join(__dirname, '../..')
const layout = readFileSync(join(webDir, 'layouts', 'default.vue'), 'utf-8')
const projectLinks = readFileSync(join(webDir, 'components', 'approvals', 'ProjectApprovalNavLinks.vue'), 'utf-8')
const template = layout.slice(layout.indexOf('<template>'))
const projectBlock = template.slice(template.indexOf('<template v-if="projectSlug">'))
const globalPart = template.slice(0, template.indexOf('<template v-if="projectSlug">'))
const between = (start: string, end: string): string => template.slice(template.indexOf(start), template.indexOf(end, template.indexOf(start)))

describe('R3-9: Workspace and Admin are collapsible groups, collapsed inside a project', () => {
  test('the workspace links sit in a details group bound to its open state', () => {
    const group = between('data-testid="nav-group-workspace"', '</details>')
    expect(template).toMatch(/<details[^>]*data-testid="nav-group-workspace"[^>]*>/)
    expect(group).toContain('<NuxtLink to="/agents"')
    expect(group).not.toContain('to="/approvals"')
    const inbox = between('data-testid="nav-inbox"', '</div>')
    expect(inbox).toContain('to="/approvals"')
    expect(inbox).toContain('to="/notifications"')
    expect(template).toMatch(/:open="navGroupOpen\.workspace"/)
  })

  test('the admin links sit in their own group, shown only to admins', () => {
    const group = between('data-testid="nav-group-admin"', '</details>')
    expect(template).toMatch(/<details[^>]*v-if="showAdminNav"[^>]*data-testid="nav-group-admin"|<details[^>]*data-testid="nav-group-admin"[^>]*v-if="showAdminNav"/)
    expect(group).toContain('to="/admin/users"')
    expect(group).toContain('to="/admin/fleet/analytics"')
    expect(template).toMatch(/:open="navGroupOpen\.admin"/)
  })

  test('groups start open outside a project and collapsed inside one', () => {
    expect(defaultNavGroupOpen(null)).toBe(true)
    expect(defaultNavGroupOpen('web')).toBe(false)
  })

  test('the five duplicated labels name their scope on both sides', () => {
    for (const key of ['allAgents', 'allApprovals', 'globalApprovalPolicies', 'allFleetOverview', 'allFleetAnalytics']) {
      expect(globalPart).toContain(`t('nav.${key}')`)
    }
    for (const key of ['projectAgents', 'projectFleetOverview', 'projectFleetAnalytics']) {
      expect(projectBlock).toContain(`t('nav.${key}')`)
    }
    expect(projectLinks).toContain("t('nav.projectApprovals')")
    expect(projectLinks).toContain("t('nav.projectApprovalPolicies')")
    for (const bare of ['agents', 'approvals', 'approvalPolicies', 'fleetOverview', 'fleetAnalytics']) {
      expect(template).not.toContain(`t('nav.${bare}')`)
    }
  })
})

describe('R3-10: a project switcher at the top of the sidebar', () => {
  test('the switcher renders above the nav links and receives the current project', () => {
    expect(template).toMatch(/<ProjectSwitcher[^>]*:current="projectSlug"/)
    expect(template.indexOf('<ProjectSwitcher')).toBeLessThan(template.indexOf('<nav id="primary-nav"'))
  })
})

describe('R3-11: schedules and budgets in the project group, credential board and provider keys under Admin', () => {
  test('the project group links its schedules and budgets', () => {
    expect(projectBlock).toContain(':to="`/${projectSlug}/fleet/schedules`"')
    expect(projectBlock).toContain(':to="`/${projectSlug}/fleet/budgets`"')
  })

  test('the admin group links Model access behind fleet.credential.read', () => {
    const group = between('data-testid="nav-group-admin"', '</details>')
    expect(group).toMatch(/v-if="canReadFleetCredentials" to="\/admin\/fleet\/model-access"/)
    expect(group).not.toMatch(/to="\/admin\/fleet\/(credentials|provider-keys)"/)
    expect(layout).toContain("globalPermissions.value.has('fleet.credential.read')")
  })
})

test('every new nav key exists in English and Chinese', () => {
  const keys = [
    'projectTools', 'closeSidebar', 'dispatch',
    'allAgents', 'allApprovals', 'globalApprovalPolicies', 'allFleetOverview', 'allFleetAnalytics',
    'projectAgents', 'projectApprovals', 'projectApprovalPolicies', 'projectFleetOverview', 'projectFleetAnalytics',
    'fleetSchedules', 'projectFleetBudgets', 'fleetCredentials', 'fleetProviderKeys',
    'switcher.label', 'switcher.none', 'switcher.search', 'switcher.recent', 'switcher.all', 'switcher.empty', 'switcher.loading',
  ]
  const read = (locale: unknown, key: string): unknown =>
    key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], (locale as { nav: unknown }).nav)
  for (const key of keys) {
    expect(typeof read(enLocale, key)).toBe('string')
    expect(typeof read(zhLocale, key)).toBe('string')
  }
})
