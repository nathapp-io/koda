/** The admin destination for the combined fleet model access settings. */
export const MODEL_ACCESS_PATH = '/admin/fleet/model-access'

/** Model access tabs in display order; each value is also its `?tab=` query value. */
export const MODEL_ACCESS_TABS = ['access', 'keys', 'profiles'] as const
export type ModelAccessTab = (typeof MODEL_ACCESS_TABS)[number]

/** The tab a `?tab=` query value opens; a missing or unknown value opens Access. */
export function modelAccessTab(query: unknown): ModelAccessTab {
  const value = Array.isArray(query) ? query[0] : query
  return (MODEL_ACCESS_TABS as readonly unknown[]).includes(value) ? value as ModelAccessTab : 'access'
}
