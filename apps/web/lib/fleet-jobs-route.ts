/**
 * US-010 (finding 06-04): the run-history list's `state` and `page` live in the URL, so a reload,
 * a shared link and browser Back/forward all restore the list a reader was looking at.
 *
 * The page keeps one source of truth for its controls (`filters.state` and `page`) and writes them
 * here; these helpers only turn a query into that state and back. They are lenient on the way in —
 * an unknown state or a bad page falls back to the unfiltered first page instead of failing — and
 * omit the defaults on the way out, so the address bar stays short and page 1 has no `page=`.
 */
import { FLEET_JOB_STATES } from '~/lib/project-event-stream'

/** The `state` values the chips and the exact-state select offer: the two groups and every API state. */
const ROUTE_STATES: readonly string[] = ['active', 'attention', ...FLEET_JOB_STATES]

export interface FleetJobsRoute {
  /** `undefined` is the All-runs chip: no state filter at all. */
  state: string | undefined
  /** Always 1 or more; 1 is the default and is left out of the query. */
  page: number
}

/** A route query value: the first string of an array, trimmed; anything else is ''. */
function firstString(value: unknown): string {
  const raw = Array.isArray(value) ? value[0] : value
  return typeof raw === 'string' ? raw.trim() : ''
}

/** The state a query carries, or `undefined` when it names nothing this page can filter by. */
export function fleetJobsRouteState(value: unknown): string | undefined {
  const raw = firstString(value)
  return ROUTE_STATES.includes(raw) ? raw : undefined
}

/** A positive page number, or 1: `page=0`, `page=-3`, `page=abc` and no page at all are page 1. */
function pageOf(value: unknown): number {
  const raw = firstString(value)
  if (!/^\d{1,9}$/.test(raw)) return 1
  const page = Number(raw)
  return page > 1 ? page : 1
}

/**
 * The list state a URL asks for. An unknown state means unfiltered page 1, never a failed page — the
 * page number it was paired with belongs to a filter that no longer applies, so it is dropped with it.
 * A URL with no state at all keeps its page: paging without a filter is a real view.
 */
export function parseFleetJobsRoute(query: Record<string, unknown> | null | undefined): FleetJobsRoute {
  const state = fleetJobsRouteState(query?.state)
  if (state === undefined && firstString(query?.state) !== '') return { state: undefined, page: 1 }
  return { state, page: pageOf(query?.page) }
}

/** The query for a list state: only what it takes to restore it, so defaults stay out of the URL. */
export function fleetJobsRouteQuery(route: FleetJobsRoute): Record<string, string> {
  return {
    ...(route.state === undefined ? {} : { state: route.state }),
    ...(route.page > 1 ? { page: String(route.page) } : {}),
  }
}
