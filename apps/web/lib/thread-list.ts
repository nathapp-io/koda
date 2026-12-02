/**
 * R3-23: the three tabs a thread list can show, and the URL query that selects one.
 *
 * The API's list routes filter by *session* state, not by the archive flag alone (fleet US-004):
 * ACTIVE is a thread whose session is live — or that has no session yet — CLOSED is one whose session
 * ended (closed or failed) without being archived, and ARCHIVED is the archive flag regardless of the
 * session. Active therefore used to mean only "not archived", which listed threads whose runner session
 * had already closed; Closed is the tab those belong to.
 *
 * Both list pages (project and workspace) read the tab from this module, so their URL parsing and their
 * labels cannot drift apart.
 */

/** The wire values `GET /threads` and `GET /projects/<slug>/threads` accept as `status`, in tab order. */
export const THREAD_LIST_STATUSES = ['ACTIVE', 'CLOSED', 'ARCHIVED'] as const

export type ThreadListStatus = (typeof THREAD_LIST_STATUSES)[number]

/** One tab: the status it loads and the i18n key of its label. */
export interface ThreadListTab {
  status: ThreadListStatus
  labelKey: string
}

/** The tabs in render order: Active, Closed, Archived. */
export const THREAD_LIST_TABS: readonly ThreadListTab[] = [
  { status: 'ACTIVE', labelKey: 'fleet.threads.list.active' },
  { status: 'CLOSED', labelKey: 'fleet.threads.list.closed' },
  { status: 'ARCHIVED', labelKey: 'fleet.threads.list.archived' },
]

/**
 * The tab a URL query asks for on first load. A missing value (the plain list URL) is Active, and so is
 * anything that is not one of the three statuses — including `?status=CLOSED&status=ACTIVE`, which the
 * router hands over as an array: a hand-edited URL must not leave the page with no tab at all.
 */
export function threadStatusFromQuery(value: unknown): ThreadListStatus {
  return typeof value === 'string' && (THREAD_LIST_STATUSES as readonly string[]).includes(value)
    ? (value as ThreadListStatus)
    : 'ACTIVE'
}

/**
 * The `status` query value a tab writes: Active is the list's default, so its URL leaves `status` out
 * (`undefined` removes the key) and only the other two tabs appear in a shared link.
 */
export function threadStatusQuery(status: ThreadListStatus): string | undefined {
  return status === 'ACTIVE' ? undefined : status
}
