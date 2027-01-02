import { computed, ref, shallowRef } from 'vue'
import { useVisiblePolling } from '~/composables/useVisiblePolling'
import type { PollingDeps } from '~/composables/useVisiblePolling'
import { apiPath } from '~/lib/api-path'
import { REMINDERS_PATH } from '~/lib/reminder-types'
import type {
  ReminderDto, ReminderFormValues, ReminderPage, ReminderProjectChoice, ReminderState,
} from '~/lib/reminder-types'

/** US-011: the page reads its list every 60 s while the tab is visible. */
export const REMINDER_POLL_MS = 60_000

/**
 * US-011: a user's own reminders — the list (`open` or `done`) and its five writes.
 *
 * The list is paged: the API answers 20 rows a page and a user may keep 200 open reminders, so the
 * page number is read with the listing and the page renders the API's `hasNext`/`hasPrev` as
 * navigation (branch review B5). The list is read again after every write, and on the poller while
 * the tab is visible. A failed read keeps the rows it already had and marks them stale; a first read
 * that failed leaves nothing to show, which the page renders as its error state.
 */
export function useReminders(deps: { polling?: PollingDeps } = {}) {
  const { $api } = useApi()

  const state = ref<ReminderState>('open')
  /** The page of the listing that is shown; the first page when the page opens or the listing changes. */
  const current = ref(1)
  /** The page the newest read asks for: ahead of `current` while a page click waits for its answer. */
  let wanted = 1
  const data = shallowRef<ReminderPage | null>(null)
  const failed = ref(false)
  /** The projects the form may offer; a failed read leaves it empty and the page says so. */
  const projects = ref<ReminderProjectChoice[]>([])
  const projectsFailed = ref(false)

  const rows = computed<ReminderDto[]>(() => data.value?.records ?? [])
  const stale = computed(() => failed.value && data.value !== null)
  const hasNext = computed(() => data.value?.hasNext === true)
  const hasPrev = computed(() => current.value > 1)
  /** The page the rows on screen came from, and how many there are: the answer's own numbers. */
  const page = computed(() => data.value?.current ?? current.value)
  const pageCount = computed(() => {
    const total = data.value?.total ?? 0
    const size = data.value?.size ?? 0
    return size > 0 ? Math.max(1, Math.ceil(total / size)) : 1
  })

  let seq = 0

  /** Without a page number it reads the page that was asked for last, so a poll never drops a page click. */
  async function read(pageNumber: number = wanted): Promise<void> {
    const started = ++seq
    wanted = pageNumber
    try {
      const next = await $api.get<ReminderPage>(REMINDERS_PATH, {
        query: { state: state.value, current: String(pageNumber) },
      })
      if (started !== seq) return
      // A page that a delete emptied steps back to the last page that has rows: the last page can be
      // short, and an empty one leaves nothing to show and nothing to page from.
      if (next.records.length === 0 && pageNumber > 1 && next.total > 0) {
        current.value = Math.max(1, Math.ceil(next.total / Math.max(1, next.size)))
        await read(current.value)
        return
      }
      // The page number moves only with the rows it names. A read that fails leaves the number, the
      // rows and both navigation flags on the page that is still on screen, so Previous keeps
      // matching those rows and asking again reads the page that actually failed.
      current.value = next.current ?? pageNumber
      wanted = current.value
      data.value = next
      failed.value = false
    } catch {
      if (started !== seq) return
      wanted = current.value
      failed.value = true
    }
  }

  async function loadProjects(): Promise<void> {
    try {
      const list = await $api.get<ReminderProjectChoice[]>('/projects')
      projects.value = (list ?? []).map(({ id, slug }) => ({ id, slug }))
      projectsFailed.value = false
    } catch {
      projects.value = []
      projectsFailed.value = true
    }
  }

  /** Another listing: the rows of the one before are gone until its own answer lands, from page one. */
  async function setState(next: ReminderState): Promise<void> {
    if (state.value === next) return
    state.value = next
    current.value = 1
    data.value = null
    failed.value = false
    await read(1)
  }

  /**
   * Another page of the same listing. The rows on screen stay until the answer lands, so the list
   * does not flash a loading state between pages; a failed read marks them stale and leaves the page
   * number on the page whose rows are still shown (branch review follow-up: a Previous from page 2
   * that failed used to move `current` to 1 while the rows were page 2's, so `hasPrev` went false
   * and the pagination vanished until a read succeeded).
   */
  async function goToPage(page: number): Promise<void> {
    const next = Math.max(1, page)
    if (next === current.value) return
    await read(next)
  }

  const nextPage = (): Promise<void> => goToPage(current.value + 1)
  const prevPage = (): Promise<void> => goToPage(current.value - 1)

  const poller = useVisiblePolling(read, REMINDER_POLL_MS, deps.polling)

  function start(): void {
    void read()
    void loadProjects()
    poller.start()
  }

  function stop(): void {
    poller.stop()
  }

  /**
   * The body of a write.
   *
   * `projectId` is sent only when the form says which one: `undefined` means the selector was not
   * changed, so the PATCH leaves the stored project alone — a reminder whose project the user can no
   * longer read answers `project: null` while keeping its `projectId`, and sending that empty
   * selection back would clear the association on a text-only edit (branch review B6). Choosing
   * *No project* is an explicit `null`, which takes the project away; a new reminder without one
   * sends no `projectId` at all.
   */
  function body(values: ReminderFormValues, forUpdate: boolean): Record<string, unknown> {
    const fields: Record<string, unknown> = {
      text: values.text, date: values.date, time: values.time, timezone: values.timezone, repeat: values.repeat,
    }
    if (values.projectId === undefined) return fields
    if (values.projectId !== null) fields.projectId = values.projectId
    else if (forUpdate) fields.projectId = null
    return fields
  }

  /** POST /me/reminders: 201 with the reminder it made. */
  async function create(values: ReminderFormValues): Promise<ReminderDto> {
    return await $api.post<ReminderDto>(REMINDERS_PATH, body(values, false))
  }

  /** PATCH /me/reminders/:id: the API changes only the fields whose value differs from the stored one. */
  async function update(id: string, values: ReminderFormValues): Promise<ReminderDto> {
    return await $api.patch<ReminderDto>(apiPath`/me/reminders/${id}`, body(values, true))
  }

  /** POST /me/reminders/:id/acknowledge: 200 with the reminder, 409 when it is not due. */
  async function acknowledge(id: string): Promise<ReminderDto> {
    return await $api.post<ReminderDto>(apiPath`/me/reminders/${id}/acknowledge`, {})
  }

  /** DELETE /me/reminders/:id: 204 with no body. */
  async function remove(id: string): Promise<void> {
    await $api.delete<null>(apiPath`/me/reminders/${id}`)
  }

  return {
    state, current, data, rows, failed, stale, hasNext, hasPrev, page, pageCount,
    projects, projectsFailed,
    read, loadProjects, setState, goToPage, nextPage, prevPage, start, stop,
    create, update, acknowledge, remove,
  }
}
