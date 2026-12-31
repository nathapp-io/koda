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
 * The list is read again after every write, and on the poller while the tab is visible. A failed
 * read keeps the rows it already had and marks them stale; a first read that failed leaves nothing
 * to show, which the page renders as its error state.
 */
export function useReminders(deps: { polling?: PollingDeps } = {}) {
  const { $api } = useApi()

  const state = ref<ReminderState>('open')
  const data = shallowRef<ReminderPage | null>(null)
  const failed = ref(false)
  /** The projects the form may offer; a failed read leaves it empty and the page says so. */
  const projects = ref<ReminderProjectChoice[]>([])
  const projectsFailed = ref(false)

  const rows = computed<ReminderDto[]>(() => data.value?.records ?? [])
  const stale = computed(() => failed.value && data.value !== null)

  let seq = 0

  async function read(): Promise<void> {
    const started = ++seq
    try {
      const next = await $api.get<ReminderPage>(REMINDERS_PATH, { query: { state: state.value } })
      if (started !== seq) return
      data.value = next
      failed.value = false
    } catch {
      if (started !== seq) return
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

  /** Another listing: the rows of the one before are gone until its own answer lands. */
  async function setState(next: ReminderState): Promise<void> {
    if (state.value === next) return
    state.value = next
    data.value = null
    failed.value = false
    await read()
  }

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
   * The body of a write. A new reminder without a project sends no `projectId` at all; an edit does,
   * so *No project* on a reminder that had one sends `projectId: null` and takes it away.
   */
  function body(values: ReminderFormValues, forUpdate: boolean): Record<string, unknown> {
    const fields: Record<string, unknown> = {
      text: values.text, date: values.date, time: values.time, timezone: values.timezone, repeat: values.repeat,
    }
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
    state, data, rows, failed, stale, projects, projectsFailed,
    read, loadProjects, setState, start, stop, create, update, acknowledge, remove,
  }
}
