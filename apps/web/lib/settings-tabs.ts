/** R3-46: the project settings tabs, in display order; the value is also the `?tab=` query value. */
export const SETTINGS_TABS = ['project', 'members', 'tools', 'automation', 'provider-keys', 'secrets', 'memory', 'vcs', 'skills', 'knowledge'] as const
export type SettingsTab = (typeof SETTINGS_TABS)[number]

/** The tab a `?tab=` query value opens; a missing or unknown value opens General (`project`). */
export function settingsTab(query: unknown): SettingsTab {
  const value = Array.isArray(query) ? query[0] : query
  return (SETTINGS_TABS as readonly unknown[]).includes(value) ? value as SettingsTab : 'project'
}
