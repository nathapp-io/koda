import { ref } from 'vue'
import { extractErrorStatus } from '~/composables/useApi'
import { apiPath } from '~/lib/api-path'
import { ticketWorkAction, type TicketDiscussion } from '~/lib/ticket-next-step'
import type { TicketNextStep, TicketNextStepInput } from '~/lib/ticket-next-step'
import type { TicketFleetJobDto } from '~/lib/fleet-types'

type ReadAccess = { runs: boolean; threads: boolean }

function lostAccess(result: PromiseSettledResult<unknown>): boolean {
  if (result.status !== 'rejected') return false
  const status = extractErrorStatus(result.reason)
  return status === 401 || status === 403 || status === 404
}

export function useTicketNextStep(slug: string, ticketRef: string) {
  const step = ref<TicketNextStep | null>(null)
  const runs = ref<TicketFleetJobDto[]>([])
  const threads = ref<TicketDiscussion[]>([])
  const failed = ref(false)
  const loading = ref(false)
  let latestLoad = 0
  const { $api } = useApi()

  async function load(links: TicketNextStepInput['links'], can: ReadAccess): Promise<void> {
    const loadId = ++latestLoad
    step.value = null
    loading.value = true
    if (!can.runs) runs.value = []
    if (!can.threads) threads.value = []
    const [jobs, discussions] = await Promise.allSettled([
      can.runs
        ? $api.get<TicketFleetJobDto[]>(apiPath`/projects/${slug}/tickets/${ticketRef}/fleet-jobs`)
        : Promise.resolve([]),
      can.threads
        ? $api.get<{ items: TicketDiscussion[]; threadsEnabled?: boolean }>(apiPath`/projects/${slug}/threads`, { query: { ticket: ticketRef, size: '20' } })
        : Promise.resolve({ items: [], threadsEnabled: true }),
    ])
    if (loadId !== latestLoad) return
    loading.value = false
    const rows = jobs.status === 'fulfilled' ? jobs.value : null
    const items = discussions.status === 'fulfilled' ? discussions.value?.items : null
    if (lostAccess(jobs)) runs.value = []
    if (lostAccess(discussions)) threads.value = []
    if (Array.isArray(rows)) runs.value = rows
    if (Array.isArray(items)) threads.value = items
    failed.value = !Array.isArray(rows) || !Array.isArray(items)
    if (failed.value) return
    const action = ticketWorkAction(runs.value, links, threads.value)
    if (action?.kind === 'writeSpec' && discussions.status === 'fulfilled' && discussions.value.threadsEnabled === false) return
    step.value = action
  }

  return { step, runs, threads, failed, loading, load }
}
