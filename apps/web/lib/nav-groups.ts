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
