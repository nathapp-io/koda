/**
 * R3-9: the sidebar's Workspace and Admin groups start open outside a project and collapsed inside one,
 * where the project's own links lead.
 */
export function defaultNavGroupOpen(projectSlug: string | null | undefined): boolean {
  return !projectSlug
}

/** R3-10: the most recent projects the switcher lists first, newest first, at most `limit`. */
export function withRecentProject(recent: readonly string[], slug: string, limit = 5): string[] {
  return [slug, ...recent.filter((entry) => entry !== slug)].slice(0, limit)
}

export type ProjectNavGroup = 'tools' | 'knowledge' | 'fleet'

/** A project's secondary destinations. Primary routes never require a disclosure. */
export function projectNavGroup(path: string): ProjectNavGroup | null {
  const [, , section, leaf] = path.split('/')
  if (['labels', 'agents', 'mocks', 'approvals', 'approval-policies'].includes(section)) return 'tools'
  if (['kb', 'timeline', 'memory', 'code-intel'].includes(section)) return 'knowledge'
  if (section === 'flows' || section === 'missions' || (section === 'fleet' && ['overview', 'analytics', 'budgets', 'schedules'].includes(leaf))) return 'fleet'
  return null
}

/** Vue Router does not mark a sibling detail route as an active list link. */
export function projectNavParent(path: string): string | undefined {
  const [, , section, leaf] = path.split('/')
  if (section === 'tickets') return 'board'
  if (section === 'fleet' && leaf === 'jobs') return 'runs'
  if (section === 'fleet' && leaf === 'repos') return 'repos'
  if (section === 'fleet' && leaf === 'schedules') return 'schedules'
  if (section === 'flows' || section === 'missions' || section === 'threads' || section === 'mocks') return section
  return undefined
}
