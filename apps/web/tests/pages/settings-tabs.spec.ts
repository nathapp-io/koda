import { describe, expect, test } from '@jest/globals'
import { readFileSync } from 'fs'
import { join } from 'path'
import enLocale from '../../i18n/locales/en.json'
import zhLocale from '../../i18n/locales/zh.json'
import { SETTINGS_TABS, settingsTab } from '../../lib/settings-tabs'

/** R3-46 (ruling 2026-11-30): project settings split into tabs, the open tab in the URL. */
const source = readFileSync(join(__dirname, '../../pages/[project]/settings.vue'), 'utf-8')
const tabContent = (value: string): string => {
  const start = source.indexOf(`<TabsContent value="${value}"`)
  expect(start).toBeGreaterThan(-1)
  return source.slice(start, source.indexOf('</TabsContent>', start))
}

describe('settingsTab (R3-46)', () => {
  test('a known tab in the query is kept; anything else opens General', () => {
    expect(settingsTab('members')).toBe('members')
    expect(settingsTab('provider-keys')).toBe('provider-keys')
    expect(settingsTab('nope')).toBe('project')
    expect(settingsTab(undefined)).toBe('project')
    expect(settingsTab(['memory'])).toBe('memory')
  })

  test('the tab list is General, Members, Provider keys, Memory, then the existing VCS, Skills and Knowledge', () => {
    expect(SETTINGS_TABS).toEqual(['project', 'members', 'tools', 'automation', 'provider-keys', 'secrets', 'memory', 'vcs', 'skills', 'knowledge'])
  })
})

describe('project settings page tabs (R3-46)', () => {
  test('General holds the details and the danger zone only', () => {
    const general = tabContent('project')
    expect(general).toContain('<SettingsProjectCard')
    expect(general).toContain('<SettingsDangerZoneCard')
    for (const moved of ['<SettingsWebCard', '<SettingsMcpCard', '<SettingsDispatchCard', 'project-thread-pr-koda-link', '<ProjectMembersPanel', '<ProjectInvitesPanel', '<SettingsProviderKeysCard', '<SettingsSecretsCard', '<SettingsMemoryCard']) {
      expect(general).not.toContain(moved)
    }
  })

  test('Tools groups web and MCP, Automation groups dispatch and PR settings', () => {
    expect(tabContent('tools')).toContain('<SettingsWebCard')
    expect(tabContent('tools')).toContain('<SettingsMcpCard')
    expect(tabContent('automation')).toContain('<SettingsDispatchCard')
    expect(tabContent('automation')).toContain('project-thread-pr-koda-link')
  })

  test('Members, Provider keys and Memory each hold their panels', () => {
    expect(tabContent('members')).toContain('<ProjectMembersPanel')
    expect(tabContent('members')).toContain('<ProjectInvitesPanel')
    expect(tabContent('provider-keys')).toContain('<SettingsProviderKeysCard')
    expect(tabContent('secrets')).toContain('<SettingsSecretsCard')
    expect(tabContent('memory')).toContain('<SettingsMemoryCard')
  })

  test('the open tab follows the URL and a tab change replaces the query', () => {
    expect(source).toMatch(/<Tabs\s[^>]*:model-value="activeTab"/)
    expect(source).toMatch(/@update:model-value="onTabChange"/)
    expect(source).toContain('settingsTab(route.query?.tab)')
    expect(source).toMatch(/router\.replace\(\{[^}]*query:/)
  })

  test('every new tab label exists in English and Chinese', () => {
    for (const locale of [enLocale, zhLocale]) {
      const tabs = (locale as { projects: { settings: { tabs: Record<string, string> } } }).projects.settings.tabs
      for (const key of ['members', 'providerKeys', 'memory']) expect(typeof tabs[key]).toBe('string')
    }
  })
})
